import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TranscodeError } from './errors';

const execFileAsync = promisify(execFile);

/** Message UTILISATEUR d'une vidéo que ffprobe ne sait pas lire. Aucun détail interne. */
const MESSAGE_ILLISIBLE = "Fichier illisible : ce n'est pas une vidéo exploitable.";

/** Sortie utile du sondage. Tout le reste de `ffprobe` est ignoré volontairement. */
export interface ProbeResult {
  durationSeconds: number;
  /** Dimensions d'AFFICHAGE, rotation appliquée — pas celles du codage (SH-56). */
  width: number;
  height: number;
  /** Projection équirectangulaire détectée (décision D5 : le rendu reste côté front). */
  spherical: boolean;
}

/** Donnée annexe d'un flux (matrice d'affichage, projection 360°…). */
export interface FfprobeSideData {
  side_data_type?: string;
  projection?: string;
  /** Angle TRONQUÉ à l'entier par ffprobe : 89,7° y devient 89. */
  rotation?: number;
  /** Matrice d'affichage en texte, une ligne `00000000: a b u` par rangée. */
  displaymatrix?: string;
}

/** Sous-ensemble typé de la sortie JSON de ffprobe. Le reste n'est pas décrit. */
export interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
  tags?: Record<string, string>;
  side_data_list?: FfprobeSideData[];
}

export interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; tags?: Record<string, string> };
}

/** Marqueurs de projection, en minuscules — comparés sur les clés ET les valeurs. */
const MARQUEURS_360 = ['spherical', 'equirectangular'];

function contientMarqueur360(tags: Record<string, string> | undefined): boolean {
  if (!tags) {
    return false;
  }
  return Object.entries(tags).some(([cle, valeur]) => {
    const texte = `${cle} ${valeur}`.toLowerCase();
    return MARQUEURS_360.some((marqueur) => texte.includes(marqueur));
  });
}

/**
 * Détecte une projection 360° dans une sortie ffprobe. Fonction PURE et exportée.
 *
 * Séparée de `probeVideo` parce que les vidéos 360° réelles se présentent sous DEUX
 * formes que le poste de développement ne peut pas toutes deux fabriquer :
 *
 *  1. **`side_data_list` avec `Spherical Mapping`** — ce que ffprobe restitue d'un vrai
 *     mp4/mov 360° portant les boîtes `st3d`/`sv3d` (standard Google Spatial Media).
 *     C'est la forme du terrain, et ffmpeg ne sait pas la SYNTHÉTISER : elle se teste
 *     donc ici, sur une charge réaliste, plutôt que pas du tout.
 *  2. **tags de conteneur ou de flux** — `projection=equirectangular`,
 *     `spherical-video=1`. Forme couverte de bout en bout par la fixture Matroska.
 *
 * La comparaison normalise la casse : Matroska restitue ses tags en MAJUSCULES.
 */
export function detectSpherical(sortie: FfprobeOutput): boolean {
  const video = sortie.streams?.find((flux) => flux.codec_type === 'video');

  if (contientMarqueur360(video?.tags) || contientMarqueur360(sortie.format?.tags)) {
    return true;
  }

  return (video?.side_data_list ?? []).some((donnee) => {
    const texte = `${donnee.side_data_type ?? ''} ${donnee.projection ?? ''}`.toLowerCase();
    return MARQUEURS_360.some((marqueur) => texte.includes(marqueur));
  });
}

/**
 * Angle réel d'une matrice d'affichage, en degrés. Même calcul que ffmpeg
 * (`av_display_rotation_get`), qui normalise chaque colonne avant de prendre l'angle.
 *
 * @returns `undefined` si la matrice est absente ou illisible.
 */
function readMatrixAngle(displaymatrix: string | undefined): number | undefined {
  const rows = [...(displaymatrix ?? '').matchAll(/^\d+:\s+(-?\d+)\s+(-?\d+)\s+-?\d+\s*$/gm)];
  if (rows.length < 2) {
    return undefined;
  }
  const [a, b] = [Number(rows[0][1]), Number(rows[0][2])];
  const [c, d] = [Number(rows[1][1]), Number(rows[1][2])];

  return (-Math.atan2(b / Math.hypot(b, d), a / Math.hypot(a, c)) * 180) / Math.PI;
}

/**
 * Dimensions de la vidéo telle qu'elle s'AFFICHE. Fonction PURE et exportée (SH-56).
 *
 * Un téléphone tenu à la verticale enregistre des images couchées et une matrice qui dit
 * de les tourner. ffprobe rend les dimensions CODÉES, alors que ffmpeg pivote l'image
 * AVANT ses filtres : donner les premières à `scale` écrasait la vidéo.
 *
 * L'angle se lit dans la MATRICE : ffmpeg arrondit l'angle réel au degré, alors que ffprobe
 * le tronque. Se fier à ce dernier écrasait encore une vidéo à 89,7° ou à 90,7°.
 *
 * L'ancien tag `rotate` est ignoré VOLONTAIREMENT. ffmpeg n'applique que la matrice :
 * échanger les dimensions sur la foi du tag seul provoquerait la déformation à éviter.
 */
export function displayDimensions(video: FfprobeStream): { width?: number; height?: number } {
  const matrix = video.side_data_list?.find((donnee) => donnee.rotation !== undefined);
  const angle = readMatrixAngle(matrix?.displaymatrix) ?? matrix?.rotation ?? 0;
  // Valeur absolue AVANT l'arrondi : `Math.round(-89.5)` rend -89, là où ffmpeg rend -90.
  const isQuarterTurn = Math.round(Math.abs(angle)) % 180 === 90;

  return isQuarterTurn
    ? { width: video.height, height: video.width }
    : { width: video.width, height: video.height };
}

/**
 * Sonde une vidéo locale.
 *
 * On sonde le FICHIER TÉLÉCHARGÉ et non une URL : le 4K supporte mal les aléas réseau
 * en cours de `seek` (conception EP04 §7).
 *
 * `ffprobe` sort en code non nul sur un fichier illisible. C'est un échec de transcodage
 * légitime, que BullMQ retentera avant de basculer le média en `FAILED` — mais l'erreur
 * brute n'est PAS relayée : elle porte la ligne de commande et le chemin interne du
 * conteneur, et finirait affichée dans le portfolio (cf. `errors.ts`).
 */
export async function probeVideo(filePath: string): Promise<ProbeResult> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('ffprobe', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]));
  } catch (err) {
    throw new TranscodeError(MESSAGE_ILLISIBLE, (err as Error).message);
  }

  let sortie: FfprobeOutput;
  try {
    sortie = JSON.parse(stdout) as FfprobeOutput;
  } catch {
    throw new TranscodeError(MESSAGE_ILLISIBLE, 'Sortie ffprobe non analysable en JSON.');
  }

  const video = sortie.streams?.find((flux) => flux.codec_type === 'video');
  const { width, height } = video ? displayDimensions(video) : {};
  if (!video || !width || !height) {
    throw new TranscodeError(
      'Fichier sans piste vidéo exploitable.',
      'Aucun flux vidéo, ou dimensions absentes du sondage ffprobe.',
    );
  }

  // La durée du CONTENEUR fait foi quand elle existe : celle du flux manque sur certains
  // encodages, et une durée nulle ou absente ferait rejeter le résultat par le monolithe
  // (`estNombrePositif`). Mieux vaut échouer ici, avec un message, que là-bas.
  const duree = Number(sortie.format?.duration ?? video.duration ?? Number.NaN);
  if (!Number.isFinite(duree) || duree <= 0) {
    throw new TranscodeError(
      'Durée de la vidéo introuvable.',
      `Durée absente ou nulle au sondage ffprobe (valeur lue : ${String(duree)}).`,
    );
  }

  return {
    durationSeconds: duree,
    width,
    height,
    spherical: detectSpherical(sortie),
  };
}
