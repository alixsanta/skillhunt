**Titre du Ticket :** [SH-57] Arrêter proprement le media-service, dès son lancement et pendant un transcodage
**Type :** Correctif
**Priorité :** Medium (une vidéo interrompue deux fois doit être redéposée par l'utilisateur)
**Estimation :** 1 Story Point
**Compétences RNCP visées :** C2.2.2 (tests), C2.1.2 (qualité)
**Lot :** Lot 1 — EP04

### Constat

Deux défauts trouvés en relisant la PR n° 112 (SH-56), et antérieurs à elle.

1. **Une demande d'arrêt au lancement était perdue.** Linux ignore un SIGTERM envoyé au
   process 1 d'un conteneur s'il n'a pas de gestionnaire. Node était ce process 1, et ne posait
   ses gestionnaires qu'une fois le service démarré. Docker attendait 10 s puis tuait le worker,
   qui avait entre-temps pris un job en attente.
2. **Un transcodage de plus de 10 s était toujours coupé.** Aucun fichier compose ne fixait
   `stop_grace_period`, alors que le code promettait d'attendre la fin du job.

### Correction

**Arrêt au lancement.** Deux fenêtres, deux réponses :

| Fenêtre | Réponse |
|---|---|
| Avant la première ligne de JavaScript (125 à 400 ms mesurées) | `tini` devient le process 1 de l'image et termine Node aussitôt |
| Pendant le chargement des modules et le démarrage | `main.ts` pose ses gestionnaires avant tout chargement et mémorise la demande |

`main.ts` ne contient plus que ce point d'entrée ; `bootstrap` et `shutdown` sont dans
`service.ts`. L'ordre de `closeWorker` (pause, attente, fermeture) est inchangé.

**Délai de grâce : 30 minutes**, dans les deux fichiers compose. La taille d'une vidéo est
limitée à 500 Mo, pas sa durée. Mesures sur 2 cœurs, comme la VM b2-7, avec les options de
`encode.ts` et une source bruitée :

| Source | Durée pour 500 Mo | Transcodage mesuré | Estimation pour 500 Mo |
|---|---|---|---|
| 1080p à 17 Mb/s | 3 min 55 | 3,8 × la durée | 15 min |
| 4K à 50 Mb/s | 1 min 20 | 6 × la durée | 8 min |

Ces estimations ne comptent que l'encodage : ni le téléchargement, ni le dépôt des fichiers, ni le
partage de la VM avec le reste de la stack. Le délai était d'abord de 15 min, sans marge pour la
première ligne ; la relecture de la PR n° 114 l'a fait doubler.

Un worker au repos s'arrête toujours aussitôt : seul un transcodage en cours fait attendre.

**Écarté** : garder 10 s et compter sur la reprise de BullMQ. Elle n'a lieu qu'une fois ; deux
déploiements rapprochés suffisaient à faire échouer la vidéo, à redéposer par l'utilisateur.

### Limites assumées

- **Une vidéo longue et très compressée peut dépasser 30 min** (500 Mo en 1080p à 5 Mb/s :
  environ 50 min). Elle est alors coupée et reprise une fois, comme avant.
- **Un déploiement peut attendre jusqu'à 30 min.** Pour un retour arrière urgent (cible
  < 5 min), l'option `--timeout 10` de `up -d` passe outre ; la procédure est à jour.
- **Redis en panne pendant un job** : le worker ne peut pas enregistrer son résultat et attend
  jusqu'au bout du délai. Au repos, l'arrêt aboutit normalement.
- **Le premier déploiement coupe encore à 10 s** : Docker applique le délai fixé à la création
  du conteneur, donc celui de l'ancienne version.

### Vérification

`docker stop` sur l'image, un job en attente dans la file :

| Délai après le lancement | Avant | Après |
|---|---|---|
| 0 s | code 137, job pris (2 essais sur 2) | code 0, job en attente (4 sur 4) |
| 0,3 s | code 137, job pris (2 sur 2) | code 0, job en attente (4 sur 4) |
| 5 s | code 0, job en attente (2 sur 2) | code 0, job en attente (4 sur 4) |

Job de 20 s interrompu : code 137 et job laissé `active` avec 10 s de grâce ; code 0 et job
terminé avec 15 min.

Recette sur la stack complète, avec des vidéos déposées par l'API :

| Arrêt demandé | Résultat |
|---|---|
| 0 s ou 0,3 s après le lancement (3 essais) | code 0 en moins de 2 s ; vidéo laissée en attente, puis transcodée au redémarrage |
| Pendant un transcodage | code 0 au bout de 59 s ; vidéo terminée pendant l'arrêt |

### Critères d'acceptation

```gherkin
Scénario : arrêt demandé pendant le lancement
  Étant donné un job en attente dans la file
  Quand le worker reçoit SIGTERM avant d'avoir fini de démarrer
  Alors il s'arrête avec le code 0
  Et le job est toujours en attente

Scénario : arrêt demandé pendant un transcodage
  Étant donné un transcodage en cours de moins de 30 minutes
  Quand Docker demande l'arrêt du worker
  Alors le transcodage se termine avant l'arrêt
```

### Definition of Done (DoD)

- [x] Tests vus en échec avant la correction, puis au vert.
- [x] Suite complète avec Redis et ffmpeg, lint et build.
- [x] Scénarios `docker stop` vérifiés sur l'image, à 0 s, 0,3 s et 5 s.
- [x] CI verte.
- [x] Recette sur la stack complète, après fusion de la PR n° 114.
