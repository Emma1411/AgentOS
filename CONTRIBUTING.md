# Contribuer à AgentFlow

Merci de contribuer ! Pour une évolution importante, décrivez d'abord le besoin dans une issue afin de faciliter la discussion. Pour une vulnérabilité, suivez plutôt la [procédure privée de sécurité](SECURITY.md).

## Préparer son environnement

Installez Node.js 22.13.0 ou supérieur et npm, puis installez les dépendances depuis la racine avec `npm ci`. Electron est hors des workspaces : son manifeste et son verrouillage séparé ne changent que pour contribuer à l'application de bureau. Les instructions de lancement, les tests et la CI sont détaillés dans le [guide de développement](docs/DEVELOPMENT.md).

## Proposer un changement

1. Travaillez sur une branche dédiée et limitez la pull request à un objectif identifiable.
2. Adaptez les tests et la documentation au comportement effectivement modifié. Pour une évolution de la base, prévoyez une migration compatible et consultez le [guide de persistance](docs/DATABASE.md).
3. Depuis la racine, exécutez `npm run check` : lint, typage, tests et build. Selon le changement, ajoutez les tests navigateur ou les autres vérifications décrites dans le guide de développement. Les essais de fournisseurs réels sont facultatifs et peuvent être facturés.
4. Ouvrez une pull request en remplissant le modèle : objectif, méthode de test, conséquences sur la sécurité et les dépendances. Indiquez toute vérification non exécutée ou limitation connue.

Ne publiez jamais de clés, secrets ou données personnelles dans les issues, les tests ou les journaux. Justifiez les nouvelles dépendances et examinez leurs licences et leurs risques. Préservez les mentions de copyright, licences et attributions applicables et signalez les modifications apportées au code tiers : voir [LICENSE](LICENSE) et [NOTICE](NOTICE).

Les contrôles CI complètent la revue ; leur réussite ne garantit pas à elle seule l'absence de vulnérabilités.