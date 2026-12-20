---
section: Changed
---
- **The `triage-issue` plugin skill reads issues through VantagePeers instead of the `gh` CLI (task k175eg8sxayascay76epbpn56n8abq7m, ex-issue elpiarthera/vantage-registry#5).** Step 1 calls `get_issue`, T1 compares `list_issues` rows (and `search_fix_patterns`) instead of `gh issue list --search`, and `allowed-tools` drops `Bash`. The skill now runs without `gh` on the PATH and every read is traced. Stated gaps: VantagePeers does not store an issue's comments or author, `list_issues` has no keyword search, and only issues ingested by the webhook of a mapped repo are readable; the skill stops and says so on a not-found, never guesses.
