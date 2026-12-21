---
section: Changed
---
- **Erase of a task releases its dependents (task k178me753hrgdfyef9chs868xd8hgp4w).** Erasing a task through `erase_row` now releases what pointed at it, in the same transaction. Every task of the same organisation that listed the erased id in `dependsOn` has it removed (it was skipped by `next_task` forever), and every task blocked on it leaves `blocked` as when a blocker completes (status `todo`, pointer cleared, the usual notice). The result's `cascaded` reports `dependentsUnlinked` and `blockedReleased`. No argument or return shape of the door changed.
- **A released waiter is notified by its assignee ID only (R-53).** When a blocker completes, fails or is erased, a waiter whose row carries no `assignedToId` is still released as before, but no notice and no receipt are written for it: a recipient is never guessed from the assignee label. A waiter with an `assignedToId` is notified exactly as before.
