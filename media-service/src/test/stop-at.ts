import { Module } from 'node:module';
import { Server } from 'node:net';

/**
 * Préchargement (`node -r`) qui envoie SIGTERM à un instant PRÉCIS du démarrage (SH-57).
 *
 * Un délai en millisecondes rendrait le test dépendant de la vitesse de la machine. Ici
 * l'instant est défini par ce que fait le service, via `STOP_AT` :
 *  - `loading`   : pendant le chargement des modules lourds ;
 *  - `listening` : dès que le serveur écoute, donc juste après la création du worker.
 */
function sendStop(): void {
  if (process.platform === 'win32') {
    // Windows n'a pas de vrai SIGTERM : `process.kill` y abat le process sans prévenir.
    // `emit` appelle les gestionnaires s'il y en a et ne fait RIEN sinon, exactement ce que
    // vit un process 1 sous Linux.
    process.emit('SIGTERM', 'SIGTERM');
    return;
  }
  process.kill(process.pid, 'SIGTERM');
}

let sent = false;
function sendStopOnce(): void {
  if (!sent) {
    sent = true;
    sendStop();
  }
}

if (process.env.STOP_AT === 'loading') {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = function (request, ...rest) {
    if (request === 'bullmq') {
      sendStopOnce();
    }
    return load.call(this, request, ...rest);
  };
}

if (process.env.STOP_AT === 'listening') {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (this: Server, event: string, ...args: unknown[]) {
    if (event === 'listening') {
      sendStopOnce();
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  } as typeof emit;
}
