# Paquet d’orchestration d’agents

Ce paquet commence par reprendre les types et valeurs par défaut de `src/types.ts` du projet [Plurality AI Agents](https://github.com/pluralityai/agents), au commit [`b3016b4`](https://github.com/pluralityai/agents/commit/b3016b4b813d4336948b503bf8179635f75293c7).

Les premiers incréments ont repris les types, les utilitaires et l’exécution isolée des tool calls. L’adaptateur OpenAI prépare les messages, outils et options de complétion, puis les envoie à un client injecté. Il est testé avec un client simulé ; aucune clé ni aucun appel réseau réel ne sont nécessaires aux tests. Les prompts, messages et contextes sensibles ne sont pas inclus dans les logs de debug. L’orchestration complète `Swarm` et son exécution en production restent des étapes distinctes.

## Runtime actuel

Le runtime est indépendant du fournisseur via `ModelProvider`. `OpenAIProvider` est l’adaptateur disponible. `AgentRuntime.start()` exécute les tours bornés, appelle les outils synchrones ou asynchrones et gère les transferts `Agent`/`Result`. L’exécuteur `executeToolCalls()` renvoie une promesse. Un run peut être mis en pause, repris ou annulé ; les appels modèle disposent de timeouts et de retries configurables. `RunOptions.budget` permet de limiter les tokens cumulés, la durée totale (pauses comprises), les appels d’outil et les transferts. Une limite atteinte fait échouer le run avec un `BudgetExceededError` et un identifiant de limite ; des outils synchrones bloquants ne peuvent pas être interrompus, et un outil asynchrone déjà lancé peut continuer après l’arrêt du run. Lorsqu'un budget de tokens est actif, un usage d'entrée ou de sortie manquant ou invalide sur une réponse réussie interrompt le run avec `BudgetUsageUnavailableError`, avant les outils ou le tour suivant. Les appels déjà envoyés et les tentatives échouées peuvent cependant être facturés sans usage connu ; le contrôle a lieu après la réponse et ne garantit pas un plafond de consommation ou de facturation.

Le serveur utilise `MonitoringRuntime` comme façade de registre et de supervision au-dessus du même moteur `AgentRuntime` : il n’existe plus de seconde boucle d’exécution. La façade conserve son contrat de fournisseur historique `AgentModelProvider`, adapté au contrat générique `ModelProvider`, ainsi que les commandes pause, reprise et arrêt. Un arrêt renvoie les messages déjà produits ; une annulation par signal externe rejette la promesse. Les identifiants de runs de la façade ne peuvent pas être réutilisés pendant la vie du processus. Le serveur expérimental configure OpenAI ou DeepSeek (API compatible OpenAI), avec un modèle global modifiable et une clé gardée uniquement en mémoire ; les agents peuvent aussi recevoir un identifiant de modèle distinct.

Avec un budget de tokens, le moteur n'effectue pas de réessai automatique après l'échec d'un appel modèle. Les adaptateurs OpenAI intégrés désactivent aussi les réessais du SDK pour cet appel, même si le client est configuré pour réessayer. Les fournisseurs personnalisés reçoivent `disableProviderRetries: true` et doivent respecter cette consigne ; leurs réessais internes ne peuvent pas être empêchés par le moteur. Sans budget de tokens, les réessais conservent leur comportement existant.

Les événements de cycle de vie, modèle, outils et usage des tokens sont envoyés à `RuntimeEventSink`. `InMemoryEventStore` permet de les consulter et de s’y abonner en local. Il est **volatile et limité au processus** : il ne remplace ni une base persistante, ni une file de tâches, ni un serveur d’événements pour le front.

La façade possède son propre registre, sa mémoire et son store d’événements en mémoire. Les instances séparées ne partagent pas leur état. Le suivi des statuts de runs est également conservé en mémoire et n’est pas limité en taille ; ce runtime expérimental n’est pas adapté en l’état à un serveur durable à fort trafic.

## À construire ensuite

- persistance des runs, événements, checkpoints et mémoires ;
- approbations humaines et registre d’outils avec permissions ;
- workflows parallèles/conditionnels et reprise après redémarrage ;
- adaptateurs Anthropic, Gemini, Mistral et Ollama ;
- API serveur sécurisée et connexion du tableau de bord au flux d’événements.

Le code amont est distribué sous licence Apache-2.0. Voir le fichier [`LICENSE`](../../LICENSE) et [`NOTICE`](../../NOTICE). Toute adaptation ultérieure devra signaler les modifications dans le fichier concerné et conserver les mentions applicables.
