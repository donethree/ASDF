---
name: stage-worker
description: Use when executing one engine-selected ASDF stage with a supplied invocation
---

# One selected stage

Read the supplied current invocation, every selected instruction/skill, pinned
rule, input and applicable normal repository instruction. Use its exact
artifactRoot/codeRoot/branch and CLI. Domain stages report unavailable context
as a failed StageReturn with actual evidence. Reviews report it as unresolved
findings in a failing ReviewReturn.

The invocation's `responseContract` names the returned JSON. Domain stages
produce their declared outputs at canonical paths and return StageReturn:

```json
{"outcome":"complete","outputs":[{"path":"<actual file>","sha256":"<raw byte SHA-256>"}],"evidence":[],"indexes":[]}
```

`indexes` contains one version-2 evidence-index per declared output: its exact
artifact proof, stable entities, source claims and upstream coverage. Reference
actual source/register revisions. Required upstream IDs define coverage, not
only the rows you happened to satisfy. Decision/deferred rows retain their
genuine captured decision source under durable `evidence/decisions`.

Implementation adds distinct actual `tasks` numbers.

Review-only stages and separately selected review lanes return ReviewReturn:

```json
{"verdict":"pass","findings":[],"report":"<original complete review Markdown>"}
```

`findings` is an array of strings describing actual unresolved findings;
a failing review uses `"fail"`.
The review's own invocation supplies its scope, range, inputs and outputs.
Its original return supplies the report and proof; it is not a StageReturn
with empty domain outputs. The controller obtains actual verification and
creates receipts from original reviewer captures. Workers return neither
receipt envelopes nor human approvals.

For missing human information in a domain stage, return `input-required` with
the actual question/target; for failure return `failed` with its scoped proof.
Reviews include missing information in their unresolved findings. Preserve
prior artifacts/history. The controller reports and asks the engine for next;
this worker does not route, start another stage or finish the workflow.
