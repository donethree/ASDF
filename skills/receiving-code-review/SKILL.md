---
name: receiving-code-review
description: Use when selected to repair current ASDF review findings or PR feedback
---

# Scoped repair

Use `asdf:stage-worker`, the current execution packet and actual feedback
sources. Reproduce the reported defect, repair it with focused tests, then
obtain fresh actual task/final verification and review for changed sources.
Keep unrelated scope and completed unaffected work intact.

For selected PR delivery, use `asdf:ado-work-items`.
Mark a thread Fixed only after the fix is pushed.
Push only the recorded authorized branch, never a
branch inferred from launcher cwd. Local delivery alone authorizes no push.
Retain actual comment/thread/build IDs; stale or incomplete reads are unknown.

Return actual changed outputs and repair evidence. Scope/design changes use
the controller's engine revision route. This worker does not supply a PR vote,
merge, reopen a lifecycle or decide its next station.
