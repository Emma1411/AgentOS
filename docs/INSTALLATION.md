# Installation et démarrage d'AgentFlow

## Prérequis

- Node.js 22.13.0 ou supérieur et npm. `node:sqlite` peut encore être signalé comme expérimental selon la version de Node.js.
- Un accès réseau pour installer les dépendances ; une clé de fournisseur n'est pas nécessaire pour démarrer.

Depuis la racine du dépôt :

```powershell
npm ci
```

Le nom affiché est AgentFlow, mais les workspaces npm de ce dépôt utilisent toujours `@agent-ia` et non `@agentflow` : les commandes ci-dessous emploient leurs noms effectifs. Le dépôt GitHub reste à son emplacement actuel ; aucun renommage distant n'est nécessaire.

## Démarrage local

Dans un premier terminal, depuis la racine :

```powershell
npm run dev --workspace @agentflow/server
```

Dans un second terminal, depuis la racine :

```powershell
npm run dev --workspace @agentflow/dashboard
```

Le script du serveur construit d'abord le paquet d'agents. Ouvrir l'adresse indiquée par Vite, normalement <http://127.0.0.1:5173> ; Vite peut choisir un autre port si celui-ci est occupé. L'application démarre sans clé : l'assistant du tableau de bord permet de la configurer ensuite, ou de remettre cette étape à plus tard. Voir [Fournisseurs](PROVIDERS.md).

Le serveur écoute uniquement sur `127.0.0.1:8787` par défaut. Le proxy de développement et les options de lancement sont décrits dans [Configuration](CONFIGURATION.md). Il n'y a ni comptes ni authentification : ne pas exposer le serveur à un réseau ou à des personnes non fiables.

Arrêter les deux processus avec `Ctrl+C` dans leurs terminaux. Les données persistantes et les clés du coffre ne sont pas supprimées à l'arrêt ; leur protection et leur suppression sont décrites dans les guides liés ci-dessus.

## Vérifications locales

Depuis la racine, `npm run check` enchaîne lint, vérification des types, tests et build. Chaque étape est également accessible séparément par `npm run lint`, `npm run typecheck`, `npm test` et `npm run build`. `npm run test:coverage` produit les mesures de couverture. Les tests ordinaires ne remplacent pas un [essai volontaire avec un fournisseur réel](PROVIDERS.md#essai-réel-volontaire).

Pour les vérifications CI, les tests navigateur et la réparation de base, consulter [Qualité et intégration continue](quality-ci.md).

## Mode application complète

Pour servir l'interface compilée et l'API sous la même origine, depuis la racine :

```powershell
npm start
```

Cette commande construit le projet puis démarre le serveur local sur `127.0.0.1:8787` ; ouvrir <http://127.0.0.1:8787>. `PORT` permet de choisir un autre port et `DB_PATH` le fichier SQLite. Le mode de développement à deux processus décrit plus haut reste disponible.

## Application de bureau

Les installateurs d'AgentFlow sont fournis comme fichiers distincts selon le système : Windows (`.exe`), macOS (`.dmg`) et Linux (`.deb`, `.rpm` ou `.AppImage`). La configuration bureau n'ayant pas été renommée, les installateurs et applications portent encore le nom **AgentIA**. L'application installée utilise actuellement l'icône Electron par défaut.

### Utiliser l'installateur Windows

Lancez l'installateur AgentIA et suivez les étapes affichées. Les prochaines versions de l'installateur créent un raccourci **AgentIA** sur le Bureau et dans le menu Démarrer. Double-cliquez sur ce raccourci pour ouvrir l'application ; le fichier « AgentIA Setup » est l'installateur, pas l'application à lancer au quotidien.

Si le raccourci est absent avec une version déjà installée, cherchez **AgentIA** dans le menu Démarrer. Vous pouvez aussi ouvrir `%LOCALAPPDATA%\Programs\AgentIA` dans l'Explorateur Windows, puis faire un clic droit sur **AgentIA.exe** et choisir **Envoyer vers > Bureau (créer un raccourci)**. Si vous avez choisi un autre dossier pendant l'installation, cherchez l'application dans ce dossier. Une réinstallation avec le nouvel installateur recréera le raccourci du Bureau, même s'il avait été supprimé.

### Installer sur macOS

Ouvrez le fichier `.dmg`, puis faites glisser **AgentIA** vers **Applications**. Ouvrez ensuite AgentIA depuis le dossier Applications, le Launchpad ou la recherche Spotlight. Pour le retrouver plus rapidement, faites glisser son icône depuis Applications vers le Dock. Pour un raccourci sur le Bureau, sélectionnez AgentIA dans Applications, choisissez **Fichier > Créer un alias**, puis déplacez l'alias sur le Bureau.

### Installer sur Linux

Sur Debian ou Ubuntu, installez le paquet `.deb` avec votre installateur de logiciels ; sur Fedora ou une distribution compatible RPM, utilisez le paquet `.rpm`. Une fois installé, cherchez **AgentIA** dans le menu des applications et ajoutez-le à vos favoris si vous le souhaitez. Selon votre environnement de bureau, son menu peut aussi proposer l'ajout d'un lanceur sur le Bureau.

L'AppImage est une version portable : rendez le fichier exécutable dans ses propriétés, puis ouvrez-le. Elle ne s'ajoute pas automatiquement au menu des applications ou au Bureau. Conservez-la dans un dossier permanent et utilisez, si vous le souhaitez, un outil d'intégration AppImage compatible avec votre distribution. L'affichage d'icônes sur le Bureau dépend aussi de l'environnement graphique.

### Lancer depuis le code source

Electron est volontairement hors des workspaces npm : son installation n'est pas requise pour développer le serveur ou le dashboard. Les commandes suivantes lancent l'application depuis le code source ; elles ne créent pas d'installateur ni de raccourci :

```powershell
Set-Location apps/desktop
npm install
npm start
```

Le script `prestart` construit d'abord les workspaces du dépôt, puis Electron lance le serveur local et affiche son interface dans une fenêtre sécurisée. Les dépendances et le fichier de verrouillage dédiés sont dans `apps/desktop`. Les données SQLite sont placées dans le dossier de données utilisateur géré par Electron. La fermeture de la dernière fenêtre arrête le serveur embarqué.