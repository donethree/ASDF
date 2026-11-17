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

At PR review this is the gate's own repair worker. ASDF selects it after the
person asks for a change (their directions are in the directive's `answers`)
or after the PR shows a new human thread, a failed build or a merge conflict.
The invocation's `pr-feedback` context holds what that check read: failed
builds with their errors and failing tests, threads with their last comment,
and conflicts. Fix failed builds and tests first; when an error is cut short,
read the build's log with `pipelines_build_log`. Fix or reply to each thread,
push, then return `outcome: "ready-for-approval"` with
no outputs. ASDF then waits for the PR's own votes and policies on the new
head and re-runs the repository checks itself before merge. If the same
problem fails twice, return `failed` with its actual reason and source.

Elsewhere, return actual changed outputs and repair evidence. Scope/design
changes use the controller's engine revision route. This worker does not
supply a PR vote, merge, reopen a lifecycle or decide its next station.
