# Configuration locale

Les variables ci-dessous sont lues par le processus serveur ; les définir avant son démarrage. Sous PowerShell, `$env:NOM = 'valeur'` les définit pour le processus courant et ses enfants ; fermer le terminal ou utiliser `Remove-Item Env:NOM` les retire de ce processus. Ne pas inscrire de secrets dans le dépôt ou dans les commandes conservées par l'historique du shell.

| Variable | Effet |
| --- | --- |
| `PORT` | Port d'écoute sur `127.0.0.1` ; `8787` par défaut. Le proxy Vite reste fixé à ce port. |
| `DB_PATH` | Chemin du fichier SQLite ; `agent-ia.db` dans le répertoire courant du processus serveur par défaut. Avec les scripts npm workspace, ce répertoire est celui du workspace serveur ; pour éviter toute ambiguïté, choisir un chemin absolu. |
| `MODEL_PROVIDER` | Identifiant du [fournisseur](PROVIDERS.md). Si absent ou invalide, certains préfixes de `MODEL_NAME` identifient le fournisseur, sinon OpenAI est choisi. |
| `MODEL_NAME` | Modèle initial ; espaces en début et fin retirés. Seuls OpenAI et DeepSeek disposent d'un modèle par défaut. |
| `LLM_API_KEY` | Clé initiale du fournisseur initial, prioritaire sur sa variable dédiée. Elle reste dans l'environnement du processus et en mémoire ; elle n'est pas automatiquement écrite dans le coffre. |
| Clé du fournisseur | Si `LLM_API_KEY` est absente : `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY` ou `CEREBRAS_API_KEY`. Une `LLM_API_KEY` définie mais invalide ne déclenche pas ce repli. |
| `MISSION_CONCURRENCY` | Concurrence des missions : valeur numérique bornée entre 1 et 10 ; défaut 3 si absente, invalide ou égale à zéro. |
| `AGENT_FILES_DIR` | Dossier partagé activant les outils de liste et de lecture de fichiers ; sans valeur, ces outils ne figurent pas au catalogue. Choisir un dossier dédié sans secrets. |
| `AGENT_OUTPUT_DIR` | Dossier racine des livrables générés ; active `create_file` et `replace_file`. Les fichiers sont isolés sous `<workspaceId>/<missionId>/` ; sans valeur, les outils de sortie et routes de fichiers ne sont pas disponibles. |
| `TAVILY_API_KEY` | Clé de recherche Tavily si aucune clé n'est présente dans le coffre système (ou dans le coffre injecté au serveur). |
| `OPENAI_SEARCH_MODEL` | Modèle utilisé par l'API OpenAI Responses pour la recherche web ; modèle par défaut `gpt-4o-mini`. |

La clé initiale doit être non vide, composée de caractères ASCII imprimables sans espace, et comporter au maximum 4 096 caractères. La sélection fournisseur/modèle enregistrée dans SQLite est restaurée au démarrage et peut remplacer la sélection initiale issue de l'environnement ; la clé initiale reste associée au fournisseur initial, pas nécessairement à celui restauré. Les détails de priorité, du coffre et de la suppression figurent dans [Fournisseurs](PROVIDERS.md).

Exemple sans clé, depuis la racine :

```powershell
$env:DB_PATH = 'C:\data\agent-ia.db'
$env:MODEL_PROVIDER = 'deepseek'
$env:MODEL_NAME = 'deepseek-flash'
npm run dev --workspace @agentflow/server
```

Le répertoire parent de la base doit être accessible. Le SDK OpenAI peut également tenir compte de `OPENAI_BASE_URL` pour les appels OpenAI ; ne pas le définir vers une destination non fiable, à laquelle la clé pourrait être envoyée.

## Proxy et exposition

En développement, Vite écoute sur `127.0.0.1` et transmet `/api` à `http://127.0.0.1:8787`. Conserver `PORT=8787` ou adapter explicitement la configuration du proxy si le port serveur change. Utiliser l'adresse `127.0.0.1` fournie par Vite, plutôt que substituer `localhost` : le proxy contrôle l'hôte et l'origine et refuse notamment les requêtes intersites. Le serveur contrôle aussi hôte et origine, mais ces contrôles ne sont pas une authentification ; tout processus local capable de joindre l'API peut l'utiliser.

Le build statique et `vite preview` ne fournissent pas ce proxy de développement : ils nécessitent une configuration séparée compatible avec les contrôles d'hôte et d'origine. Ne pas exposer l'API sur un réseau non fiable.

## Base et données sensibles

Seul SQLite est pris en charge. La base conserve notamment agents, sélection fournisseur/modèle, exécutions, événements, messages, checkpoints et mémoire. **Ces données, y compris prompts, résultats d'outils et contextes, sont en clair**, comme les sauvegardes. Ne pas utiliser la mémoire pour des secrets : ses portées sont des espaces de noms, pas des permissions. Protéger les fichiers et leurs sauvegardes par les contrôles du système.

Un seul serveur doit utiliser la base à la fois. Avant une mise à jour ou une inspection, arrêter les processus concernés et sauvegarder la base ainsi que ses éventuels fichiers SQLite associés. Les migrations sont transactionnelles ; les schémas non reconnus, incompatibles ou plus récents sont refusés, sans retour arrière automatique. Ne pas modifier manuellement les tables ni les triggers. Voir [Qualité et intégration continue](quality-ci.md#sqlite) pour la réparation et ses limites.

Les runs actifs au redémarrage sont marqués échoués. Une reprise explicite crée une nouvelle branche et exige un checkpoint sûr, sans activité modèle ou outil potentiellement facturable ou à effet externe depuis celui-ci ; les effets externes ne sont ni annulés ni garantis exactement une fois. Le flux SSE ne rejoue que les 100 derniers événements en mémoire de la session ; le dashboard ne recharge pas les anciens runs. Pour les détails de l'historique, des transcriptions partielles et des checkpoints, voir le [guide API](API.md#messages-checkpoints-et-reprise).

Les outils de fichiers limitent les chemins au dossier configuré et excluent les chemins cachés ; leurs résultats peuvent néanmoins être envoyés au fournisseur et persistés. Ne partager que des données appropriées.

`create_file` et `replace_file` sont activés uniquement lorsque `AGENT_OUTPUT_DIR` est configuré. Affecter les deux outils à l'agent exécutant et au coordinateur, puis autoriser explicitement chaque outil pour chacun des deux agents. Le premier outil ne remplace jamais un fichier existant ; le second exige un fichier régulier préexistant. Les chemins sont relatifs à la mission et limités aux formats XLSX, DOCX, PDF, CSV, JSON, TXT et Markdown. Le contenu fourni à XLSX est du CSV ; DOCX et PDF acceptent un Markdown simple. Le texte CSV est échappé contre l'exécution de formules par un tableur. Les livrables sont accessibles par les routes de fichiers décrites dans [API](API.md#fichiers-livrables). Utiliser un répertoire dédié et protégé ; ces contrôles ne remplacent pas les permissions du système.

`read_document` lit les formats XLSX, DOCX, PDF, CSV, JSON, TXT et Markdown. Il est disponible uniquement avec `AGENT_FILES_DIR` et doit être affecté à l'agent ; son autorisation par défaut est `approval_required`. Pour une utilisation sans approbation, autoriser explicitement cet outil et `list_files` pour l'agent concerné. Le résultat est paginé par tranches de 8 000 caractères via `offset` ; `sheet` sélectionne une feuille Excel. La limite d'entrée est de 10 Mo, la taille décompressée annoncée des archives Office est limitée à 50 Mo et un PDF à 300 pages. Un PDF scanné sans texte nécessite un OCR externe.

Ces limites ne constituent pas une isolation contre des fichiers malveillants : la taille décompressée repose sur les métadonnées ZIP et le délai de 30 secondes ne peut pas interrompre un traitement synchrone ni annuler un traitement déjà lancé. Utiliser uniquement des documents de confiance dans un dossier dédié et protégé ; le contenu lu reste une donnée non fiable, pas une instruction.

## Recherche web

La recherche utilise par défaut le moteur associé au fournisseur de modèle sélectionné s'il a une clé disponible, sinon Tavily. `PUT /api/search` permet de choisir `auto`, `deepseek`, `openai` ou `tavily` et de régler la limite quotidienne (100 par défaut, calculée en UTC). Une sélection explicite sans clé correspondante ne bascule pas vers un autre moteur. La clé Tavily peut être configurée par `TAVILY_API_KEY` ou via l'API ; le mode serveur normal la conserve dans le coffre système. Voir les [routes de recherche](API.md#recherche-web).