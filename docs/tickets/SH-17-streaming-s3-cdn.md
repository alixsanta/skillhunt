**Titre du Ticket :** [SH-17] Streaming et stockage : lire une vidéo du portfolio
**Type :** Fonctionnalité
**Priorité :** High (une vidéo « prête » n'est aujourd'hui lisible par personne)
**Estimation :** 5 Story Points
**Compétences RNCP visées :** C2.2.3 (contrôle d'accès, validation), C2.4.1 (Swagger), C2.2.2 (tests)
**Lot :** Lot 1 — EP04
**Dépend de :** SH-16b (transcodage), livré

> Le backlog pointait vers ce fichier sans qu'il existe. Il reprend le périmètre de la
> [conception EP04](../superpowers/specs/2026-08-24-EP04-media-portfolio-design.md) §6 et §11.
> Plan : [2026-12-24-SH-17-flux-sortant-media.md](../superpowers/plans/2026-12-24-SH-17-flux-sortant-media.md).

## User Story

> **En tant que** recruteur,
> **je veux** regarder les vidéos d'un freelance,
> **afin de** juger sa compétence sur pièce plutôt que sur déclaration.

## Périmètre

1. Manifeste HLS maître, généré depuis la base.
2. Playlist de chaque qualité, dont les segments sont remplacés par des URLs signées de 15 min.
3. URL signée du poster.
4. Liste des vidéos prêtes d'un freelance, pour un recruteur.
5. Décision sur CloudFront, tracée.

**Hors périmètre :** la suppression (livrée par SH-54) et toute interface (SH-18b).

## Critères d'acceptation (Gherkin)

```gherkin
Scénario : un recruteur lit une vidéo prête
  Étant donné une vidéo au statut READY
  Quand un recruteur demande son manifeste puis une qualité
  Alors chaque segment reçu est une URL signée temporaire
  Et la vidéo se décode de bout en bout

Scénario : une vidéo non prête reste invisible
  Étant donné une vidéo encore en traitement ou en échec
  Quand un recruteur demande son manifeste
  Alors la réponse est 404, sans révéler qu'elle existe

Scénario : étanchéité entre freelances
  Étant donné une vidéo prête d'un AUTRE freelance
  Quand un freelance demande son manifeste ou son poster
  Alors la réponse est 404

Scénario : aucune clé interne ne sort
  Quand une réponse de lecture est renvoyée
  Alors elle ne contient aucun chemin de stockage brut
```

## Décision : CloudFront non provisionné (D2)

Les fichiers sont servis par URLs signées S3, sans CDN. Aucun compte AWS n'est ouvert et
aucun trafic ne le justifie : un CDN ajouterait un coût et une configuration invérifiable.

- **Ce qui changerait** : la signature, dans `S3StorageService.getSignedUrl` (clé CloudFront
  au lieu de SigV4). Ni les routes, ni le service de lecture, ni le front n'en dépendent.
- **Ce qui déclencherait la décision** : un trafic réel, ou une latence mesurée hors Europe.

## Recette du 2026-12-24

Backend de la branche contre la stack Docker : vraie file, vrai transcodage, comptes jetables.

| Vérifié | Résultat |
|---|---|
| Vidéo 720p avec son : pistes `360p` et `720p` | décodées par ffmpeg depuis les URLs signées, sans erreur |
| Vidéo 320×240 : piste unique `240p` | idem |
| Débit réel de chaque piste sous le débit annoncé | 0,91 / 1,02 · 1,04 / 3,22 · 0,37 / 0,48 Mb/s |
| Autre freelance · sans jeton | 404 · 401 sur les trois lectures |
| Brouillon dans la liste recruteur · `?status=FAILED` | invisible · 400 |
| Playlist redemandée | rend des URLs neuves |
| Lien falsifié · lien expiré | 403 · 403 `Request has expired` (voir ci-dessous) |

**Le LocalStack de la stack ne contrôle aucune signature** : il sert un fichier après
expiration, et même sans signature. Les deux derniers refus ont donc été vérifiés sur un
LocalStack jetable lancé avec `S3_SKIP_SIGNATURE_VALIDATION=0`. Ce dernier sert encore les
requêtes anonymes ; sur AWS, un bucket est privé par défaut. À revérifier au premier bucket réel.

**Non couvert :** le rôle `ADMIN` n'est vérifié que par les tests automatisés, faute de compte
administrateur jetable ; la gateway n'a pas été traversée ; aucun navigateur n'a lu la vidéo, le lecteur arrivant avec SH-18b.

## Relecture indépendante

- **Corrigé** : tous les segments étaient signés d'un bloc, ce qui figeait l'API entière
  (1,1 s mesurée pour une heure de vidéo). La signature se fait par lots : moins de 0,1 s.
- **Reporté** :
  - aucun plafond de durée : une vidéo très longue mais légère reste coûteuse à signer ;
  - poster : si l'image a disparu du stockage, l'API rend un lien mort au lieu d'une 404 ;
  - playlist : les balises sont filtrées par liste noire (`URI=`), pas par liste blanche ;
  - Swagger : le 400 (identifiant) et le 500 (playlist refusée) ne sont pas décrits ;
  - SH-16b : une vidéo verticale de téléphone est transcodée écrasée. À corriger avant SH-18b.

## Definition of Done (DoD)

- [x] Quatre routes de lecture, documentées Swagger.
- [x] Étanchéité testée sur chaque route, et vérifiée par sabotage.
- [x] Recette de bout en bout : la vidéo se décode depuis les URLs signées.
- [x] Décision CloudFront consignée.
- [x] Contrat front régénéré.
- [ ] Lint, tests, build et CI verts.
