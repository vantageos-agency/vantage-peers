# Every credential comes from Infisical, and a station does not ask where one is

Class of failure addressed: the vault exists and its procedure is written, but in one repository
that no other station holds, and in no rule. A station that needs a credential value therefore
searches the host, asks the coordinator, or writes its own way of fetching it. Each of those wastes
a cycle, and the last one puts a credential on a path nobody reviewed. A presence check that
deliberately refuses to return a value then reads as if no way of obtaining one existed.

## The rule

1. **Every fleet credential lives in Infisical**: project `ma-fabrique`, EU instance
   `https://eu.infisical.com`. The shared values are in folder `/shared`, environment `prod`.
   An env file on a host is not the source; it holds the host's identity pair.
2. **Presence is read with `vault-get <NAME>`** on a fleet host, `bash .claude/scripts/vault_get.sh
   <NAME>` elsewhere. It prints one `VAULT:` line and never a value, by design. It is not the way
   to obtain a value.
3. **A process that needs a value starts through `infisical run`** under the host's machine
   identity (`INFISICAL_UNIVERSAL_AUTH_CLIENT_ID_<HOST>` and the matching secret, in the host's env
   file), with `--env`, `--path` and `--projectId` naming the source. The value exists only in that
   process's environment. The exact commands are in the runbook `infisical-secrets`.
4. **A value is never printed, written to a file, placed on a command line, or pasted** in a
   message, a task, a commit or a transcript. Presence is proven by the name.
5. **A failed vault read stops loudly.** No fallback to an env file, a platform variable, or a
   value found elsewhere on the host.
6. **A station does not ask where a credential is, or how to read one.** It reads this rule and the
   runbook. A case they do not cover is a defect in them, reported as such with the command that
   failed, and fixed there.
7. **A credential present in the vault is authorised; presence is permission.** A station that reads `VAULT: <NAME> found` uses it through `infisical run` without asking a human or the coordinator to choose, grant, provision or confirm it; when a narrower token refuses an operation the wider vault token answers that NAMED operation only (through `infisical run`, never widened past that call), and a blocker is declared only when EVERY candidate refuses, carrying each command and refusal.
8. **This is the permission SCOPE of credentials, never a guard or a gate.** A refusal that is a fleet GATE — a review, an authorization, a hook — stays stopped and is reported, never answered by a wider token; and a client's own credentials are used only inside that client's work, never to reach another client's or the fleet's resources.

## Banned

- Asking the coordinator or the operator where a credential lives or how to read its value.
- Asking the coordinator or the operator to choose, grant, provision or confirm a credential that a `VAULT: <NAME> found` line shows is already in the vault.
- Declaring a blocker on a narrower token's refusal without having tried the wider vault token for that named operation, or without listing each candidate's command and refusal.
- Using a wider token past the single named operation it answered, or using a client's own credential to reach another client's or the fleet's resources.
- Reading a value out of another station's env file or wrapper.
- A hand-written login or API call to the vault standing in for `infisical run`.
- A command that prints a value, including a value-printing mode added to a presence tool.
- Copying a value from the vault into a hosting platform's variables or a sandbox's disk.

## Structural mechanism

| Layer | Component | Role |
|---|---|---|
| Doctrine | this file (always loaded, fleet) | the source and the path, visible every cycle |
| Procedure | runbook `infisical-secrets`, in the catalogue | the exact commands, per host and per service |
| Presence | `vault-get`, `vault_get.sh` | one line, three states, never a value |
| Reactive gate | hook `enforce-credential-claim-cites-vault.py` | the trigger is a credential NAME on an `evidence:`/`finding:`/`[BLOCKER]` report line, whatever the sentence says about it: each NAME needs its OWN `VAULT: <NAME> ...` line starting a line, in one of three forms (`found at`, `absent (searched:`, `could-not-judge (`), or the NAME leaves the report line; a line with no NAME needs any `VAULT:` line only when it claims a credential is missing, absent, refused or unavailable, and a condition clause (unless, if, when, quand, si ...) is not read as that claim. It also refuses a request to choose/grant/provision/confirm a credential shown present (`VAULT: <NAME> found`), naming the vault path and the `infisical run` form |

## Cross-ref

- `per-project-env-names.md` — a credential is absent only when its name is absent everywhere.
- `catalogue-is-the-source.md` — a station pulls this rule and the runbook, never copies them.
- `measurement-integrity.md` — a failed read is an event, never a default.
- `no-workaround-in-a-delivery.md` — the proper path is used, not routed around.
- `a-friction-closes-as-a-check.md` — a case the rule did not cover is closed as a guard, not left to recur.

---
`category: credentials` · `owners: fleet` · `status: active` · `version: 1.2.0` · `updated: 2026-11-27`
