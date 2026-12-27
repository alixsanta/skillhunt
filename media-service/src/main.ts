import type { RunningService } from './service';

/**
 * Point d'entrée du media-service. Le service lui-même est dans `service.ts`.
 *
 * Les gestionnaires de signaux sont posés AVANT tout chargement (SH-57). Importer BullMQ, le
 * client S3 et les métriques prend plusieurs centaines de millisecondes ; un SIGTERM reçu
 * pendant ce temps était perdu, et le worker prenait un job après la demande d'arrêt. D'où
 * les `import()` plus bas : un `import` de valeur en tête de fichier passerait avant eux.
 *
 * Une promesse ne se résout qu'une fois : la demande est mémorisée jusqu'à ce qu'on puisse la
 * traiter, et un second signal ne relance pas l'arrêt.
 */
let stopSignal: NodeJS.Signals | undefined;
const stopRequested = new Promise<NodeJS.Signals>((resolve) => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      stopSignal ??= signal;
      resolve(signal);
    });
  }
});

async function main(): Promise<void> {
  const { logger } = await import('./logger');

  let running: RunningService;
  try {
    const { bootstrap } = await import('./service');
    // Le chargement est synchrone : un signal reçu entre-temps attend encore d'être livré.
    // On rend la main à la boucle d'événements avant de décider de démarrer.
    await new Promise((resolve) => setImmediate(resolve));
    if (stopSignal) {
      logger.info({ signal: stopSignal }, 'Arrêt demandé avant le démarrage : rien à fermer');
      process.exit(0);
    }
    running = await bootstrap();
  } catch (err) {
    logger.error({ raison: (err as Error).message }, 'Échec du démarrage du media-service');
    process.exit(1);
  }

  const signal = await stopRequested;
  logger.info({ signal }, 'Arrêt demandé : fermeture du worker puis du serveur');
  try {
    const { shutdown } = await import('./service');
    await shutdown(running);
    process.exit(0);
  } catch (err) {
    // Sans ce `catch`, un arrêt qui échoue (Redis injoignable au moment du SIGTERM) devient
    // un rejet non géré : le process meurt sans que les logs, qui annoncent un arrêt propre
    // en cours, disent pourquoi. On trace la raison et on sort en échec explicite.
    logger.error({ raison: (err as Error).message }, "Échec de l'arrêt propre");
    process.exit(1);
  }
}

void main();
