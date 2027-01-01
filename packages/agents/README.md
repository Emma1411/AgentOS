# Paquet d'agents AgentFlow

Paquet TypeScript privé d’orchestration d’agents en mémoire et dans le processus courant. Son nom npm est `@agentflow/agents`. Son point d’entrée exporte les types, utilitaires, fournisseurs et runtimes décrits ci-dessous.

## Exécution

- `Agent` décrit notamment un modèle, des instructions et des fonctions. `AgentRuntime` utilise un fournisseur `ModelProvider` injecté ; `OpenAIProvider` implémente ce contrat avec l’API Chat Completions et un client OpenAI injecté.
- `start()` retourne un `RunHandle` avec une promesse, un état, un instantané des messages produits et les commandes `pause()`, `resume()` et `cancel()`. Un signal externe peut aussi annuler le run. La pause prend effet aux points de contrôle de la boucle, sans interrompre une opération déjà lancée.
- La boucle est bornée à huit tours par défaut (`maxTurns`). Elle exécute les outils synchrones ou asynchrones successivement, accepte les mises à jour de contexte et les transferts via `Agent` ou `Result`, et peut laisser les appels d’outil sans exécution avec `executeTools: false`. L’épuisement des tours produit `BudgetExceededError` avec la limite `turns`.
- Les requêtes modèle acceptent un délai `timeoutMs` et jusqu’à cinq réessais configurés par `maxRetries` (zéro par défaut). Un timeout interrompt la requête sans réessai du moteur. L’annulation ou le timeout ne garantit pas l’arrêt du travail sous-jacent ; un outil synchrone bloquant ne peut pas être interrompu et un outil asynchrone déjà lancé peut continuer.
- `authorizeToolCall`, les callbacks de cycle de vie et `onCheckpoint` permettent à l’intégrateur de contrôler ou observer l’exécution. Le checkpoint est émis après un tour avec outils ; sa conservation et la construction d’une reprise relèvent de l’intégrateur. Ces hooks ne constituent pas à eux seuls un système d’approbation ni une reprise durable.

`executeToolCalls()` est aussi utilisable directement : il valide les arguments JSON et les paramètres, exécute les fonctions et renvoie les messages d’outil, les changements de contexte et un éventuel agent de transfert. Les erreurs d’outil sont renvoyées sous forme de messages. Ces fonctions s’exécutent dans le processus appelant : le paquet ne fournit pas de sandbox.

## Budgets et limites

`RunOptions.budget` accepte `maxTotalTokens`, `maxDurationMs`, `maxToolCalls` et `maxHandoffs` ; `budgetConsumption` permet de fournir une consommation initiale. La durée inclut les pauses. Une limite atteinte lors d’un contrôle entraîne `BudgetExceededError`, dont `limit` identifie la limite.

Les tokens sont comptés après une réponse réussie et contrôlés avant la poursuite du run : une dernière réponse peut dépasser le seuil et terminer normalement si aucune autre opération n’est nécessaire. Avec un budget de tokens, un usage d’entrée ou de sortie manquant ou invalide provoque `BudgetUsageUnavailableError`, avant les outils ou le tour suivant. Les appels déjà envoyés et les tentatives échouées peuvent être facturés sans usage connu : ce budget ne garantit donc pas un plafond de consommation ou de facturation.

Avec `maxTotalTokens`, le moteur ne réessaie pas les appels modèle échoués et demande au fournisseur de désactiver ses propres réessais (`disableProviderRetries`). Les deux adaptateurs OpenAI intégrés désactivent les réessais du SDK pour ces appels ; un fournisseur personnalisé doit respecter lui-même cette consigne.

## Supervision et workflows

`MonitoringRuntime` fournit un registre d’agents, des statuts et les commandes de pause, reprise et arrêt au-dessus du même `AgentRuntime`, via le contrat `AgentModelProvider`. `OpenAIModelProvider` implémente ce contrat ; `createOpenAIClient()` construit un client à partir d’une clé explicite ou de `OPENAI_API_KEY`, avec une URL de base facultative. Un arrêt demandé renvoie un instantané avec le statut `stopped` ; une annulation par signal externe rejette la promesse. Les identifiants de runs ne sont pas réutilisables pendant la vie de cette instance de `MonitoringRuntime`.

`AgentWorkflow` propose des étapes séquentielles ou parallèles : le mode séquentiel ajoute le contenu du dernier message de l’étape précédente aux messages de la suivante ; le mode parallèle lance les étapes avec `Promise.all`. Ces helpers ne fournissent pas de moteur de workflow durable ou conditionnel.

Les événements du moteur sont transmis à `RuntimeEventSink`. `InMemoryEventStore` les conserve sans limite de taille ; `InMemoryRuntimeEventStore`, utilisé par défaut par la façade, conserve au plus 2 000 événements par défaut et permet également les abonnements. Par défaut, `InMemoryAgentMemory`, le registre et les statuts de runs sont locaux à chaque instance ; les statuts ne sont pas bornés. Ces composants sont volatils, sans persistance, coordination entre processus ni transport réseau intégrés.

L’adaptateur bas niveau `requestCompletion()` peut demander une réponse en streaming, mais les fournisseurs OpenAI intégrés exécutent des complétions non streaming. Les logs de préparation OpenAI ne contiennent que des métadonnées de requête ; les erreurs d’outils peuvent néanmoins être journalisées en mode debug et doivent être traitées comme potentiellement sensibles.

## Attribution et licence

Ce paquet contient du code dérivé de [Plurality AI Agents](https://github.com/pluralityai/agents), notamment `src/types.ts`, au commit [`b3016b4`](https://github.com/pluralityai/agents/commit/b3016b4b813d4336948b503bf8179635f75293c7). Copyright 2024 Plurality AI. Le code amont est distribué sous licence Apache-2.0 ; les adaptations et les mentions applicables sont précisées dans [NOTICE](../../NOTICE). Voir également la [licence](../../LICENSE). Les fichiers modifiés doivent conserver les mentions applicables et signaler leurs modifications.
