# Agent IA

Agent IA est une application locale expérimentale pour créer et superviser des agents IA. Elle associe un moteur d'orchestration TypeScript, une API locale et un tableau de bord React.

## Fonctionnalités

- Création d'agents et exécution de tâches avec contrôle des runs et suivi des événements.
- Configuration de fournisseurs compatibles OpenAI et de budgets d'exécution.
- Persistance locale SQLite des agents, exécutions et autres données métier.
- Services backend accessibles par API : organisation, missions, mémoire, simulations et surveillance.

Le dashboard ne couvre pas tous les services backend. Voir les [fonctionnalités et limites](docs/FEATURES.md).

## Technologies

TypeScript, Node.js, React, Vite et SQLite. Le dépôt utilise les workspaces npm.

## Installation rapide

Pour l'application de bureau, choisissez l'installateur adapté à Windows, macOS ou Linux et suivez le [guide d'installation](docs/INSTALLATION.md#application-de-bureau) pour retrouver AgentIA après son installation.

Pour utiliser le code source :

Prérequis : Node.js 22.13.0 ou supérieur et npm. Depuis la racine du dépôt :

```bash
npm ci
```

Voir le [guide d'installation](docs/INSTALLATION.md).

## Démarrage rapide

Mode développement, dans deux terminaux depuis la racine :

```bash
npm run dev --workspace @agent-ia/server
```

```bash
npm run dev --workspace @agent-ia/dashboard
```

Ouvrir l'adresse indiquée par Vite, normalement <http://127.0.0.1:5173>. Le serveur démarre sans clé ; un fournisseur peut ensuite être configuré dans l'interface. Les appels réels peuvent être facturés.

Mode compilé sur une origine unique :

```bash
npm start
```

Puis ouvrir <http://127.0.0.1:8787>. Pour la version bureau, voir le [guide d'installation](docs/INSTALLATION.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md) et [fonctionnalités](docs/FEATURES.md)
- [Installation](docs/INSTALLATION.md) et [configuration](docs/CONFIGURATION.md)
- [API locale](docs/API.md) et [base de données](docs/DATABASE.md)
- [Fournisseurs et clés](docs/PROVIDERS.md)
- [Développement et validation](docs/DEVELOPMENT.md)
- [Qualité et intégration continue](docs/quality-ci.md) · [Roadmap historique](docs/backend-roadmap.md) · [Paquet agents](packages/agents/README.md)

## Sécurité

L'API est limitée à l'interface locale et n'a pas d'authentification : ne l'exposez pas à un réseau ou à des utilisateurs non fiables. Les données SQLite et leurs sauvegardes peuvent contenir des informations sensibles en clair. Voir la [procédure de signalement](SECURITY.md) et les [précautions de stockage](docs/DATABASE.md#sécurité-des-données).

## Contribution

Les contributions sont bienvenues. Consultez le [guide de contribution](CONTRIBUTING.md) avant de proposer un changement.

## Licence

Le projet est distribué sous [licence Apache 2.0](LICENSE). Les attributions et notices du code tiers figurent dans [NOTICE](NOTICE).
