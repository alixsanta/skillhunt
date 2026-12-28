**Titre du Ticket :** [SH-55] Rattraper les transcodages terminés pendant un arrêt du monolithe
**Type :** Correctif
**Priorité :** High (un simple redéploiement suffit à bloquer un média définitivement)
**Estimation :** 2 Story Points
**Compétences RNCP visées :** C2.2.2 (tests), C2.1.2 (qualité)
**Lot :** Lot 1 — EP04

> Hypothèse laissée ouverte par la recette de SH-16b, **confirmée le 2026-12-24** en arrêtant
> `backend-core` pendant un transcodage.

### Constat

`backend-core` apprend la fin d'un transcodage par le flux d'événements de BullMQ, lu « à partir
de maintenant » à chaque démarrage (`lastEventId || '$'`, `queue-events.js`). Un job terminé
pendant un arrêt n'est donc jamais transcrit : le média reste `UPLOADED` pour toujours, alors
que ses fichiers sont prêts et que Redis connaît le résultat.

Second trou, trouvé en corrigeant le premier : quand l'enfilement échoue (503), le code
promettait que le média « pourra être réenfilé », mais rien ne le faisait.

### Correction

`MediaReconciler` compare, au démarrage puis toutes les 5 minutes, les médias `UPLOADED` ou
`PROCESSING` à l'état réel de leur job dans la file :

| Job dans la file | Action |
|---|---|
| terminé | résultat transcrit (`READY`), ou `FAILED` s'il est illisible |
| en échec | `FAILED` avec sa raison |
| en attente ou en cours | rien |
| absent depuis plus de 2 minutes | réenfilé |

L'écouteur d'événements reste le chemin rapide. **Écarté** : relire le flux depuis un identifiant
mémorisé. Il faudrait le persister, et le flux est tronqué par BullMQ : au-delà d'un certain
volume, des événements manqueraient quand même.

### Réunion avec SH-16b — faite

Le rattrapage passe par `raisonUtilisateur`, comme l'écouteur : une raison d'échec interne de
BullMQ est traduite de la même façon, quel que soit le chemin qui l'a apprise. Testé.

### Definition of Done (DoD)

- [x] Tests unitaires de chaque cas du tableau, et de l'isolation entre médias.
- [x] Issue relue depuis un vrai Redis, sans aucun événement reçu.
- [x] Média réellement bloqué par la recette, passé `READY` 2 s après le démarrage du
      correctif. Cinq médias de recette datant du worker vide de SH-15, bloqués depuis
      l'été, sont passés `FAILED` au même démarrage : leur résultat était inexploitable.
- [x] CI verte sur la PR n° 108 (NestJS), puis sur `develop` après fusion.
