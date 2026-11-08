---
name: writing-plans
description: Use when the engine selects ASDF implementation planning after applicable design approval
---

# Bounded implementation planning

Use `asdf:stage-worker`. Consume the engine's current approved package and
indexes. Scope each task to this work; the governing HLD supplies constraints,
not permission to implement the rest of its parent.

Write `plan.md` with `## Task N: <deliverable>` sections. Each task specifies
actual files/interfaces, focused tests, expected behavior, build/review proof
and a reviewable deliverable. Record planning decisions as P-numbered decisions.
Keep their provenance under durable `evidence/decisions`, not task scratch.
Map acceptance, preservation/edge-case obligations to real planned or existing
tests and coverage targets. Do not add an unapproved dependency.

On a genuine admitted revision, preserve the old plan and ledger as history;
retain reusable completed tasks, branch and PR. The engine's approval/input
owner determines what changed. Planning adds no human mini-plan gate.

Return the plan and evidence index. A selected no-HLD route has no separate
planning station and requires no fake plan or synthetic approval.
