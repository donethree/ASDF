---
name: controller
description: Use when acting on an ASDF engine directive, opening an idea, or recovering a selected action
---

# The controller: exact commands for every routine step

`<root>` is the plugin root from the session bootstrap. Run each command
directly in the shell (one command, its whole JSON reply). Input goes inline
with `-Json '<json>'` (`-File <path>`, or `-File -` for stdin, also work). A
subject is `{"kind":"work","key":"<work key>"}`, or `{"kind":"request","id":"<id>"}`
before the work exists.

Every reply carries `next`: the exact `command` and `input` to run after it, an
`ask` to put to the person, or `say`. Follow it; do not run `--help` for any
command below. If a call fails, its `expected` field shows the input it takes.
Interpret the person's meaning and give the engine their choices. The engine
takes worker results and the person's answers as given; it steers, it does not
re-prove them. A worker is not an approval.

New work starts in `asdf:intake` with `controller start`.

## Continue existing work

Existing work: `engine next -Work <exact-key>`. To tie it to this conversation:
`node "<root>\asdf.js" controller select-session -Json '{"subject":{"kind":"work","key":"<key>"},"sessionStart":<ASDF_NATIVE_SESSION_START>,"entry":"<the person''s whole message>"}'`
Then follow its `next`.

## The main loop

1. `node "<root>\asdf.js" controller prepare -Json '{"subject":<subject>,"native":{"agents":[<agent types this session has>],"skills":[<skill names this session has>],"instructionExecutor":"general-purpose"}}'`
   Reply `prepared`: run the `task` tool with `invocation.native.agentType` and
   a prompt that carries the stage instructions and the reply's
   `invocationMarker` and `captureMarker` lines (they start `ASDF_INVOCATION=`
   and `ASDF_RESULT_CAPTURE=`).
2. When the worker returns:
   `node "<root>\asdf.js" controller reconcile -Json '{"subject":<subject>}'`
   - If the host moved the worker to the background, wait for it, `read_agent`
     it, then reconcile. Never start it again.
   - If the reply says no reply was captured, hand it in:
     `node "<root>\asdf.js" controller report -Json '{"subject":<subject>,"actionId":"<actionId>","result":"<the worker''s final reply>"}'`
3. Repeat with each reply's `next`. Implementation comes back while plan tasks
   remain; keep looping. Stop for a `question`, an `ado-write`, a `wait` or `done`.

Passing `"native"` to `respond`, `report`, `check` or `run` prepares the next
worker in the same call when one is next.

## Feature children

After breakdown approval:
`node "<root>\asdf.js" controller children -Json '{"subject":<subject>}'`
The controller reads `breakdown-children.json` and uses the existing intake
create/link/enroll steps. Follow its `ado-write` or `lookup` replies. Approval
already covers these children; no second Create confirmation is needed.
Stable delivery keys retain returned IDs across interruptions.

An older breakdown may have only Markdown. A `children` reply names the ADO
reads and the `controller children` input to supply. Read the approved scope
and current parent/children, then supply that creation list; include `id` for
existing children. Never replace started or other-owned work. Once created,
the controller records child IDs/dependencies and selects dependency-free work.
A child-delivery wait is not a running worker: read the recorded children's
current ADO states and follow the reply's `controller check` input.

## Verification

Verification is ASDF's own step, not a worker. When `next` names it (the stage
is `verification`), run it and wait for it to finish; it runs the build and
tests, which can take as long as they do in this repository:
`node "<root>\asdf.js" controller verify -Json '{"subject":<subject>}'`
If the shell moves it to the background, wait for it; never start a second one.
ASDF runs the work's recorded build and test commands, reuses a passing run at
the same commit, retries once a check that could not start (not one that timed
out), and checks the added lines (whitespace, non-ASCII, BOM, secrets). Do not
start a worker for it, write it a prompt, or add checks of your own. The reply's
`verification` gives the outcome, summary and `notes`:
- `pass`, or `not-verified` (a check could not run here): the work moves on to
  self-review. Put the notes ("Not verified locally: ...") in the PR description;
  the PR's own builds are the gate.
- `fail`: a build or a test that passed before fails, or a secret was added.
  The work goes back to implementation with the output; keep looping. After two
  repair rounds the person is asked.
If the reply is `wait`, a verification run is already going; wait for it to end,
then run the same command again to read its result.

## A question

Reply `question` (or `next.ask`): ask the person with `ask_user`, using its
prompt and choices, then:
`node "<root>\asdf.js" controller respond -Json '{"subject":<subject>,"questionId":"<id>","decision":"<one of the choices>","answer":"<the person''s words>"}'`
A dismissed or declined form is not an answer: the question stays open.

## An Azure DevOps write (PR create, autocomplete, item create or link)

Reply `ado-write`: run its `before` commands (for a PR, the push), fill any
`fill` fields (for a PR, the description from the repository PR template and the
verification and review results), call `tool` with `arguments`, then:
`node "<root>\asdf.js" controller report -Json '{"subject":<subject>,"actionId":"<actionId>","result":{"outcome":"confirmed","id":<the ID it returned>}}'`
If the call failed, report `{"outcome":"not-applied"}` and it is issued again.
If you cannot tell whether it happened, report `{"outcome":"uncertain"}`.
`node "<root>\asdf.js" controller run -Json '{"subject":<subject>,"target":"<branch>"}'` issues a PR
into a branch other than the repository default. Autocomplete is not a merge:
the merge is recorded when a check reads the PR completed.

A lost reply: reply `lookup` names the `reads` (the item's `asdf-` tag, the PR's
source branch). Run them, then report `{"outcome":"confirmed","id":<found id>}`,
or `{"outcome":"not-applied"}` when they find nothing. Never repeat the write first.

## Waiting on a PR or a design answer: checks and the timer

When work starts waiting on Azure DevOps (the PR's reviewers and builds, the
merge after autocomplete, or answers to a design posted there), that reply's
`next` is the `manage_schedule` call that creates its timer. Make it, then bind
the ID it returned:
`node "<root>\asdf.js" controller watch -Json '{"workKey":"<key>","operation":"bind","scheduleId":<the ID manage_schedule returned>}'`
While the timer is armed, a waiting reply has `next: null` and a `say` with what
it waits on: there is nothing to run, so tell the person once and stop.

A prompt starting `ASDF_WATCH_TICK=` is the timer, not the person. It names the
reads (the PR, its active threads and its builds, or the work item and its
comments) and the `controller check` to run with its `timer`. Say nothing to
the person unless the reply changes something or carries `attention`.

To see where it stands now, read the same things and report them:
`node "<root>\asdf.js" controller check -Json '{"subject":<subject>,"signals":{"pr":{"id":<pr id>,"status":"<active|completed|abandoned>","reviewers":[{"vote":<10|5|0|-5|-10>,"isRequired":<true|false>}],"build":"<succeeded|failed|running|none>","buildFailures":[{"buildId":<id>,"pipeline":"<name>","errors":["<error or failed test>"]}],"mergeConflicts":<true|false>,"threads":[{"id":<id>,"status":"<active|fixed|closed>","lastComment":{"author":"<name>","text":"<text>"}}],"head":"<source commit>","mergeCommit":"<commit or null>"}}}'`
`build` comes from the newest build of each pipeline on `refs/pull/<pr id>/merge`;
leave it out only when you did not read the builds (then it is unknown, never
passing). For a design wait on an Azure DevOps item, `signals` is
`{"workItem":{"stateCategory":"<state>"},"hld":{"comments":[{"author":"<name>","text":"<text>","createdAt":"<iso>"}]}}`.
Approving votes, passing policies and a passing build approve the PR gate. A
new comment, a failed build or a conflict sends the PR to its repair worker,
which gets the build errors and comments; the PR's next wait gets a new timer.

A check reply with `stopSchedule`, or `status: "stopped"`, means that timer is
over: stop it with `manage_schedule`. To stop it yourself:
`node "<root>\asdf.js" controller watch -Json '{"workKey":"<key>","operation":"stop"}'`
To set a timer by hand: `controller watch` with `"operation":"prepare"`, then bind.

Local design waits are answered in chat; there is nothing to poll.

## When the person changes course

| The person asks | Command |
|---|---|
| Where is it? | `node "<root>\asdf.js" engine status -Work <key>` |
| What is next? | `node "<root>\asdf.js" engine next -Work <key>` |
| Continue paused or blocked work | `node "<root>\asdf.js" engine resume -Work <key>` |
| Use my edits to the documents | Files are read as edited; no adoption command is needed. |
| Redo a finished stage | `node "<root>\asdf.js" engine reopen -Work <key> -Json '{"stageId":"<stage>","reason":"<their words>"}'` |
| Retry a failed attempt | `controller respond` with the `retry` question ID and `"decision":"retry"` |
| A prepared worker was never started | `node "<root>\asdf.js" controller recover-not-invoked -Json '{"subject":<subject>,"actionId":"<actionId>"}'` |

## Replies

- Editing a document never blocks the workflow or implicitly revokes approval.
  A requested revision is an explicit `change` answer or `engine reopen`, not
  a hash mismatch. `engine adopt` remains a compatibility no-op.
- `blocked` or `error` with `retry`: present the failure; the person's retry is
  `controller respond` with `"decision":"retry"`.
- `paused`, `blocked`, `done`, `error`: report the state and stop.
- `operationApplied: true` in an error: the change was recorded; run
  `controller reconcile` before anything else.
- Sensor results are advisory notes; reviews are stages of their own.

Workers get their invocation file, its context, normal repository instructions
and the output schema. Their final JSON may sit in prose or a code fence; a
reply with no usable JSON fails the attempt with the reply kept, and the person
can retry it. Capture warnings are diagnostics, not denials.
