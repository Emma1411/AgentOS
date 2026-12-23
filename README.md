# Agent IA

Espace de travail pour faire évoluer progressivement une bibliothèque TypeScript d’orchestration d’agents et construire un tableau de bord React de supervision.

> Le code source du moteur sera repris et évalué par étapes. Le projet amont est [Plurality AI Agents](https://github.com/pluralityai/agents), initialement publié par Plurality AI sous licence Apache-2.0. Les notices de copyright, la licence et l’attribution de l’origine seront conservées pour les fichiers concernés. Les changements apportés ici seront clairement documentés.

## Structure

- `apps/dashboard` — interface React + TypeScript + Vite, actuellement un squelette visuel sans connexion au moteur.
- `packages/agents` — emplacement prévu pour intégrer et faire évoluer le paquet TypeScript amont de façon contrôlée.

## Prérequis et démarrage

- Node.js 22.12 ou supérieur
- npm fourni avec Node.js

Depuis la racine du dépôt :

```bash
npm install
npm run dev --workspace @agent-ia/dashboard
```

Les contrôles locaux sont `npm run lint`, `npm run typecheck`, `npm test` et `npm run build`.

## Contrôle des changements

Les pull requests devront passer les vérifications CI (lint, typage, tests, build et audit des dépendances) avant fusion. Aucune publication ou étape de déploiement n’est configurée.

## Licence et attribution

Le moteur repris depuis Plurality AI reste soumis aux conditions de la licence Apache-2.0, notamment la conservation du texte de licence, des notices applicables et des indications de modification. La licence définitive du dépôt et les notices seront finalisées lors de l’import de la première partie du code amont.
