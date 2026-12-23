# Paquet d’orchestration d’agents

Ce paquet commence par reprendre les types et valeurs par défaut de `src/types.ts` du projet [Plurality AI Agents](https://github.com/pluralityai/agents), au commit [`b3016b4`](https://github.com/pluralityai/agents/commit/b3016b4b813d4336948b503bf8179635f75293c7).

Les premiers incréments ont repris les types, les utilitaires et l’exécution isolée des tool calls. L’adaptateur OpenAI prépare les messages, outils et options de complétion, puis les envoie à un client injecté. Il est testé avec un client simulé ; aucune clé ni aucun appel réseau réel ne sont nécessaires aux tests. Les prompts, messages et contextes sensibles ne sont pas inclus dans les logs de debug. L’orchestration complète `Swarm` et son exécution en production restent des étapes distinctes.

Le code amont est distribué sous licence Apache-2.0. Voir le fichier [`LICENSE`](../../LICENSE) et [`NOTICE`](../../NOTICE). Toute adaptation ultérieure devra signaler les modifications dans le fichier concerné et conserver les mentions applicables.
