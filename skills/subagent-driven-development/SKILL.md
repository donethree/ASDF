---
name: subagent-driven-development
description: Use when selected implementation work needs bounded task workers and per-task review
---

# Selected task execution

Use `asdf:executing-plans` for the implementation contract. The controller
dispatches workers; a worker does not dispatch a second workflow router.
Pass the current invocation/execution packet and exact task to each selected
implementer. Capture its actual returned result through postToolUse.

Each task runs its focused tests and gets a scoped review of its commit range
before it is marked complete. Spec compliance and code quality include normal
repository reviewers. Repair real findings before marking the task complete.
Pause and ask before adding a dependency the HLD did not list.
For no-HLD work, newly needed dependencies invalidate eligibility instead.

Do not repeat completed ledger tasks or an uncertain unfinished invocation.
Use current engine reconciliation and preserve all durable evidence.
