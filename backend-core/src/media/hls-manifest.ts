import { MediaRendition } from './media.entity';

/** Débit audio produit par le worker (`-b:a 128k`), absent du débit vidéo enregistré. */
const DEBIT_AUDIO = 128_000;

/** Surcoût du conteneur MPEG-TS et des pointes d'encodage. */
const MARGE_CONTENEUR = 1.1;

/**
 * Lignes traitées avant de rendre la main. Signer est du calcul pur : sans pause, une vidéo
 * d'une heure (900 segments) bloquait toute l'API environ une seconde.
 */
const LIGNES_PAR_LOT = 50;

/** Une playlist lue en stockage ne ressemble pas à ce que produit le worker. */
export class InvalidPlaylistError extends Error {}

/**
 * Manifeste maître HLS, fabriqué depuis la base sans lire le stockage (SH-17, décision D4).
 *
 * Les URI sont relatives : le lecteur les résout sur la même route, où l'accès est contrôlé.
 */
export function buildMasterManifest(renditions: MediaRendition[]): string {
  const lignes = [...renditions]
    .sort((a, b) => a.bandwidth - b.bandwidth)
    .map(({ name, width, height, bandwidth }) => {
      const total = Math.round((bandwidth + DEBIT_AUDIO) * MARGE_CONTENEUR);
      return `#EXT-X-STREAM-INF:BANDWIDTH=${total},RESOLUTION=${width}x${height}\n${name}.m3u8\n`;
    });

  return `#EXTM3U\n#EXT-X-VERSION:3\n${lignes.join('')}`;
}

/**
 * Remplace chaque segment d'une playlist de piste par une URL signée.
 *
 * La playlist vient du stockage : elle se valide comme une entrée (C2.2.3). Toutes les
 * lignes sont contrôlées AVANT de signer la première — signer une ligne inattendue
 * ouvrirait l'accès aux fichiers d'un autre freelance.
 *
 * @param sign reçoit le segment relatif au dossier HLS, ex. `720p/seg-00000.ts`.
 */
export async function rewriteVariantPlaylist(
  playlist: string,
  rendition: string,
  sign: (segment: string) => Promise<string>,
): Promise<string> {
  const lignes = playlist.split(/\r?\n/);
  const estSegment = (ligne: string) => ligne !== '' && !ligne.startsWith('#');
  const prefixe = `${rendition}/`;

  const segments = lignes.filter(estSegment);
  if (segments.length === 0) {
    throw new InvalidPlaylistError('Aucun segment');
  }
  for (const segment of segments) {
    if (!segment.startsWith(prefixe) || !/^seg-\d+\.ts$/.test(segment.slice(prefixe.length))) {
      throw new InvalidPlaylistError(`Segment inattendu : ${segment}`);
    }
  }
  // Certaines balises (EXT-X-MAP, EXT-X-KEY) portent elles aussi un chemin.
  const baliseUri = lignes.find((ligne) => ligne.startsWith('#') && ligne.includes('URI='));
  if (baliseUri) {
    throw new InvalidPlaylistError(`Balise inattendue : ${baliseUri}`);
  }

  for (let i = 0; i < lignes.length; i += LIGNES_PAR_LOT) {
    const lot = lignes.slice(i, i + LIGNES_PAR_LOT);
    const signees = await Promise.all(
      lot.map((ligne) => (estSegment(ligne) ? sign(ligne) : ligne)),
    );
    lignes.splice(i, lot.length, ...signees);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return lignes.join('\n');
}
