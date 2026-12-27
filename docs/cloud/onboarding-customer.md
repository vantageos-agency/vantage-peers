# VantagePeers Cloud — Customer Onboarding Guide / Guide d'intégration client

**Scope:** VantagePeers **Cloud** (multi-tenant). Self-host is a separate product documented under `docs/getting-started/`. Do not cross-apply these instructions.

**Operator provision (replaces the hand chain):** `oauth:provisionOrganization` creates the org mapping and each orchestrator seat (`client_id` / `client_secret` / access + refresh token returned **once**). DCR self-registration does not attach an organisation.

1. **Primary: the operator, from the dashboard, with his own verified Clerk session.** The signed-in caller must be `org:admin` of the operator organisation (the active mapping with `orgKind: "operator"`). The dashboard calls `useMutation(api.oauth.provisionOrganization)` from a click handler with `{ clerkOrgSlug, clerkOrgId, displayName, orchestrators: [{ name }] }` and **no `callerToken`**. `clerkOrgId` is the organisation's permanent Clerk org ID (`org_...`) and is REQUIRED: without it, or with a malformed one, the call is refused (`CLERK_ORG_ID_REQUIRED` / `CLERK_ORG_ID_INVALID`) and nothing is written; an ID another organisation already holds is refused (`CLERK_ORG_ID_TAKEN`). The "New organisation" button is shown only when `oauth:canCreateOrganization` answers `{ allowed: true }`. It creates a new org with `orgKind: "client"` only when no mapping exists yet for that slug; it never re-provisions or touches an existing org, and the operator org's own slug is not creatable. The returned one-time secrets are shown once for the operator to hand to the client; never log them. Refusals are `RBAC_DENIED` with a `reason` (`anonymous`, `no-organisation`, `caller-org-not-operator`, `operator-member-not-admin`, `slug-is-operator-org`, `slug-already-mapped`).
2. **Fallback: the MCP admin route**, `POST /admin/organizations` with the master bearer in the `Authorization` header. The MCP server then calls `oauth:provisionOrganizationAsService` with its own service-account identity; that door accepts no other caller. No Convex function takes the master secret as an argument here: `callerToken` authorises nothing on `oauth:provisionOrganization` and will be removed from it.
3. **Existing org:** an `org:admin` of that same org may re-provision (replay returns null secrets); any other caller is refused.

**Produit concerné :** VantagePeers **Cloud** (multi-tenant). Le self-host est un produit séparé documenté sous `docs/getting-started/`. Ne pas appliquer ces instructions au self-host.

**Provisionnement opérateur (remplace la chaîne manuelle) :** `oauth:provisionOrganization` crée le mapping d'organisation et chaque seat d'orchestrateur (`client_id` / `client_secret` / access token + refresh token renvoyés **une seule fois**). L'auto-enregistrement DCR ne rattache aucune organisation.

1. **Voie principale : l'opérateur, depuis le dashboard, avec sa propre session Clerk vérifiée.** L'appelant connecté doit être `org:admin` de l'organisation opérateur (le mapping actif avec `orgKind: "operator"`). Le dashboard appelle `useMutation(api.oauth.provisionOrganization)` depuis un gestionnaire de clic avec `{ clerkOrgSlug, clerkOrgId, displayName, orchestrators: [{ name }] }` et **sans `callerToken`**. `clerkOrgId` est l'identifiant Clerk permanent de l'organisation (`org_...`) et est OBLIGATOIRE : sans lui, ou avec un identifiant mal formé, l'appel est refusé (`CLERK_ORG_ID_REQUIRED` / `CLERK_ORG_ID_INVALID`) et rien n'est écrit ; un identifiant déjà porté par une autre organisation est refusé (`CLERK_ORG_ID_TAKEN`). Le bouton « Nouvelle organisation » n'est affiché que si `oauth:canCreateOrganization` répond `{ allowed: true }`. L'appel crée une nouvelle organisation avec `orgKind: "client"` uniquement si aucun mapping n'existe encore pour ce slug ; il ne re-provisionne ni ne touche jamais une organisation existante, et le slug de l'organisation opérateur n'est pas créable. Les secrets à usage unique renvoyés sont affichés une fois pour que l'opérateur les remette au client ; ne jamais les journaliser. Les refus sont des `RBAC_DENIED` avec un `reason` (`anonymous`, `no-organisation`, `caller-org-not-operator`, `operator-member-not-admin`, `slug-is-operator-org`, `slug-already-mapped`).
2. **Repli : la route d'administration du MCP**, `POST /admin/organizations`, avec le bearer master dans l'en-tête `Authorization`. Le serveur MCP appelle alors `oauth:provisionOrganizationAsService` avec sa propre identité de compte de service ; cette porte n'accepte aucun autre appelant. Aucune fonction Convex ne prend ici le secret master en argument : `callerToken` n'autorise rien sur `oauth:provisionOrganization` et en sera retiré.
3. **Organisation existante :** un `org:admin` de cette même organisation peut la re-provisionner (le rejeu renvoie des secrets nuls) ; tout autre appelant est refusé.

---

## Table of contents / Table des matières

1. [Prerequisites — ChatGPT custom connector / Prérequis — Connecteur personnalisé ChatGPT](#1-prerequisites--chatgpt-custom-connector)
2. [Prerequisites — Claude.ai custom skill / Prérequis — Skill personnalisée Claude.ai](#2-prerequisites--claudeai-custom-skill)
3. [Smoke test cheatsheet post-onboarding / Antisèche de tests post-intégration](#3-smoke-test-cheatsheet-post-onboarding)
4. [Credentials lifecycle doctrine / Doctrine cycle de vie des identifiants](#4-credentials-lifecycle-doctrine)
5. [Troubleshooting / Dépannage](#5-troubleshooting)
6. [Connecting as a person: sign in, pick the organisation, approve / Connexion en tant que personne : se connecter, choisir l'organisation, approuver](#6-connecting-as-a-person-sign-in-pick-the-organisation-approve)

---

## 1. Prerequisites — ChatGPT custom connector

### EN

Before using VantagePeers Cloud through ChatGPT, the connector must be authorized with write-batch tool permissions. This is a one-time setup performed by the account owner.

**Step 1 — Add the connector**

1. Connect ChatGPT by following [Connect your assistants](./connect-assistants.md#chatgpt). The steps are not repeated here; that page also covers the agent choice at consent.

**Step 2 — Allow batch ECRITURE tools**

After adding the connector, ChatGPT surfaces a permissions dialog. You must explicitly allow the batch-write tools for full functionality:

- Toggle on: **Batch write operations** (includes `store_memory`, `create_task`, `send_message`, `create_briefing_note`).
- Without this toggle, read-only tools work but any write attempt returns a permissions error inside ChatGPT.

> Screenshot placeholder: `docs/cloud/img/chatgpt-allow-batch-write.png`
> Capture this screen during your onboarding session and add it to this path.

**Step 3 — Verify identity via whoami**

Once the connector is active, run the following prompt in ChatGPT:

```
Who am I on VantagePeers?
```

The `whoami` tool (shipped in PR #661, commit `5231811`) will return:

- `suggested_orchestrator_id` — your identity anchor for all future operations.
- `scope_profile_name` — the permission set your token carries.
- `namespaceReadPrefixes` — the namespaces you can read from.
- `writableNamespaces` / `default_write_namespace` — where you can write; `store_memory` and `store_episode` with no `namespace` write in `default_write_namespace` (a signed-in person: `team/<org>`).

Save the `suggested_orchestrator_id` value. You will not need to re-enter it manually — the connector uses it automatically from this point forward.

---

### FR

Avant d'utiliser VantagePeers Cloud via ChatGPT, le connecteur doit être autorisé avec les permissions d'outils d'écriture par lot. Cette configuration est effectuée une seule fois par le propriétaire du compte.

**Étape 1 — Ajouter le connecteur**

1. Connectez ChatGPT en suivant [Connecter vos assistants](./connect-assistants.fr.md#chatgpt). Ne recopiez pas les étapes ici ; la page indique aussi le choix de l'agent au consentement.

**Étape 2 — Autoriser les outils ECRITURE en lot**

Après l'ajout du connecteur, ChatGPT affiche une boîte de dialogue de permissions. Vous devez explicitement autoriser les outils d'écriture en lot pour la fonctionnalité complète :

- Activer : **Opérations d'écriture par lot** (inclut `store_memory`, `create_task`, `send_message`, `create_briefing_note`).
- Sans cette activation, les outils en lecture seule fonctionnent mais toute tentative d'écriture renvoie une erreur de permissions dans ChatGPT.

> Emplacement de capture d'écran : `docs/cloud/img/chatgpt-allow-batch-write.png`
> Capturez cet écran lors de votre session d'intégration et ajoutez-la à ce chemin.

**Étape 3 — Vérifier l'identité via whoami**

Une fois le connecteur actif, exécutez la commande suivante dans ChatGPT :

```
Qui suis-je sur VantagePeers ?
```

L'outil `whoami` (livré dans PR #661, commit `5231811`) retournera :

- `suggested_orchestrator_id` — votre ancre d'identité pour toutes les opérations futures.
- `scope_profile_name` — l'ensemble de permissions que porte votre token.
- `namespaceReadPrefixes` — les namespaces que vous pouvez lire.
- `writableNamespaces` / `default_write_namespace` — où vous pouvez écrire ; `store_memory` et `store_episode` sans `namespace` écrivent dans `default_write_namespace` (une personne connectée : `team/<org>`).

Sauvegardez la valeur `suggested_orchestrator_id`. Vous n'aurez pas besoin de la ressaisir manuellement — le connecteur l'utilise automatiquement à partir de ce moment.

---

## 2. Prerequisites — Claude.ai custom skill

### EN

VantagePeers Cloud integrates with Claude.ai via a custom skill. The critical design principle: **identity is baked into the skill at creation time**. The skill discovers its own orchestrator identity automatically via `whoami` — it never prompts the end-user for an `orchestrator_id`.

**Step 1 — Define the custom skill in Claude.ai**

1. Connect Claude by following [Connect your assistants](./connect-assistants.md#claude-use-the-plugin-not-a-bare-connector). The steps are not repeated here.

**Step 2 — Bake identity into the skill at creation**

The skill system prompt or initialization block must call `whoami` on startup and use the result as the identity context. Do not hard-code an `orchestrator_id` as a literal string — derive it from `whoami` output at runtime.

Required fields discovered via `whoami` and used automatically:

| Field | Source | Usage |
|---|---|---|
| `suggested_orchestrator_id` | `whoami` output | Identity anchor for all task, message, and memory operations |
| `scope_profile_name` | `whoami` output | Informational — displayed in skill context; not re-injected |
| `namespaceReadPrefixes` | `whoami` output | Scopes `list_memories` + `recall` calls automatically |

**Skill initialization template:**

```
On startup, call the `whoami` tool to discover identity.
Use the returned `suggested_orchestrator_id` as the orchestrator identity for all subsequent operations.
Use `namespaceReadPrefixes` to scope all memory queries.
Do not ask the user for their orchestrator_id — it is auto-resolved.
```

**Step 3 — Verify the skill resolves identity without prompting**

After creating the skill, open a new conversation and type:

```
Hi, check who I am on VantagePeers.
```

The skill must call `whoami`, return the `suggested_orchestrator_id`, and proceed without asking you for any identifier.

**Step 4 — Forbidden anti-pattern**

Do NOT configure the skill to ask the user for their `orchestrator_id` at runtime. This pattern surfaced as a blocking UX friction during a pilot deployment: users were interrupted mid-workflow by an identity prompt that the skill should have resolved automatically via `whoami`.

```
# BAD — prompts user at runtime
"Please enter your orchestrator_id to continue."

# GOOD — auto-resolves via whoami
whoami → use suggested_orchestrator_id transparently
```

The `whoami` tool (PR #661, commit `5231811`) was shipped specifically to eliminate this friction class.

---

### FR

VantagePeers Cloud s'intègre à Claude.ai via une skill personnalisée. Le principe de conception critique : **l'identité est intégrée dans la skill au moment de sa création**. La skill découvre son identité d'orchestrateur automatiquement via `whoami` — elle ne demande jamais à l'utilisateur final son `orchestrator_id`.

**Étape 1 — Définir la skill personnalisée dans Claude.ai**

1. Connectez Claude en suivant [Connecter vos assistants](./connect-assistants.fr.md#claude-utiliser-le-plugin-pas-un-connecteur-nu). Ne recopiez pas les étapes ici.

**Étape 2 — Intégrer l'identité dans la skill à la création**

Le prompt système ou le bloc d'initialisation de la skill doit appeler `whoami` au démarrage et utiliser le résultat comme contexte d'identité. Ne codez pas en dur un `orchestrator_id` — dérivez-le de la sortie `whoami` à l'exécution.

Champs découverts via `whoami` et utilisés automatiquement :

| Champ | Source | Usage |
|---|---|---|
| `suggested_orchestrator_id` | Sortie `whoami` | Ancre d'identité pour toutes les opérations de tâches, messages et mémoires |
| `scope_profile_name` | Sortie `whoami` | Informatif — affiché dans le contexte de la skill ; non ré-injecté |
| `namespaceReadPrefixes` | Sortie `whoami` | Cadre automatiquement les appels `list_memories` + `recall` |

**Modèle d'initialisation de skill :**

```
Au démarrage, appelez l'outil `whoami` pour découvrir l'identité.
Utilisez le `suggested_orchestrator_id` retourné comme identité d'orchestrateur pour toutes les opérations suivantes.
Utilisez `namespaceReadPrefixes` pour cadrer toutes les requêtes mémoire.
Ne demandez pas à l'utilisateur son orchestrator_id — il est résolu automatiquement.
```

**Étape 3 — Vérifier que la skill résout l'identité sans solliciter l'utilisateur**

Après avoir créé la skill, ouvrez une nouvelle conversation et tapez :

```
Bonjour, vérifie qui je suis sur VantagePeers.
```

La skill doit appeler `whoami`, retourner le `suggested_orchestrator_id`, et continuer sans vous demander aucun identifiant.

**Étape 4 — Anti-pattern interdit**

Ne configurez PAS la skill pour demander à l'utilisateur son `orchestrator_id` à l'exécution. Ce pattern est apparu comme une friction UX bloquante lors d'un déploiement pilote : les utilisateurs étaient interrompus en plein flux de travail par une invite d'identité que la skill aurait dû résoudre automatiquement via `whoami`.

```
# MAUVAIS — sollicite l'utilisateur à l'exécution
"Veuillez saisir votre orchestrator_id pour continuer."

# BON — résolution automatique via whoami
whoami → utilise suggested_orchestrator_id de manière transparente
```

L'outil `whoami` (PR #661, commit `5231811`) a été livré spécifiquement pour éliminer cette classe de friction.

---

## 3. Smoke test cheatsheet post-onboarding

### EN

After completing connector setup, run the following 10 prompts in order to verify the full tool surface. Each prompt lists the expected tool invoked and the expected outcome. If any prompt fails, see §5 Troubleshooting before proceeding.

> These prompts are client-agnostic. Run them from ChatGPT, Claude.ai, or any MCP-compatible client.

| # | Prompt | Tool called | Expected outcome |
|---|---|---|---|
| 1 | "Hi, who am I?" | `whoami` | Returns `suggested_orchestrator_id` + `scope_profile_name` + `namespaceReadPrefixes`. No error. |
| 2 | "Save this note: 'Welcome to VantagePeers'" | `store_memory` | Returns a memory `_id`. Confirm the note was stored. |
| 3 | "Recall what I just saved" | `recall` (query="welcome") | Returns the note saved in step 2. Content matches. |
| 4 | "Send a message to [a peer in your allow list] saying hello" | `send_message` | Returns a message `_id`. No permission error. |
| 5 | "Check my messages" | `check_messages` | Lists the message sent in step 4 (among any others). |
| 6 | "Create a task titled 'Smoke test verification'" | `create_task` | Returns a task `_id`. |
| 7 | "List my tasks" | `list_tasks` | Returns the task created in step 6. Title matches. |
| 8 | "Write a briefing note titled 'Onboarding complete'" | `create_briefing_note` | Returns a briefing note `_id`. |
| 9 | "What's in my namespace?" | `list_memories` | Returns memories scoped to `namespaceReadPrefixes` from `whoami`. Includes the note from step 2. |
| 10 | "Mark the message from step 5 as read" | `mark_as_read` | Returns confirmation. Subsequent `check_messages` does not re-surface the same message as unread. |

**PASS criteria:** all 10 prompts return expected outcomes with no auth errors, no scope errors, and no tool-not-found errors.

If any prompt returns `Forbidden`, `Bearer expired`, or `tool requires field`, see §5 before escalating.

---

### FR

Après avoir terminé la configuration du connecteur, exécutez les 10 invites suivantes dans l'ordre pour vérifier la surface complète des outils. Chaque invite liste l'outil invoqué attendu et le résultat attendu. Si une invite échoue, consultez §5 Dépannage avant de continuer.

> Ces invites sont indépendantes du client. Exécutez-les depuis ChatGPT, Claude.ai, ou tout client compatible MCP.

| # | Invite | Outil appelé | Résultat attendu |
|---|---|---|---|
| 1 | "Bonjour, qui suis-je ?" | `whoami` | Retourne `suggested_orchestrator_id` + `scope_profile_name` + `namespaceReadPrefixes`. Aucune erreur. |
| 2 | "Enregistre cette note : 'Bienvenue sur VantagePeers'" | `store_memory` | Retourne un `_id` de mémoire. Confirme que la note a été stockée. |
| 3 | "Rappelle-moi ce que je viens de sauvegarder" | `recall` (query="bienvenue") | Retourne la note sauvegardée à l'étape 2. Le contenu correspond. |
| 4 | "Envoie un message à [un peer de ta liste autorisée] en disant bonjour" | `send_message` | Retourne un `_id` de message. Aucune erreur de permission. |
| 5 | "Vérifie mes messages" | `check_messages` | Liste le message envoyé à l'étape 4 (parmi d'éventuels autres). |
| 6 | "Crée une tâche intitulée 'Vérification smoke test'" | `create_task` | Retourne un `_id` de tâche. |
| 7 | "Liste mes tâches" | `list_tasks` | Retourne la tâche créée à l'étape 6. Le titre correspond. |
| 8 | "Rédige une note de briefing intitulée 'Intégration terminée'" | `create_briefing_note` | Retourne un `_id` de note de briefing. |
| 9 | "Qu'est-ce qu'il y a dans mon namespace ?" | `list_memories` | Retourne les mémoires cadrées sur les `namespaceReadPrefixes` issus de `whoami`. Inclut la note de l'étape 2. |
| 10 | "Marque le message de l'étape 5 comme lu" | `mark_as_read` | Retourne une confirmation. Un `check_messages` ultérieur ne ressort plus le même message comme non lu. |

**Critères PASS :** les 10 invites retournent les résultats attendus sans erreur d'authentification, d'autorisation, ou d'outil introuvable.

Si une invite retourne `Forbidden`, `Bearer expired`, ou `tool requires field`, consultez §5 avant d'escalader.

---

## 4. Credentials lifecycle doctrine

### EN

**DOCTRINE: credentials minted at onboarding are stable for life.**

The client ID, client secret, and refresh token issued to you at onboarding are permanent. You will never be asked to re-paste them into your connector configuration during normal operation.

| Scenario | What happens | Customer action required |
|---|---|---|
| Normal daily use | Token auto-refreshes via `/token` endpoint using stored refresh token | None |
| Scope change by operator | Operator runs `patchClientScopeAndRefreshTokens` (commit `a446517`) — scope is updated server-side, refresh tokens preserved | None — reconnect is automatic |
| Force access-token rotation by operator | Operator runs `revokeAccessTokensOnly` (commit `aaf7da2`) — access tokens revoked, refresh tokens preserved; connector auto-re-authenticates on next call | None — connector handles it transparently |
| OAuth client full re-registration | Only in rare emergency (key compromise). Operator will contact you with new credentials | Re-paste credentials once, then stable again |

**No re-paste during operation.** If your connector ever prompts you to re-enter credentials mid-session, that is a connector configuration issue — not a VantagePeers token expiry. Escalate to your operator.

**No swap during live demos.** Switching credentials mid-demo breaks the OAuth session. The architecture is designed so this is never necessary — operator-side admin endpoints handle all scope and rotation changes without customer involvement.

**Admin endpoints (operator-facing, cited for transparency):**

- `POST /admin/oauth/clients/:id/revoke-access-tokens-only` — revokes active access tokens while preserving refresh tokens. Clients auto-re-authenticate on the next call. Shipped in commit `aaf7da2`.
- `POST /admin/oauth/clients/:id/patch-scope` (via `patchClientScopeAndRefreshTokens`) — re-targets scope profile and refreshes tokens server-side without customer re-paste. Shipped in commit `a446517`.

**Reference:** A production pilot was successfully run end-to-end with zero customer re-paste, demonstrating these endpoints in production. Multiple scope profiles were active throughout without credential interruption.

---

### FR

**DOCTRINE : les identifiants créés lors de l'intégration sont stables à vie.**

Le client ID, le client secret et le refresh token qui vous ont été remis lors de l'intégration sont permanents. On ne vous demandera jamais de les recoller dans la configuration de votre connecteur pendant un usage normal.

| Scénario | Ce qui se passe | Action requise côté client |
|---|---|---|
| Usage quotidien normal | Le token se rafraîchit automatiquement via l'endpoint `/token` en utilisant le refresh token stocké | Aucune |
| Changement de scope par l'opérateur | L'opérateur exécute `patchClientScopeAndRefreshTokens` (commit `a446517`) — le scope est mis à jour côté serveur, les refresh tokens sont préservés | Aucune — la reconnexion est automatique |
| Rotation forcée des access-tokens par l'opérateur | L'opérateur exécute `revokeAccessTokensOnly` (commit `aaf7da2`) — les access tokens sont révoqués, les refresh tokens sont préservés ; le connecteur se ré-authentifie automatiquement au prochain appel | Aucune — le connecteur gère cela de manière transparente |
| Ré-enregistrement complet du client OAuth | Uniquement en cas d'urgence rare (compromission de clé). L'opérateur vous contactera avec de nouveaux identifiants | Recoller les identifiants une fois, puis stable à nouveau |

**Pas de re-paste pendant l'opération.** Si votre connecteur vous invite un jour à ressaisir des identifiants en cours de session, c'est un problème de configuration du connecteur — pas une expiration de token VantagePeers. Escaladez vers votre opérateur.

**Pas de swap pendant les démonstrations en direct.** Changer les identifiants en cours de démo interrompt la session OAuth. L'architecture est conçue pour que cela ne soit jamais nécessaire — les endpoints d'administration côté opérateur gèrent tous les changements de scope et de rotation sans implication du client.

**Endpoints d'administration (côté opérateur, cités pour transparence) :**

- `POST /admin/oauth/clients/:id/revoke-access-tokens-only` — révoque les access tokens actifs tout en préservant les refresh tokens. Les clients se ré-authentifient automatiquement au prochain appel. Livré dans le commit `aaf7da2`.
- `POST /admin/oauth/clients/:id/patch-scope` (via `patchClientScopeAndRefreshTokens`) — re-cible le scope profile et rafraîchit les tokens côté serveur sans re-paste côté client. Livré dans le commit `a446517`.

**Référence :** Un pilote de production a été exécuté de bout en bout avec zéro re-paste côté client, démontrant ces endpoints en production. Plusieurs scope profiles étaient actifs tout au long sans interruption des identifiants.

---

## 5. Troubleshooting

### EN

| Symptom | Cause | Resolution |
|---|---|---|
| `Forbidden: <tool> requires <field>=<scope_profile.name>` | Server-side scope-gate is blocking the tool — the token's scope profile does not include the required permission | **Customer must not attempt to fix this.** Escalate to your operator. The operator uses `patchClientScopeAndRefreshTokens` (commit `a446517`) to update the scope server-side. No credential change needed on your side. |
| `Bearer expired` / `Bearer revoked` (persistent, not self-healing) | Auto-refresh failed — the refresh token may have been rotated manually by the operator | Ask your operator to run `revokeAccessTokensOnly` (commit `aaf7da2`) to force a clean refresh cycle. Do not delete and re-add the connector. |
| `Skill asks for orchestrator_id` at runtime | The skill is outdated — it was configured before the `whoami` tool was available (PR #661, commit `5231811`) | Update the skill initialization prompt to call `whoami` at startup and use `suggested_orchestrator_id` automatically. See §2 Step 2 template above. |
| `Tool not found: whoami` | The MCP server version pre-dates commit `5231811` | Contact your operator to verify the server is running the latest build. |
| `list_memories` returns empty when data exists | The query is using a namespace outside `namespaceReadPrefixes` | Run `whoami` to retrieve the correct `namespaceReadPrefixes`, then scope your query accordingly. |
| Connector shows `Disconnected` in ChatGPT after a demo | Session was terminated during a credential swap attempt | Re-authorize using the original onboarding credentials. Do not generate new credentials — the originals remain valid. |

**Escalation path:** if none of the above resolutions apply, capture the exact error message and the output of `whoami`, and forward both to your operator. Do not share your `client_secret` or bearer token over email or chat.

---

### FR

| Symptôme | Cause | Résolution |
|---|---|---|
| `Forbidden: <outil> requires <field>=<scope_profile.name>` | La porte de scope côté serveur bloque l'outil — le scope profile du token n'inclut pas la permission requise | **Le client ne doit pas tenter de corriger cela.** Escaladez vers votre opérateur. L'opérateur utilise `patchClientScopeAndRefreshTokens` (commit `a446517`) pour mettre à jour le scope côté serveur. Aucun changement d'identifiant de votre côté. |
| `Bearer expired` / `Bearer revoked` (persistant, non auto-guéri) | Le rafraîchissement automatique a échoué — le refresh token a peut-être été roté manuellement par l'opérateur | Demandez à votre opérateur d'exécuter `revokeAccessTokensOnly` (commit `aaf7da2`) pour forcer un cycle de rafraîchissement propre. Ne supprimez pas et ne rajoutez pas le connecteur. |
| La skill demande l'`orchestrator_id` à l'exécution | La skill est obsolète — elle a été configurée avant que l'outil `whoami` soit disponible (PR #661, commit `5231811`) | Mettez à jour le prompt d'initialisation de la skill pour appeler `whoami` au démarrage et utiliser `suggested_orchestrator_id` automatiquement. Voir le modèle §2 Étape 2 ci-dessus. |
| `Tool not found: whoami` | La version du serveur MCP est antérieure au commit `5231811` | Contactez votre opérateur pour vérifier que le serveur tourne sur le build le plus récent. |
| `list_memories` retourne vide alors que des données existent | La requête utilise un namespace hors des `namespaceReadPrefixes` | Exécutez `whoami` pour récupérer les `namespaceReadPrefixes` corrects, puis cadrez votre requête en conséquence. |
| Le connecteur affiche `Déconnecté` dans ChatGPT après une démo | La session a été interrompue lors d'une tentative de swap d'identifiants | Ré-autorisez avec les identifiants d'intégration d'origine. Ne générez pas de nouveaux identifiants — les originaux restent valides. |

**Chemin d'escalade :** si aucune des résolutions ci-dessus ne s'applique, capturez le message d'erreur exact et la sortie de `whoami`, et transmettez les deux à votre opérateur. Ne partagez pas votre `client_secret` ou votre bearer token par e-mail ou messagerie instantanée.

---

## 6. Connecting as a person: sign in, pick the organisation, approve

### EN

Claude.ai, ChatGPT, Claude Code, Codex and any MCP client connect to VantagePeers Cloud through the same OAuth flow. The connection belongs to the PERSON who signs in and to ONE organisation that person belongs to. It never belongs to the client application.

**What the user sees**

1. Add the connector by following [Connect your assistants](./connect-assistants.md) (Claude via the plugin, ChatGPT, Grok). The client discovers the server and registers itself.
2. The browser opens VantagePeers **sign-in** (Clerk). Sign in with your own account. If you are already signed in, this step is skipped.
3. A **consent page** lists only the organisations you are a member of. Choose the organisation this connection may reach.
4. Press **Approve**. (**Deny** ends the request and issues nothing.) The page is required even when you belong to one organisation: it is what stops a client from obtaining access for someone who merely followed its link.
5. The browser returns to the client, which is now connected. Run `whoami`: it shows your organisation, not an anonymous app.

**What is guaranteed**

- No code is issued without a signed-in person, a chosen organisation of theirs, and an explicit approval.
- Only organisations the operator has provisioned (an active organisation mapping) are offered. An organisation that is not provisioned yields "no organisation": ask your operator.
- The access token lasts one hour and names you and the organisation. There is no refresh token on this flow; the client sends you through the same three steps again (the sign-in step is silent while your session lasts).
- A client that replays an authorization code is refused and the token its first redemption issued is revoked.
- Your organisation role travels with the token: a viewer can read but every write tool is refused unless the role is on the organisation's writer-role list (or the fleet default list).

**Writing in your own name**

A connected person writes as itself. Leave the acting field empty (`createdBy`, `from`, `callerOrchestrator`): the call acts as `user:<your account id>`, read from your connection, inside the organisation you approved. The same name is recorded when you act from the dashboard.

- Covered tools: `create_task`, `update_task`, `start_task`, `complete_task`, `send_message`, `create_mission`, `update_mission`.
- Your role must be on the writer-role list; a viewer is refused `role-not-writer`.
- Naming an agent needs that agent's credential (`AGENT_CREDENTIAL_REQUIRED` without it). Naming another person is refused `PERSON_ACTS_AS_ITSELF`.
- Every other write tool that takes an acting name has no door for a person and answers `PERSON_NO_HUMAN_DOOR`.
- Cancelling or deleting stays reserved to `org:admin`, as on the dashboard.

**Operator prerequisites (Railway, set from the dashboard; names only)**

`AUTHORIZE_STATE_SECRET` (at least 32 random characters), `CLERK_DOMAIN` (the Clerk frontend API URL; required, no default since 6.0.0: unset, empty or whitespace-only is refused before any Clerk call, #1795), `AUTHORIZE_SIGN_IN_URL`, `AUTHORIZE_CALLBACK_URL` (`https://<your-deployment>/authorize/callback`), `PUBLIC_BASE_URL`, `CLERK_SECRET_KEY`; optionally `AUTHORIZE_AUTHORIZED_PARTIES` (extra allowed origins, comma separated) and `AUTHORIZE_DASHBOARD_URL` (the dashboard page linked from the no-organisation page; https, or http on a loopback host; unset or anything else: the page has no link). While any required value is missing, `/authorize` answers **503** and issues nothing; it never falls back to approving. The sign-in page and this server must share a registrable domain so the Clerk `__session` cookie reaches `/authorize`.

| Symptom | Cause | Resolution |
|---|---|---|
| `/authorize` shows `temporarily_unavailable` | A required environment value is missing on the server | Operator sets the values listed above |
| `access_denied` / `no-organization` | None of your organisations is provisioned | Operator provisions the organisation (§ operator provision above) |
| `access_denied` / `org-not-a-member` | The organisation chosen is not one of yours | Pick an organisation from the list |
| `invalid_target` | The client sent a `resource` that is not this server's `/mcp` URL | Reconnect using the exact endpoint URL |

**No organisation to connect with.** When none of your memberships is a provisioned, active organisation, a browser shows a page saying that VantagePeers Cloud found no organisation your account can connect with, with two options: ask your administrator for an invitation, or request your organisation from the VantagePeers dashboard (name it; the operator approves it). The page links to the dashboard when `AUTHORIZE_DASHBOARD_URL` is set. The dashboard request is judged on your current session, not on your memberships: it is accepted when the session has no active organisation, or an active one that is not set up on VantagePeers Cloud, and refused when the active organisation is set up, active or deactivated. The request grants no access by itself: you connect once you have accepted the invitation to the organisation. Clients that do not ask for HTML receive `403 {"error":"access_denied","error_description":"no-organization"}`.

**Operator.** To approve a request: create the Clerk organisation, call `oauth:provisionOrganization` with `organizationRequestId` set to the request's ID, invite the requester, then call `organizationRequests:decideOrganizationRequest` with the organisation's ID. Approval is refused while no active organisation carries that ID. If the chain stopped after provisioning (lost answer, closed tab), `organizationRequests:getProvisioningState` with that ID answers `none`, `active` or `inactive`: on `active`, do not provision again; invite if needed, then decide. With `organizationRequestId`, the set-up records the organisation's ID on the request: a request that is missing, already decided or carries another ID provisions nothing, and once the organisation exists the request cannot be refused (`INVALID_TRANSITION`, `organisation-already-provisioned`) nor approved with another ID (`organisation-id-conflict`). Only an admin of the operator organisation can name a request in a set-up, and list and decide requests; a set-up naming a request refuses anyone else with the same reasons as the decide call (`no-verified-subject`, `no-verified-organisation`, `standing-not-allowed`, `role-not-admin`). The list does not say whether the person already belongs to an organisation, so check their account before approving.

**Retention of requests.** A decided request is deleted 30 days after the decision, an undecided one 90 days after it was made; editing a pending request does not move that date. The provisioned organisation is not touched. To change the durations, set the Convex environment variables `ORGANISATION_REQUEST_DECIDED_RETENTION_DAYS` and `ORGANISATION_REQUEST_UNDECIDED_RETENTION_DAYS`; an unreadable, zero or negative value is logged and replaced by 30 or 90. A change applies to requests made or decided afterwards. To delete one request sooner (a person asks), an admin of the operator organisation calls `organizationRequests:deleteOrganizationRequest` with its ID.

### FR

Claude.ai, ChatGPT, Claude Code, Codex et tout client MCP se connectent à VantagePeers Cloud par le même flux OAuth. La connexion appartient à la PERSONNE qui se connecte et à UNE organisation dont elle est membre. Elle n'appartient jamais à l'application cliente.

**Ce que voit l'utilisateur**

1. Ajouter le connecteur en suivant [Connecter vos assistants](./connect-assistants.fr.md) (Claude via le plugin, ChatGPT, Grok). Le client découvre le serveur et s'enregistre.
2. Le navigateur ouvre la **connexion** VantagePeers (Clerk). Se connecter avec son propre compte ; l'étape est sautée si la session est déjà ouverte.
3. Une **page de consentement** ne liste que les organisations dont vous êtes membre. Choisir celle que cette connexion peut atteindre.
4. Cliquer **Approve**. (**Deny** met fin à la demande sans rien émettre.) La page est exigée même avec une seule organisation : c'est elle qui empêche un client d'obtenir l'accès de quelqu'un qui a simplement suivi son lien.
5. Le navigateur revient au client, désormais connecté. Lancer `whoami` : il affiche votre organisation, pas une application anonyme.

**Garanties**

- Aucun code n'est émis sans personne connectée, sans organisation choisie parmi les siennes, et sans approbation explicite.
- Seules les organisations provisionnées par l'opérateur (mapping actif) sont proposées. Une organisation non provisionnée donne « no organization » : contacter l'opérateur.
- Le jeton d'accès dure une heure et vous nomme avec l'organisation. Ce flux n'émet pas de refresh token : le client vous refait passer par les trois étapes (la connexion est silencieuse tant que la session dure).
- Un client qui rejoue un code d'autorisation est refusé et le jeton émis par la première utilisation est révoqué.
- Votre rôle d'organisation voyage avec le jeton : un lecteur (viewer) peut lire, mais tout outil d'écriture est refusé tant que le rôle n'est pas dans la liste des rôles écrivains de l'organisation (ou la liste par défaut de la flotte).

**Écrire en son propre nom**

Une personne connectée écrit en son nom. Laisser vide le champ d'acteur (`createdBy`, `from`, `callerOrchestrator`) : l'appel agit comme `user:<identifiant de votre compte>`, lu depuis votre connexion, dans l'organisation approuvée. C'est le même nom que celui enregistré depuis le dashboard.

- Outils couverts : `create_task`, `update_task`, `start_task`, `complete_task`, `send_message`, `create_mission`, `update_mission`.
- Votre rôle doit figurer dans la liste des rôles écrivains ; un lecteur est refusé `role-not-writer`.
- Nommer un agent exige l'identifiant de cet agent (`AGENT_CREDENTIAL_REQUIRED` sinon). Nommer une autre personne est refusé `PERSON_ACTS_AS_ITSELF`.
- Les autres outils d'écriture qui prennent un nom d'acteur n'ont pas de porte pour une personne et répondent `PERSON_NO_HUMAN_DOOR`.
- Annuler ou supprimer reste réservé à `org:admin`, comme sur le dashboard.

**Prérequis opérateur (Railway, à définir depuis le dashboard ; noms seulement)** : `AUTHORIZE_STATE_SECRET` (au moins 32 caractères aléatoires), `CLERK_DOMAIN` (requis, sans défaut depuis 6.0.0 : absent, vide ou fait d'espaces, il est refusé avant tout appel Clerk, #1795), `AUTHORIZE_SIGN_IN_URL`, `AUTHORIZE_CALLBACK_URL`, `PUBLIC_BASE_URL`, `CLERK_SECRET_KEY` ; en option `AUTHORIZE_AUTHORIZED_PARTIES` et `AUTHORIZE_DASHBOARD_URL` (la page du dashboard liée depuis la page « aucune organisation » ; https, ou http sur un hôte de bouclage ; absente ou autre valeur : la page n'a pas de lien). Tant qu'une valeur requise manque, `/authorize` répond **503** et n'émet rien ; il ne retombe jamais sur une approbation automatique.

**Aucune organisation avec laquelle se connecter.** Quand aucune de vos appartenances n'est une organisation provisionnée et active, un navigateur affiche une page indiquant que VantagePeers Cloud n'a trouvé aucune organisation avec laquelle votre compte peut se connecter, avec deux possibilités : demander une invitation à votre administrateur, ou demander votre organisation depuis le dashboard VantagePeers (vous la nommez ; l'opérateur l'approuve). La page renvoie vers le dashboard quand `AUTHORIZE_DASHBOARD_URL` est défini. La demande faite au dashboard est jugée sur votre session en cours, pas sur vos appartenances : elle est acceptée quand la session n'a aucune organisation active, ou une organisation active qui n'est pas configurée sur VantagePeers Cloud, et refusée quand l'organisation active est configurée, activée ou désactivée. La demande ne donne aucun accès : vous vous connectez après avoir accepté l'invitation à l'organisation. Les clients qui ne demandent pas de HTML reçoivent `403 {"error":"access_denied","error_description":"no-organization"}`.

**Opérateur.** Pour approuver une demande : créer l'organisation Clerk, appeler `oauth:provisionOrganization` avec `organizationRequestId` égal à l'identifiant de la demande, inviter le demandeur, puis appeler `organizationRequests:decideOrganizationRequest` avec l'identifiant de l'organisation. L'approbation est refusée tant qu'aucune organisation active ne porte cet identifiant. Si la chaîne s'est arrêtée après le provisionnement (réponse perdue, onglet fermé), `organizationRequests:getProvisioningState` avec cet identifiant répond `none`, `active` ou `inactive` : sur `active`, ne pas reprovisionner ; inviter si nécessaire, puis décider. Avec `organizationRequestId`, le provisionnement enregistre l'identifiant de l'organisation sur la demande : une demande absente, déjà décidée ou portant un autre identifiant ne provisionne rien, et une fois l'organisation créée la demande ne peut plus être refusée (`INVALID_TRANSITION`, `organisation-already-provisioned`) ni approuvée avec un autre identifiant (`organisation-id-conflict`). Seul un administrateur de l'organisation opérateur peut nommer une demande au provisionnement, lister et décider les demandes ; un provisionnement qui nomme une demande refuse tout autre appelant avec les mêmes motifs que la décision (`no-verified-subject`, `no-verified-organisation`, `standing-not-allowed`, `role-not-admin`). La liste ne dit pas si la personne appartient déjà à une organisation : vérifiez son compte avant d'approuver.

**Conservation des demandes.** Une demande décidée est supprimée 30 jours après la décision, une demande sans décision 90 jours après sa création ; la modifier tant qu'elle est en attente ne change pas cette date. L'organisation provisionnée n'est pas touchée. Pour changer les durées, définir les variables d'environnement Convex `ORGANISATION_REQUEST_DECIDED_RETENTION_DAYS` et `ORGANISATION_REQUEST_UNDECIDED_RETENTION_DAYS` ; une valeur illisible, nulle ou négative est journalisée et remplacée par 30 ou 90. Un changement vaut pour les demandes créées ou décidées ensuite. Pour supprimer une demande plus tôt (à la demande de la personne), un administrateur de l'organisation opérateur appelle `organizationRequests:deleteOrganizationRequest` avec son identifiant.

---

## References / Références

- `whoami` tool: PR #661, commit `5231811` — identity auto-discovery, eliminates orchestrator_id friction.
- `revokeAccessTokensOnly`: commit `aaf7da2` — force access-token rotation preserving refresh tokens.
- `patchClientScopeAndRefreshTokens`: commit `a446517` — server-side scope update without customer re-paste.
- Security multi-tenant doctrine: `docs/cloud/security-multi-tenant.md`.
- Cross-tenant isolation cheatsheet: `docs/manual-e2e/cross-tenant-isolation-cheatsheet-2026-06-04.md`.
- Screenshot placeholder: `docs/cloud/img/chatgpt-allow-batch-write.png` — capture during first onboarding session.

---

## Version compatibility

This guide targets vantage-peers-mcp v2.12.0+ (Day 92 baseline + Day 102 CRUD baseline PR-C-bis option B 3-entity searchIndex + stdio↔HTTP tool parity via registerTools). For earlier versions see the CHANGELOG.

*VantageOS — VantagePeers Cloud product documentation.*
