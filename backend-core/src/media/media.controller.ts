import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  Delete,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiProduces,
  ApiBearerAuth,
  ApiResponse,
  ApiUnauthorizedResponse,
  ApiForbiddenResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { MediaService } from './media.service';
import { MediaPlaybackService } from './media-playback.service';
import { ParseRenditionPipe } from './parse-rendition.pipe';
import { CreateMediaDto } from './dto/create-media.dto';
import { QueryMediaDto } from './dto/query-media.dto';
import { PublicQueryMediaDto } from './dto/public-query-media.dto';
import { UpdateMediaDto } from './dto/update-media.dto';
import {
  CreateMediaResponseDto,
  PaginatedMediaDto,
  PublicMediaDto,
  SignedMediaUrlDto,
} from './dto/media-response.dto';
import {
  JwtAuthGuard,
  RolesGuard,
  Roles,
  CurrentUser,
  JwtPayload,
} from '../auth/guards/jwt-auth.guard';
import { UserRole } from '../common/enums';

const HLS_MIME = 'application/vnd.apple.mpegurl';

/** Rôles admis en lecture. Le service vérifie ensuite qu'un freelance lit SA vidéo. */
const LECTEURS = [UserRole.FREELANCE, UserRole.RECRUITER, UserRole.ADMIN];

/**
 * En-têtes d'une réponse de lecture. Jamais de mise en cache : elle porte des URLs signées
 * temporaires. Posés APRÈS l'appel au service, et non par `@Header` : Nest corrige alors le
 * type des réponses d'erreur, mais journalise un avertissement trompeur à chaque 404.
 */
function sansCache(response: Response, contentType?: string): void {
  response.setHeader('Cache-Control', 'private, no-store');
  if (contentType) {
    response.setHeader('Content-Type', contentType);
  }
}

@ApiTags('🎬 Médias')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Token JWT manquant, invalide ou expiré (401)' })
@ApiForbiddenResponse({ description: 'Rôle insuffisant ou accès à une ressource d\'autrui (403)' })
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/media')
export class MediaController {
  constructor(
    private readonly mediaService: MediaService,
    private readonly playback: MediaPlaybackService,
  ) {}

  @Post()
  @Roles(UserRole.FREELANCE)
  @ApiOperation({
    summary: 'Déclarer une vidéo et obtenir son URL de dépôt (Freelance)',
    description:
      'Crée la ligne au statut DRAFT et renvoie une URL PUT signée de courte durée. ' +
      'Le navigateur dépose le fichier DIRECTEMENT sur le stockage objet : aucun octet ' +
      'vidéo ne transite par l\'API. Confirmer ensuite via POST /media/{id}/complete.',
  })
  @ApiResponse({
    status: 201,
    description: 'Média déclaré, URL de dépôt délivrée.',
    type: CreateMediaResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Entrée invalide ou taille annoncée hors plafond.' })
  @ApiResponse({ status: 409, description: 'Quota de médias atteint.' })
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateMediaDto) {
    // Identité issue du token : aucun {id} client n'est accepté (anti-usurpation, OWASP).
    return this.mediaService.createDraft(user.userId, dto);
  }

  @Get('me')
  @Roles(UserRole.FREELANCE)
  @ApiOperation({ summary: 'Lister ses propres médias (filtres + pagination)' })
  @ApiResponse({
    status: 200,
    description: 'Liste paginée des médias du freelance.',
    type: PaginatedMediaDto,
  })
  getMine(@CurrentUser() user: JwtPayload, @Query() query: QueryMediaDto) {
    // Étanchéité garantie par l'id du token : un Freelance ne voit que SES médias.
    return this.mediaService.getMine(user.userId, query);
  }

  @Get('freelance/:freelanceId')
  @Roles(UserRole.RECRUITER, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Lister les vidéos prêtes d\'un freelance (Recruteur, Admin)',
    description: 'Seules les vidéos READY sont rendues : ce filtre n\'est pas paramétrable.',
  })
  @ApiResponse({ status: 200, description: 'Liste paginée.', type: PaginatedMediaDto })
  @ApiResponse({ status: 400, description: 'Identifiant ou pagination invalide.' })
  @ApiResponse({ status: 404, description: 'Profil Freelance introuvable.' })
  getFreelanceMedia(
    @Param('freelanceId', ParseUUIDPipe) freelanceId: string,
    @Query() query: PublicQueryMediaDto,
  ) {
    return this.playback.getFreelanceMedia(freelanceId, query);
  }

  // Déclarée AVANT `:rendition.m3u8`, qui la capturerait.
  @Get(':id/master.m3u8')
  @Roles(...LECTEURS)
  @ApiOperation({
    summary: 'Manifeste HLS maître d\'une vidéo prête',
    description: 'Liste les qualités disponibles, en adresses relatives à cette route.',
  })
  @ApiProduces(HLS_MIME)
  @ApiResponse({ status: 200, description: 'Manifeste HLS.', schema: { type: 'string' } })
  @ApiResponse({ status: 404, description: 'Vidéo inconnue, non prête ou inaccessible.' })
  async getMasterManifest(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Res({ passthrough: true }) response: Response,
  ) {
    const manifest = await this.playback.getMasterManifest(id, user);
    sansCache(response, HLS_MIME);
    return manifest;
  }

  @Get(':id/:rendition.m3u8')
  @Roles(...LECTEURS)
  @ApiOperation({
    summary: 'Playlist HLS d\'une qualité, segments en URLs signées',
    description:
      'Chaque segment est une URL signée de courte durée, lue directement sur le stockage. ' +
      'Au-delà de cette durée, redemander la playlist en délivre de nouvelles.',
  })
  @ApiProduces(HLS_MIME)
  @ApiResponse({ status: 200, description: 'Playlist HLS.', schema: { type: 'string' } })
  @ApiResponse({ status: 400, description: 'Nom de qualité invalide.' })
  @ApiResponse({ status: 404, description: 'Vidéo ou qualité inconnue, non prête ou inaccessible.' })
  async getVariantPlaylist(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('rendition', ParseRenditionPipe) rendition: string,
    @CurrentUser() user: JwtPayload,
    @Res({ passthrough: true }) response: Response,
  ) {
    const playlist = await this.playback.getVariantPlaylist(id, rendition, user);
    sansCache(response, HLS_MIME);
    return playlist;
  }

  @Get(':id/poster')
  @Roles(...LECTEURS)
  @ApiOperation({ summary: 'URL signée de l\'image d\'aperçu d\'une vidéo prête' })
  @ApiResponse({ status: 200, description: 'URL signée.', type: SignedMediaUrlDto })
  @ApiResponse({ status: 404, description: 'Vidéo inconnue, non prête ou inaccessible.' })
  async getPoster(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Res({ passthrough: true }) response: Response,
  ) {
    const poster = await this.playback.getPosterUrl(id, user);
    sansCache(response);
    return poster;
  }

  @Patch(':id')
  @Roles(UserRole.FREELANCE)
  @ApiOperation({ summary: 'Modifier le titre ou la description de son média' })
  @ApiResponse({ status: 200, description: 'Média mis à jour.', type: PublicMediaDto })
  @ApiResponse({ status: 404, description: 'Média introuvable ou appartenant à un autre compte.' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpdateMediaDto,
  ) {
    return this.mediaService.updateOwn(id, user.userId, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Roles(UserRole.FREELANCE)
  @ApiOperation({
    summary: 'Supprimer un de ses médias',
    description:
      'Supprime la ligne ET tous les objets du média (master, poster, pistes HLS). ' +
      'Libère une place du quota. Refusé tant que le transcodage est réellement en cours.',
  })
  @ApiResponse({ status: 204, description: 'Média supprimé, stockage purgé.' })
  @ApiResponse({ status: 404, description: 'Média introuvable ou appartenant à un autre compte.' })
  @ApiResponse({ status: 409, description: 'Transcodage en cours : réessayer dans quelques instants.' })
  @ApiResponse({ status: 503, description: 'File de transcodage indisponible.' })
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    // Étanchéité garantie par l'id du token : jamais d'identifiant de propriétaire client.
    return this.mediaService.deleteOwn(id, user.userId);
  }

  @Post(':id/complete')
  @HttpCode(202)
  @Roles(UserRole.FREELANCE)
  @ApiOperation({
    summary: 'Confirmer le dépôt du fichier et lancer le transcodage (Freelance)',
    description:
      'Vérifie la taille et le type RÉELS de l\'objet déposé, puis enfile le job de ' +
      'transcodage. Un dépôt ne correspondant pas à sa déclaration est purgé.',
  })
  @ApiResponse({
    status: 202,
    description: 'Dépôt vérifié, transcodage enfilé.',
    type: PublicMediaDto,
  })
  @ApiResponse({ status: 400, description: 'Aucun fichier déposé, ou dépôt non conforme (purgé).' })
  @ApiResponse({ status: 404, description: 'Média introuvable ou appartenant à un autre compte.' })
  @ApiResponse({ status: 409, description: 'Média déjà confirmé.' })
  @ApiResponse({ status: 503, description: 'File de transcodage indisponible.' })
  complete(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.mediaService.completeUpload(id, user.userId);
  }
}
