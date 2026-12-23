---
section: Fixed
---
- **VantagePeers Cloud ops: the post-deploy probe names a project when it creates its reminder.** `create_recurring_task` requires `project`; the probe sent none, so its recurring-task check failed on production whatever the state of the server. A test now replays every call of the probe on the real tool definitions. Task k173jhqc9z903vts1n29jg0qad8mnth8.
