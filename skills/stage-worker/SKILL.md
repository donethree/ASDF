---
name: stage-worker
description: Use when executing one engine-selected ASDF stage with a supplied invocation
---

# One selected stage

Read the supplied current invocation, every selected instruction/skill, pinned
rule, input and applicable normal repository instruction. Use its exact
artifactRoot/codeRoot/branch and CLI. Required context unavailable means a
failed result with actual evidence.

Produce only the declared outputs at their canonical paths. Return exactly:

```json
{"outcome":"complete","outputs":[{"path":"<actual file>","sha256":"<raw byte SHA-256>"}],"evidence":[],"indexes":[]}
```

`indexes` contains one version-2 evidence-index per declared output: its exact
artifact proof, stable entities, source claims and upstream coverage. Reference
actual source/register revisions. Required upstream IDs define coverage, not
only the rows you happened to satisfy. Decision/deferred rows retain their
genuine captured decision source under durable `evidence/decisions`.

Implementation adds distinct actual `tasks` numbers. Reviews return the
original JSON `{verdict,findings,report}` for the exact requested scope and
range. The controller obtains actual verification/reviewer captures; workers
do not fabricate receipt envelopes, check verdicts or approvals.

For missing human information, return `input-required` with the actual
question/target; for failure return `failed` with its scoped proof. Preserve
prior artifacts/history. The controller reports and asks the engine for next;
this worker does not route, start another stage or finish the workflow.
