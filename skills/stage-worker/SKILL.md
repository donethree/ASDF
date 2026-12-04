---
name: stage-worker
description: Use when executing one engine-selected ASDF stage with a supplied invocation
---

# One selected stage

Read the supplied current invocation, every selected instruction/skill, pinned
rule, input and applicable normal repository instruction. Use its
artifactRoot/codeRoot/branch and CLI. A domain stage that cannot get the
context it needs returns `failed` with the reason; a review reports it as an
unresolved finding in a failing ReviewReturn.

The invocation's `responseContract` names the returned JSON. Domain stages
produce their declared outputs at their paths and end with a StageReturn:

```json
{"outcome":"complete","outputs":["<file you wrote>"],"evidence":[],"indexes":[]}
```

`outcome` is one of `complete`, `ready-for-approval`, `input-required`,
`failed` or `skip`. Use `complete` when the work is done; the engine opens any
required approval itself. `ready-for-approval` remains an accepted success
alias, not a separate worker decision. Outputs, evidence and indexes may be plain paths
(absolute, or relative to the context folder or the code root) or
`{"path","sha256"}` objects; the controller fingerprints them. Extra fields are
ignored. `indexes` are optional evidence-index files that feed advisory
sensors; they never block the stage. Implementation may add its `tasks`
numbers.

Review-only stages return ReviewReturn:

```json
{"verdict":"pass","findings":[],"report":"<complete review Markdown>"}
```

`findings` is an array of strings; a failing review uses `"fail"`. The
report is the review itself, not a StageReturn with empty outputs. Workers
return neither receipts nor human approvals.

When a domain stage needs the person's input, return `input-required` with a
`question` (`{"prompt", "choices"?}`; no choices means a free-text answer).
The directive's `answers` are what the person said for this stage: answers to
its questions, or the changes they asked for when it reached their review.
They also say why a finished stage was sent back (for example the build or test
failures verification found); fix those first.
Apply every one; on a revision, change the existing document to meet them.
For a failure, return `failed` with a `reason` (or `failure:{kind,reason}`).
Reviews include missing information in their findings. Preserve prior
artifacts/history. The controller reports and asks the engine for next; this
worker does not route, start another stage or finish the workflow.
