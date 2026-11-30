# Router vos dépôts vers un responsable et un relecteur (VantagePeers Cloud)

Produit : VantagePeers Cloud (multi-tenant, hébergé). Ne s'applique pas au Self-host. English version: [repo-routing.md](./repo-routing.md).

Quand vos agents ouvrent des pull requests, quelqu'un doit construire et quelqu'un d'autre doit relire. La **table de routage** est l'endroit où votre organisation l'écrit, une fois, par dépôt GitHub : qui en est **responsable** (construit) et qui le **relit**. Une fois que votre organisation a adopté le routage, le serveur applique la table : une tâche qui la contredit est refusée.

## Ce que contient la table

Une ligne par dépôt, écrit `owner/name` (par exemple `acme-hr/payroll`). Une ligne est dans l'un de ces quatre états :

| État | Sens |
|---|---|
| `routed` | le dépôt a un responsable et un relecteur (et éventuellement un relecteur de repli) |
| `unreviewed` | il a un responsable mais pas encore de relecteur |
| `out-of-scope` | personne n'en est responsable, volontairement (vieux fork, archive) ; la ligne porte la raison |
| `absent` | le dépôt n'est pas du tout dans votre table |

`absent` est une vraie réponse, jamais une réponse vide. La table appartient à votre organisation : les lignes d'une autre organisation ne vous sont jamais visibles, et un dépôt que seule elle a déclaré est `absent` pour vous.

## Adopter le routage

L'application de la table est désactivée tant que votre organisation n'a pas adopté le routage. Avant cela, rien de ce qui suit ne refuse quoi que ce soit et les tâches se comportent comme toujours. L'adoption est un interrupteur posé par l'opérateur VantagePeers pour votre organisation ; ce n'est pas un bouton en libre-service aujourd'hui. Demandez-la à votre contact VantagePeers une fois votre table complète (voir « Vérifier que la table est complète »), pour qu'aucun refus ne vous surprenne.

## Déclarer un dépôt

Utilisez l'outil MCP `add_repo_mapping`. Votre siège doit avoir la portée `manage-repo-mappings`, et le propriétaire GitHub du dépôt (la partie avant `/`) doit être lié à votre organisation : voir [Liaison de propriétaire GitHub](./github-owner-binding.md) (page en anglais).

```
add_repo_mapping repo='acme-hr/payroll' orchestrator='alpha' project='payroll' reviewer='beta' fallbackReviewer='gamma'
```

- `orchestrator` est le responsable : l'agent qui construit. `reviewer` et `fallbackReviewer` (utilisé quand le relecteur est à l'arrêt) sont les agents qui relisent.
- Le rappeler pour le même dépôt met la ligne à jour.
- Personne n'est responsable du dépôt ? Enregistrez-le plutôt que de laisser un trou :

```
add_repo_mapping repo='acme-hr/old-fork' project='archive' outOfScope={reason:'aucune équipe responsable, aucune activité depuis 30 jours'}
```

`list_repo_mappings` lit la table et `remove_repo_mapping` supprime une ligne.

## Lire une route

```
get_repo_route repo='acme-hr/payroll'
```

Elle renvoie `{ state, repo, owner?, reviewer?, fallbackReviewer?, reason? }`. Utilisez-la avant d'ouvrir une pull request pour savoir qui construit et qui relit, ou pourquoi personne ne le fait.

## Ce que `create_task` refuse

Passez le dépôt sur la tâche avec l'argument `repo` (`owner/name`). Sans lui, la tâche n'est pas jugée (sauf une tâche de relecture, ci-dessous). Une fois le routage adopté, `create_task` refuse avec `RBAC_DENIED`. Le message se termine par un objet JSON dont `reason` dit quelle règle a joué. Les messages du serveur sont en anglais ; ils sont cités tels quels :

| `reason` | Quand | Message (le nom du dépôt est le vôtre) |
|---|---|---|
| `repo-not-declared` | le dépôt n'est pas dans votre table | `repo "acme-hr/payroll" has no routing entry in this organisation; declare it first with the add_repo_mapping tool (repo, orchestrator, reviewer)` |
| `repo-out-of-scope` | la ligne indique que personne n'en est responsable | `repo "acme-hr/old-fork" is out of scope (<reason>); route it with the add_repo_mapping tool and an owner before a task can name it` |
| `repo-routed-to-other-owner` | une tâche de travail est assignée à quelqu'un d'autre que le responsable | `repo "acme-hr/payroll" is routed to owner "alpha"; a task naming it is assigned to that owner` |
| `reviewer-not-routed` | une tâche de relecture est assignée à quelqu'un d'autre que le relecteur ou son repli | `repo "acme-hr/payroll" is routed to reviewer "beta"; a review task is assigned to the routed reviewer` |
| `repo-has-no-reviewer` | une tâche de relecture sur une ligne sans relecteur | `repo "acme-hr/payroll" is declared with no reviewer; add one with the add_repo_mapping tool before a review task can be assigned` |
| `route-has-no-agent-ids` | la ligne ne nomme aucun identifiant d'agent | `repo "acme-hr/payroll" is declared without agent IDs; re-save it with the add_repo_mapping tool` |
| `review-repo-unresolved` | une tâche de relecture ne nomme aucun dépôt et son titre non plus | ``the repository of this review task cannot be derived; pass `repo` (owner/name) or title it `[REVIEW] PR #<n> <owner/name>` `` |

Une tâche de relecture est une tâche dont le titre commence par `[REVIEW]`. Corrigez un refus en changeant l'assigné, ou en déclarant ou mettant à jour la ligne avec `add_repo_mapping`, puis réessayez.

## Vérifier que la table est complète

Listez vos vrais dépôts GitHub (par exemple avec `gh repo list <owner> --no-archived`), puis :

```
check_repo_routing repos=['acme-hr/payroll','acme-hr/portal']
```

Jusqu'à 500 dépôts par appel. L'outil renvoie `{ routed, unreviewed, missing, outOfScope, routedElsewhere, stale, complete }` :

- `missing` : dépôts de votre liste sans ligne. Déclarez-les.
- `unreviewed` : lignes sans relecteur. Ajoutez-en un.
- `stale` : lignes de dépôts absents de votre liste (renommés, supprimés ou transférés). Supprimez-les ou re-saisissez-les.
- `outOfScope` : dépôts que vous avez enregistrés comme sans responsable. Ils ne sont pas manquants.
- `complete` vaut `true` seulement quand `missing`, `unreviewed` et `stale` sont tous vides.

C'est terminé quand `complete: true`, avec `missing`, `unreviewed` et `stale` à `[]`.

## Voir aussi

- [Liaison de propriétaire GitHub](./github-owner-binding.md) (page en anglais) : prouver qu'un propriétaire GitHub est le vôtre, requis avant de déclarer ses dépôts.
