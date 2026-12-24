import {
  type ExecutionContext,
  type INestApplication,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { configureApp } from '../app.setup';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { UserRole } from '../common/enums';
import { MediaController } from './media.controller';
import { MediaPlaybackService } from './media-playback.service';
import { MediaService } from './media.service';

const ID = '33333333-3333-4333-8333-333333333333';
const HLS = 'application/vnd.apple.mpegurl';

/**
 * Routes de lecture (SH-17), par de VRAIES requêtes HTTP : l'ordre des routes, le décodage
 * de l'URL, les en-têtes et le ValidationPipe n'existent pas dans un appel direct.
 */
describe('MediaController — routes de lecture (SH-17)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const playback = {
    getMasterManifest: jest.fn(),
    getVariantPlaylist: jest.fn(),
    getPosterUrl: jest.fn(),
    getFreelanceMedia: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [MediaController],
      providers: [
        { provide: MediaService, useValue: {} },
        { provide: MediaPlaybackService, useValue: playback },
      ],
    })
      // Seule l'authentification est doublée : le RolesGuard réel reste en place.
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const request = context.switchToHttp().getRequest();
          request.user = { userId: 'u', email: 'u@skillhunt.test', role: request.headers['x-role'] };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    playback.getMasterManifest.mockResolvedValue('#EXTM3U\nmaitre\n');
    playback.getVariantPlaylist.mockResolvedValue('#EXTM3U\npiste\n');
    playback.getPosterUrl.mockResolvedValue({ url: 'https://s3/poster?sig=1', expiresIn: 900 });
    playback.getFreelanceMedia.mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 });
  });

  afterAll(async () => {
    await app.close();
  });

  const lire = (chemin: string, role = UserRole.RECRUITER) =>
    fetch(`${baseUrl}/api/v1/media/${chemin}`, {
      headers: { 'x-role': role },
      redirect: 'manual',
    });

  it('sert le manifeste maître, et non la route des pistes', async () => {
    const reponse = await lire(`${ID}/master.m3u8`);

    expect(reponse.status).toBe(200);
    expect(reponse.headers.get('content-type')).toContain(HLS);
    expect(reponse.headers.get('cache-control')).toBe('private, no-store');
    await expect(reponse.text()).resolves.toBe('#EXTM3U\nmaitre\n');
    expect(playback.getMasterManifest).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ userId: 'u', role: UserRole.RECRUITER }),
    );
    expect(playback.getVariantPlaylist).not.toHaveBeenCalled();
  });

  it('transmet le nom de la piste demandée', async () => {
    const reponse = await lire(`${ID}/240p.m3u8`);

    expect(reponse.status).toBe(200);
    expect(reponse.headers.get('content-type')).toContain(HLS);
    expect(reponse.headers.get('cache-control')).toBe('private, no-store');
    await expect(reponse.text()).resolves.toBe('#EXTM3U\npiste\n');
    expect(playback.getVariantPlaylist).toHaveBeenCalledWith(
      ID,
      '240p',
      expect.objectContaining({ userId: 'u' }),
    );
  });

  // Le routeur DÉCODE `%2f` : sans contrôle, `../../etc` arriverait tel quel au service.
  it.each(['..%2f..%2fetc', '720', '720p%00', '720p%0a', 'master2', '99999p'])(
    'refuse la piste « %s » en 400 sans atteindre le service',
    async (piste) => {
      const reponse = await lire(`${ID}/${piste}.m3u8`);

      expect(reponse.status).toBe(400);
      await expect(reponse.json()).resolves.toMatchObject({ message: 'Qualité vidéo inconnue' });
      expect(playback.getVariantPlaylist).not.toHaveBeenCalled();
    },
  );

  it.each(['master', '720p'])('rend une erreur en JSON, pas en manifeste (%s)', async (piste) => {
    playback.getMasterManifest.mockRejectedValue(new NotFoundException('Média introuvable'));
    playback.getVariantPlaylist.mockRejectedValue(new NotFoundException('Média introuvable'));

    const reponse = await lire(`${ID}/${piste}.m3u8`);

    expect(reponse.status).toBe(404);
    expect(reponse.headers.get('content-type')).toContain('application/json');
    await expect(reponse.json()).resolves.toMatchObject({ message: 'Média introuvable' });
  });

  it('rend le poster en JSON, pas en redirection', async () => {
    const reponse = await lire(`${ID}/poster`);

    expect(reponse.status).toBe(200);
    expect(reponse.headers.get('cache-control')).toBe('private, no-store');
    await expect(reponse.json()).resolves.toEqual({
      url: 'https://s3/poster?sig=1',
      expiresIn: 900,
    });
  });

  it.each([UserRole.FREELANCE, UserRole.RECRUITER, UserRole.ADMIN])(
    'ouvre les trois lectures au rôle %s : le service tranche ensuite',
    async (role) => {
      for (const chemin of ['master.m3u8', '720p.m3u8', 'poster']) {
        expect((await lire(`${ID}/${chemin}`, role)).status).toBe(200);
      }
    },
  );

  it('rend la liste d\'un freelance à un recruteur, pagination convertie en nombres', async () => {
    const reponse = await lire(`freelance/${ID}?page=2&limit=5`);

    expect(reponse.status).toBe(200);
    expect(playback.getFreelanceMedia).toHaveBeenCalledWith(ID, { page: 2, limit: 5 });
  });

  it('refuse la liste recruteur à un FREELANCE', async () => {
    expect((await lire(`freelance/${ID}`, UserRole.FREELANCE)).status).toBe(403);
    expect(playback.getFreelanceMedia).not.toHaveBeenCalled();
  });

  it.each(['status=FAILED', 'limit=1000'])('refuse ?%s sur la liste recruteur', async (requete) => {
    expect((await lire(`freelance/${ID}?${requete}`)).status).toBe(400);
    expect(playback.getFreelanceMedia).not.toHaveBeenCalled();
  });

  it.each(['pas-un-uuid/master.m3u8', 'pas-un-uuid/720p.m3u8', 'pas-un-uuid/poster', 'freelance/pas-un-uuid'])(
    'refuse un identifiant qui n\'est pas un UUID : %s',
    async (chemin) => {
      expect((await lire(chemin)).status).toBe(400);
    },
  );

  // Le front génère ses types depuis ce document : une réponse non décrite y serait `never`.
  it('documente les quatre routes dans OpenAPI', async () => {
    const { paths } = await (await fetch(`${baseUrl}/api/docs-json`)).json();
    const contenu = (chemin: string) => paths[`/api/v1/media/${chemin}`]?.get?.responses['200']?.content;
    const ref = (nom: string) => ({
      'application/json': { schema: { $ref: `#/components/schemas/${nom}` } },
    });

    expect(contenu('{id}/master.m3u8')).toEqual({ [HLS]: { schema: { type: 'string' } } });
    expect(contenu('{id}/{rendition}.m3u8')).toEqual({ [HLS]: { schema: { type: 'string' } } });
    expect(contenu('{id}/poster')).toEqual(ref('SignedMediaUrlDto'));
    expect(contenu('freelance/{freelanceId}')).toEqual(ref('PaginatedMediaDto'));
  });
});
