# Native tool transport

This is the public no-Adapter contract. The conductor invokes the current
host's tools; ASDF's subprocess does not launch another model, HTTP client or
MCP server. Embedding callbacks remain optional.

## Register and invoke

After explicit `controller select-session`, discover the actual tool
descriptions and input schemas with the host's discovery tool. Register only
the selected request/work's relevant bindings with `controller tools`:

```ts
{
  subject,
  tools: [{
    id, connectionId, operation, toolName, inputSchema,
    parameters, fixed,
    fields?, fieldFormat?, assignmentFormats?, parent?, relation?, relationFormat?,
    reads?: [{toolName, inputSchema, arguments}]
  }]
}
```

Names and connection IDs are opaque actual bindings, not a portable server
prefix or proof of access. `parameters` maps normalized inputs to actual
argument names; `fixed` contains supported exact operation/team selectors.
`reads` is an explicit scoped metadata recipe, for example target branch/type
reads needed to interpret one main result. Each call has its own original
capture. No implicit current-user endpoint, team, hierarchy or paging is filled.

Run `controller intake`, `run`, `reconcile`, `refresh`, `pr-target` or
`schedule` for the selected subject. Follow its returned status:

1. `tool-needed`: call `controller tool-start` with `{subject,callId}`.
2. Invoke exactly `call.toolName` with `call.arguments` using the actual host
   tool and its normal permission mechanism. Tool-start is not the invocation.
   A provider mutation already has the exact engine effect started; known
   unsupported schemas/recipes fail before that start.
3. The shipped `postToolUse` hook captures the original selected tool result.
   `controller tool-state` returns its `capture`, actual `returnedId` and state.
   Object and JSON-string tool arguments are supported. Worker/unrelated
   outputs cannot occupy this call. Observer call IDs are not native IDs.
   When the host saves a large result to a temp file ("Output too large to
   read at once ... Saved to: <path>"), the hook copies that whole file beside
   the capture (`output`, `outputSource` in tool-state). Never project from
   the notice or its preview.
4. Repeat the original bounded operation. A supporting read (a binding's
   `reads`, operation `process-source`) completes on its own: its capture is
   the evidence, with no projection. A read whose result failed, was never
   captured, or whose saved file is no longer available is retired and comes
   back as `tool-needed` with a new call ID and an `issue`; invoke it again, or
   tell the person if the same issue keeps returning.
5. `normalization-needed`: submit the source-bound projection with
   `controller tool-submit`, then repeat the operation:

```ts
{
  subject, callId, capture,
  value: { connection: {id,org}, scope: {org,project,scope}, result }
}
```

6. `awaiting-tool-result` applies to writes: the invocation may have happened,
   so retain/reconcile its original outcome and never invoke it again. An
   unfinished read never blocks another call; an unresolved write does.

Projection is the conductor's interpretation of the actual result, not a
worker-authored provider/human/test/review receipt. ASDF constructs those
envelopes and admits them through the existing owners. A read's result must
not contradict the selected organization/project/team (its own self URLs and
structured fields), and the connection must be the call's transport; a read
without its own scope evidence is accepted. A write's result, and the
`read-effect` that settles an uncertain write, still need positive scope in
the raw result; metadata alone cannot establish it. A supporting read that
names another organization or project than its main read is not used.
Original and normalized sources remain linked. An uncertain write's ID
survives immediately before normalization. Foreign scope remains foreign; no
lookup of an equal numeric ID here settles it.

## Provider projections

Supported normalized operations reuse `backlogIntake.ts`/`providerBridge.ts`:

- `process`: `{revision,complete,levels,types,areas,iterations}` from actual
  complete scoped process/type/field/parent observations. Composite reads keep
  all original sources. Missing facts are unavailable, never default rules.
- `page`: `{items,end:"more"|"complete"|"unknown",nextCursor}`. Preserve actual
  hierarchy/breadcrumbs and supported cursors. A response without completeness
  evidence is unknown, not the whole backlog.
- `items`: `{complete,items}` for the exact selected IDs. Revision-link reads
  additionally supply the actual parent `url`; do not construct that URL.
- `current-user`: `{scheme,id,assignment:{format,value}}` from the actual
  authenticated-current-principal capability and its accepted wire token.
  Directory lookup/display/OS names are not that capability. If the current
  host exposes none, creation is unavailable; browse, owned existing selection
  and local work remain available.
- create/link/read-effect: actual item or
  `{item,assignedIdentity:{scheme,id}}`, or the genuine uncertainty envelope
  `{outcome,returnedId,result}`. Never replace a returned immutable identity
  with a display label or claim another assignee is the current principal.
- selected work/PR observation: `{revision,complete,signals}`. The engine owns
  assignment, design, PR votes/policies, feedback and completed-PR admission.
  Incomplete reads cannot supply empty policies, approval or reassignment.

Use `fieldFormat:"name-value-array"` when the actual create schema accepts
`[{name,value}]`. Fields are real arrays, not encoded strings; preserve every
authorized common/custom field. Native linking refreshes current child/parent
before start and reuses the engine's exact owner/field matcher.
`relationFormat:"revision-update"` maps `id`, `project` and `updates` to the
actual update schema, emitting Test `/rev` with the real child revision and an
additive `/relations/-` value with the actual parent URL. A generic link schema
without revision testing is not an optimistic-concurrency promise.

## Actual PR binding and completion

`controller pr-target` takes `{subject,targetRefName,refresh?:boolean}`.
The target is explicit, never defaulted to main. Actual source/target refs,
commits and repository ID are admitted from their original captures.
`refresh:true` begins/resumes a fresh bounded read; it is not approval.
Native PR run performs a fresh source/target preflight before mutation.

PR result is `{provider:"ado",repository,id,sourceHead,sourceRefName,
targetRefName,targetHead,status,mergeCommit}` or a genuine uncertainty envelope.
Create is active with no merge commit. Autocomplete is not completed merge.
Reconcile by the exact returned PR ID; no returned ID/unique proof means
unresolved, not another create by title. Local work adds no invented ADO link.
Actual current votes/policies/builds/threads still control PR approval.

## Selected session scheduling

Register the actual host list/create/stop tool schemas as `schedule-list`,
`schedule-create`, `schedule-stop`, with their supported fixed action selector.
`controller schedule` takes `{workKey,operation,threadId?,rootWorkKey?,key?,timer?}`:

- `prepare`/`inventory`: obtain the complete actual session-local inventory.
- `reconcile`: match only this work/watch/generation's original timer protocol.
  Bind one exact match; several matches remain unresolved. No match after an
  unknown registration is not permission for a duplicate.
- `register`/`bind`: register once from complete absence evidence and bind the
  actual returned positive schedule ID. Unsupported/incomplete capability
  gives honest manual continuation.
- `observations`: read this selected session/watch's durable original timer
  observations (`proof`, `payload`, `key`, `observedAt`, `state`; at most 64, `more`
  when older rows remain). Command userPromptSubmitted stdout is dropped, so
  it is not context delivery. The hook stores exact own timer payloads here,
  separately from human capture. No unselected conversation is archived.
- `check`: pass the read route's `next` original proof in `timer`. `next` resumes
  the active timer check first, then the oldest unchecked current fire; it is
  null when nothing remains (or a manual check is active).
  A repeated original observation never advances twice; a retired generation
  is refused before replay. Distinct actual captured fires, including at the
  stable sixty-minute cadence, require fresh provider reads.
  Manual `live check` omits `timer`; its own manual observation can resume an
  in-flight manual read, not manufacture a timer or successful refresh.
- `suspend`/`stop`, then `reconcile`: retire the generation and cancel only
  actual inventoried IDs of this watch. Unrelated schedules are untouched.

Explicit selection retires the earlier transport/binding through the existing
generation owner. Prior IDs/calls remain history, not S2 authority. S2 never
inventories or cancels inaccessible S1 session-local schedules. Same-session
retired lineage can be cancelled only when actually inventoried. No-selection
and missing scheduler capability remain manual; provider-read capability is
separate. Known schema failures precede watch preparation/retirement.

Scheduler `tool-submit` uses `{subject,callId,capture,value:{result}}`, without
provider connection/scope. One shared decoder handles direct JSON and coherent
MCP structured/text-JSON lanes; failed/unknown outcomes and interpretation
issues are not success. Unstructured prose and conflicting lanes remain
unresolved. Rejected submissions leave the original correctable. Explicit
partial/unknown operation outcomes (or success:false) cannot become scheduled
continuation merely because the host tool returned successfully.

Discovery refresh leaves an existing registration/cancellation on its original
call ID, tool, arguments and capture; it never prepares a replacement mutation.
Readonly inventory uses current bindings. Genuine version-2 raw-result
normalizations are read through the same decoder without changing their original
optional fields or captures.

Two bounded structural inventory contracts are supported, conditional on the
actual original output: explicit `{complete:true,schedules:[{id,prompt,...}]}`
or a source-bound projection selecting `schedules`/`tasks` (optionally under
`data`) with original explicit complete/session-scope fields. For example,
from original `{tasks:[{schedule_id,message}],inventory:{complete:true,scope:"session"}}`:

```ts
{
  result: {
    complete: true, schedules: [{id: actualId, prompt: exactOriginalPrompt}],
    evidence: {
      rows: ["tasks"], id: ["schedule_id"], prompt: ["message"],
      completeness: ["inventory","complete"], sessionScope: ["inventory","scope"]
    }
  }
}
```

Supported row aliases are `id`/`schedule_id`/`scheduleId` and `prompt`/`message`.
Completeness/scope are paired root fields or `inventory` fields in the same
result envelope. Diagnostic flags, missing evidence, known truncation/paging,
duplicate IDs and contradictory aliases cannot establish full inventory.
Every row is retained exactly; metadata cannot invent IDs or completeness.
Creation retains exact ID/prompt from the root, `task` or `schedule`
(optionally under `data`), using `evidence:{entity,id,prompt}` for aliases.
Stop acknowledgement needs the actual requested ID and true
`success`/`cancelled`/`canceled`, using `evidence:{entity,id,success}`.
Unknown stop outcomes require a fresh inventory, not another stop invocation.

These are supported source contracts, not a claim that every host emits them.
If a host lacks complete interpretable evidence, continue manually or retain
the unresolved original; no user-written Node adapter is required for supported
outputs. Every host call uses the same start/capture path.

Official hook input declares sessionId/timestamp/cwd/prompt, not a message ID.
If an original timer hook payload is available but the command hook was not
installed, `controller capture-timer` retains that exact original input.
There is no established promise that a particular scheduler injection fires
that hook. No original source means report manual-only and wait for a manual
request, not convert the injection into a new manual fire or claim an
automatic refresh. Actual installed firing remains host-dependent.

Existing numeric v1/v2 watches and local-keyed PR watches remain separate.
The shared owner retains five-to-sixty-minute backoff and actionable reset
to five. Stale generations cannot advance/rearm or authorize delivery/merge.
Exact own `ASDF_WATCH_TICK` protocol is an observation, not human judgement,
including under host framing. Its original payload cannot enter native human
approval capture. Local design waits are chat-only. No daemon, worker
allocation, do-next/background orchestrator or portfolio loop is started.
