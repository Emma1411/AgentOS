# API locale

Cette page décrit le serveur tel qu'implémenté, pas une promesse de compatibilité stable. Pour le stockage et la reprise après incident, voir [DATABASE.md](DATABASE.md). Pour le démarrage, voir le [README](../README.md).

## Accès et conventions

Le serveur écoute sur `127.0.0.1:8787` par défaut ; `PORT` change le port. Le proxy Vite de développement transmet `/api` au port par défaut ; le build statique et `vite preview` ne fournissent pas ce proxy. Le serveur n'a **pas d'authentification** : ne l'exposez pas à un réseau ou à des utilisateurs non fiables. Il refuse un hôte autre que `localhost` ou `127.0.0.1`, une origine présente différente de `http://<hôte>` et les requêtes déclarées intersites. Ce filtrage ne remplace pas un contrôle d'accès local.

Les exemples utilisent `http://127.0.0.1:8787`. Envoyez les corps comme objets JSON avec `Content-Type: application/json` ; certaines routes l'exigent explicitement. Le lecteur JSON commun limite le corps à 131 072 octets : un objet invalide produit 400 et un corps trop volumineux 413 ; un type de contenu refusé produit 415. Les erreurs sont généralement des objets `{ "error": "…" }` ; 404 signifie notamment ressource ou route introuvable, 409 conflit d'état, 503 service ou stockage indisponible. Les suppressions indiquées 204 n'ont pas de corps. Les réponses sont marquées `Cache-Control: no-store` et `X-Content-Type-Options: nosniff`.

## Agents et fournisseur

- `GET /api/health` retourne l'état et le nom du fournisseur actif ; `GET /api/providers` liste les fournisseurs et leur état de configuration.
- `GET /api/agents` liste les agents ; `POST /api/agents` les crée avec `name` et `instructions`, ainsi que les champs facultatifs `model`, `provider` et `avatar`. Le nom est limité à 80 caractères, les instructions à 8 000. La création retourne 201 avec notamment `id`.
- `PATCH /api/agents/<id>` modifie un agent ; `DELETE /api/agents/<id>` le supprime sous réserve de son utilisation en cours. Les historiques d'exécutions et missions passées restent consultables.
- `GET /api/config/model-provider` lit la sélection publique ; `POST` configure `provider`, `model` et éventuellement `apiKey`, et `DELETE ?provider=<id>` supprime la clé correspondante. `/api/config/openai-key` accepte aussi ces méthodes. La modification ou suppression est refusée pendant une exécution active.
- `POST /api/config/connect` cherche les modèles à partir d'une clé et, si nécessaire, d'un fournisseur ; `POST /api/config/test` teste une clé et un modèle par une requête réelle potentiellement facturable. `POST /api/config/models` interroge la liste des modèles. Voir les [fournisseurs intégrés](PROVIDERS.md) ; ces routes ne garantissent pas le bon fonctionnement de tous leurs modèles.
- `GET /api/tools` liste le catalogue ; `GET` et `PUT /api/agents/<id>/tools` consultent ou remplacent les outils affectés. `GET` et `PUT /api/agents/<id>/permissions` consultent ou remplacent les décisions pour tous les outils de l'agent : `allow`, `approval_required` ou `deny`. Sans règle, un outil est refusé ; `read_web_page` demande une approbation par défaut et peut être explicitement autorisé par agent.
- `GET /api/approvals?status=pending` liste les demandes ; `POST /api/approvals/<id>/approve` ou `/reject` les traite. Une demande expire après 15 minutes. Après interruption, une continuation n'est reprise que sous conditions ; un appel déjà en cours peut devenir `indeterminate`, sans garantie d'effet exactement une fois. `GET /api/audit?limit=100` lit le journal, avec une limite de 1 à 500.

Les clés ne sont pas enregistrées dans SQLite ni dans le stockage navigateur. Le script serveur utilise le coffre système et refuse l'enregistrement de la clé si celui-ci est indisponible ; elles peuvent aussi provenir de l'environnement. Les données envoyées aux fournisseurs et les URL d'avatars externes ont leurs propres implications de confidentialité : voir [DATABASE.md](DATABASE.md#sécurité-des-données).

## Emma : conception d'équipe

- `GET`/`PUT /api/emma/config` lit ou modifie `name`, `instructions`, `skills`, `avatar` (emoji ou image PNG, JPEG, WebP en data URL) et les choix facultatifs `model`, `economy`, `strong` (`{ "provider": "openai", "model": "gpt-4o" }`) ; `null` retire un choix ou l'avatar. `POST /api/emma/sessions` accepte un `workspaceId` facultatif dont les connaissances partagées nourrissent Emma.
- `GET /api/firecrawl` donne l'état, `PUT` (`{"apiKey":"…"}`) enregistre la clé dans le coffre (ou `FIRECRAWL_API_KEY`), `DELETE` la retire. L'outil `firecrawl_page` est limité à 50 lectures par jour ; Firecrawl est facturable.
- `POST /api/skill-catalog/find`, `/preview` et `/install` cherchent, affichent et importent des compétences depuis une liste fermée de dépôts GitHub ; l'installation exige l'empreinte `sha256` de l'aperçu.
- `POST /api/skill-advice/<sessionId>` propose, pour une équipe créée, jusqu'à trois compétences par agent avec leur contenu, leur empreinte et les incompatibilités détectées. L'appel utilise le modèle d'Emma et le budget partagé ; il n'installe ni n'attribue rien. La liste GitHub peut être partielle et les compétences illisibles sont écartées. Relire le contenu avant toute installation : les instructions importées seront suivies par les agents.
- `POST /api/emma/sessions` avec `need` et éventuellement `budgetTokens` crée une session et appelle le modèle pour une première clarification. `GET /api/emma/sessions` et `GET /api/emma/sessions/<id>` les consultent. Les besoins et réponses sont stockés localement et envoyés au fournisseur avec les mémoires et objectifs du Twin.
- `POST /api/emma/sessions/<id>/answer` avec `answer` répond ; `POST .../plan` propose sans attendre d'autres réponses. `PUT .../plan` modifie `plan` et/ou `budgetTokens` ; une équipe créée permet seulement de modifier le budget.
- `POST .../approve` avec la `revision` affichée crée l'équipe après validation humaine. Les outils proposés sont limités au catalogue en lecture et demandent une approbation. `POST .../undo` avec `{}` annule si les agents sont inchangés, inactifs et non référencés ; un workspace contenant du travail est conservé.

Le budget partagé comptabilise les appels réussis d'Emma et de ses agents ; il bloque les appels ultérieurs au seuil et n'autorise qu'un appel simultané par session. **Ce n'est pas un plafond garanti de tokens ou de facturation** : une réponse peut dépasser le seuil, les appels échoués ou interrompus et les réessais internes peuvent être facturés sans usage connu, et l'estimation en l'absence d'usage peut être inexacte. `maxCost`, lorsqu'il existe, est une estimation calculée à partir des prix enregistrés, pas un maximum garanti. Les sessions, mémoires et plans peuvent contenir des données sensibles. Le suivi du budget exige le fournisseur configurable intégré.

## Recherche web

- `GET /api/search` retourne le moteur (`auto`, `deepseek`, `openai` ou `tavily`), la limite quotidienne et le nombre d'appels utilisés aujourd'hui en UTC, le moteur actif et les moteurs disponibles. Aucune clé n'est renvoyée.
- `PUT /api/search` accepte `engine` et/ou `dailyLimit` (entier sûr positif ou nul). En mode `auto`, le moteur du fournisseur de modèle sélectionné est prioritaire, puis Tavily ; un échec d'un moteur ne provoque pas de bascule automatique. La limite par défaut est 100 et zéro désactive les appels.
- `PUT /api/search/tavily-key` accepte `{"apiKey":"…"}` et `DELETE /api/search/tavily-key` retire la clé. La clé n'est pas stockée dans SQLite ni retournée par l'API ; le démarrage normal utilise le coffre système. `TAVILY_API_KEY` est aussi accepté comme variable d'environnement.

Les agents peuvent utiliser l'outil `web_search` lorsqu'il leur est affecté. Il accepte une requête de 1 à 1 000 caractères et retourne au plus cinq résultats. Les missions appliquent en plus `budget.maxSearches` (10 par défaut) ; le compteur `consumption.searches` est inclus dans l'objet de mission. Elles conservent les sources issues des résultats d'outils dans `sources`. `unverifiedSources` recense les URL présentes dans la synthèse qui ne figurent pas parmi ces sources ; ce contrôle ne garantit pas la véracité du contenu. `read_web_page` demande une approbation par défaut lors de son affectation, mais la décision peut être explicitement modifiée via les permissions par agent. Les préférences et le compteur quotidien sont enregistrés dans SQLite ; seule la clé Tavily est conservée dans le coffre système en mode serveur.

## Fichiers livrables

Lorsque `AGENT_OUTPUT_DIR` est configuré, `GET /api/tools` inclut `create_file` et `replace_file`. Il faut affecter les outils et choisir `allow` dans les permissions de l'agent exécutant **et** du coordinateur pour qu'une tâche de mission puisse les appeler ; les outils d'écriture ne sont jamais autorisés implicitement. `create_file` crée un fichier sans écrasement, tandis que `replace_file` ne fonctionne que pour un fichier régulier déjà existant. Les chemins sont relatifs au répertoire de la mission et les formats admis sont `.xlsx`, `.docx`, `.pdf`, `.csv`, `.json`, `.txt` et `.md`. Pour XLSX, fournir du CSV ; pour DOCX/PDF, un Markdown simple est interprété.

- `GET /api/workspaces/<workspaceId>/missions/<missionId>/files` retourne la liste `{ path, size }` des livrables d'une mission existante.
- `GET /api/workspaces/<workspaceId>/missions/<missionId>/files/download?path=<chemin-relatif>` télécharge un livrable en pièce jointe. `path` est obligatoire ; traversal, formats inconnus, liens symboliques et fichiers de plus de 8 Mo sont refusés. Chaque mission est limitée à 100 fichiers et à 1 Mo de contenu source par écriture.

Le dossier disque est organisé sous `<AGENT_OUTPUT_DIR>/<workspaceId>/<missionId>/`. L'objet mission expose aussi `files`, qui est une liste des livrables confirmés par les outils. Protéger le dossier contre les accès locaux non autorisés ; les routes sont soumises aux mêmes limites d'accès local que le reste de l'API, sans authentification.

## Connaissances des missions

- `POST /api/workspaces/<workspaceId>/knowledge/import` accepte `{"path":"tarifs.txt","teamId":null}` : le chemin désigne un document du dossier `AGENT_FILES_DIR`. Les formats et limites de lecture des documents s'appliquent ; le document est découpé en 50 passages de 3 500 caractères au maximum. Un réimport remplace atomiquement les passages de ce chemin et de cette même portée. La réponse contient `source` et `chunks`.
- `GET /api/workspaces/<workspaceId>/knowledge/search?q=<texte>&teamId=<équipe>` renvoie au plus dix passages pertinents de la portée générale et, si fournie, de l'équipe. Sans équipe, seuls les passages généraux sont retournés.
- `POST /api/workspaces/<workspaceId>/knowledge/<id>/share` accepte `{"teamId":null}` pour rendre un passage général ou l'identifiant d'une équipe du workspace pour le restreindre.
- `POST /api/workspaces/<workspaceId>/knowledge/from-mission` accepte `{"missionId":"…","teamId":null}` et mémorise explicitement le résultat d'une mission terminée ou partielle. L'opération est idempotente par mission et portée. Aucune découverte de mission n'est mémorisée automatiquement.

Chaque tâche reçoit au plus quatre passages pertinents, dans la limite de 6 000 caractères, visibles par son équipe ou par tout le workspace. Le modèle est invité à citer leurs sources, sans garantie qu'il le fasse correctement ; la mission expose les identifiants et sources fournis dans `knowledge`. Les passages sont des données non fiables, et leur contenu peut être envoyé au fournisseur de modèle. **La portée filtre l'injection directe, pas la diffusion des résultats** : les réponses des tâches peuvent être transmises à d'autres agents, au coordinateur et aux utilisateurs de l'API. Les workspaces et équipes ne constituent pas des frontières de sécurité ; ne pas y stocker de données dont ces destinataires ne doivent pas prendre connaissance.

## Workflows

- `GET`/`POST /api/workspaces/<workspaceId>/workflows` liste ou crée les définitions ; `GET`, `PUT` et `DELETE .../workflows/<id>` les consultent, remplacent ou suppriment. `POST .../workflows/<id>/duplicate` crée une copie.
- Une définition comprend `name`, `inputs` (noms uniques) et `steps` (1 à 16 étapes). Chaque étape possède `key`, `agentId`, `description` et éventuellement `dependsOn`, `condition` et `requiresApproval`. Les dépendances doivent précéder l'étape. La description peut insérer une entrée déclarée sous la forme `{{nom}}`.
- `condition` contient `step`, qui doit être une dépendance, et exactement un de `contains` ou `notContains`. La comparaison est insensible à la casse. Une branche dont la condition est fausse et ses descendantes sont ignorées sans compter comme échecs.
- `POST .../workflows/<id>/run` accepte `coordinatorId`, `inputs` et éventuellement `budget`, et retourne une mission. Son plan est figé et `maxReplans` est forcé à zéro. Les permissions d'outils habituelles des missions restent applicables.
- Une étape `requiresApproval: true` met la mission en pause avant son exécution. `POST .../missions/<missionId>/resume` avec `{"approve":true}` autorise l'étape ; `{"approve":false}` annule la mission. La validation est persistée, y compris après redémarrage, mais ne confère pas d'autorisation d'outil. Les corps de toutes les actions POST/PUT sont des objets JSON.

## Planifications

- `GET`/`POST /api/workspaces/<workspaceId>/schedules` liste ou crée les planifications ; `PATCH .../schedules/<id>` avec `{"enabled":false}` ou `true` les désactive ou réactive, et `DELETE` les supprime.
- À la création, fournir `name`, un `trigger` et une `target`. Les déclencheurs sont `{"type":"once","at":"2026-12-31T12:00:00Z"}`, `{"type":"interval","minutes":60}` (5 à 43 200 minutes), `{"type":"daily","time":"09:00"}` (heure locale du serveur) ou `{"type":"alert","watchId":"…"}`. La cible est `{"type":"mission","objective":"…","coordinatorId":"…","budget":{...}}` ou `{"type":"workflow","workflowId":"…","coordinatorId":"…","inputs":{...},"budget":{...}}`. `budget` et `inputs` sont facultatifs selon la cible.
- Le serveur vérifie les échéances toutes les 30 secondes. Une planification ponctuelle est désactivée après lancement ; les occurrences temporelles manquées ne s'empilent pas. Chaque nouvelle alerte persistée est traitée au rythme d'une par passage ; les alertes antérieures à la création sont ignorées. Les alertes arrivées pendant une désactivation restent à traiter. Réactiver un intervalle ou une heure quotidienne repart de l'instant présent.
- La mission mise en file et l'avancement de l'échéance sont enregistrés ensemble avant le démarrage effectif ; ce n'est pas une garantie d'exécution ou d'effet externe exactement une fois. Si le fournisseur n'est pas configuré, la planification reste due et sera réessayée ; les autres erreurs sont exposées dans `lastError` et l'échéance est consommée. Les missions peuvent entraîner des appels facturables et restent soumises aux budgets et permissions habituels. Le serveur doit être actif ; les passages à l'heure d'été suivent le calendrier local JavaScript.

## Bibliothèque

- `GET /api/templates?kind=skill` liste les modèles globaux ; `POST /api/templates` crée un modèle `agent` ou `skill` avec `name` et `instructions`, ou `mission` avec `name`, `objective` et un `budget` facultatif. `DELETE /api/templates/<id>` supprime un modèle.
- `PUT /api/templates/<id>` modifie `name` et/ou `instructions` d'un skill. Les agents auxquels il est attribué utilisent immédiatement les nouvelles instructions ; la modification est refusée si elle dépasse leur limite totale.
- Les suppressions de skills et d'agents via `DELETE /api/agents/<id>` placent leurs données dans la corbeille. `GET /api/trash` liste les éléments, `POST /api/trash/<id>/restore` les restaure et `DELETE /api/trash/<id>` les supprime définitivement. Les éléments expirent après 30 jours et sont purgés lors d'une consultation ou restauration. Les affectations et unités de direction sont rétablies lorsque cela reste possible ; une restauration de skill est refusée si les limites d'un agent seraient dépassées. Si le workspace a disparu, l'agent revient sans son profil et les versions liées à ce workspace ne sont pas restaurées. Les autres modèles ne sont pas mis en corbeille.
- `POST /api/templates/<id>/mission` accepte `workspaceId`, `coordinatorId` et `inputs` pour remplacer les champs `{{nom}}` de l'objectif et crée une mission en brouillon. Les modèles d'agent sont enregistrés mais ne créent pas automatiquement d'agent.
- `GET`/`PUT /api/agents/<id>/skills` consulte ou remplace la liste `skills` d'identifiants de compétences, limitée à quinze sans doublon et à 60 000 caractères au total. Leurs instructions sont ajoutées au persona envoyé au modèle sans modifier les instructions enregistrées. Supprimer une compétence retire ses affectations. Les modèles et compétences sont globaux et leurs instructions peuvent être transmises aux fournisseurs : ne pas y placer de secrets ni de contenu non fiable.

## Exécutions

### Démarrer et contrôler

Créer d'abord un agent et configurer son fournisseur. Exemple avec un identifiant obtenu lors de la création :

```bash
curl -X POST http://127.0.0.1:8787/api/runs \
  -H 'Content-Type: application/json' \
  -d '{"agentId":"IDENTIFIANT","prompt":"Résume ce texte.","maxTurns":4,"budget":{"maxTotalTokens":2000,"maxDurationMs":60000,"maxToolCalls":2,"maxHandoffs":0}}'
```

La réponse 202 contient `{ "runId": "…", "status": "running" }` : elle indique une acceptation, pas un résultat terminé. `prompt` est non vide et limité à 8 000 caractères. `maxTurns` vaut 8 par défaut ; un nombre fini est arrondi à l'entier inférieur puis ramené entre 1 et 12. L'agent absent donne 404 ; un fournisseur non configuré ou l'échec de l'enregistrement initial donne 503.

- `GET /api/runs/<id>` lit l'état et, le cas échéant, `output`, `error` ou `limit`. Les états possibles incluent `running`, `waiting_approval`, `paused`, `completed`, `failed` et `stopped`.
- `POST /api/runs/<id>/pause`, `/resume` et `/stop` contrôlent une exécution en mémoire ; un état incompatible donne 409. `resume` reprend une exécution en pause, contrairement à `recover` qui crée une nouvelle branche depuis un checkpoint.
- `GET /api/runs?limit=50&before=<curseur>` liste les exécutions par ordre de création décroissant. `limit` est un entier de 1 à 100, par défaut 50. Utiliser le `nextCursor` de la réponse comme `before` pour la page suivante ; `null` marque la fin. Un curseur doit avoir la forme d'un UUID.

Au redémarrage, les exécutions actives, en pause ou en attente d'approbation sont marquées échouées. Le dashboard ne recharge pas encore les anciens runs. Une erreur d'enregistrement ultérieure d'un résultat ou événement est journalisée, sans garantie que cette donnée ait été persistée.

### Budgets et consommation observée

`budget` est facultatif. Ses seules clés admises sont `maxTotalTokens` et `maxDurationMs` (entiers sûrs positifs), `maxToolCalls` et `maxHandoffs` (entiers sûrs positifs ou nuls). Les tours sont limités séparément par `maxTurns`. Un budget invalide donne 400.

Un budget de tokens impose un usage fournisseur valide en entrée et en sortie pour chaque réponse modèle réussie ; sinon l'exécution échoue avant les outils ou le tour suivant. La vérification intervient après la réponse : celle-ci peut dépasser la limite et les appels échoués ou annulés peuvent être facturés sans usage retourné. **Ces budgets ne sont ni un plafond de facturation ni une garantie de consommation.** Avec un budget de tokens, le moteur et les adaptateurs OpenAI intégrés désactivent leurs réessais automatiques ; un fournisseur personnalisé doit respecter `disableProviderRetries`, mais le moteur ne peut empêcher ses éventuels réessais internes. Sans budget de tokens, les politiques de réessai habituelles restent en vigueur.

`GET /api/runs/<id>/usage` agrège les usages exploitables des événements `model.completed` persistés. `reportedTokens` contient `input`, `output` et `total`, ou vaut `null` si aucun usage exploitable n'a été observé ; un zéro explicitement rapporté reste zéro. `reportedResponses`, `completedResponsesWithoutUsableUsage`, `observedModelRequests` et `observedRetries` comptent les événements observés. Des événements peuvent manquer et des appels sans usage peuvent être facturés : `completeness` reste `unknown`. Ce récapitulatif ne calcule ni prix ni coûts et ne comprend pas les chiffres du run d'origine d'une reprise.

### Estimation des coûts

- `GET /api/pricing` liste les tarifs ; `POST /api/pricing` crée une version avec `model`, `inputPerMillion`, `outputPerMillion`, `currency` (code à trois lettres, `USD` par défaut) et `effectiveFrom` (date facultative, maintenant par défaut). Les montants sont des nombres positifs ou nuls par million de tokens. Exemple fictif : `{"model":"deepseek-flash","inputPerMillion":1,"outputPerMillion":2,"effectiveFrom":"2026-01-01"}`. Utilisez les vrais tarifs de votre fournisseur.
- `DELETE /api/pricing/<id>` supprime une version. Les estimations historiques sont recalculées avec les tarifs restants ; elles peuvent donc changer après une suppression ou l'ajout d'un tarif rétroactif.
- `GET /api/usage/summary` accepte les filtres facultatifs `workspaceId`, `from` et `to`, et renvoie `total`, `byAgent`, `byModel`, `byMission` et `byTeam`. Les dates sont inclusives. Les tarifs d'un modèle s'appliquent aussi à ses variantes suffixées par une année, mais pas à ses variantes comme `-mini`. Les coûts sont séparés par devise, sans conversion.

Ce sont des **estimations**, pas des montants facturés : les remises et recherches web ne sont pas incluses. `unknownCalls` compte les appels sans consommation exploitable, `unpricedCalls` ceux sans tarif applicable. `complete: false` signifie que les totaux sont incomplets ; `complete: true` signifie seulement qu'aucun appel observé n'est inconnu ou sans tarif, et ne garantit ni l'exhaustivité des événements persistés ni l'absence de frais non observés. Les attributions aux équipes et aux workspaces hors mission utilisent les profils actuels, pas leur historique. Les anciennes missions ne peuvent attribuer que les exécutions dont elles ont conservé l'identifiant.

### Messages, checkpoints et reprise

- `GET /api/runs/<id>/messages` renvoie `{ runId, source: "transcript", complete, messages }`. Les messages initiaux et ceux acceptés par le moteur sont enregistrés progressivement. `complete: true` indique un run réussi dont la transcription finale a été enregistrée ; `false` indique une transcription partielle, notamment après échec, arrêt, interruption ou échec d'écriture. Les anciennes transcriptions sans ce champ sont considérées complètes. Un crash pendant un appel modèle ou outil peut laisser le dernier message ou effet absent. Ce n'est pas une archive exhaustive des requêtes fournisseur : instructions système, métadonnées et tentatives échouées n'y figurent pas. La limite est de 2 000 000 octets JSON ; au-delà, le dernier snapshot valide reste disponible comme incomplet. Sans transcription, la route renvoie 404.
- `GET /api/runs/<id>/checkpoint-messages` expose uniquement les messages du dernier checkpoint, avec `source: "checkpoint"` et toujours `complete: false`, sans variables de contexte. Avant le premier tour d'outils complet, aucun checkpoint n'existe et la route répond 404. La consultation n'inclut ni les échanges ni les effets ultérieurs et ne prouve pas qu'une reprise est possible ou sûre.
- `POST /api/runs/<id>/recover` reprend explicitement un run `failed` ou `stopped` depuis son dernier tour complet et retourne 202 avec un **nouveau** `runId`. La nouvelle transcription commence au checkpoint : les échanges ultérieurs perdus ne sont pas inclus. La reprise exige un checkpoint valide, des tours restants, l'agent et son fournisseur disponibles, ainsi qu'un marqueur et une séquence permettant de vérifier l'absence d'activité dangereuse après le checkpoint. Avant tout nouvel appel modèle ou outil, le checkpoint est marqué non sûr ; les effets externes ne sont ni annulés ni garantis exactement une fois. Les anciens checkpoints sans preuve de sécurité ou nombre de tours restants restent éventuellement consultables mais ne sont pas récupérables. Un refus de reprise donne 409.

Les checkpoints récents contiennent les consommations cumulées de tokens, outils, transferts et durée. Avec un budget, la reprise exige des compteurs et une date vérifiables, ajoute à la durée le temps écoulé depuis le checkpoint et refuse notamment un budget de tokens ou de durée déjà épuisé. Les autres limites continuent à s'appliquer au runtime.

Les messages, résultats d'outils et contextes sont sensibles et enregistrés en clair ; voir [DATABASE.md](DATABASE.md#sécurité-des-données).

### Événements et SSE

`GET /api/events?runId=<id>&limit=100` lit les événements persistés, les plus récents d'abord. La limite est ramenée entre 1 et 500, par défaut 100. `GET /api/events/stream` ouvre un flux SSE global : commentaire de connexion, jusqu'aux 100 derniers événements conservés en mémoire pour la session courante, puis événements en direct de type `runtime` et commentaires de maintien toutes les 20 secondes. Ce flux ne rejoue pas l'historique SQLite et ne gère pas de reprise par `Last-Event-ID` ; une reconnexion peut donc comporter des doublons ou des lacunes. Utiliser `/api/events` pour interroger l'historique persisté, lui-même sans garantie d'exhaustivité en cas d'erreur d'écriture.

## Mémoire clé-valeur

`GET /api/memory?scope=global&key=example` retourne `{ scope, key, value }` ou 404 si l'entrée est absente. `PUT` sur la même URL avec `{"value":null}` crée ou remplace l'entrée : `null` est une valeur réelle. `DELETE` est idempotent et retourne 204, même si l'entrée est absente. `PUT` et `DELETE` exigent `Content-Type: application/json` ; `PUT` n'accepte que le champ `value`. Chaque paramètre `scope` et `key` doit apparaître une seule fois, commencer par un caractère ASCII alphanumérique et comporter au plus 128 caractères ASCII parmi lettres, chiffres, point, tiret, deux-points et soulignement. La valeur JSON sérialisée est limitée à 12 000 octets, en plus de la limite du corps de requête.

`GET /api/memory/list` liste jusqu'à 500 couples `scope`, `key` de SQLite, sans leurs valeurs. Cette mémoire clé-valeur est distincte de la mémoire collective des workspaces. Les portées sont des espaces de noms, **pas des permissions** : toute personne ayant accès à l'API peut lire ou modifier une entrée dont elle connaît la clé. Pas de quota global, expiration, contrôle d'accès ni chiffrement ; ne pas y stocker de secrets. Elle n'est pas automatiquement injectée dans les prompts et nécessite une intégration explicite. Si un runtime personnalisé est injecté, `/api/memory` utilise son `AgentMemoryStore` ; lui injecter le même stockage SQLite pour obtenir la persistance. La liste `/api/memory/list`, elle, lit directement SQLite.

## Aperçu des autres services

Cet aperçu indique des routes vérifiées, sans détailler leurs contrats complets. Les actions `POST`, `PUT` et `PATCH` de ces services exigent généralement un objet JSON, même vide. Consulter les gestionnaires liés pour les champs, validations et états exacts.

- **Organisation** — `GET`/`POST /api/workspaces`, `GET`/`PATCH`/`DELETE /api/workspaces/<workspaceId>`, `GET .../chart`, `POST .../units`, `GET`/`PATCH`/`DELETE .../units/<id>` et `GET`/`PUT`/`DELETE .../agents/<agentId>`. Voir [organisation](../apps/server/src/organization/organization.ts).
- **Missions** — `GET`/`POST /api/workspaces/<workspaceId>/missions`, `GET .../missions/<id>` et `POST .../missions/<id>/{start|pause|resume|cancel}`. Voir [missions](../apps/server/src/missions/missions.ts).
- **Conversations** — `GET`/`POST /api/conversations`, `GET`/`POST /api/conversations/<id>/messages`, `GET /api/conversations/<id>/stream`, `DELETE /api/conversations/<id>` et `POST /api/proposals/<id>/{approve|reject}`. Ce flux est distinct du flux global des événements. Voir [chat](../apps/server/src/chat/chat.ts).
- **Collectif** — `GET`/`POST /api/workspaces/<workspaceId>/memory`, `DELETE .../memory/<id>`, `GET`/`POST .../discussions`, `GET .../discussions/<id>` et `POST .../discussions/<id>/{cancel|remember}`. Voir [collectif](../apps/server/src/collective/collective.ts).
- **Simulation et évolution** — scénarios et évaluations sous `/api/workspaces/<workspaceId>/scenarios` et `/evaluations` ; versions sous `/api/workspaces/<workspaceId>/agents/<agentId>/versions`, avec actions `propose`, `test`, `activate` et `rollback` selon la route. Voir [simulation](../apps/server/src/simulation/simulation.ts) et [évolution](../apps/server/src/evolution/evolution.ts).
- **Surveillance** — `GET`/`POST /api/monitoring/pause`, paramètres, surveillances et alertes sous `/api/workspaces/<workspaceId>/{monitoring|watches|alerts}`. Voir [surveillance](../apps/server/src/monitoring/monitoring.ts).
- **Jumeau** — `/api/twin/access`, `/memories`, `/goals`, `/history`, `/ask`, `/proposals` et `GET`/`PUT /api/twin/agent`. Les méthodes et chemins d'éléments diffèrent selon la ressource ; voir [jumeau](../apps/server/src/twin/twin.ts) et [extensions](../apps/server/src/extensions/extensions.ts).

Un workspace structure les données mais ne constitue pas une frontière de sécurité ; les anciennes routes d'agents, d'exécutions et de mémoire ne sont pas isolées par workspace.