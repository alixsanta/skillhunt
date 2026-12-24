import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Media } from './media.entity';
import { MediaService, PaginatedMedia } from './media.service';
import { buildMasterManifest, InvalidPlaylistError, rewriteVariantPlaylist } from './hls-manifest';
import { PublicQueryMediaDto } from './dto/public-query-media.dto';
import { User } from '../users/user.entity';
import { MediaStatus, UserRole } from '../common/enums';
import { STORAGE_SERVICE, StorageService } from '../storage/storage.service';
import { JwtPayload } from '../auth/guards/jwt-auth.guard';

/**
 * Lecture des vidéos prêtes (SH-17) : qui a le droit de lire quoi, et où le trouver.
 *
 * Séparé de `MediaService`, qui porte le cycle de vie. Aucun octet vidéo ne transite ici :
 * le navigateur lit les segments directement dans le stockage, par URL signée (décision D8).
 */
@Injectable()
export class MediaPlaybackService {
  private readonly logger = new Logger(MediaPlaybackService.name);

  constructor(
    @InjectRepository(Media) private readonly mediaRepo: Repository<Media>,
    @InjectRepository(User) private readonly usersRepo: Repository<User>,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly mediaService: MediaService,
  ) {}

  /** Manifeste maître : fabriqué depuis la base, sans lire le stockage (décision D4). */
  async getMasterManifest(mediaId: string, user: JwtPayload): Promise<string> {
    const media = await this.findReadable(mediaId, user);
    return buildMasterManifest(media.renditions ?? []);
  }

  /** Playlist d'une piste, dont chaque segment devient une URL signée à durée courte. */
  async getVariantPlaylist(mediaId: string, rendition: string, user: JwtPayload): Promise<string> {
    const media = await this.findReadable(mediaId, user);

    // Le nom reçu sert à CHERCHER une piste, jamais à composer une clé de stockage (C2.2.3).
    const piste = media.renditions?.find(({ name }) => name === rendition);
    if (!piste) {
      throw new NotFoundException('Média introuvable');
    }

    const playlist = await this.readPlaylist(piste.playlistKey);
    try {
      return await rewriteVariantPlaylist(playlist, piste.name, (segment) =>
        this.storage.getSignedUrl(`${media.hlsPrefix}${segment}`, this.mediaService.signedUrlTtl),
      );
    } catch (error) {
      if (!(error instanceof InvalidPlaylistError)) {
        throw error;
      }
      // La cause cite un chemin interne : aux journaux, jamais dans la réponse.
      this.logger.error(`Playlist refusée (média ${media.id}, ${piste.name}) : ${error.message}`);
      throw new InternalServerErrorException('Cette vidéo ne peut pas être lue pour le moment.');
    }
  }

  /**
   * URL signée du poster. Rendue en JSON et non en redirection : une balise `<img>` ne
   * peut pas porter l'en-tête `Authorization`, la route lui répondrait 401.
   */
  async getPosterUrl(
    mediaId: string,
    user: JwtPayload,
  ): Promise<{ url: string; expiresIn: number }> {
    const media = await this.findReadable(mediaId, user);
    if (!media.posterKey) {
      throw new NotFoundException('Média introuvable');
    }

    const expiresIn = this.mediaService.signedUrlTtl;
    return { url: await this.storage.getSignedUrl(media.posterKey, expiresIn), expiresIn };
  }

  /** Vidéos prêtes d'un freelance, pour un recruteur. Le statut n'est pas négociable. */
  async getFreelanceMedia(
    freelanceId: string,
    query: PublicQueryMediaDto,
  ): Promise<PaginatedMedia> {
    const target = await this.usersRepo.findOne({ where: { id: freelanceId } });
    // 404 uniforme (cible inconnue OU non-freelance) : pas d'énumération du rôle des comptes.
    if (!target || target.role !== UserRole.FREELANCE) {
      throw new NotFoundException('Profil Freelance introuvable');
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [rows, total] = await this.mediaRepo.findAndCount({
      where: { freelanceId, status: MediaStatus.READY },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    return { items: rows.map((row) => this.mediaService.toPublic(row)), total, page, limit };
  }

  /**
   * Règle d'accès UNIQUE des lectures. Tout refus rend la même 404 : un 403 confirmerait
   * qu'une vidéo existe, ou qu'elle est en échec, à qui n'a pas à le savoir.
   */
  private async findReadable(mediaId: string, user: JwtPayload): Promise<Media> {
    const media = await this.mediaRepo.findOne({ where: { id: mediaId } });

    const lisible =
      media?.status === MediaStatus.READY &&
      (user.role === UserRole.RECRUITER ||
        user.role === UserRole.ADMIN ||
        media.freelanceId === user.userId);
    if (!media || !lisible) {
      throw new NotFoundException('Média introuvable');
    }
    return media;
  }

  private async readPlaylist(key: string): Promise<string> {
    try {
      return (await this.storage.get(key)).toString('utf-8');
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new NotFoundException("Cette vidéo n'est plus disponible.");
      }
      throw error;
    }
  }
}
