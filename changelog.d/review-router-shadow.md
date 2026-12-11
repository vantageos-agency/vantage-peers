---
section: Added
---
- **Review router, shadow only.** Every opened or updated pull request gets a computed route (skip, security, review) logged as a `[review-router-shadow-log]` memory in `project/vantage-peers`; no task is created or changed by it, and a model that cannot answer always routes to review.
