---
name: controller
description: Use when acting on an ASDF engine directive, opening an idea, or recovering a selected action
---

# The bounded controller contract

Use the verified canonical `node "<plugin root>\asdf.js"` entry for every call.
Run `engine --help` and `controller --help` for the actual JSON arguments.
Interpret the person's meaning; give the engine exact choices and source
evidence. A worker is not an approval or check executor.

## Entry and next

1. Existing work: `engine next -Work <exact-key>`. Open new work with its explicit
   `{profile,options}` selection. Ordinary resume preserves legacy progress;
   an already-opened route changes only through explicit `engine compile`
   with `expectedRevision`. Preserve historical `size` and `route` fields.
2. No work ID: `engine open -File <request.json>` records the bounded request.
   Its tracking choices are configured backlog destinations or local work.
   An already answered local choice goes directly into `request.tracking`.
   Use the [native tool contract](native-tools.md) and `controller intake`
   for hierarchy/preview, with no user-authored adapter module;
   or `controller run` for the engine's exact local/adoption effect.
3. Associate the explicitly selected subject with this conversation using
   `controller select-session`. Its source is the original
   `ASDF_NATIVE_SESSION_START` bootstrap payload plus the person's whole entry
   (`{subject,sessionStart,entry}`), or an actual documented user-prompt
   observation (`{subject,observation}`). The entry is selection context, not
   an answer to a later question. Confirmed request-to-work handoff carries
   that association through the engine owner; no repeated tracking choice.
4. Follow the returned kind. Native `controller prepare` takes
   `{subject,base?,native:{agents,skills,instructionExecutor,terminal:"synchronous"}}`.
   Declare the host's actual capabilities, including the separate task-review
   executor for implementation. It checks capabilities and loads context before
   starting the current action. An adapter can also supply preparation context.
   `controller run` executes a native provider effect through the discovered
   tool contract. An optional actual host adapter executes embedded actions.

Native provider and scheduler calls follow [native-tools.md](native-tools.md):
register actual discovered schemas, prepare/start the exact host call, capture
its original result and submit its typed projection. Missing principal evidence
disables creation only. PR source/target preflight uses actual reads before
mutation; autocomplete is not completion. `controller schedule` inventories
and binds actual selected-watch IDs; timer protocol is never a human answer.

## Selected worker and result

For a prepared invocation, pass the exact invocation file, its required
context, normal repository instructions and the output schema to the selected
worker. Instruction-file bindings execute as supplied instructions; named host
agents/skills require those exact capabilities. A missing binding is an explicit
failure, not a built-in fallback.

The `task` prompt includes the supplied `ASDF_RESULT_CAPTURE=...` and
`ASDF_INVOCATION=...` lines, binding the exact context file and raw-byte hash.
The shipped `postToolUse` hook retains the actual returned text, including for
general-purpose workers. It does not depend on subagentStop and does not invent
native run/message IDs. Object and JSON-string arguments are supported.
The actual terminal JSON must match the invocation's `responseContract`:
StageReturn for domain work, ReviewReturn for a review-only station. A
background acknowledgement is not a terminal result; unsupported completion
capture remains unresolved. Run `controller reconcile` to consume the capture.
For a known final reply with malformed JSON or required fields, reconcile
retains the original text and reports its capture-sourced failed attempt.
That failure is not review/check success or a not-applied effect; partial
outputs and actual check runs remain intact.

For task reviews, `controller review-prepare` with actual native capabilities
supplies its own reviewer instructions, scope, range, outputs and both markers.
Use that lane's runner, not the implementer's name. `awaiting-terminal` means
observe the already selected reviewer, not dispatch again. A review-only
station's original ReviewReturn already supplies its required proof. Retained
invocations without the optional new contract keep their prior return shape
and still need the actual independent reviewer proof.
The actual `engine verify` owner executes configured tests/checks and issues
receipts; a worker never fills in a passing check or human receipt.

The adapter route (`controller run -Adapter <absolute-module>`) calls the
selected host functions and retains their original results before reporting.
It is not a hidden CLI model launch or a permission grant.

## Questions, waits and recovery

- `ask`: prepare/start, present that complete target, stop for the genuine
  answer. The owner records that question's boundary in the selected
  conversation. Present forms through the host's `ask_user` tool; the existing
  pre-tool observer binds that call before it opens. The capture hooks retain
  original chat and form responses without rejecting host metadata. Select
  the exact `host-user-prompt` or accepted `host-user-form` proof from
  `controller user-captures`, then `controller respond` admits it against that
  boundary. An initial entry, old observation or other conversation is not
  that answer, regardless of its timestamp. Explicit selection/handoff to
  another conversation remains possible; it does not add another design
  approval or invalidate an already committed decision. The PR gate uses
  genuine provider votes/policies, not chat correlation. A `change` answer or
  new PR feedback dispatches the PR repair worker; a repair pushed to
  the PR is approved by votes observed on its new head; before merge the
  controller re-runs the repository checks on that head itself.
  A dismissed or declined form leaves the question pending and returns control
  to the person; it does not immediately reopen the form.
- `wait`: observe only this work/session/generation. Local design waits are
  chat-only. Missing scheduling means manual continuation.
- `reconcile`: `controller reconcile` reads owner state and captured results.
  It recovers prepared local writes or reads the exact uncertain provider
  target. No unique proof means unresolved, not a second create/dispatch.
- `not-invoked`: use `controller recover-not-invoked` with the supplied subject
  and action ID. Only the original controller observation can authorize this
  path. An invoked worker/reviewer exception or timeout remains uncertain;
  observe its real terminal result before any new dispatch.
- `operationApplied:true`: the mutation committed. Read/reconcile owner state
  before any next action; retain the original error and result.
- `error`/`blocked` with `retry`: present the failure and exact remedy. The
  person's explicit retry uses `controller respond` with the emitted
  question ID/target hash and a genuine response capture after this failed
  attempt's boundary. This is retry, not technical/design approval. Explicit
  conversation handoff remains possible; earlier or foreign messages cannot
  authorize the retry.
- `paused`, `blocked`, `done`, `error`: report the actual state and stop.
  Reviewed local delivery retains its branch; it is not a merge.

Before setup and in unselected conversations, prompt hooks do not archive
messages. SessionStart context is non-durable until explicit ASDF selection.
Existing histories and original captures remain intact.
Capture warnings are diagnostics, not permission denials, decisions, or a
request to repeat an answer. Preserve the actual response/result and use the
controller's explicit capture and admission operations; a missing capture is
not a completed worker or an approval.
