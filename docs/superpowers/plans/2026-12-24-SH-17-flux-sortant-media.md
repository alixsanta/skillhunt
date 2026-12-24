# SH-17 — Flux sortant du média : plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rendre une vidéo `READY` lisible : manifeste HLS, segments signés, poster, et liste consultable par un recruteur.

**Architecture:** Deux fonctions pures fabriquent et réécrivent les manifestes HLS. Un nouveau `MediaPlaybackService` porte les règles d'accès en lecture, séparé de `MediaService` qui garde le cycle de vie. Quatre routes `GET` s'ajoutent à `MediaController`. Aucun octet vidéo ne traverse l'API : le navigateur lit les segments directement en S3 par URL signée.

**Tech Stack:** NestJS 11, TypeORM, Jest. Aucune dépendance ajoutée.

**Spec:** [docs/superpowers/specs/2026-08-24-EP04-media-portfolio-design.md](../specs/2026-08-24-EP04-media-portfolio-design.md) — décisions D2, D4, D8, D9, sections 6, 9.3 et 10.

## Hors périmètre

- `DELETE /media/:id` : livré par SH-54.
- Toute interface : lecteur, affichage du poster, section recruteur relèvent de SH-18b.

## Écarts avec la conception, à valider avec ce plan

| Conception d'août | Ce plan | Pourquoi |
|---|---|---|
| Poster en **302** vers l'URL signée, pour `<img src>` | **200 `{ url, expiresIn }`** | `<img>` n'envoie pas d'en-tête `Authorization`, et le jeton vit en mémoire (SH-20) : la route répondrait 401. C'est aussi la forme de `GET /certifications/:id/document`. |
| `:rendition` limité à `360p\|720p\|1080p` | Motif `^\d{1,4}p$`, puis recherche dans les pistes **du média** | Une source plus basse que 360p produit une piste à sa hauteur (`240p`, `ladder.ts:86`). La liste fermée la rendrait illisible. |
| Le propriétaire peut voir le poster d'un média encore en traitement | `READY` exigé pour tous | Le poster n'existe qu'une fois le transcodage fini : l'exception n'aurait jamais rien à montrer. |
| `BANDWIDTH` non précisé | `(débit vidéo + 128 000) × 1,1` | Le débit stocké est la cible vidéo seule. Mesuré en recette SH-16b : 2,99 Mb/s réels pour une piste 720p annoncée à 2,8. Sous-déclaré, le lecteur choisit une piste trop lourde. |

## Global Constraints

- Statut `READY` exigé sur les quatre routes. Tout refus d'accès à un média rend **404** `Média introuvable`, jamais 403 : l'existence n'est pas révélée.
- Rôles : `RECRUITER` et `ADMIN` lisent tout média `READY` ; un `FREELANCE` ne lit que les siens. Liste par freelance : `RECRUITER` et `ADMIN` seulement.
- Aucune clé de stockage dans une réponse : ni `sourceKey`, `posterKey`, `hlsPrefix`, `playlistKey`, ni un chemin brut de segment.
- Le `:rendition` reçu ne compose **jamais** une clé S3. Le routeur décode `..%2f..%2fetc` en `../../etc` (vérifié sur path-to-regexp 8.4.2).
- URLs signées par `StorageService.getSignedUrl`, durée `MEDIA_SIGNED_URL_TTL` (défaut `900`). L'adaptateur signe déjà sur l'endpoint public (D9).
- Réponses de lecture en `Cache-Control: private, no-store` : elles portent des URLs temporaires.
- Commentaires et messages en français, identifiants en anglais. Swagger sur chaque route.

## Review Focus

1. **Petite vidéo** (source sous 360p, piste `240p`) : elle se lit comme les autres. → Tâche 2
2. **Média `READY` dont les fichiers ont disparu** (LocalStack redémarré sans persistance) : 404 avec un message clair, pas une erreur 500. → Tâche 2
3. **Playlist inattendue** (URL absolue, chemin d'un autre média, attribut `URI=`) : refusée en bloc, rien n'est signé ni divulgué. → Tâche 1
4. **`?status=FAILED` envoyé par un recruteur** : 400, jamais une liste de médias non publiés. → Tâche 3
5. **`:rendition` encodé pour sortir du dossier** : 400 sans aucun accès au stockage. → Tâche 3

## Fichiers

| Fichier (`backend-core/src/media/`) | Responsabilité |
|---|---|
| `hls-manifest.ts` (créer) | Fonctions pures : fabriquer le maître, réécrire une variante |
| `media-playback.service.ts` (créer) | Qui a le droit de lire quoi, et où le trouver |
| `parse-rendition.pipe.ts` (créer) | Valider la forme de `:rendition` |
| `dto/public-query-media.dto.ts` (créer) | Pagination sans `status` |
| `dto/media-response.dto.ts` (modifier) | Ajouter `SignedMediaUrlDto` |
| `media.controller.ts`, `media.module.ts` (modifier) | Quatre routes, `MediaPlaybackService`, `User` dans `forFeature` |
| `media.service.ts` (modifier) | Rendre `signedUrlTtl` public, rien d'autre |

---

### Task 1 : Manifestes HLS, fonctions pures

**Files:**
- Create: `backend-core/src/media/hls-manifest.ts`
- Test: `backend-core/src/media/hls-manifest.spec.ts`

**Interfaces:**
- Consumes: `MediaRendition` (`media.entity.ts`).
- Produces:
  - `buildMasterManifest(renditions: MediaRendition[]): string`
  - `rewriteVariantPlaylist(playlist: string, rendition: string, sign: (segment: string) => Promise<string>): Promise<string>` — `segment` est relatif au dossier HLS, ex. `720p/seg-00000.ts`. Lève `InvalidPlaylistError`.
  - `class InvalidPlaylistError extends Error`

- [ ] **Step 1 : Écrire les tests**

```ts
const piste = (name: string, width: number, height: number, bandwidth: number) =>
  ({ name, width, height, bandwidth, playlistKey: `private/media/f/m/hls/${name}.m3u8` });

it('liste les pistes de la plus légère à la plus lourde, audio compris', () => {
  const manifest = buildMasterManifest([
    piste('720p', 1280, 720, 2_800_000),
    piste('360p', 640, 360, 800_000),
  ]);
  expect(manifest).toBe(
    '#EXTM3U\n#EXT-X-VERSION:3\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1020800,RESOLUTION=640x360\n360p.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=3220800,RESOLUTION=1280x720\n720p.m3u8\n',
  );
  expect(manifest).not.toContain('private/media');
});

const PLAYLIST =
  '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.000000,\n720p/seg-00000.ts\n' +
  '#EXTINF:2.000000,\n720p/seg-00001.ts\n#EXT-X-ENDLIST\n';

it('remplace chaque segment par son URL signée et garde le reste intact', async () => {
  const out = await rewriteVariantPlaylist(PLAYLIST, '720p', async (s) => `https://s3/${s}?sig=1`);
  expect(out).toBe(PLAYLIST.replace(/^(720p\/.*)$/gm, 'https://s3/$1?sig=1'));
});

it.each([
  ['chemin absolu', '/tmp/media/x/720p/seg-00000.ts'],
  ['URL externe', 'https://ailleurs.example/seg.ts'],
  ['remontée de dossier', '720p/../../autre/seg-00000.ts'],
  ['autre piste', '1080p/seg-00000.ts'],
  ['attribut URI', '#EXT-X-MAP:URI="private/media/f/m/init.mp4"'],
])('refuse une playlist contenant : %s, sans rien signer', async (_cas, ligne) => {
  const sign = jest.fn();
  await expect(rewriteVariantPlaylist(`#EXTM3U\n${ligne}\n`, '720p', sign))
    .rejects.toBeInstanceOf(InvalidPlaylistError);
  expect(sign).not.toHaveBeenCalled();
});
```

Ajouter : fins de ligne `\r\n` acceptées ; playlist sans aucun segment refusée.

- [ ] **Step 2 : Vérifier l'échec**

Run (dans `backend-core`) : `npx jest src/media/hls-manifest.spec.ts`
Expected : FAIL, module introuvable.

- [ ] **Step 3 : Implémenter les deux fonctions**

Valider **toutes** les lignes avant de signer la première, puis signer en parallèle. Une ligne de segment valide correspond exactement à `<rendition>/seg-<chiffres>.ts`. Constantes nommées pour `128_000` (audio, `encode.ts`) et `1.1` (surcoût du conteneur).

- [ ] **Step 4 : Vérifier le succès**, même commande. Expected : PASS.

- [ ] **Step 5 : Commit** — `feat(SH-17/media): fabrique et reecrit les manifestes HLS`

---

### Task 2 : Règles de lecture

**Files:**
- Create: `backend-core/src/media/media-playback.service.ts`, `backend-core/src/media/dto/public-query-media.dto.ts`
- Modify: `backend-core/src/media/media.service.ts` (getter `signedUrlTtl` : retirer `private`), `backend-core/src/media/media.module.ts`
- Test: `backend-core/src/media/media-playback.service.spec.ts`

**Interfaces:**
- Consumes: Tâche 1 ; `StorageService.get`, `StorageService.getSignedUrl` ; `MediaService.toPublic`, `MediaService.signedUrlTtl` ; `JwtPayload` (`userId`, `role`).
- Produces: `MediaPlaybackService(mediaRepo, usersRepo, storage, mediaService)` avec
  - `getMasterManifest(mediaId: string, user: JwtPayload): Promise<string>`
  - `getVariantPlaylist(mediaId: string, rendition: string, user: JwtPayload): Promise<string>`
  - `getPosterUrl(mediaId: string, user: JwtPayload): Promise<{ url: string; expiresIn: number }>`
  - `getFreelanceMedia(freelanceId: string, query: PublicQueryMediaDto): Promise<PaginatedMedia>`
  - `class PublicQueryMediaDto extends PickType(QueryMediaDto, ['page', 'limit'] as const)`

- [ ] **Step 1 : Écrire les tests**, avec `FakeStorageService` et des dépôts espionnables

Étanchéité, en `it.each` sur les **trois** lectures (maître, variante, poster) :

| Appelant | Média | Attendu |
|---|---|---|
| propriétaire | `READY` | réponse |
| `RECRUITER`, `ADMIN` | `READY` | réponse |
| autre `FREELANCE` | `READY` | `NotFoundException('Média introuvable')` |
| chacun des quatre | `DRAFT`, `UPLOADED`, `PROCESSING`, `FAILED` | idem |
| `RECRUITER` | inconnu | idem |

Comportement :

```ts
it('lit une petite vidéo dont la seule piste est 240p', …);
  // renditions: [{ name: '240p', … }] ; getVariantPlaylist(id, '240p', recruteur) résout
it('rend 404 pour une piste que ce média ne possède pas', …);
  // média 720p, demande '1080p' → NotFoundException, storage.get JAMAIS appelé
it('lit la playlist par la clé enregistrée, pas par le nom reçu', …);
  // expect(storage.get).toHaveBeenCalledWith(media.renditions[0].playlistKey)
it('signe les segments sous hlsPrefix, avec la durée configurée', …);
  // expect(sortie).toContain(encodeURIComponent('private/media/f/m/hls/720p/seg-00000.ts') + '?ttl=900')
it('rend 404 quand les fichiers ont disparu du stockage', …);
  // rejects.toThrow("Cette vidéo n'est plus disponible.")
it('rend 500 sans détail interne sur une playlist inattendue', …);
  // InternalServerErrorException, message sans 'private/media' ; cause journalisée
```

Liste recruteur : `where` égal à `{ freelanceId, status: MediaStatus.READY }` ; tri `createdAt DESC` ; `page` 1 et `limit` 20 par défaut ; 404 `Profil Freelance introuvable` si l'utilisateur est inconnu **ou** n'est pas freelance (calque de `gear.service.ts`) ; aucun élément ne contient de clé de stockage.

- [ ] **Step 2 : Vérifier l'échec** — `npx jest src/media/media-playback.service.spec.ts`

- [ ] **Step 3 : Implémenter**

Une seule méthode privée `findReadable(mediaId, user): Promise<Media>` porte la règle d'accès, appelée en premier par les trois lectures.

- [ ] **Step 4 : Vérifier le succès**, puis **saboter** : retirer de `findReadable` d'abord le contrôle du propriétaire, puis celui du statut. Chaque retrait doit faire tomber des tests. Rétablir.

- [ ] **Step 5 : Commit** — `feat(SH-17/media): regles d'acces en lecture d'un media`

---

### Task 3 : Routes HTTP

**Files:**
- Create: `backend-core/src/media/parse-rendition.pipe.ts`
- Modify: `backend-core/src/media/media.controller.ts`, `backend-core/src/media/dto/media-response.dto.ts`
- Test: `backend-core/src/media/media.controller.spec.ts` (créer)

**Interfaces:**
- Consumes: Tâche 2.
- Produces, sous `/api/v1/media` :

| Route | Rôles | Réponse |
|---|---|---|
| `GET freelance/:freelanceId` | `RECRUITER`, `ADMIN` | `PaginatedMediaDto` |
| `GET :id/master.m3u8` | les trois | texte, `application/vnd.apple.mpegurl` |
| `GET :id/:rendition.m3u8` | les trois | idem |
| `GET :id/poster` | les trois | `SignedMediaUrlDto { url: string; expiresIn: number }` |

`ParseRenditionPipe` : motif `/^\d{1,4}p$/`, sinon `BadRequestException('Qualité vidéo inconnue')`.
`master.m3u8` est déclarée **avant** `:rendition.m3u8`, qui la capturerait.

- [ ] **Step 1 : Écrire les tests, en vraies requêtes HTTP**

Monter le contrôleur avec `configureApp` (`app.setup.ts`, qui pose le `ValidationPipe`), le vrai `RolesGuard`, un `MediaPlaybackService` simulé et un `JwtAuthGuard` remplacé par un garde qui lit le rôle dans l'en-tête de test `x-role`. Appeler avec `fetch` sur `app.listen(0)`, comme `app.bootstrap.integration.spec.ts`.

```ts
it('sert le manifeste maître, et non la route des pistes', …);
  // 200 ; content-type contient 'application/vnd.apple.mpegurl' ; cache-control 'private, no-store'
  // getMasterManifest appelé, getVariantPlaylist jamais
it('transmet le nom de la piste demandée', …);                    // 240p.m3u8 → '240p'
it.each(['..%2f..%2fetc', '720', '720p%00', 'master2', '99999p'])(
  'refuse la piste « %s » en 400 sans atteindre le service', …);
it('rend le poster en JSON, pas en redirection', …);               // 200, { url, expiresIn: 900 }
it('refuse la liste recruteur à un FREELANCE', …);                 // 403
it('refuse ?status=FAILED sur la liste recruteur', …);             // 400
it('refuse un identifiant qui n\'est pas un UUID', …);             // 400
it('documente les quatre routes dans OpenAPI', …);                 // calque de gear.controller.spec.ts
```

- [ ] **Step 2 : Vérifier l'échec** — `npx jest src/media/media.controller.spec.ts`

- [ ] **Step 3 : Implémenter** les routes, le pipe et le DTO.

- [ ] **Step 4 : Vérifier le succès**, puis inverser l'ordre des deux routes `.m3u8` : le premier test doit tomber. Rétablir.

- [ ] **Step 5 : Suite complète** — `npm run lint`, `npm run build`, `npx jest`. Expected : tout vert.

- [ ] **Step 6 : Commit** — `feat(SH-17/media): routes de lecture HLS, poster et liste recruteur`

---

### Task 4 : Recette réelle, contrat et traçabilité

**Files:**
- Modify: `frontend-web/src/api/schema.d.ts` (généré), `CHANGELOG.md`, `docs/BACKLOG.md`, `docs/tickets/SH-17-streaming-s3-cdn.md`, `docs/tickets/SH-18b-lecteur-portfolio.md`, la spec EP04

- [ ] **Step 1 : Lancer le backend de la branche** sur le port 3001 contre la stack Docker, avec le `.env` local (`npx tsc --incremental false`, puis `node dist/main.js`). Ne pas toucher aux conteneurs en place.

- [ ] **Step 2 : Régénérer le contrat** — `npm run gen:api` dans `frontend-web`. Expected : seules les quatre routes et `SignedMediaUrlDto` s'ajoutent. `npx tsc -b --noEmit` et `npm run format:check` verts.

- [ ] **Step 3 : Jouer la recette** avec des comptes jetables, supprimés à la fin

1. Déposer une vidéo 720p de 10 s **avec son**, attendre `READY`.
2. En recruteur : liste, maître, chaque variante, poster. Tous 200.
3. Chaque URL de segment et le poster se téléchargent **sans** en-tête d'authentification.
4. **La vidéo se lit vraiment** : `ffmpeg -v error -protocol_whitelist file,http,https,tcp,tls -i <variante enregistrée>.m3u8 -f null -` sort en 0 sans erreur, pour chaque piste.
5. Même parcours sur une vidéo de 320×240 : une seule piste, `240p`, lisible.
6. Autre freelance : 404 partout. Sans jeton : 401.
7. Relancer avec `MEDIA_SIGNED_URL_TTL=5`, attendre 8 s : une URL de segment est refusée. Si LocalStack n'applique pas l'expiration, l'écrire tel quel dans le ticket.

- [ ] **Step 4 : Consigner**

- Ticket SH-17 : résultats de la recette, Definition of Done.
- Spec EP04 : note datée sur les trois écarts, en §6.
- **Décision CloudFront** (D2), dans le ticket : non provisionné ; ce qui changerait (signature CloudFront au lieu de S3 dans l'adaptateur, aucune modification du code métier) ; le déclencheur (trafic réel ou latence hors Europe).
- Ticket SH-18b : une vidéo de plus de 15 min voit ses segments expirer en cours de lecture ; recharger la variante en rend de nouveaux. Retirer l'item « suppression », livré par SH-54.

- [ ] **Step 5 : Commit, push, PR vers `develop`**. Merge après CI verte et accord explicite.
