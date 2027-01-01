# Feuille de route backend

AgentFlow reste une application personnelle mono-utilisateur, exécutée localement. Un workspace est un espace d'organisation des données, pas un compte utilisateur ni une frontière de sécurité multi-tenant. Aucune interface graphique n'est nécessaire aux services ci-dessous.

## Ordre et critères de passage

1. **Persistance et reprise** : historique SQLite, messages des exécutions réussies et snapshots progressifs explicitement incomplets pour les exécutions échouées, arrêtées ou interrompues, consultation partielle des checkpoints, événements, récapitulatif des tokens déclarés, mémoire clé-valeur, migrations versionnées et reprise explicite. Un crash pendant un appel modèle ou un outil ne permet pas de garantir le résultat de l'opération en cours ; l'API expose donc le dernier historique durable avec `complete: false`, sans le présenter comme exhaustif. La mémoire est un stockage à portées logiques sans contrôle d'accès ni injection automatique dans les agents. Les checkpoints récents conservent les compteurs de tokens, outils, transferts et durée ; toute reprise exige désormais un checkpoint sûr et l'absence d'activité postérieure susceptible d'avoir consommé des ressources ou produit des effets externes, avec ou sans budget. Les effets externes ne sont ni annulés ni garantis exactement une fois. À terminer : validation réelle des fournisseurs conservés.
2. **Permissions et approbations** : registre d'outils, règles explicites par agent et contexte, demandes d'approbation persistées et décisions auditables. Refuser par défaut les opérations non autorisées ; aucune exécution avant décision. Reprise et annulation doivent rester sûres après redémarrage.
3. **Organisation** : workspaces, organisations, départements, équipes, identité et état des agents, responsables et hiérarchie. Les références et rattachements sont vérifiés au niveau métier et en base ; la hiérarchie impose l'ordre organisation → département → équipe. Les données d'organisation et profils sont isolés par workspace. Limites : les routes historiques agents/exécutions/mémoire ne sont pas encore filtrées par workspace ; spécialité et personnalité sont stockées sans injection automatique dans les instructions.
4. **Missions et délégation** : objectifs, missions, tâches, affectations, dépendances et états persistés. Le coordinateur CEO planifie et délègue au moyen des mêmes règles de permission ; les limites de tours et de délégation restent explicites.
5. **Intelligence collective** : mémoires partagées à portée explicite, discussions structurées, critiques croisées, provenance et synthèse des contributions. Les informations et outils accessibles restent limités à leur contexte autorisé.
6. **Simulation Lab** : scénarios versionnés, environnement isolé des effets réels, jeux d'évaluation et comparaison de résultats, qualité et consommation. Une simulation n'autorise pas implicitement l'accès aux systèmes réels ; les prix doivent provenir d'une grille versionnée et être signalés comme estimations.
7. **Évolution des agents** : propositions de nouvelles versions, comparaison sur des scénarios, validation explicite et possibilité de retour arrière. Une proposition ne modifie pas automatiquement les instructions en production.
8. **Agents prédictifs** : planification durable, surveillance de sources autorisées, détection et alertes. Définir les reprises après interruption, les doublons, les limites de fréquence et les délais de rétention.
9. **Digital Twin** : agent personnel, mémoire propre, synthèses et coordination au-dessus des workspaces explicitement autorisés ; toute action reste soumise aux permissions et approbations applicables.

## Organisation : API (étape 3)

La migration SQLite v4 ajoute `workspaces`, `org_units` et `agent_profiles`. Les unités sont créées sous `/api/workspaces/:workspaceId/units` avec `kind` égal à `organization`, `department` ou `team`. Une organisation est racine, un département exige une organisation parente et une équipe exige un département parent. Les modifications de parent ne sont pas exposées : les cycles ne peuvent donc pas être introduits par l'API.

Exemple de création d'une hiérarchie et d'affectation d'un agent existant :

```http
POST /api/workspaces
Content-Type: application/json

{"name":"Produit"}
```

```http
POST /api/workspaces/:workspaceId/units
Content-Type: application/json

{"kind":"organization","name":"Ingénierie"}
```

Créer ensuite un département avec `{"kind":"department","name":"Plateforme","parentId":"<organizationId>"}`, puis une équipe avec `{"kind":"team","name":"API","parentId":"<departmentId>"}`. L'agent doit déjà exister via l'API d'agents :

```http
PUT /api/workspaces/:workspaceId/agents/:agentId
Content-Type: application/json

{"role":"Responsable API","specialty":"TypeScript","personality":"Méthodique","teamId":"<teamId>"}
```

Le profil affecté à cette équipe peut ensuite être défini comme responsable via `PATCH /api/workspaces/:workspaceId/units/:teamId` avec `{"leadAgentId":"<agentId>"}`. Lire l'organigramme avec `GET /api/workspaces/:workspaceId/chart`. Les workspaces et unités se consultent, se modifient avec `PATCH` et se suppriment avec `DELETE`; une suppression d'un parent non vide renvoie `409`.

Limites connues : l'API n'ajoute pas encore de membres d'équipe multiples (un profil est rattaché à zéro ou une équipe), et le workspace est une portée d'organisation, pas une frontière de sécurité pour les routes historiques ni un tenant authentifié. Les données SQLite restent en clair.

## Principes transversaux

- Séparer les contrats métier, services d'orchestration, adaptateurs de persistance et routes HTTP. Versionner les schémas SQLite et tester les migrations avec des bases existantes.
- Associer les événements, checkpoints et tâches à des identifiants stables ; définir leurs transitions et leur comportement après panne avant de permettre plusieurs workers. Les effets externes ne sont pas automatiquement annulés ni garantis exactement une fois.
- Garder les clés dans le coffre système, jamais dans les événements ni les journaux. Les données SQLite sont actuellement en clair ; protéger le fichier, ses sauvegardes et l'accès local. Ne pas exposer l'API locale sur le réseau.
- Borner les entrées, la concurrence et les ressources ; rendre les erreurs non sensibles, tester les pannes et conserver des traces d'audit adaptées. Une absence d'usage fournisseur ne signifie pas une consommation nulle et un budget logiciel n'est pas une garantie de facturation.
- Exposer des API testables indépendamment du dashboard. L'authentification, les comptes et l'isolation multi-tenant ne font pas partie du périmètre actuel.
