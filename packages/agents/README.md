# Paquet d’orchestration d’agents

Ce paquet commence par reprendre les types et valeurs par défaut de `src/types.ts` du projet [Plurality AI Agents](https://github.com/pluralityai/agents), au commit [`b3016b4`](https://github.com/pluralityai/agents/commit/b3016b4b813d4336948b503bf8179635f75293c7).

Le premier incrément a importé les types amont. Cette étape ajoute les fonctions utilitaires de fusion des flux, conversion de descripteurs, validation d’arguments et journalisation. Leur implémentation a été adaptée pour l’ESM, ne pas muter les chunks reçus, ignorer les chunks de tool calls malformés et refuser les paramètres dangereux ou de type incorrect. Les tests locaux documentent ces comportements.

Le code amont est distribué sous licence Apache-2.0. Voir le fichier [`LICENSE`](../../LICENSE) et [`NOTICE`](../../NOTICE). Toute adaptation ultérieure devra signaler les modifications dans le fichier concerné et conserver les mentions applicables.
