import { Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { MediaQueue, MEDIA_QUEUE_NAME } from './media.queue';

// C2.2.2 — Redis réel : on prouve que le job est RÉELLEMENT déposé sur la file que
// `media-service` consomme, et pas seulement qu'une méthode a été appelée.
const url = process.env.REDIS_URL;
const describeIf = url ? describe : describe.skip;

// `describe` n'accepte pas de délai en 3e argument (contrairement à `it`/`beforeAll`) :
// le délai voulu par le plan est donc posé ici, pour toute la suite du fichier.
jest.setTimeout(20_000);

describeIf('MediaQueue (intégration Redis)', () => {
  let mediaQueue: MediaQueue;
  let inspector: Queue;
  let connection: IORedis;

  beforeAll(() => {
    mediaQueue = new MediaQueue();
    connection = new IORedis(url as string, { maxRetriesPerRequest: null });
    inspector = new Queue(MEDIA_QUEUE_NAME, { connection });
  });

  afterAll(async () => {
    await mediaQueue.onModuleDestroy();
    // File dédiée au test, jamais de FLUSHDB : le Redis de dev peut être partagé.
    await inspector.obliterate({ force: true });
    await inspector.close();
    await connection.quit();
  });

  it('dépose un job identifié par le mediaId', async () => {
    const mediaId = '44444444-4444-4444-4444-444444444444';

    await mediaQueue.enqueueTranscode({
      mediaId,
      sourceKey: 'private/media/f1/m1/master.mp4',
      outputPrefix: 'private/media/f1/m1/hls/',
      posterKey: 'private/media/f1/m1/poster.jpg',
    });

    const job = await inspector.getJob(mediaId);
    expect(job).toBeDefined();
    expect(job!.data.sourceKey).toBe('private/media/f1/m1/master.mp4');
    expect(job!.opts.attempts).toBe(3);
  });

  it('une double confirmation ne crée pas un second transcodage', async () => {
    const mediaId = '55555555-5555-5555-5555-555555555555';
    const data = {
      mediaId,
      sourceKey: 'private/media/f1/m2/master.mp4',
      outputPrefix: 'private/media/f1/m2/hls/',
      posterKey: 'private/media/f1/m2/poster.jpg',
    };

    await mediaQueue.enqueueTranscode(data);
    await mediaQueue.enqueueTranscode(data);

    // `jobId = mediaId` rend l'enfilement idempotent : BullMQ ignore le doublon plutôt que
    // de créer un second job. On vérifie ça sur CE job précisément (et non sur le total de
    // la file, qui dépendrait des jobs laissés par les tests voisins) : parmi les jobs en
    // attente, un seul porte ce `mediaId`.
    const waiting = await inspector.getJobs(['waiting']);
    const pourCeMedia = waiting.filter((job) => job.data.mediaId === mediaId);
    expect(pourCeMedia).toHaveLength(1);
    expect(await inspector.getJob(mediaId)).toBeDefined();
  });

  it('retrouve l\'issue des jobs terminés SANS aucun événement (SH-55)', async () => {
    // Le scénario d'un redéploiement : les jobs se terminent pendant qu'aucun monolithe
    // n'écoute, puis une NOUVELLE instance démarre et interroge la file.
    const [reussi, echoue, attente] = ['77', '88', '99'].map((n) => `${n}777777-0000-0000-0000-000000000055`);
    const data = (mediaId: string) => ({ mediaId, sourceKey: 's', outputPrefix: 'o/', posterKey: 'p' });
    await mediaQueue.enqueueTranscode(data(reussi));
    await mediaQueue.enqueueTranscode(data(echoue));

    const workerConnection = new IORedis(url as string, { maxRetriesPerRequest: null });
    const worker = new Worker(
      MEDIA_QUEUE_NAME,
      async (job) => {
        if (job.id === echoue) throw new UnrecoverableError('Fichier illisible');
        return { durationSeconds: 12 };
      },
      { connection: workerConnection },
    );
    const vus = new Set<string | undefined>();
    await new Promise<void>((resolve) => {
      const noter = (id?: string) => { if (vus.add(id).has(reussi) && vus.has(echoue)) resolve(); };
      worker.on('completed', (job) => noter(job.id));
      worker.on('failed', (job) => noter(job?.id));
    });
    await worker.close();
    await workerConnection.quit();
    await mediaQueue.enqueueTranscode(data(attente));

    const nouvelle = new MediaQueue();
    try {
      expect(await nouvelle.getTranscodeOutcome(reussi)).toEqual({ state: 'completed', result: { durationSeconds: 12 } });
      expect(await nouvelle.getTranscodeOutcome(echoue)).toEqual({ state: 'failed', reason: 'Fichier illisible' });
      expect(await nouvelle.getTranscodeOutcome(attente)).toEqual({ state: 'pending' });
      expect(await nouvelle.getTranscodeOutcome('inconnu')).toEqual({ state: 'missing' });
    } finally {
      await nouvelle.onModuleDestroy();
    }
  });
});
