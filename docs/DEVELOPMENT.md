# Développement et validation

## Installation et démarrage

Depuis la racine, avec Node.js 22.13.0 ou supérieur et npm :

```bash
npm ci
npm run dev --workspace @agentflow/server
```

Dans un autre terminal, depuis la racine :

```bash
npm run dev --workspace @agentflow/dashboard
```

Ouvrir l'adresse locale indiquée par Vite, normalement `http://127.0.0.1:5173`. Le serveur écoute par défaut sur `127.0.0.1:8787` ; le proxy Vite cible ce port. `PORT` change le port serveur mais ne reconfigure pas automatiquement ce proxy. Le serveur démarre sans clé ; le panneau fournisseur permet de la configurer. Variables utiles : `DB_PATH` pour la base, `MODEL_PROVIDER`, `MODEL_NAME`, `LLM_API_KEY` (ou `OPENAI_API_KEY` pour OpenAI), `AGENT_FILES_DIR` pour activer les outils de lecture, `AGENT_OUTPUT_DIR` pour activer la production de livrables, `MISSION_CONCURRENCY` pour la concurrence des missions. Voir les guides [installation](INSTALLATION.md), [configuration](CONFIGURATION.md), [fournisseurs](PROVIDERS.md) et [base de données](DATABASE.md) pour les détails et précautions.

## Commandes de contrôle

Depuis la racine :

```bash
npm run lint
npm run typecheck
npm test
npm run test:coverage
npm run build
npm run smoke
```

`npm run check` enchaîne lint, typage, tests et build, mais **pas** couverture, smoke, Playwright ou audits. Les scripts racine de typage et de tests construisent d'abord le paquet agents ; le build construit les trois workspaces dans l'ordre agents, serveur, dashboard. Les tests ordinaires utilisent Vitest et des fournisseurs simulés, sans valider une boucle réelle.

Le smoke exécute le serveur **compilé** : lancer `npm run build` avant `npm run smoke`. Il démarre le serveur sur un port libre avec une base temporaire et un environnement filtré sans clés, crée un workspace, redémarre le serveur et vérifie sa persistance. Il ne lance ni navigateur ni fournisseur réel et ne remplace pas Playwright.

Pour le parcours navigateur isolé, installer Chromium puis lancer le script du workspace dashboard :

```bash
npx playwright install chromium
npm run test:e2e --workspace @agentflow/dashboard
```

Playwright utilise Chromium, un serveur et une base temporaires, un proxy et un fournisseur fictif. Il vérifie la création d'un agent, le lancement d'un run, les événements, le résultat et les écritures SQLite. Sous Linux, la CI installe aussi les dépendances système avec `npx playwright install --with-deps chromium`. Les tests d'intégration HTTP couvrent d'autres services sans être des tests navigateur.

Les tests réels de fournisseurs sont facultatifs, potentiellement facturables et séparés des tests ordinaires. Suivre la procédure et les précautions du [guide fournisseurs](PROVIDERS.md#essai-réel-volontaire), sans transmettre de clé dans une conversation ni à une PR non fiable.

## CI et sécurité

Le workflow [CI](../.github/workflows/ci.yml) s'exécute sur PR, push sur `main` et lancement manuel. Il lance lint, typage, tests, build et smoke sur Linux Node 22.13.0, 22 et 24, et Windows Node 22 ; des jobs séparés exécutent couverture, Playwright et contrôles de sécurité. Ces derniers comprennent notamment audit npm au niveau `moderate`, signatures, revue des dépendances des PR au niveau `high`, recherche de secrets et validation des workflows. Le verdict global dépend de ces jobs ; pour bloquer la fusion, il faut le rendre obligatoire dans les règles de branche.

[CodeQL](../.github/workflows/codeql.yml) est séparé et son verdict doit être rendu obligatoire séparément. L'[audit hebdomadaire](../.github/workflows/audit.yml) examine les vulnérabilités des dépendances ; le workflow [fournisseurs réels](../.github/workflows/real-providers.yml) est manuel, limité à `main` et à l'environnement `real-providers`. Aucun résultat de scan ne garantit l'absence de vulnérabilités. Voir [qualité et CI](quality-ci.md) pour la stratégie de test, la réparation SQLite et ses précautions ; les informations de matrice dans ce document peuvent être moins récentes que le workflow lui-même.

Avant toute migration, réparation ou copie, arrêter les processus utilisant la base et effectuer une sauvegarde cohérente. La commande de réparation crée une sauvegarde mais ne restaure pas les données perdues : suivre les conditions détaillées dans [qualité et CI](quality-ci.md). Pour signaler une vulnérabilité, suivre [SECURITY.md](../SECURITY.md). La [roadmap backend](backend-roadmap.md) est historique ; vérifier le code avant de conclure qu'une étape est absente ou terminée.