/**
 * Échelle ABR du transcodage (SH-16b, décision EP04 D3 : HLS 360p / 720p / 1080p).
 *
 * Logique PURE, sans aucune I/O — c'est délibéré. Les règles qui comptent ici (pas de
 * sur-échantillonnage, respect du rapport d'aspect, dimensions paires) sont des règles
 * métier : les isoler des binaires permet de les tester sans fixture vidéo, donc de les
 * tester vraiment. Tout ce qui touche à `ffmpeg` vit dans `encode.ts`.
 */

/** Une piste de qualité à produire. `bandwidth` est en bits par seconde. */
export interface RenditionSpec {
  name: string;
  width: number;
  height: number;
  bandwidth: number;
}

/**
 * Paliers cibles, du plus léger au plus lourd.
 *
 * Le PETIT CÔTÉ est le critère de sélection : la hauteur d'une vidéo horizontale, la
 * largeur d'une vidéo verticale. C'est lui qui nomme les définitions par convention
 * (« 720p »), et il reste comparable entre un 16:9 et un 4:3. Raisonner sur la seule
 * hauteur faisait passer un 720x1280 pour une source plus haute que du 1080p (SH-56).
 */
const RUNGS: readonly { name: string; shortSide: number; bandwidth: number }[] = [
  { name: '360p', shortSide: 360, bandwidth: 800_000 },
  { name: '720p', shortSide: 720, bandwidth: 2_800_000 },
  { name: '1080p', shortSide: 1080, bandwidth: 5_000_000 },
];

/** Débit de repli pour une source sous le premier palier, proportionné à sa surface. */
const FALLBACK_BITS_PER_PIXEL = 4;

/**
 * Arrondit à l'entier pair le plus proche, avec un plancher à 2.
 *
 * `libx264` REFUSE les dimensions impaires en `yuv420p` : sans cela, une source comme
 * 1001x563 ferait échouer ffmpeg — et l'échec tomberait après le téléchargement du
 * master, c'est-à-dire au pire moment.
 */
function toEvenDimension(value: number): number {
  const rounded = Math.round(value);
  return Math.max(2, rounded % 2 === 0 ? rounded : rounded - 1);
}

/**
 * Choisit les pistes à produire pour une source donnée.
 *
 * Deux règles, chacune couverte par son test :
 *  1. **jamais de sur-échantillonnage** — un palier plus haut que la source est écarté ;
 *  2. **au moins une piste** — une source minuscule est rendue à sa définition native,
 *     sans quoi `renditions` serait vide et le monolithe rejetterait tout le résultat.
 *
 * Le grand côté est DÉRIVÉ du rapport d'aspect de la source, jamais repris du palier :
 * une source 4:3 ramenée à la largeur d'un palier 16:9 serait étirée.
 *
 * Les dimensions attendues sont celles d'AFFICHAGE (cf. `displayDimensions`).
 */
export function selectLadder(sourceWidth: number, sourceHeight: number): RenditionSpec[] {
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    throw new Error(
      `Dimensions source invalides : ${sourceWidth}x${sourceHeight} — sondage ffprobe incohérent.`,
    );
  }

  const sourceShortSide = Math.min(sourceWidth, sourceHeight);
  const selected = RUNGS.filter((rung) => rung.shortSide <= sourceShortSide).map((rung) => ({
    name: rung.name,
    width: toEvenDimension((sourceWidth * rung.shortSide) / sourceShortSide),
    height: toEvenDimension((sourceHeight * rung.shortSide) / sourceShortSide),
    bandwidth: rung.bandwidth,
  }));

  if (selected.length > 0) {
    return selected;
  }

  // Source sous le premier palier : une seule piste, à la définition native. Le débit
  // est déduit de la surface plutôt que figé, pour ne pas sur-encoder une vignette.
  const width = toEvenDimension(sourceWidth);
  const height = toEvenDimension(sourceHeight);
  return [
    {
      name: `${Math.min(width, height)}p`,
      width,
      height,
      bandwidth: Math.max(1, Math.round(width * height * FALLBACK_BITS_PER_PIXEL)),
    },
  ];
}
