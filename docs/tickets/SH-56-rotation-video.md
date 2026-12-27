**Titre du Ticket :** [SH-56] Ne plus écraser les vidéos tournées à la verticale
**Type :** Correctif
**Priorité :** High (toute vidéo filmée au téléphone tenu à la verticale sort déformée)
**Estimation :** 1 Story Point
**Compétences RNCP visées :** C2.2.2 (tests), C2.1.2 (qualité)
**Lot :** Lot 1 — EP04

### Constat

Un téléphone tenu à la verticale enregistre des images couchées (1280x720) et une matrice
d'affichage (« Display Matrix ») qui dit de les tourner. `probe.ts` rendait les dimensions
**codées**, alors que ffmpeg pivote l'image **avant** le filtre `scale` : une image de 720x1280
était donc forcée en 1280x720.

Second défaut, masqué par le premier : l'échelle de qualités se fondait sur la hauteur. Une
fois les bonnes dimensions connues, une source 720x1280 aurait reçu une piste 1080p inventée
et une piste « 720p » de 404x720.

### Correction

- `probeVideo` rend les dimensions d'**affichage** : largeur et hauteur échangées pour ±90° et
  ±270°.
- `selectLadder` raisonne sur le **petit côté**. Les sources horizontales gardent exactement les
  mêmes pistes.

| Source affichée | Avant (hauteur) | Après (petit côté) |
|---|---|---|
| 1280x720 | 360p, 720p | inchangé |
| 720x1280 | 202x360, 404x720, 608x1080 | 360p = 360x640, 720p = 720x1280 |
| 240x320 | `320p` | `240p` |

**Écarté** : lire l'ancien tag `rotate`. ffmpeg ne l'applique pas (vérifié sur 9.0.2, tag seul
dans un Matroska : l'image sort en 640x360). Échanger les dimensions sur sa foi créerait la
déformation que ce ticket corrige. Un test fige ce choix.

### Conséquences vérifiées

- **Poster** : ffmpeg le pivotait déjà ; il a désormais les mêmes proportions que la vidéo.
- **`width`, `height`, `renditions` côté backend-core** : le validateur n'exige que des entiers
  positifs, aucune règle ne suppose une vidéo horizontale. Rien à modifier.
- **Noms de piste** : toujours au format `^\d{1,4}p$` exigé par la route de lecture (SH-17).

### Défaut annexe révélé par la CI

La CI de ce ticket a échoué sur un `write EPIPE` sans rapport avec la rotation. Un worker arrêté
pendant que BullMQ initialise ses connexions laissait un **rejet non géré** : `close()` retire les
écouteurs d'erreur avant la fin de l'initialisation. Défaut présent depuis SH-15 : un SIGTERM reçu
juste après le démarrage pouvait tuer le process au lieu de l'arrêter.

Ce défaut a été révélé par la CI, puis reproduit en local sous Linux, avec le message « Connection
is closed » et non `EPIPE`. Il n'a pas été observé en production : `media-service` n'est pas encore
sur `main`.

`closeWorker` attend désormais que les connexions soient prêtes, 2 s au plus pour que l'arrêt
aboutisse même si Redis est en panne. Mesuré sous Linux sur des démarrages suivis d'un arrêt
immédiat : 23 rejets sur 106 essais avant, 0 sur 248 après.

### Défauts relevés à la relecture, après fusion

La relecture de la PR n° 110 a trouvé deux défauts introduits, ou laissés en partie, par la
première correction.

- **L'arrêt prenait un job en attente.** Attendre la fin de l'initialisation laissait le worker
  démarrer pour de bon : il prenait un job en file, et l'arrêt attendait tout son transcodage,
  au-delà des 10 s de grâce de Docker. Job pris 12 fois sur 12, contre 0 avant SH-56.
  `closeWorker` met désormais le worker en pause **avant** d'attendre.
- **Un angle proche de 90° donnait encore une vidéo écrasée.** ffmpeg arrondit l'angle au degré,
  ffprobe le tronque : à 89,7° et à 90,7°, les deux ne choisissaient pas la même orientation.
  L'angle se lit maintenant dans la matrice d'affichage, avec le calcul de ffmpeg. Le test
  compare le sondage à une image réellement décodée, pour sept angles.

### Hors périmètre

Les vidéos pivotées **déjà transcodées** restent déformées : leur master est conservé, mais
aucune route ne permet de relancer un transcodage réussi. Il faut les supprimer et les redéposer.

### Critères d'acceptation

```gherkin
Scénario : vidéo tournée au téléphone à la verticale
  Étant donné une vidéo codée en 640x360 avec une rotation de 90° ou -90°
  Quand le worker la transcode
  Alors le résultat annonce 360x640
  Et la piste 360p et le poster mesurent réellement 360x640, en pixels carrés

Scénario : pas de qualité inventée
  Étant donné une source affichée en 720x1280
  Quand l'échelle de qualités est choisie
  Alors elle contient 360p et 720p, et aucune piste 1080p
```

### Definition of Done (DoD)

- [x] Tests vus en échec avant la correction, puis au vert.
- [x] Test d'intégration avec un vrai ffmpeg sur une source pivotée générée (±90°).
- [x] Contrat avec backend-core vérifié sur la sortie réelle d'une vidéo pivotée.
- [x] Lint et build.
- [x] CI verte.
