# Qualité et intégration continue

## Contrôles de chaque changement

Le workflow CI exécute les contrôles existants (lint, typage, tests Vitest, build et audit npm) sous Linux et Windows. La matrice Linux vérifie Node.js 22 et 22.13.0 ; Windows vérifie Node.js 22. Le parcours navigateur Playwright utilise Chromium, un serveur local et une base SQLite temporaires, ainsi qu'un fournisseur fictif. Il ne nécessite aucune clé API. Le test d'intégration HTTP couvre création d'équipe, proposition, approbation, exécution et conservation des données après redémarrage.

Le job « Verdict global » échoue si un des jobs dont il dépend échoue, est annulé ou ignoré. Pour bloquer réellement la fusion, configurer ce verdict comme contrôle obligatoire dans les règles GitHub de la branche. CodeQL étant exécuté dans un workflow séparé, ses contrôles doivent être rendus obligatoires séparément. Ne pas exposer de secrets aux workflows exécutant le code non fiable d'une pull request.

## SQLite

Les tests créent leurs propres bases temporaires. Le démarrage refuse notamment les schémas d'organisation dépourvus de tables, colonnes ou triggers requis ; cette vérification de présence ne constitue pas un contrôle exhaustif de l'intégrité de toute la base. La migration reste transactionnelle et n'essaie pas de réparer automatiquement une base incompatible. Avant tout diagnostic ou migration sur une base utilisateur, l'arrêter et en réaliser une sauvegarde cohérente.

## Évolution du projet

Pour chaque nouvelle fonctionnalité, ajouter des tests appropriés : logique et permissions déterministes, intégration HTTP, migration et conservation des données si le schéma évolue, et parcours navigateur si une interface correspondante existe. Faire dépendre le verdict des nouveaux jobs obligatoires. Ajouter les connecteurs externes simulés sans autoriser l'accès réseau ni les clés réelles aux tests de PR.

Les tests avec fournisseur réel restent volontaires et potentiellement facturables. Les campagnes Promptfoo, PyRIT, Garak et les scans dynamiques ne sont pas encore configurés. Ils doivent être évalués séparément sur une instance isolée et autorisée, avec données fictives et un budget surveillé, sans accès aux secrets depuis les PR non fiables. Les résultats automatisés ne garantissent pas l'absence de vulnérabilités.
