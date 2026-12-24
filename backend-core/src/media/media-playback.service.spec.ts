import { InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MediaPlaybackService } from './media-playback.service';
import { MediaService } from './media.service';
import { Media } from './media.entity';
import { User } from '../users/user.entity';
import { MediaStatus, UserRole } from '../common/enums';
import { FakeStorageService } from '../storage/fake-storage.service';
import { STORAGE_SERVICE } from '../storage/storage.service';
import { JwtPayload } from '../auth/guards/jwt-auth.guard';

const PREFIXE = 'private/media/f/m/';
const MEDIA_ID = '33333333-3333-3333-3333-333333333333';
const PROPRIETAIRE = 'f';

const appelant = (userId: string, role: UserRole): JwtPayload => ({
  userId,
  role,
  email: `${userId}@skillhunt.test`,
});
const proprietaire = appelant(PROPRIETAIRE, UserRole.FREELANCE);
const autreFreelance = appelant('autre', UserRole.FREELANCE);
const recruteur = appelant('r', UserRole.RECRUITER);
const admin = appelant('a', UserRole.ADMIN);

function video(overrides: Partial<Media> = {}, piste = '720p'): Media {
  return {
    id: MEDIA_ID,
    freelanceId: PROPRIETAIRE,
    title: 'Survol de chantier',
    status: MediaStatus.READY,
    sourceKey: `${PREFIXE}master.mp4`,
    posterKey: `${PREFIXE}poster.jpg`,
    hlsPrefix: `${PREFIXE}hls/`,
    renditions: [
      {
        name: piste,
        width: 1280,
        height: 720,
        bandwidth: 2_800_000,
        playlistKey: `${PREFIXE}hls/${piste}.m3u8`,
      },
    ],
    ...overrides,
  } as Media;
}

/** Service réel sur un stockage en mémoire, avec les fichiers que dépose le worker. */
async function monter(media: Media | null, { fichiers = true, ligne = '' } = {}) {
  const storage = new FakeStorageService();
  if (media && fichiers) {
    await storage.put(`${PREFIXE}poster.jpg`, Buffer.from('jpg'), 'image/jpeg');
    for (const { name, playlistKey } of media.renditions ?? []) {
      const contenu = `#EXTM3U\n#EXTINF:4.0,\n${ligne || `${name}/seg-00000.ts`}\n#EXT-X-ENDLIST\n`;
      await storage.put(playlistKey, Buffer.from(contenu), 'application/vnd.apple.mpegurl');
      await storage.put(`${PREFIXE}hls/${name}/seg-00000.ts`, Buffer.from('ts'), 'video/mp2t');
    }
  }
  const get = jest.spyOn(storage, 'get');
  const mediaRepo = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) =>
      media && where.id === media.id ? media : null,
    ),
    findAndCount: jest.fn(async () => (media ? [[media], 1] : [[], 0])),
  };
  const usersRepo = { findOne: jest.fn() };
  const mediaService = new MediaService(
    mediaRepo as unknown as Repository<Media>,
    storage,
    {} as never,
  );
  const service = new MediaPlaybackService(
    mediaRepo as unknown as Repository<Media>,
    usersRepo as unknown as Repository<User>,
    storage,
    mediaService,
  );
  return { service, get, mediaRepo, usersRepo };
}

beforeEach(() => {
  process.env.MEDIA_SIGNED_URL_TTL = '900';
});

// Le stockage est une INTERFACE : sans son jeton, Nest ne sait pas l'injecter et le serveur
// refuse de démarrer — ce qu'aucun test construisant le service à la main ne voit.
it('MediaPlaybackService est injectable par Nest', async () => {
  const moduleRef = await Test.createTestingModule({
    providers: [
      MediaPlaybackService,
      { provide: getRepositoryToken(Media), useValue: {} },
      { provide: getRepositoryToken(User), useValue: {} },
      { provide: STORAGE_SERVICE, useValue: new FakeStorageService() },
      { provide: MediaService, useValue: {} },
    ],
  }).compile();

  expect(moduleRef.get(MediaPlaybackService)).toBeInstanceOf(MediaPlaybackService);
});

type Lecture = (service: MediaPlaybackService, user: JwtPayload) => Promise<unknown>;
const LECTURES: [string, Lecture][] = [
  ['le manifeste maître', (service, user) => service.getMasterManifest(MEDIA_ID, user)],
  ['une piste', (service, user) => service.getVariantPlaylist(MEDIA_ID, '720p', user)],
  ['le poster', (service, user) => service.getPosterUrl(MEDIA_ID, user)],
];

describe.each(LECTURES)('MediaPlaybackService — étanchéité de la lecture : %s', (_nom, lire) => {
  it.each([
    ['le propriétaire', proprietaire],
    ['un recruteur', recruteur],
    ['un admin', admin],
  ])('autorise %s sur une vidéo prête', async (_qui, user) => {
    const { service } = await monter(video());

    await expect(lire(service, user)).resolves.toBeDefined();
  });

  it('rend 404 à un AUTRE freelance, sans révéler que la vidéo existe', async () => {
    const { service } = await monter(video());

    await expect(lire(service, autreFreelance)).rejects.toThrow(
      new NotFoundException('Média introuvable'),
    );
  });

  const nonPrets = [
    MediaStatus.DRAFT,
    MediaStatus.UPLOADED,
    MediaStatus.PROCESSING,
    MediaStatus.FAILED,
  ];
  const appelants: [string, JwtPayload][] = [
    ['propriétaire', proprietaire],
    ['autre freelance', autreFreelance],
    ['recruteur', recruteur],
    ['admin', admin],
  ];
  it.each(nonPrets.flatMap((status) => appelants.map(([qui, user]) => [status, qui, user] as const)))(
    'rend 404 sur une vidéo %s (%s)',
    async (status, _qui, user) => {
      const { service } = await monter(video({ status }));

      await expect(lire(service, user)).rejects.toThrow(new NotFoundException('Média introuvable'));
    },
  );

  it('rend 404 sur une vidéo inconnue', async () => {
    const { service } = await monter(null);

    await expect(lire(service, recruteur)).rejects.toThrow(
      new NotFoundException('Média introuvable'),
    );
  });
});

describe('MediaPlaybackService — contenu des lectures', () => {
  it('lit une petite vidéo dont la seule piste est 240p', async () => {
    const { service } = await monter(video({}, '240p'));

    await expect(service.getMasterManifest(MEDIA_ID, recruteur)).resolves.toContain('240p.m3u8');
    await expect(service.getVariantPlaylist(MEDIA_ID, '240p', recruteur)).resolves.toContain(
      encodeURIComponent('240p/seg-00000.ts'),
    );
  });

  it('rend 404 pour une piste que ce média ne possède pas, sans lire le stockage', async () => {
    const { service, get } = await monter(video());

    await expect(service.getVariantPlaylist(MEDIA_ID, '1080p', recruteur)).rejects.toThrow(
      NotFoundException,
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('lit la playlist par la clé enregistrée, pas par le nom reçu', async () => {
    const media = video();
    media.renditions![0].playlistKey = `${PREFIXE}hls/nom-interne.m3u8`;
    const { service, get } = await monter(media);

    await service.getVariantPlaylist(MEDIA_ID, '720p', recruteur);

    expect(get).toHaveBeenCalledWith(`${PREFIXE}hls/nom-interne.m3u8`);
  });

  it('signe les segments sous hlsPrefix, avec la durée configurée', async () => {
    const { service } = await monter(video());

    await expect(service.getVariantPlaylist(MEDIA_ID, '720p', recruteur)).resolves.toBe(
      '#EXTM3U\n#EXTINF:4.0,\n' +
        `https://fake-storage.local/${encodeURIComponent(`${PREFIXE}hls/720p/seg-00000.ts`)}?ttl=900\n` +
        '#EXT-X-ENDLIST\n',
    );
  });

  it('rend l\'URL signée du poster et sa durée', async () => {
    const { service } = await monter(video());

    await expect(service.getPosterUrl(MEDIA_ID, recruteur)).resolves.toEqual({
      url: `https://fake-storage.local/${encodeURIComponent(`${PREFIXE}poster.jpg`)}?ttl=900`,
      expiresIn: 900,
    });
  });

  it('rend 404 quand les fichiers ont disparu du stockage', async () => {
    const { service } = await monter(video(), { fichiers: false });

    await expect(service.getVariantPlaylist(MEDIA_ID, '720p', recruteur)).rejects.toThrow(
      new NotFoundException("Cette vidéo n'est plus disponible."),
    );
  });

  it('rend 500 sans détail interne sur une playlist inattendue, et journalise la cause', async () => {
    const journal = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const intrus = 'private/media/autre/m2/hls/720p/seg-00000.ts';
    const { service } = await monter(video(), { ligne: intrus });

    const erreur = await service.getVariantPlaylist(MEDIA_ID, '720p', recruteur).catch((e) => e);

    expect(erreur).toBeInstanceOf(InternalServerErrorException);
    expect(erreur.message).not.toContain('private/media');
    expect(journal).toHaveBeenCalledWith(expect.stringContaining(intrus));
    journal.mockRestore();
  });
});

describe('MediaPlaybackService — liste pour un recruteur', () => {
  const freelance = { id: PROPRIETAIRE, role: UserRole.FREELANCE };

  it('impose READY et la pagination par défaut', async () => {
    const { service, mediaRepo, usersRepo } = await monter(video());
    usersRepo.findOne.mockResolvedValue(freelance);

    const liste = await service.getFreelanceMedia(PROPRIETAIRE, {});

    expect(mediaRepo.findAndCount).toHaveBeenCalledWith({
      where: { freelanceId: PROPRIETAIRE, status: MediaStatus.READY },
      order: { createdAt: 'DESC' },
      skip: 0,
      take: 20,
    });
    expect(liste).toMatchObject({ total: 1, page: 1, limit: 20, items: [{ id: MEDIA_ID }] });
    // Aucune clé de stockage, sous aucun nom de champ.
    expect(JSON.stringify(liste)).not.toContain('private/media');
  });

  it('applique la page demandée', async () => {
    const { service, mediaRepo, usersRepo } = await monter(video());
    usersRepo.findOne.mockResolvedValue(freelance);

    await service.getFreelanceMedia(PROPRIETAIRE, { page: 3, limit: 5 });

    expect(mediaRepo.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 10, take: 5 }),
    );
  });

  it.each([
    ['inconnu', null],
    ['non freelance', { id: 'r', role: UserRole.RECRUITER }],
  ])('rend 404 sur un profil %s, sans lire les médias', async (_cas, cible) => {
    const { service, mediaRepo, usersRepo } = await monter(video());
    usersRepo.findOne.mockResolvedValue(cible);

    await expect(service.getFreelanceMedia('x', {})).rejects.toThrow(
      new NotFoundException('Profil Freelance introuvable'),
    );
    expect(mediaRepo.findAndCount).not.toHaveBeenCalled();
  });
});
