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

## Definition of Done (DoD)

- [ ] Quatre routes de lecture, documentées Swagger.
- [ ] Étanchéité testée sur chaque route, et vérifiée par sabotage.
- [ ] Recette de bout en bout : la vidéo se décode depuis les URLs signées.
- [ ] Décision CloudFront consignée.
- [ ] Contrat front régénéré.
- [ ] Lint, tests, build et CI verts.
