# Agent IA

Espace de travail pour faire évoluer progressivement une bibliothèque TypeScript d’orchestration d’agents et construire un tableau de bord React de supervision.

> Le code source du moteur sera repris et évalué par étapes. Le projet amont est [Plurality AI Agents](https://github.com/pluralityai/agents), initialement publié par Plurality AI sous licence Apache-2.0. Les notices de copyright, la licence et l’attribution de l’origine seront conservées pour les fichiers concernés. Les changements apportés ici seront clairement documentés.

## Structure

- `apps/dashboard` — interface React + TypeScript + Vite connectée à l’API de supervision locale.
- `apps/server` — API de supervision expérimentale, limitée à l’interface locale.
- `packages/agents` — runtime backend modulaire, fournisseur OpenAI, exécution des outils et événements en mémoire ; voir sa documentation pour les limites actuelles.

Le serveur utilise la même boucle de runtime que le paquet d’agents, au travers d’une façade de supervision et d’un adaptateur de fournisseur.

## Prérequis et démarrage

- Node.js 22.12 ou supérieur
- npm fourni avec Node.js

Depuis la racine du dépôt, installer les dépendances :

```bash
npm install
```

Le serveur peut démarrer sans clé. Démarrez-le, puis configurez OpenAI ou DeepSeek dans le panneau « Fournisseur IA » du dashboard ; la clé ne reste qu’en mémoire jusqu’au redémarrage. Pour la configurer au démarrage au lieu du dashboard, définissez `OPENAI_API_KEY` (OpenAI) ou `OPENAI_API_KEY` avec `MODEL_PROVIDER=deepseek` (DeepSeek) avant de lancer le serveur :

```bash
npm run dev --workspace @agent-ia/server
```

Dans un second terminal, démarrer l’interface :

```bash
npm run dev --workspace @agent-ia/dashboard
```

Ouvrir l’adresse `http://127.0.0.1:5173` indiquée par Vite (le port peut changer s’il est occupé). L’interface crée des agents, lance et contrôle des exécutions, propose OpenAI et DeepSeek avec sélection du modèle, et affiche le résultat final ainsi que les événements. La clé n’est jamais enregistrée dans le stockage navigateur ; elle est transmise au serveur local et conservée en mémoire jusqu’à l’arrêt du serveur.

Le serveur écoute uniquement sur `127.0.0.1:8787`. En développement, Vite transmet les requêtes `/api` à ce port via un proxy local ; conserver le port par défaut du serveur. Le build statique et `vite preview` ne fournissent pas ce proxy et nécessitent une configuration séparée. Le serveur ne fournit ni authentification ni persistance : ne pas l’exposer à un réseau ou à des utilisateurs non fiables. Les états affichés proviennent des événements reçus, et peuvent être incomplets ou périmés en cas de déconnexion ; le serveur ne rejoue que les 100 derniers événements lors d’une connexion au flux.

Les contrôles locaux sont `npm run lint`, `npm run typecheck`, `npm test` et `npm run build`.

## Contrôle des changements

Les pull requests devront passer les vérifications CI (lint, typage, tests, build et audit des dépendances) avant fusion. Les mêmes scripts couvrent les workspaces du front et du paquet. Aucune publication ou étape de déploiement n’est configurée.

## Licence et attribution

Le code repris depuis Plurality AI reste soumis aux conditions de la licence Apache-2.0, notamment la conservation du texte de licence, des notices applicables et des indications de modification. Le fichier [`LICENSE`](LICENSE) et le [`NOTICE`](NOTICE) conservent cette attribution.
