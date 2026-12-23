# Paquet d’orchestration d’agents

Ce paquet commence par reprendre les types et valeurs par défaut de `src/types.ts` du projet [Plurality AI Agents](https://github.com/pluralityai/agents), au commit [`b3016b4`](https://github.com/pluralityai/agents/commit/b3016b4b813d4336948b503bf8179635f75293c7).

Les premiers incréments ont repris les types, les utilitaires et l’exécution isolée des tool calls. L’adaptateur OpenAI prépare les messages, outils et options de complétion, puis les envoie à un client injecté. Il est testé avec un client simulé ; aucune clé ni aucun appel réseau réel ne sont nécessaires aux tests. Les prompts, messages et contextes sensibles ne sont pas inclus dans les logs de debug. L’orchestration complète `Swarm` et son exécution en production restent des étapes distinctes.

## Runtime actuel

Le runtime est indépendant du fournisseur via `ModelProvider`. `OpenAIProvider` est l’adaptateur disponible. `AgentRuntime.start()` exécute les tours bornés, appelle les outils et gère les transferts `Agent`/`Result`. Un run peut être mis en pause, repris ou annulé ; les appels modèle disposent de timeouts et de retries configurables. Les tests utilisent des providers et clients simulés.

Le serveur expérimental utilise séparément `MonitoringRuntime`, dont le contrat de fournisseur et les contrôles diffèrent de `AgentRuntime`. Ces deux implémentations ne partagent pas leurs exécutions et devront être unifiées ultérieurement.

Les événements de cycle de vie, modèle, outils et usage des tokens sont envoyés à `RuntimeEventSink`. `InMemoryEventStore` permet de les consulter et de s’y abonner en local. Il est **volatile et limité au processus** : il ne remplace ni une base persistante, ni une file de tâches, ni un serveur d’événements pour le front.

## À construire ensuite

- persistance des runs, événements, checkpoints et mémoires ;
- approbations humaines et registre d’outils avec permissions ;
- workflows parallèles/conditionnels et reprise après redémarrage ;
- adaptateurs Anthropic, Gemini, Mistral et Ollama ;
- API serveur sécurisée et connexion du tableau de bord au flux d’événements.

Le code amont est distribué sous licence Apache-2.0. Voir le fichier [`LICENSE`](../../LICENSE) et [`NOTICE`](../../NOTICE). Toute adaptation ultérieure devra signaler les modifications dans le fichier concerné et conserver les mentions applicables.
