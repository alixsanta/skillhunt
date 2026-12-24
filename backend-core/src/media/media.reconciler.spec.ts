import { BadRequestException, Logger } from '@nestjs/common';
import { In, Repository } from 'typeorm';
import { MediaReconciler } from './media.reconciler';
import { Media } from './media.entity';
import { MediaStatus } from '../common/enums';
import { TranscodeOutcome } from './media.queue';

const VIEUX = new Date(Date.now() - 10 * 60 * 1000);

function media(id: string, updatedAt = VIEUX): Media {
  return { id, freelanceId: 'f1', status: MediaStatus.UPLOADED, updatedAt } as Media;
}

// C2.2.2 — SH-55 : un transcodage terminé pendant un arrêt du monolithe laissait son média
// bloqué en UPLOADED, l'événement de fin n'étant lu par personne.
describe('MediaReconciler (SH-55)', () => {
  function contexte(rows: Media[], issues: Record<string, TranscodeOutcome | Error>) {
    const find = jest.fn(async () => rows);
    const queue = {
      getTranscodeOutcome: jest.fn(async (id: string) => {
        const issue = issues[id];
        if (issue instanceof Error) throw issue;
        return issue;
      }),
      enqueueTranscode: jest.fn(async () => undefined),
    };
    const service = {
      applyTranscodeResult: jest.fn(async () => undefined),
      markFailed: jest.fn(async () => undefined),
      buildTranscodeJob: jest.fn((m: Media) => ({ mediaId: m.id })),
    };
    const reconciler = new MediaReconciler(
      { find } as unknown as Repository<Media>,
      queue as never,
      service as never,
    );
    return { find, queue, service, reconciler };
  }

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('transcrit un job terminé dont le monolithe a manqué l\'événement', async () => {
    const result = { durationSeconds: 12 };
    const { reconciler, service } = contexte([media('m1')], { m1: { state: 'completed', result } });

    expect(await reconciler.reconcile()).toBe(1);
    expect(service.applyTranscodeResult).toHaveBeenCalledWith('m1', result);
  });

  it('ne regarde QUE les médias en attente d\'une issue', async () => {
    const { reconciler, find } = contexte([], {});

    await reconciler.reconcile();

    expect(find).toHaveBeenCalledWith({
      where: { status: In([MediaStatus.UPLOADED, MediaStatus.PROCESSING]) },
    });
  });

  it('transcrit un échec manqué, avec sa raison', async () => {
    const { reconciler, service } = contexte([media('m1')], {
      m1: { state: 'failed', reason: 'Fichier illisible' },
    });

    await reconciler.reconcile();

    expect(service.markFailed).toHaveBeenCalledWith('m1', 'Fichier illisible');
  });

  it('traduit les raisons internes de BullMQ, comme l\'écouteur d\'événements', async () => {
    // Même média, même échec : le message affiché ne doit pas dépendre du chemin qui l'a
    // appris (événement reçu ou rattrapage).
    const { reconciler, service } = contexte([media('m1')], {
      m1: { state: 'failed', reason: 'job stalled more than allowable limit' },
    });

    await reconciler.reconcile();

    expect(service.markFailed).toHaveBeenCalledWith(
      'm1',
      'Le traitement a été interrompu. Déposez de nouveau la vidéo.',
    );
  });

  it('laisse tranquille un transcodage encore en cours', async () => {
    const { reconciler, service, queue } = contexte([media('m1')], { m1: { state: 'pending' } });

    expect(await reconciler.reconcile()).toBe(0);
    expect(service.applyTranscodeResult).not.toHaveBeenCalled();
    expect(service.markFailed).not.toHaveBeenCalled();
    expect(queue.enqueueTranscode).not.toHaveBeenCalled();
  });

  it('réenfile un média dont le job a disparu de la file', async () => {
    const { reconciler, queue } = contexte([media('m1')], { m1: { state: 'missing' } });

    expect(await reconciler.reconcile()).toBe(1);
    expect(queue.enqueueTranscode).toHaveBeenCalledWith({ mediaId: 'm1' });
  });

  it('ne réenfile PAS un média tout juste confirmé : son job est en train d\'arriver', async () => {
    const { reconciler, queue } = contexte([media('m1', new Date())], { m1: { state: 'missing' } });

    expect(await reconciler.reconcile()).toBe(0);
    expect(queue.enqueueTranscode).not.toHaveBeenCalled();
  });

  it('marque FAILED un résultat illisible, au lieu de le retenter indéfiniment', async () => {
    const { reconciler, service } = contexte([media('m1')], {
      m1: { state: 'completed', result: {} },
    });
    service.applyTranscodeResult.mockRejectedValue(new BadRequestException('non conforme'));

    await reconciler.reconcile();

    expect(service.markFailed).toHaveBeenCalledWith('m1', expect.any(String));
  });

  it('ne condamne PAS le média sur une panne passagère de la base', async () => {
    const { reconciler, service } = contexte([media('m1')], {
      m1: { state: 'completed', result: {} },
    });
    service.applyTranscodeResult.mockRejectedValue(new Error('connexion perdue'));

    expect(await reconciler.reconcile()).toBe(0);
    expect(service.markFailed).not.toHaveBeenCalled();
  });

  it('un média en erreur ne prive pas les suivants', async () => {
    const { reconciler, service } = contexte([media('m1'), media('m2')], {
      m1: new Error('lecture impossible'),
      m2: { state: 'completed', result: {} },
    });

    expect(await reconciler.reconcile()).toBe(1);
    expect(service.applyTranscodeResult).toHaveBeenCalledWith('m2', {});
  });

  it('rattrape dès le démarrage, sans retarder celui-ci ni empiler les passages', async () => {
    const { reconciler, find } = contexte([], {});
    let liberer: (rows: Media[]) => void = () => undefined;
    find.mockImplementationOnce(() => new Promise<Media[]>((resolve) => { liberer = resolve; }));

    reconciler.onApplicationBootstrap(); // rend la main alors que la lecture est bloquée
    await reconciler.handleCron(); // un second passage pendant le premier est ignoré
    expect(find).toHaveBeenCalledTimes(1);

    liberer([]);
    await new Promise((resolve) => setImmediate(resolve));
    await reconciler.handleCron();
    expect(find).toHaveBeenCalledTimes(2);
  });
});
