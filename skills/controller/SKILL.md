---
name: controller
description: Use when acting on an ASDF engine directive, opening an idea, or recovering a selected action
---

# The bounded controller contract

Use the verified canonical `node "<plugin root>\asdf.js"` entry for every call.
The quick reference below covers starting and running work; use
`engine --help` or `controller --help` only for an operation it does not list.
Interpret the person's meaning and give the engine their choices. The engine
takes worker results and the person's answers as given; it steers, it does not
re-prove them. A worker is not an approval.

## Quick reference

Write each JSON input to a file and pass it with `-File <path>`. A subject is
`{"kind":"work","key":"<work key>"}` or `{"kind":"request","id":"<request id>"}`.

Start from an idea (no work item yet):

1. `engine open -File` with
   `{"eventId":"<new uuid>","request":{"title":"<the idea>","tracking":null}}`.
   Optional request fields: `"tracking":"local"|"ado"` when the person already
   chose, `"workspacePath":"<repository folder>"`, and
   `"selection":{"profile":"feature"|"bugfix"|"refactor"|"express","options":{"delivery":"local"|"pr"}}`.
   The reply's `directive.subject` is the request subject. Reusing an eventId
   returns the same request.
2. `controller select-session -File` with
   `{"subject":<subject>,"sessionStart":<the ASDF_NATIVE_SESSION_START JSON>,"entry":"<the person's whole message>"}`.
3. Run the loop below. Answer the tracking question with `controller respond`
   (`"decision":"local"` or `"ado"`). Answer the profile question with
   `engine compile -File`
   `{"eventId":"<new uuid>","request":"<request id>","expectedRevision":<current revision>,"selection":{"profile":"<profile>","options":{"delivery":"local"|"pr"}}}`.
   Then `controller run` creates the work; from there its subject is the work key.

Continue a work item: `engine next -Work <key>`. If it was never opened, open it
with `{"eventId":"<new uuid>","work":"<key>"}` (add `selection` only for new
work), then select the session with the work subject as in step 2.

The loop:

| Need | Command and JSON |
|---|---|
| Start the next step | `controller prepare` `{"subject":<subject>,"native":{"agents":[<agent types>],"skills":[<skills>],"instructionExecutor":"general-purpose"}}` |
| Worker returned | `controller reconcile` `{"subject":<subject>}` |
| Hand in a reply no hook captured | `controller report` `{"subject":<subject>,"actionId":"<action id>","result":"<final reply>"}` |
| Record the person's answer | `controller respond` `{"subject":<subject>,"questionId":"<id>","decision":"approve"\|"change"\|"answer"\|"retry"\|"cancel"\|"local"\|"ado"\|"create"\|"select","answer":"<text>"}` |
| Run an Azure DevOps, git or local-creation step | `controller run` `{"subject":<subject>}` |
| Where it stands | `engine next -Work <key>` or `engine status -Work <key>` (`-Request <id>` before the work exists) |
| Lift a blocker / take the person's edits | `engine resume -Work <key>` / `engine adopt -Work <key>` |
| Redo a finished stage | `engine reopen -Work <key> -File` `{"stageId":"<stage>","reason":"<why>"}` |

`prepare` returns `prepared` (run the worker with its `invocationMarker` and
`captureMarker` lines), `question` (ask the person), or the directive to follow.
Backlog browsing, provider tools, scheduling, PR targets and raw engine events
are in [native-tools.md](native-tools.md) and the `--help` output.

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
   `{subject,base?,native:{agents,skills,instructionExecutor}}`. It loads
   context, starts the current action and names the agent to run: the stage's
   own agent when this session has it, otherwise `instructionExecutor` with the
   agent's instructions in the invocation. An adapter can also supply context.
   `controller run` executes a native provider effect through the discovered
   tool contract. An optional actual host adapter executes embedded actions.

Native provider and scheduler calls follow [native-tools.md](native-tools.md):
register actual discovered schemas, prepare/start the exact host call, capture
its result and submit its typed projection. PR source/target reads come before
the PR is created; autocomplete is not completion. `controller schedule` inventories
and binds actual selected-watch IDs; timer protocol is never a human answer.

## Selected worker and result

For a prepared invocation, pass the exact invocation file, its required
context, normal repository instructions and the output schema to the selected
worker. Instruction-file bindings execute as supplied instructions; skills the
session lacks are left out rather than blocking the stage.

The `task` prompt includes the supplied `ASDF_RESULT_CAPTURE=...` and
`ASDF_INVOCATION=...` lines. The shipped `postToolUse` hook keeps the worker's
returned text; run `controller reconcile` to consume it. If the host moves the
task to the background, ASDF notes its agent ID; read that agent with
`read_agent` when it finishes and the hook records its final reply. Never start
the worker again. If no hook captured the reply at all, hand it in with
`controller report` `{subject,actionId?,result}`.
The final JSON may sit in prose or a code fence, extra fields are ignored and
outputs/evidence may be plain paths. A reply with no usable JSON fails the
attempt with the reply kept, and the person can retry it.

Reviews are stages of their own (design review, self-review); a worker's report
is not followed by extra review lanes, and `controller review-prepare` is a
no-op. Tests and checks a worker runs are part of its work; the engine does not
require receipts for them. Sensor results are advisory notes in the next step.

The adapter route (`controller run -Adapter <absolute-module>`) calls the
selected host functions and retains their original results before reporting.
It is not a hidden CLI model launch or a permission grant.

## Questions, waits and recovery

- `ask`: prepare/start, present that complete target, stop for the genuine
  answer. Present forms through the host's `ask_user` tool. Record the
  person's answer with `controller respond`
  `{subject,questionId,decision,answer?,capture?}`; the capture from
  `controller user-captures` is kept with it when there is one, and the answer
  is taken as given. A dismissed or declined form is not an answer: the
  question stays open and control returns to the person. The PR gate follows
  the PR's votes and policies in Azure DevOps. A `change` answer or new PR
  feedback dispatches the PR repair worker.
- `wait`: observe only this work/session/generation. Local design waits are
  chat-only. Missing scheduling means manual continuation.
- `reconcile`: `controller reconcile` reads owner state and captured results.
  It recovers prepared local writes or reads back an uncertain provider write;
  a write whose outcome is unknown is read, never created twice. A running
  stage with no captured reply returns `wait` with `controller report` as its
  recovery.
- `not-invoked`: use `controller recover-not-invoked` with the supplied subject
  and action ID. For a worker that was started but whose reply was lost, hand
  in what it returned with `controller report`, or report it failed so the
  person can retry.
- `operationApplied:true`: the mutation committed. Read/reconcile owner state
  before any next action; retain the original error and result.
- `error`/`blocked` with `retry`: present the failure and exact remedy. The
  person's retry uses `controller respond` with the emitted question ID and
  `decision: "retry"`. This is retry, not technical/design approval.
- `blocked` with `adopt`: the person edited those documents. `controller
  prepare` adopts them (`engine adopt -Work <key>`): the edits are kept, the
  approvals that covered them are reopened and only the stages after them are
  redone. Never regenerate or overwrite the person's edits.
- `blocked` with neither `retry` nor `adopt`: present the blocker. When the
  person says it is resolved, run `engine resume -Work <key>`.
- Reopen: when the person asks to redo a finished stage (for example
  implementation that ended with plan tasks left), run `engine reopen -Work <key>
  -File <{stageId,reason}>`. Its work and history are kept and the stages after
  it run again; it refuses only when a later stage already changed Azure DevOps
  or git.
- `paused`, `blocked`, `done`, `error`: report the actual state and stop.
  Reviewed local delivery retains its branch; it is not a merge.

Before setup and in unselected conversations, prompt hooks do not archive
messages. SessionStart context is non-durable until explicit ASDF selection.
Existing histories and original captures remain intact.
Capture warnings are diagnostics, not permission denials, decisions, or a
request to repeat an answer. A missing capture is not a completed worker or an
approval; `controller report` and `controller respond` record them directly.
