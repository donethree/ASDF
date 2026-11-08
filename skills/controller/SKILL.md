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
   Use `controller intake` with an actual MCP adapter for hierarchy/preview;
   or `controller run` for the engine's exact local/adoption effect.
3. Follow the returned kind. `controller prepare -File <{subject,base?}>`
   loads selected context and starts only the current actionable directive.
   `controller run` with an actual host adapter executes one action.

## Selected worker and result

For a prepared invocation, pass the exact invocation file, its required
context, normal repository instructions and the output schema to the selected
worker. Instruction-file bindings execute as supplied instructions; named host
agents/skills require those exact capabilities. A missing binding is an explicit
failure, not a built-in fallback.

The `task` prompt begins with the supplied `ASDF_RESULT_CAPTURE=...` line.
The shipped `postToolUse` hook retains the actual returned text, including for
general-purpose workers. It does not depend on subagentStop and does not invent
native run/message IDs. Run `controller reconcile` to consume that capture.
For required reviews, `controller review-prepare` supplies the exact scoped
request and capture marker. Collect each actual reviewer return, then reconcile.
The actual `engine verify` owner executes configured tests/checks and issues
receipts; a worker never fills in a passing check or human receipt.

The adapter route (`controller run -Adapter <absolute-module>`) calls the
selected host functions and retains their original results before reporting.
It is not a hidden CLI model launch or a permission grant.

## Questions, waits and recovery

- `ask`: prepare/start, present that complete target, stop for the genuine
  answer. The user-prompt hook captures the original message with an observer
  ID. Select its exact proof from `controller user-captures`, then `controller
  respond` binds it to the recorded question/target. The PR gate uses real
  provider votes/policies; chat cannot approve it.
- `wait`: observe only this work/session/generation. Local design waits are
  chat-only. Missing scheduling means manual continuation.
- `reconcile`: `controller reconcile` reads owner state and captured results.
  It recovers prepared local writes or reads the exact uncertain provider
  target. No unique proof means unresolved, not a second create/dispatch.
- `operationApplied:true`: the mutation committed. Read/reconcile owner state
  before any next action; retain the original error and result.
- `paused`, `blocked`, `done`, `error`: report the actual state and stop.
  Reviewed local delivery retains its branch; it is not a merge.
