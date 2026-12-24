import {
  buildMasterManifest,
  InvalidPlaylistError,
  rewriteVariantPlaylist,
} from './hls-manifest';
import { MediaRendition } from './media.entity';

const piste = (
  name: string,
  width: number,
  height: number,
  bandwidth: number,
): MediaRendition => ({
  name,
  width,
  height,
  bandwidth,
  playlistKey: `private/media/f/m/hls/${name}.m3u8`,
});

describe('buildMasterManifest (SH-17)', () => {
  it('liste les pistes de la plus légère à la plus lourde, audio compris', () => {
    const manifest = buildMasterManifest([
      piste('720p', 1280, 720, 2_800_000),
      piste('360p', 640, 360, 800_000),
    ]);

    // (vidéo + 128 000 d'audio) × 1,1 : une piste 720p annoncée à 2,8 Mb/s en pèse 2,99 en
    // réalité (recette SH-16b). Sous-déclarée, le lecteur la choisirait à tort.
    expect(manifest).toBe(
      '#EXTM3U\n#EXT-X-VERSION:3\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=1020800,RESOLUTION=640x360\n360p.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=3220800,RESOLUTION=1280x720\n720p.m3u8\n',
    );
  });

  it('ne laisse sortir aucune clé de stockage', () => {
    expect(buildMasterManifest([piste('240p', 320, 240, 307_200)])).not.toContain('private/media');
  });

  it('ne réordonne pas le tableau reçu, qui appartient à l\'entité', () => {
    const pistes = [piste('720p', 1280, 720, 2_800_000), piste('360p', 640, 360, 800_000)];

    buildMasterManifest(pistes);

    expect(pistes.map(({ name }) => name)).toEqual(['720p', '360p']);
  });
});

describe('rewriteVariantPlaylist (SH-17)', () => {
  const PLAYLIST =
    '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.000000,\n720p/seg-00000.ts\n' +
    '#EXTINF:2.000000,\n720p/seg-00001.ts\n#EXT-X-ENDLIST\n';
  const signer = async (segment: string) => `https://s3/${segment}?sig=1`;

  it('remplace chaque segment par son URL signée et garde le reste intact', async () => {
    const out = await rewriteVariantPlaylist(PLAYLIST, '720p', signer);

    expect(out).toBe(
      '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.000000,\nhttps://s3/720p/seg-00000.ts?sig=1\n' +
        '#EXTINF:2.000000,\nhttps://s3/720p/seg-00001.ts?sig=1\n#EXT-X-ENDLIST\n',
    );
  });

  it('accepte les fins de ligne Windows', async () => {
    const out = await rewriteVariantPlaylist(PLAYLIST.replace(/\n/g, '\r\n'), '720p', signer);

    expect(out).toBe(await rewriteVariantPlaylist(PLAYLIST, '720p', signer));
  });

  // Une playlist vient du stockage, écrite par un autre service : elle se valide comme une
  // entrée. Signer une ligne inattendue ouvrirait l'accès aux fichiers d'un AUTRE freelance.
  it.each([
    ['un chemin absolu', '/tmp/media/x/720p/seg-00000.ts'],
    ['une URL externe', 'https://ailleurs.example/seg-00000.ts'],
    ['une remontée de dossier', '720p/../../autre/seg-00000.ts'],
    ['une autre piste', '1080p/seg-00000.ts'],
    ['un attribut URI', '#EXT-X-MAP:URI="private/media/f/m/init.mp4"'],
  ])('refuse une playlist contenant %s, sans rien signer', async (_cas, ligne) => {
    const sign = jest.fn(signer);

    await expect(
      // Le segment valide placé AVANT prouve que la validation précède toute signature.
      rewriteVariantPlaylist(`#EXTM3U\n720p/seg-00000.ts\n${ligne}\n`, '720p', sign),
    ).rejects.toBeInstanceOf(InvalidPlaylistError);
    expect(sign).not.toHaveBeenCalled();
  });

  // Signer est du calcul pur : des centaines de segments signés d'un bloc figeraient l'API
  // entière (auth, recherche, chat), pas seulement la requête du spectateur.
  it('rend la main aux autres requêtes pendant la signature d\'une longue vidéo', async () => {
    const segments = Array.from({ length: 60 }, (_, i) => `720p/seg-${String(i).padStart(5, '0')}.ts`);
    const ordre: string[] = [];
    setImmediate(() => ordre.push('autre requête'));

    const out = await rewriteVariantPlaylist(`#EXTM3U\n${segments.join('\n')}\n`, '720p', signer);
    ordre.push('playlist rendue');

    expect(ordre).toEqual(['autre requête', 'playlist rendue']);
    // Découper en lots ne doit ni perdre, ni dupliquer, ni déplacer un segment.
    expect(out).toBe(`#EXTM3U\n${segments.map((s) => `https://s3/${s}?sig=1`).join('\n')}\n`);
  });

  it('refuse une playlist sans aucun segment', async () => {
    await expect(
      rewriteVariantPlaylist('#EXTM3U\n#EXT-X-ENDLIST\n', '720p', signer),
    ).rejects.toBeInstanceOf(InvalidPlaylistError);
  });
});
