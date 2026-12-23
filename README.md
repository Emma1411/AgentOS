# Agent IA

Espace de travail pour faire évoluer progressivement une bibliothèque TypeScript d’orchestration d’agents et construire un tableau de bord React de supervision.

> Le code source du moteur sera repris et évalué par étapes. Le projet amont est [Plurality AI Agents](https://github.com/pluralityai/agents), initialement publié par Plurality AI sous licence Apache-2.0. Les notices de copyright, la licence et l’attribution de l’origine seront conservées pour les fichiers concernés. Les changements apportés ici seront clairement documentés.

## Structure

- `apps/dashboard` — interface React + TypeScript + Vite, actuellement un squelette visuel sans connexion au moteur.
- `apps/server` — API de supervision expérimentale, limitée à l’interface locale, non connectée au dashboard.
- `packages/agents` — runtime backend modulaire, fournisseur OpenAI, exécution des outils et événements en mémoire ; voir sa documentation pour les limites actuelles.

Le serveur utilise la même boucle de runtime que le paquet d’agents, au travers d’une façade de supervision et d’un adaptateur de fournisseur.

## Prérequis et démarrage

- Node.js 22.12 ou supérieur
- npm fourni avec Node.js

Depuis la racine du dépôt :

```bash
npm install
npm run dev --workspace @agent-ia/dashboard
```

Les contrôles locaux sont `npm run lint`, `npm run typecheck`, `npm test` et `npm run build`.

Le serveur expérimental se lance avec `npm run dev --workspace @agent-ia/server` après configuration de la variable d’environnement `OPENAI_API_KEY`. Il écoute uniquement sur `127.0.0.1` (port 8787 par défaut). Il ne fournit ni authentification ni persistance : ne pas l’exposer à un réseau ou à des utilisateurs non fiables. Les origines navigateur différentes de l’adresse du serveur sont refusées ; le dashboard n’est pas encore connecté.

## Contrôle des changements

Les pull requests devront passer les vérifications CI (lint, typage, tests, build et audit des dépendances) avant fusion. Les mêmes scripts couvrent les workspaces du front et du paquet. Aucune publication ou étape de déploiement n’est configurée.

## Licence et attribution

Le code repris depuis Plurality AI reste soumis aux conditions de la licence Apache-2.0, notamment la conservation du texte de licence, des notices applicables et des indications de modification. Le fichier [`LICENSE`](LICENSE) et le [`NOTICE`](NOTICE) conservent cette attribution.
