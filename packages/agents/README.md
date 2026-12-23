# Paquet d’orchestration d’agents

Ce paquet commence par reprendre les types et valeurs par défaut de `src/types.ts` du projet [Plurality AI Agents](https://github.com/pluralityai/agents), au commit [`b3016b4`](https://github.com/pluralityai/agents/commit/b3016b4b813d4336948b503bf8179635f75293c7).

Les premiers incréments ont repris les types, les utilitaires de fusion/conversion et la validation. Le présent incrément extrait l’exécution des tool calls de `Swarm` : erreurs d’arguments lisibles, prise en charge des transferts d’agent et résultats `Result`, sans journaliser les arguments ou sorties. Les tool calls malformés et les erreurs des outils sont traités sans propager de détails internes au modèle. La déclaration d’`AgentFunction` a été élargie pour inclure `Result`, déjà traité par le cœur amont à l’exécution.

Le code amont est distribué sous licence Apache-2.0. Voir le fichier [`LICENSE`](../../LICENSE) et [`NOTICE`](../../NOTICE). Toute adaptation ultérieure devra signaler les modifications dans le fichier concerné et conserver les mentions applicables.
