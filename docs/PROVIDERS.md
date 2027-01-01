# Fournisseurs et clés

## Choisir et configurer

Le serveur propose OpenAI, DeepSeek, Anthropic, Google Gemini, Mistral, Groq, OpenRouter, xAI, Together AI, Fireworks, Cerebras et Ollama (local, `http://127.0.0.1:11434/v1`, sans clé) via leurs interfaces compatibles OpenAI. Les modèles initiaux OpenAI et DeepSeek sont respectivement `gpt-4o` et `deepseek-flash` ; pour les autres, choisissez un modèle. Leur disponibilité dépend du compte et peut changer. Les agents peuvent avoir leur propre fournisseur et modèle. Le catalogue indique `realToolLoopTested: false` : les tests simulés ne prouvent pas qu'une boucle d'outils réelle fonctionne pour un modèle donné. Les interfaces de compatibilité peuvent avoir des limites propres ; celle d'Anthropic est destinée aux essais et ne remplace pas son API native pour tous les usages.

Dans le tableau de bord, saisir une clé dans « Collez votre clé API », puis continuer. Si le format ne permet pas de reconnaître le fournisseur, le choisir explicitement. Le serveur interroge alors la liste de modèles de ce fournisseur avec la clé fournie ; choisir un modèle, puis « Tester et enregistrer ». Le test envoie une courte requête réelle au fournisseur **avant** l'enregistrement et peut être facturé. Un échec de liste, de connexion ou d'enregistrement ne valide pas la configuration. Ne jamais coller la clé dans un chat, un ticket ou un journal.

La liste et le test transmettent la clé au fournisseur sélectionné : vérifier ce choix. Le test de connexion ne vérifie pas la boucle d'outils. Pour configurer au démarrage plutôt que par l'interface, consulter les [variables d'environnement](CONFIGURATION.md).

## Stockage et suppression des clés

Le comportement dépend du mode de création du serveur :

- Le point d'entrée démarré par le script utilise `SystemCredentialStore` : les clés explicitement enregistrées via la configuration sont placées dans le coffre système, service `AgentIA`, avec une entrée distincte par fournisseur. Sous Linux, il utilise Secret Service sans repli en mémoire si le coffre est indisponible. Une erreur d'écriture du coffre fait échouer la configuration avant sa mise en mémoire ; aucun repli vers SQLite n'est prévu.
- Les clés initiales `LLM_API_KEY` ou la variable propre au fournisseur sont chargées en mémoire mais **pas automatiquement enregistrées dans le coffre**. Une clé en mémoire prime sur celle du coffre pour ce fournisseur ; le coffre est consulté si aucune clé en mémoire n'est disponible.
- Un serveur construit par programmation avec `createMonitoringServer()` utilise par défaut un fournisseur sans coffre injecté : une clé configurée y reste en mémoire seulement. Un runtime ou un `CredentialStore` personnalisé peut modifier ce comportement ; ne pas présumer qu'il utilise le coffre système.

Le nom historique du service de coffre `AgentIA` reste inchangé dans AgentFlow afin de retrouver les clés déjà enregistrées.

La configuration conserve la clé en mémoire côté serveur ; le formulaire la conserve temporairement dans son état et l'efface après enregistrement réussi. Le code de configuration ne l'enregistre ni dans le stockage navigateur ni dans SQLite et les réponses de configuration ne la renvoient pas. SQLite conserve uniquement la sélection fournisseur/modèle pour cette configuration. Cela ne protège pas une clé qu'un utilisateur placerait lui-même dans un prompt, un fichier partagé ou une autre donnée persistée : voir [Données sensibles](CONFIGURATION.md#base-et-données-sensibles).

Le bouton « Supprimer la clé » vise le fournisseur actuellement sélectionné ; l'API permet aussi de spécifier le fournisseur. En mode coffre système, la suppression appelle d'abord le coffre, puis efface la clé et le client en mémoire ; si le coffre échoue, l'opération signale une erreur. La modification et la suppression sont refusées pendant une exécution active. La sélection fournisseur/modèle en SQLite n'est pas supprimée. Pour éviter qu'une clé initiale ne réapparaisse au redémarrage, retirer aussi les variables d'environnement correspondantes avant de relancer le serveur ; cette suppression locale ne révoque pas la clé auprès du fournisseur. Révoquer ou remplacer la clé chez celui-ci si nécessaire.

L'écriture dans le coffre et celle de la sélection SQLite ne forment pas une transaction commune : si l'enregistrement SQLite échoue après la configuration du coffre et de la mémoire, l'API renvoie une erreur mais la clé peut déjà être enregistrée. Vérifier le coffre et la configuration avant de réessayer ou de nettoyer.

## Limites de consommation

Les budgets peuvent limiter tours, tokens, durée, appels d'outils et transferts, mais **ne garantissent pas un plafond de consommation ni de facturation**. Le contrôle des tokens intervient après la réponse : elle peut dépasser la limite ; des appels échoués ou annulés peuvent être facturés sans usage retourné. Si un budget de tokens est demandé et qu'une réponse réussie ne fournit pas un usage d'entrée et de sortie valide, le run échoue avant les outils ou le tour suivant. Les outils déjà lancés peuvent continuer après l'arrêt.

Avec un budget de tokens, le moteur et les adaptateurs OpenAI intégrés désactivent les réessais automatiques pour l'appel modèle ; un fournisseur personnalisé doit lui-même respecter cette consigne. Sans ce budget, les politiques existantes restent applicables. L'API `GET /api/runs/<id>/usage` récapitule l'usage exploitable observé, pas une facture : sa complétude reste inconnue, et une reprise étant un nouveau run, son usage n'inclut pas la branche d'origine. Prix et coûts ne sont pas calculés.

## Essai réel volontaire

Cet essai facultatif est ignoré lorsque `AGENT_IA_REAL_PROVIDER` est absent. Il ne démarre ni serveur ni base SQLite et n'utilise pas le coffre. Il envoie des requêtes réelles potentiellement facturées avec des données fictives : surveiller la consommation chez le fournisseur et ne pas l'exécuter avec des secrets dans un environnement de pull request non fiable. Le test demande l'outil local `read_marker` une fois, puis vérifie la réponse finale et les événements. Il utilise au plus trois tours, un appel d'outil et un budget de 5 000 tokens ; ces limites ne garantissent pas le coût.

Dans un terminal PowerShell dédié, depuis la racine, choisir `openai` ou `deepseek`. L'exemple saisit la clé de manière masquée, construit le paquet, exécute uniquement le test réel, puis retire les variables même si une commande échoue. Il écrase puis supprime les variables concernées dans ce terminal ; ne pas l'utiliser si elles doivent y être conservées. Ne pas saisir la clé dans le chat.

```powershell
try {
    $env:AGENT_IA_REAL_PROVIDER = 'openai' # ou 'deepseek'
    $keyName = if ($env:AGENT_IA_REAL_PROVIDER -eq 'openai') { 'OPENAI_API_KEY' } else { 'DEEPSEEK_API_KEY' }
    # Facultatif : $env:AGENT_IA_REAL_MODEL = 'nom-du-modele'
    [Environment]::SetEnvironmentVariable($keyName, [System.Net.NetworkCredential]::new('', (Read-Host 'Clé API' -AsSecureString)).Password, 'Process')
    npm run build --workspace @agentflow/agents
    if ($LASTEXITCODE -ne 0) { throw 'Échec du build des agents.' }
    npm run test --workspace @agentflow/server -- src/providers/real-providers.test.ts
    if ($LASTEXITCODE -ne 0) { throw 'Échec du test réel.' }
} finally {
    if ($keyName) { [Environment]::SetEnvironmentVariable($keyName, $null, 'Process') }
    Remove-Item Env:AGENT_IA_REAL_PROVIDER, Env:AGENT_IA_REAL_MODEL -ErrorAction SilentlyContinue
}
```

Par défaut, le test utilise le modèle initial du fournisseur ; `AGENT_IA_REAL_MODEL` permet d'en choisir un autre. Pour OpenAI, il refuse une variable `OPENAI_BASE_URL` non vide : vérifiez-la et retirez-la du terminal avant l'essai si nécessaire. Pour DeepSeek, la clé est lue dans `DEEPSEEK_API_KEY`, et non `LLM_API_KEY`. Répéter séparément pour chaque couple fournisseur/modèle. Une réussite ne valide que le couple testé à la date de l'essai ; un test ignoré, une clé absente ou un échec ne constituent pas une validation. Fermer le terminal dédié après nettoyage ; si une clé a été exposée, la révoquer chez le fournisseur.