import { BadRequestException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Media } from './media.entity';
import { MediaStatus } from '../common/enums';
import { MediaQueue } from './media.queue';
import { MediaService } from './media.service';
import { raisonUtilisateur } from './media.listener';

/**
 * Délai avant de considérer qu'un job ABSENT de la file est réellement perdu. La
 * confirmation enregistre `UPLOADED` puis enfile : entre les deux, l'absence est normale.
 */
const DELAI_JOB_PERDU_MS = 2 * 60 * 1000;

/**
 * Rattrapage des issues de transcodage manquées (SH-55).
 *
 * `MediaTranscodeListener` apprend la fin d'un job par le flux d'événements de BullMQ, lu
 * « à partir de maintenant » à chaque démarrage. Un transcodage terminé pendant un arrêt
 * du monolithe — un simple redéploiement suffit — n'était donc JAMAIS transcrit : le média
 * restait `UPLOADED`, alors que ses fichiers étaient prêts (reproduit en recette).
 *
 * La file, elle, garde l'issue de chaque job. On compare donc l'état en base à l'état réel
 * des jobs, au démarrage puis périodiquement. L'écouteur reste le chemin rapide ; ceci est
 * le filet, et rejouer une issue déjà transcrite est sans effet.
 */
@Injectable()
export class MediaReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(MediaReconciler.name);
  private running = false;

  constructor(
    @InjectRepository(Media)
    private readonly mediaRepo: Repository<Media>,
    private readonly queue: MediaQueue,
    private readonly mediaService: MediaService,
  ) {}

  onApplicationBootstrap(): void {
    // Non attendu : une file indisponible ne doit pas retarder le démarrage de l'API.
    void this.handleCron();
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleCron(): Promise<void> {
    // Un passage bloqué par une file indisponible ne doit pas en empiler un second.
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const count = await this.reconcile();
      if (count > 0) {
        this.logger.warn(`${count} transcodage(s) rattrapé(s) : événement manqué ou job perdu`);
      }
    } catch (err) {
      this.logger.error(`Rattrapage des transcodages impossible : ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** @returns le nombre de médias dont l'état a été corrigé ou le job relancé. */
  async reconcile(): Promise<number> {
    const enCours = await this.mediaRepo.find({
      where: { status: In([MediaStatus.UPLOADED, MediaStatus.PROCESSING]) },
    });

    let count = 0;
    for (const media of enCours) {
      try {
        if (await this.reconcileOne(media)) {
          count += 1;
        }
      } catch (err) {
        // Un média en erreur ne doit pas priver les suivants de leur rattrapage.
        this.logger.error(`Rattrapage de ${media.id} impossible : ${(err as Error).message}`);
      }
    }
    return count;
  }

  private async reconcileOne(media: Media): Promise<boolean> {
    const outcome = await this.queue.getTranscodeOutcome(media.id);

    switch (outcome.state) {
      case 'completed':
        try {
          await this.mediaService.applyTranscodeResult(media.id, outcome.result);
        } catch (err) {
          if (!(err instanceof BadRequestException)) {
            throw err;
          }
          // Résultat illisible : il ne le deviendra pas en réessayant toutes les 5 minutes.
          await this.mediaService.markFailed(media.id, 'Le traitement de la vidéo a échoué.');
        }
        return true;

      case 'failed':
        await this.mediaService.markFailed(media.id, raisonUtilisateur(outcome.reason));
        return true;

      case 'missing':
        // Dépôt vérifié mais job introuvable : enfilement échoué, ou file vidée.
        if (Date.now() - media.updatedAt.getTime() < DELAI_JOB_PERDU_MS) {
          return false;
        }
        await this.queue.enqueueTranscode(this.mediaService.buildTranscodeJob(media));
        return true;

      case 'pending':
        return false;
    }
  }
}
