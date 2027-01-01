# AgentFlow

AgentFlow est une application locale expérimentale pour créer et superviser des agents IA. Elle associe un moteur d'orchestration TypeScript, une API locale et un tableau de bord React.

## Fonctionnalités

- Création d'agents et exécution de tâches avec contrôle des runs et suivi des événements.
- Configuration de fournisseurs compatibles OpenAI et de budgets d'exécution.
- Persistance locale SQLite des agents, exécutions et autres données métier.
- Services backend accessibles par API : organisation, missions, mémoire, simulations et surveillance.

Le dashboard ne couvre pas tous les services backend. Voir les [fonctionnalités et limites](docs/FEATURES.md).

## Technologies

TypeScript, Node.js, React, Vite et SQLite. Le dépôt utilise les workspaces npm.

## Installation rapide

Pour l'application de bureau AgentFlow, choisissez l'installateur adapté à Windows, macOS ou Linux et suivez le [guide d'installation](docs/INSTALLATION.md#application-de-bureau).

Pour utiliser le code source :

Prérequis : Node.js 22.13.0 ou supérieur et npm. Depuis la racine du dépôt :

```bash
npm ci
```

Voir le [guide d'installation](docs/INSTALLATION.md).

## Compatibilité des noms

Les workspaces npm utilisent désormais le préfixe `@agentflow`. Le dépôt GitHub n'a pas été renommé. Pour conserver l'accès aux données existantes, le fichier SQLite par défaut reste `agent-ia.db` et le service du coffre système reste `AgentIA` ; voir les guides [base de données](docs/DATABASE.md) et [fournisseurs](docs/PROVIDERS.md).

## Démarrage rapide

Mode développement, dans deux terminaux depuis la racine :

```bash
npm run dev --workspace @agentflow/server
```

```bash
npm run dev --workspace @agentflow/dashboard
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

Les contributions originales à AgentFlow sont proposées, au choix de l'utilisateur, sous l'une des licences suivantes :

- [MIT License](LICENSE-MIT)
- [Apache License 2.0](LICENSE)

Le projet comprend également du code tiers dérivé de Plurality AI, soumis à la licence Apache 2.0 et à ses obligations propres. Ses mentions et fichiers concernés sont précisés dans [NOTICE](NOTICE). La distribution complète doit respecter ces obligations, y compris si la licence MIT est choisie pour les contributions originales.