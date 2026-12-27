import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import type { TranscodeJobData } from './queue/worker';

// C2.2.2 — Le point d'entrée est lancé dans un VRAI process : l'ordre entre la pose des
// gestionnaires de signaux et le chargement des modules ne s'observe pas depuis Jest.
const url = process.env.REDIS_URL;

interface Exit {
  code: number | null;
  logs: string;
}

/** Lance `main.ts` et attend sa sortie ; l'abat au bout de 30 s s'il ne s'arrête pas seul. */
function runMain(env: Record<string, string>): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-r', join(__dirname, 'test/stop-at.ts'), join(__dirname, 'main.ts')],
      { cwd: join(__dirname, '..'), env: { PATH: process.env.PATH, ...env } },
    );
    let logs = '';
    child.stdout.on('data', (chunk: Buffer) => (logs += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (logs += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, logs });
    });
  });
}

describe('point d\'entrée', () => {
  it('sort en échec, avec une trace, quand la configuration est incomplète', async () => {
    const { code, logs } = await runMain({});

    expect(logs).toContain('Échec du démarrage du media-service');
    expect(code).toBe(1);
  }, 45_000);
});

(url ? describe : describe.skip)('arrêt demandé pendant le démarrage (SH-57)', () => {
  const QUEUE_NAME = 'media-transcode-main-test';
  let connection: IORedis;
  let queue: Queue<TranscodeJobData>;

  beforeAll(() => {
    connection = new IORedis(url as string, { maxRetriesPerRequest: null });
    queue = new Queue<TranscodeJobData>(QUEUE_NAME, { connection });
  });

  afterEach(async () => {
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    await queue.close();
    await connection.quit();
  });

  it.each(['loading', 'listening'])(
    's\'arrête proprement sans prendre de job (%s)',
    async (instant) => {
      const job = await queue.add('transcode', {
        mediaId: '11111111-1111-1111-1111-111111111111',
        sourceKey: 'private/media/f1/m1/master.mp4',
        outputPrefix: 'private/media/f1/m1/hls/',
        posterKey: 'private/media/f1/m1/poster.jpg',
      });

      const { code, logs } = await runMain({
        STOP_AT: instant,
        REDIS_URL: url as string,
        PORT: '0',
        MEDIA_QUEUE_NAME: QUEUE_NAME,
        // Port fermé : si le job était pris à tort, il échouerait sans sortir de la machine.
        AWS_S3_ENDPOINT: 'http://127.0.0.1:9',
        AWS_S3_BUCKET: 'jamais-atteint',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
      });

      expect(logs).toContain('Arrêt demandé');
      expect(code).toBe(0);
      // Arrêt reçu pendant le chargement : le service ne démarre même pas.
      expect(logs.includes('media-service démarré')).toBe(instant === 'listening');
      expect(await job.getState()).toBe('waiting');
    },
    45_000,
  );
});
