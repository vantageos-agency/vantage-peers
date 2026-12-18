---
section: Changed
---
- **Erase of a task releases its dependents (task k178me753hrgdfyef9chs868xd8hgp4w).** Erasing a task through `erase_row` now releases what pointed at it, in the same transaction. Every task of the same organisation that listed the erased id in `dependsOn` has it removed (it was skipped by `next_task` forever), and every task blocked on it leaves `blocked` as when a blocker completes (status `todo`, pointer cleared, the usual notice). The result's `cascaded` reports `dependentsUnlinked` and `blockedReleased`. No argument or return shape of the door changed.
