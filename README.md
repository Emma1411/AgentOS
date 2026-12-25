# Agent IA

Espace de travail pour faire évoluer progressivement une bibliothèque TypeScript d’orchestration d’agents et construire un tableau de bord React de supervision.

> Le code source du moteur sera repris et évalué par étapes. Le projet amont est [Plurality AI Agents](https://github.com/pluralityai/agents), initialement publié par Plurality AI sous licence Apache-2.0. Les notices de copyright, la licence et l’attribution de l’origine seront conservées pour les fichiers concernés. Les changements apportés ici seront clairement documentés.

## Structure

- `apps/dashboard` — interface React + TypeScript + Vite connectée à l’API de supervision locale.
- `apps/server` — API de supervision expérimentale, limitée à l’interface locale.
- `packages/agents` — runtime backend modulaire, fournisseur OpenAI, exécution des outils et événements en mémoire ; voir sa documentation pour les limites actuelles.

Le serveur utilise la même boucle de runtime que le paquet d’agents, au travers d’une façade de supervision et d’un adaptateur de fournisseur.

## Prérequis et démarrage

- Node.js 22.13 ou supérieur (`node:sqlite` est encore expérimental sur certaines versions de Node.js)
- npm fourni avec Node.js

Depuis la racine du dépôt, installer les dépendances :

```bash
npm install
```

Le serveur peut démarrer sans clé. Démarrez-le, puis configurez le fournisseur dans le panneau « Fournisseur IA » du dashboard. L’application est locale et mono-utilisateur, sans inscription ni connexion : chaque personne utilise ses propres clés. Le serveur démarré par le script utilise le coffre de clés du système ; si celui-ci est indisponible, la configuration échoue sans enregistrer la clé dans SQLite. Pour configurer une clé au démarrage, définissez `LLM_API_KEY` et, si nécessaire, `MODEL_PROVIDER`. `OPENAI_API_KEY` reste accepté pour OpenAI uniquement.

```bash
npm run dev --workspace @agent-ia/server
```

Dans un second terminal, démarrer l’interface :

```bash
npm run dev --workspace @agent-ia/dashboard
```

Ouvrir l’adresse `http://127.0.0.1:5173` indiquée par Vite (le port peut changer s’il est occupé). L’interface crée des agents avec un fournisseur et un modèle propres, lance et contrôle des exécutions, et affiche le résultat final ainsi que les événements. OpenAI et DeepSeek sont proposés mais leur boucle réelle d’appels d’outils n’a pas encore été vérifiée. Les clés ne sont enregistrées ni dans le stockage navigateur ni dans SQLite ; elles sont transmises au serveur local, conservées en mémoire pendant la session et, via le script de démarrage, dans le coffre système.

Le serveur écoute uniquement sur `127.0.0.1:8787`. En développement, Vite transmet les requêtes `/api` à ce port via un proxy local ; conserver le port par défaut du serveur. Le build statique et `vite preview` ne fournissent pas ce proxy et nécessitent une configuration séparée. Le serveur ne fournit aucune authentification : ne pas l’exposer à un réseau ou à des utilisateurs non fiables.

Les agents, le choix du fournisseur par défaut, les exécutions, événements et checkpoints sont conservés dans le fichier SQLite `agent-ia.db` du répertoire de lancement ; `DB_PATH` permet de choisir un autre chemin. **Ces données, y compris les prompts et contextes des checkpoints, sont enregistrées en clair** : protégez et sauvegardez ce fichier en conséquence. Seul un serveur à la fois doit utiliser la base. Les exécutions actives au redémarrage sont marquées échouées. L'historique est accessible par `GET /api/runs?limit=50&before=<curseur>` : `nextCursor` permet de demander la page suivante. Une reprise explicite par l’API repart du dernier tour complet avec les tours restants et constitue une nouvelle branche. Elle n'est permise que si le checkpoint prouve qu'aucune activité modèle ou outil potentiellement facturable ou à effet externe n'a eu lieu depuis ; cette règle s'applique avec ou sans budget, car aucun effet externe n'est automatiquement annulé ni garanti exactement une fois. Les checkpoints anciens sans marqueur de sécurité ou nombre de tours restants restent consultables mais non récupérables. Les nouveaux checkpoints enregistrent les consommations cumulées de tokens, d'outils, de transferts et de durée ; une reprise avec budget ajoute aussi le temps écoulé depuis le checkpoint et refuse les compteurs non vérifiables ou les budgets épuisés. Le dashboard ne recharge pas encore les anciens runs et le flux SSE ne rejoue que les 100 derniers événements conservés en mémoire pendant la session courante.

Les budgets disponibles limitent les tours, tokens, durée, appels d’outil et transferts ; ils ne constituent pas une limite de facturation. La gestion des équipes et le suivi des coûts ne sont pas encore implémentés.

Lorsqu'un budget de tokens est demandé, chaque réponse modèle réussie doit fournir un usage valide d'entrée et de sortie : sinon l'exécution échoue avant de lancer les outils ou un autre tour. L'appel déjà envoyé peut néanmoins être facturé. La vérification intervient après la réponse : celle-ci peut dépasser la limite avant que le moteur ne puisse l'arrêter ; des tentatives échouées ou annulées peuvent aussi être facturées sans usage retourné. Une limite de tokens n'est donc pas un plafond garanti de consommation ni de facturation.

Avec un budget de tokens, le moteur ne réessaie pas automatiquement une requête modèle échouée, et les adaptateurs OpenAI intégrés demandent au SDK de ne pas réessayer non plus. Les fournisseurs personnalisés doivent respecter `disableProviderRetries` ; le moteur ne peut pas empêcher des réessais internes qu'ils effectueraient malgré cette consigne. Sans budget de tokens, les politiques de réessai existantes restent inchangées.

`GET /api/runs/<id>/usage` récapitule les tokens figurant dans les événements `model.completed` enregistrés en SQLite. `reportedTokens` vaut `null` lorsqu'aucune réponse avec usage exploitable n'a été observée ; un zéro fourni explicitement reste zéro. La réponse indique aussi le nombre de réponses exploitables ou sans usage exploitable, de tours ayant demandé un modèle et de tentatives de réessai observées. Ces compteurs ne prouvent pas que tous les événements ont été persistés ; des appels échoués ou annulés peuvent également être facturés sans usage retourné. Le champ `completeness` reste donc `unknown` : ce récapitulatif n'est ni une facture ni une limite de coût. Chaque reprise étant un nouveau run, les chiffres ne comprennent pas ceux de la branche d'origine. Les prix et coûts ne sont pas calculés.

`GET /api/runs/<id>/messages` renvoie les messages initiaux et ceux déjà acceptés par le moteur. `complete: true` indique une exécution réussie dont la transcription finale a été enregistrée ; `complete: false` indique un échec, un arrêt, une interruption au redémarrage ou un échec de l'écriture finale. Les messages sont persistés progressivement, donc un crash pendant une requête modèle ou un outil ne peut garantir que le dernier message/effet en cours est représenté ; l'API ne prétend jamais que cet historique est complet. Lors d'une reprise, la transcription de la nouvelle branche commence par le checkpoint utilisé et n'inclut pas les échanges perdus après ce checkpoint. Ce n'est pas une archive complète des requêtes fournisseur : les instructions système, les métadonnées des requêtes et les tentatives ayant échoué ne sont pas conservées ici. Les anciennes transcriptions sans champ `complete` sont considérées complètes, car elles n'étaient écrites qu'à la réussite. L'enregistrement est limité à 2 000 000 octets JSON ; au-delà, le dernier snapshot valide reste disponible comme incomplet. **Les messages et résultats d'outils sont stockés en clair et peuvent contenir des données sensibles.**

`GET /api/runs/<id>/checkpoint-messages` permet de consulter les messages du dernier checkpoint disponible, notamment après un échec ou un arrêt. La réponse indique toujours `source: "checkpoint"` et `complete: false` : elle ne contient pas les échanges ni les effets des outils survenus après ce checkpoint. Aucun checkpoint n'existe avant le premier tour d'outils complet ; la route renvoie alors 404. Les checkpoints anciens peuvent être consultables sans pouvoir être repris, et la consultation ne garantit ni la possibilité ni la sécurité d'une reprise. Les variables de contexte ne sont pas renvoyées par cette route ; les messages eux-mêmes restent sensibles et stockés en clair.

Le schéma SQLite est versionné avec `PRAGMA user_version`. Au premier démarrage, les anciennes bases AgentIA non versionnées reconnues sont adoptées et complétées dans une transaction ; une erreur annule la migration. Les bases non reconnues, incompatibles ou de version plus récente sont refusées. Avant une mise à jour, arrêter le serveur et sauvegarder la base ainsi que ses éventuels fichiers SQLite associés ; aucun retour arrière automatique vers une ancienne version de l'application n'est prévu.

### Connecter ou inspecter la base SQLite

Le serveur utilise **SQLite uniquement** : il n'accepte pas directement PostgreSQL, MySQL ou une base distante. Le chemin par défaut est `agent-ia.db` dans le répertoire courant depuis lequel le serveur est démarré. `DB_PATH` permet de sélectionner un autre fichier avant le démarrage. Par exemple, sous PowerShell :

```powershell
$env:DB_PATH = 'C:\data\agent-ia.db'
npm run dev --workspace @agent-ia/server
```

Pour un outil externe, ouvrir ce même fichier avec un client SQLite (par exemple SQLiteStudio ou DB Browser for SQLite). Pour une inspection ponctuelle en ligne de commande, utiliser une connexion en lecture seule :

```bash
sqlite3 -readonly agent-ia.db ".schema workspaces"
sqlite3 -readonly agent-ia.db "SELECT id, name FROM workspaces ORDER BY name;"
```

Le schéma v4 d'organisation contient les tables suivantes. Cette définition montre les colonnes et clés principales ; au démarrage, AgentIA ajoute aussi des triggers SQLite qui contrôlent les types de parents, bloquent les cycles et vérifient que l'équipe et son responsable correspondent au profil d'agent.

```sql
CREATE TABLE workspaces (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL
);

CREATE TABLE org_units (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id),
	kind TEXT NOT NULL CHECK (kind IN ('organization', 'department', 'team')),
	parent_id TEXT,
	name TEXT NOT NULL,
	lead_agent_id TEXT,
	UNIQUE (id, workspace_id),
	FOREIGN KEY (parent_id, workspace_id)
		REFERENCES org_units(id, workspace_id)
);

CREATE TABLE agent_profiles (
	agent_id TEXT PRIMARY KEY REFERENCES agents(id),
	workspace_id TEXT NOT NULL REFERENCES workspaces(id),
	team_id TEXT,
	role TEXT NOT NULL,
	specialty TEXT NOT NULL,
	personality TEXT NOT NULL,
	FOREIGN KEY (team_id, workspace_id)
		REFERENCES org_units(id, workspace_id)
);
```

Dans `org_units`, `organization` est une racine, `department` a une organisation parente et `team` un département parent. `agent_profiles.team_id` est facultatif : un profil peut ne pas être affecté ou être rattaché à une équipe. Le responsable d'une équipe doit être un agent de cette équipe. Les unités, profils et organigrammes sont lus/écrits via les routes `/api/workspaces` décrites dans `docs/backend-roadmap.md` ; lors de requêtes SQL directes, toujours filtrer les unités et profils par `workspace_id`.

Les migrations sont appliquées automatiquement par le serveur et suivies par `PRAGMA user_version` (v4 actuellement). **Ne pas créer, supprimer ni modifier manuellement les tables/triggers** : cela peut désynchroniser la version du schéma et rendre les migrations suivantes impossibles. Arrêter le serveur avant d'inspecter ou de copier le fichier ; un seul processus serveur doit l'utiliser. Toute connexion externe devrait rester en lecture seule : le workspace organise les données mais ne constitue pas une frontière de sécurité, et les anciennes routes agents/exécutions/mémoire ne sont pas encore isolées par workspace. La base et ses sauvegardes ne sont pas chiffrées.

La mémoire backend est persistée dans la même base SQLite. L'API locale `GET /api/memory?scope=global&key=example` lit une entrée, `PUT` avec le corps JSON `{"value": ...}` la crée ou la remplace, et `DELETE` la supprime de façon idempotente. Les écritures et suppressions exigent `Content-Type: application/json`. Les identifiants de portée et de clé sont limités à 128 caractères ASCII alphanumériques, points, tirets, deux-points et soulignements ; ils doivent commencer par un caractère alphanumérique. Une valeur JSON est limitée à 12 000 octets sérialisés ; le corps de la requête reste limité à 16 384 octets. Une entrée absente renvoie 404, une valeur JSON `null` est conservée comme telle.

**Les portées sont des espaces de noms, pas des permissions** : toute personne ou tout processus pouvant accéder à l'API locale peut lire et modifier toutes les entrées dont il connaît la portée et la clé. La mémoire est enregistrée en clair ; ne pas y stocker de clés API ni de secrets. Elle n'est pas injectée automatiquement dans les prompts et aucun agent n'y accède sans intégration explicite. Aucun quota global, expiration, contrôle d'accès ou chiffrement n'est encore fourni. Si un runtime personnalisé est injecté au serveur, son propre adaptateur `AgentMemoryStore` est utilisé par l'API ; il faut lui injecter le même stockage SQLite pour obtenir la persistance.

Si l’enregistrement initial d’une exécution échoue, son lancement est refusé. Une erreur d’écriture ultérieure d’un résultat ou d’un événement est signalée dans les logs du serveur ; la persistance de cette donnée n’est alors pas garantie.

Les contrôles locaux sont `npm run lint`, `npm run typecheck`, `npm test` et `npm run build`.

### Essai réel d'un fournisseur

Un essai optionnel vérifie la boucle complète : requête modèle, exécution locale d'un outil, puis réponse finale reprenant son résultat. Il utilise le fournisseur configurable du serveur et des données fictives, sans créer de serveur ni de base SQLite. Il est ignoré par défaut. **Il envoie des requêtes réelles potentiellement facturées** ; le budget de tokens ne garantit pas de plafond de facturation. Une réussite ne valide que le fournisseur et le modèle effectivement testés, à la date de l'essai. Les tests ordinaires incluent une boucle passant par le SDK avec transport HTTP simulé : elle ne remplace pas l'essai réel.

Dans le même terminal PowerShell, sélectionner `openai` ou `deepseek` et saisir sa clé de manière masquée, sans la coller dans le chat. La clé reste dans l'environnement de ce processus et n'est pas lue depuis le coffre système :

```powershell
$env:AGENT_IA_REAL_PROVIDER = 'openai' # ou 'deepseek'
$keyName = if ($env:AGENT_IA_REAL_PROVIDER -eq 'openai') { 'OPENAI_API_KEY' } else { 'DEEPSEEK_API_KEY' }
[Environment]::SetEnvironmentVariable($keyName, [System.Net.NetworkCredential]::new('', (Read-Host 'Clé API' -AsSecureString)).Password, 'Process')
npm run build --workspace @agent-ia/agents
npm run test --workspace @agent-ia/server -- src/providers/real-providers.test.ts
```

Les modèles par défaut sont ceux configurés par le serveur ; `AGENT_IA_REAL_MODEL` permet de choisir un autre modèle. L'essai OpenAI refuse une variable `OPENAI_BASE_URL` définie pour éviter d'envoyer la clé à une destination inattendue. Répéter séparément pour chaque fournisseur ; un échec ou une absence de clé ne constitue pas une validation. Après l'essai, supprimer les variables de ce terminal ou fermer celui-ci :

```powershell
[Environment]::SetEnvironmentVariable($keyName, $null, 'Process')
Remove-Item Env:AGENT_IA_REAL_PROVIDER, Env:AGENT_IA_REAL_MODEL -ErrorAction SilentlyContinue
```

## Contrôle des changements

Les pull requests devront passer les vérifications CI (lint, typage, tests, build et audit des dépendances) avant fusion. Les mêmes scripts couvrent les workspaces du front et du paquet. Aucune publication ou étape de déploiement n’est configurée.

## Licence et attribution

Le code repris depuis Plurality AI reste soumis aux conditions de la licence Apache-2.0, notamment la conservation du texte de licence, des notices applicables et des indications de modification. Le fichier [`LICENSE`](LICENSE) et le [`NOTICE`](NOTICE) conservent cette attribution.
