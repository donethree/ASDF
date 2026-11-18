---
name: executing-plans
description: Use when selected for one ASDF implementation stage in a current invocation
---

# Bounded implementation

Use `asdf:stage-worker` and `asdf:test-driven-development`. Read the exact
execution packet and repository helpers. Before each product edit use
`node "<plugin root>\asdf.js" code-path -Work <key> -Path "<file>"`.
Every shell/Git call explicitly uses the recorded codeRoot.

Full routes implement the approved plan's actual tasks. Eligible Express and
small routes implement the scoped request/acceptance checklist directly; no
HLD or mini-plan approval is introduced. Diagnosis/preservation obligations
still apply. Newly discovered design-sensitive scope needs the controller's
existing revision path before further affected edits.

Use the existing checkout/baseline, focused tests and per-task review loop.
Preserve known baseline failures as actual failures, not invented passes.
Commit only the selected work when authorized. Report the plan task numbers you
finished as `tasks` in your reply and in `implementation.json`, with current
code/test targets and coverage indexes. You may finish one task per run: while
plan tasks remain, the engine runs implementation again with `completedTasks`.
Each task's tests and scoped review happen inside this stage; the controller
reports your final reply to the engine as given and runs no extra lanes.

Return after implementation. Verification, self-review, delivery and close-out
are later engine-selected stations, not branches in this worker.

When verification sends the work back, every plan task is already done and the
directive's `answers` carry the failing command and its output. Fix those
failures, rerun the failing command in codeRoot, commit, and report `complete`
with the same `tasks`.
