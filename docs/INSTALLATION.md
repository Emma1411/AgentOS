# Installation et démarrage

## Prérequis

- Node.js 22.13.0 ou supérieur et npm. `node:sqlite` peut encore être signalé comme expérimental selon la version de Node.js.
- Un accès réseau pour installer les dépendances ; une clé de fournisseur n'est pas nécessaire pour démarrer.

Depuis la racine du dépôt :

```powershell
npm ci
```

## Démarrage local

Dans un premier terminal, depuis la racine :

```powershell
npm run dev --workspace @agent-ia/server
```

Dans un second terminal, depuis la racine :

```powershell
npm run dev --workspace @agent-ia/dashboard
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

Electron est volontairement hors des workspaces npm : son installation n'est pas requise pour développer le serveur ou le dashboard. Pour installer et lancer l'application de bureau :

```powershell
Set-Location apps/desktop
npm install
npm start
```

Le script `prestart` construit d'abord les workspaces du dépôt, puis Electron lance le serveur local et affiche son interface dans une fenêtre sécurisée. Les dépendances et le fichier de verrouillage dédiés sont dans `apps/desktop`. Les données SQLite sont placées dans le dossier de données utilisateur géré par Electron. La fermeture de la dernière fenêtre arrête le serveur embarqué.