# Base de données et persistance

Le serveur utilise SQLite localement, pas PostgreSQL, MySQL ni une base distante. Les contrats HTTP sont décrits dans [API.md](API.md), les contrôles et les limites de réparation dans [quality-ci.md](quality-ci.md). La source des migrations est [schema.ts](../apps/server/src/persistence/schema.ts).

## Chemin, exploitation et inspection

Le script serveur ouvre `agent-ia.db` dans son répertoire courant ; ce nom historique reste inchangé pour la compatibilité avec les données existantes d'AgentFlow. Définir `DB_PATH` avant son lancement pour choisir un autre fichier. Le script npm peut modifier le répertoire courant : utiliser un chemin absolu pour lever l'ambiguïté. Par exemple sous PowerShell :

```powershell
$env:DB_PATH = 'C:\data\agent-ia.db'
npm run dev --workspace @agentflow/server
```

Un seul processus serveur doit utiliser la base. Arrêter le serveur avant l'inspection, la copie, la migration ou la réparation. Pour une inspection ponctuelle, ouvrir le même fichier avec un client SQLite en lecture seule, par exemple :

```bash
sqlite3 -readonly agent-ia.db 'PRAGMA user_version;'
sqlite3 -readonly agent-ia.db '.schema workspaces'
sqlite3 -readonly agent-ia.db 'SELECT id, name FROM workspaces ORDER BY name;'
```

Avant toute mise à jour ou intervention, effectuer une sauvegarde cohérente de la base arrêtée et de ses éventuels fichiers SQLite associés. Protéger également les copies. Ne pas modifier manuellement les tables, index ou triggers : cela peut désynchroniser le schéma et rendre les migrations ultérieures impossibles. Aucun retour arrière automatique vers une ancienne version de l'application n'est prévu.

## Schéma version 11

La version courante est **11**, suivie par `PRAGMA user_version`. Les versions ci-dessous correspondent aux migrations effectives ; plusieurs colonnes `data` contiennent du JSON plutôt qu'un schéma relationnel exhaustif.

| Version | Tables ajoutées et rôle |
| --- | --- |
| 1 | `runs`, `agents`, `settings`, `checkpoints`, `memory_items`, `events` : exécutions, configuration, checkpoints, mémoire clé-valeur et événements. |
| 2 | `run_transcripts` : snapshots de messages. |
| 3 | `tool_policies`, `approval_requests`, `audit_entries` : décisions d'outils, demandes et journal. |
| 4 | `workspaces`, `org_units`, `agent_profiles` : organisation et profils, avec triggers de cohérence. |
| 5 | `missions` : missions par workspace. |
| 6 | `conversations`, `proposals` : conversations et propositions ; suppression des propositions en cascade avec leur conversation. |
| 7 | `shared_memory`, `discussions` : mémoire collective et discussions par workspace. |
| 8 | `scenarios`, `evaluations` : simulations et évaluations. |
| 9 | `agent_versions` : versions d'agents par workspace. |
| 10 | `monitoring_settings`, `watches`, `alerts` : paramètres, surveillances et alertes. |
| 11 | `twin_items` : données du jumeau, identifiées par le couple `kind`, `id`. |

`memory_items` utilise la clé composée `scope`, `key`. Les événements ont une séquence SQLite et un index par run ; les checkpoints et transcriptions sont associés à leur identifiant de run. `shared_memory` est distincte de cette mémoire clé-valeur. Les demandes d'approbation conservent notamment leurs arguments et leur continuation. La présence d'un champ ou d'une relation dans une table ne signifie pas que toutes les données JSON sont automatiquement validées par SQLite.

### Organisation

`workspaces` possède `id` et `name`. `org_units` contient `id`, `workspace_id`, `kind`, `parent_id`, `name` et `lead_agent_id`. Une `organization` est racine, un `department` a une organisation parente et une `team` un département parent. Les références composites imposent le même workspace. Les triggers contrôlent les types de parents et les cycles ; seul un agent membre d'une équipe peut en être responsable.

`agent_profiles` relie un `agent_id` à un workspace, éventuellement à une équipe (`team_id`), avec `role`, `specialty` et `personality`. Les triggers vérifient que l'unité est une équipe et qu'un responsable reste membre. Les clés étrangères sont activées sur la connexion du serveur. L'organisation se gère par les routes décrites dans [API.md](API.md#aperçu-des-autres-services). Pour toute lecture SQL, filtrer unités et profils par `workspace_id` ; un workspace n'est toutefois pas une frontière de sécurité et les anciennes routes agents, runs et mémoire ne sont pas isolées par workspace.

## Migration au démarrage

Le démarrage active les clés étrangères, prend une transaction `BEGIN IMMEDIATE`, applique les migrations manquantes jusqu'à la version 11 et met à jour `user_version`. Une erreur annule la transaction. Une base non versionnée vide ou dont les tables/vues correspondent aux anciens objets reconnus peut être adoptée après validation du schéma de base ; une base non reconnue, incompatible ou d'une version future est refusée. Le serveur vérifie notamment la présence des tables, colonnes et triggers d'organisation et des objets attendus, mais ce contrôle **n'est pas un audit exhaustif de l'intégrité ni du contenu de la base**. Il n'effectue pas de réparation implicite.

## Réparation explicite

1. Arrêter tous les processus accédant à la base et conserver une sauvegarde indépendante cohérente. Vérifier le chemin réel et les droits d'accès ; ne pas utiliser une base de production comme terrain d'essai.
2. Depuis la racine du dépôt, choisir explicitement la base. Exemple PowerShell :

   ```powershell
   $env:DB_PATH = 'C:\data\agent-ia.db'
   npm run db:repair --workspace @agentflow/server
   ```

   Sans `DB_PATH` ni argument de chemin, la commande cible `agent-ia.db` dans son répertoire courant, généralement celui du workspace serveur. Un chemin peut aussi être passé après `--` à npm.
3. La commande exige un fichier existant et crée d'abord, par `VACUUM INTO`, une sauvegarde cohérente adjacente nommée avec le suffixe `.backup-<horodatage>`. Puis elle recrée les objets attendus manquants, tables avant index et triggers, dans une transaction. Elle valide les colonnes attendues et les références étrangères avant de porter la version à 11. Le résultat affiche le chemin de sauvegarde et les objets créés.
4. En cas d'échec, la transaction de réparation est annulée et la sauvegarde créée est conservée. La recréation d'une table ne restaure **pas** ses données perdues. Une table existante incompatible, un objet de mauvais type, une référence étrangère invalide, une version hors de 1 à 11 ou une structure historique inattendue exige un diagnostic ou une migration distincte. Ne pas contourner ces refus en modifiant la version manuellement. Après diagnostic, vérifier la base et redémarrer le serveur ; conserver la sauvegarde jusqu'à validation.

L'option `--migrate-empty-legacy`, passée après `--` à npm, ne concerne que l'ancien modèle organisationnel reconnu dont les cinq tables historiques sont toutes vides. Elle renomme son ancienne table `agent_profiles` en `legacy_agent_profiles`, conserve les autres tables et crée le nouveau schéma dans la même transaction. Des colonnes inattendues, des données historiques non vides ou un nom d'archive déjà utilisé provoquent un refus : une migration de données distincte est nécessaire. Voir aussi [qualité et SQLite](quality-ci.md#sqlite).

## Sécurité des données

**La base et ses sauvegardes ne sont pas chiffrées.** Prompts, instructions, messages, résultats d'outils, événements, contextes de checkpoints, mémoire, arguments et continuations d'approbation, ainsi que d'autres données métier peuvent contenir des informations sensibles. Restreindre les droits locaux, protéger le disque et les sauvegardes, et ne pas les publier. Les portées mémoire et les workspaces ne sont pas des permissions ; ne pas stocker de secrets dans la mémoire. L'API est locale et sans authentification : tout processus ayant accès peut consulter ou modifier les données accessibles.

Les clés fournisseur ne sont pas stockées dans SQLite ni dans le navigateur : elles sont transmises au serveur local, gardées en mémoire et, avec le script serveur, dans le coffre système. Si le coffre est indisponible, la configuration échoue sans enregistrer la clé dans SQLite. Les variables d'environnement restent une autre source possible de clés. Les requêtes réelles envoient des données au fournisseur et peuvent être facturées. Les URL d'avatars pointent vers narkis.ai : leur chargement révèle au service tiers l'adresse IP et la graine ou le numéro utilisés. Voir le [guide fournisseurs](PROVIDERS.md) pour la configuration et les essais réels optionnels.

L'enregistrement initial d'un run et de ses messages est transactionnel ; son échec refuse le lancement. Les écritures ultérieures d'événements ou de résultats peuvent échouer et sont alors signalées dans les logs sans garantie de persistance. Les limites des transcriptions, de l'usage observé et de la reprise sont détaillées dans [API.md](API.md#messages-checkpoints-et-reprise).