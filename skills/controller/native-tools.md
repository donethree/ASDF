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

Names and connection IDs are opaque bindings, not a portable server prefix. `parameters` maps normalized inputs to actual
argument names; `fixed` contains supported exact operation/team selectors.
`reads` is an explicit scoped metadata recipe, for example target branch/type
reads needed to interpret one main result. Each call has its own capture.

Run `controller intake`, `run`, `reconcile`, `refresh`, `pr-target` or
`schedule` for the selected subject. Follow its returned status:

1. `tool-needed`: call `controller tool-start` with `{subject,callId}`.
2. Invoke `call.toolName` with `call.arguments` using the host tool and its
   normal permission mechanism. Tool-start is not the invocation. A provider
   write already has its engine effect started.
3. The shipped `postToolUse` hook captures the tool result.
   `controller tool-state` returns its `capture`, `returnedId` and state.
   Object and JSON-string tool arguments are supported.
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
5. `normalization-needed`: submit your projection of the result with
   `controller tool-submit`, then repeat the operation:

```ts
{
  subject, callId, capture,
  value: { connection: {id,org}, scope: {org,project,scope}, result }
}
```

6. `awaiting-tool-result` applies to writes: the invocation may have happened,
   so reconcile its outcome and never invoke it again. An unfinished read never
   blocks another call; an unresolved write does.

The projection is your reading of the result and is taken as given; the
capture stays beside it for the record. Two checks remain: a result about
another organization, project, work item or PR than the selected one is
refused, and an uncertain write keeps its returned ID so it is read back, never
created again.

## Provider projections

Supported normalized operations reuse `backlogIntake.ts`/`providerBridge.ts`:

- `process`: `{revision,complete,levels,types,areas,iterations}` from the
  process/type/field/parent reads. Missing facts are unavailable, never
  default rules.
- `page`: `{items,end:"more"|"complete"|"unknown",nextCursor}`. Preserve actual
  hierarchy/breadcrumbs and supported cursors. A response that doesn't say it
  is complete is `unknown`, not the whole backlog.
- `items`: `{complete,items}` for the selected IDs. Revision-link reads
  also supply the parent `url`; do not construct that URL.
- `current-user`: `{scheme,id,assignment:{format,value}}`. Not required: new
  items are assigned to the preview's `assignee` as given.
- create/link/read-effect: the item, `{item,assignedIdentity:{scheme,id}}`, or
  the uncertainty envelope `{outcome,returnedId,result}`. Keep the returned ID.
- selected work/PR observation: `{revision,complete,signals}`. The engine reads
  design, PR votes/policies, feedback and PR completion from it. An incomplete
  read changes nothing.

Use `fieldFormat:"name-value-array"` when the actual create schema accepts
`[{name,value}]`. Fields are real arrays, not encoded strings; preserve every
common/custom field. Native linking reads the current child/parent before start.
`relationFormat:"revision-update"` maps `id`, `project` and `updates` to the
update schema, emitting Test `/rev` with the child revision and an additive
`/relations/-` value with the parent URL. A generic link schema
without revision testing is not an optimistic-concurrency promise.

## PR binding and completion

`controller pr-target` takes `{subject,targetRefName,refresh?:boolean}`.
Name the target branch (`main` or `refs/heads/main`); it is never defaulted.
The read must return this work's source branch and that target; the source
head is taken as it is now. `refresh:true` reads again; it is not approval.

PR result is `{provider:"ado",repository,id,sourceHead,sourceRefName,
targetRefName,targetHead,status,mergeCommit}` or an uncertainty envelope.
Create is active with no merge commit. Autocomplete is not a completed merge.
Reconcile by the returned PR ID; with no returned ID the write is read back,
never created again by title. Local work adds no invented ADO link. The PR's
votes, policies, builds and threads in Azure DevOps control approval.

## Selected session scheduling

Register the host's list/create/stop tool schemas as `schedule-list`,
`schedule-create`, `schedule-stop`, with their fixed action selector.
`controller schedule` takes `{workKey,operation,threadId?,rootWorkKey?,key?,timer?}`:

- `prepare`/`inventory`: list this session's schedules. A partial list can
  still find this watch's existing timer.
- `reconcile`: match this work/watch/generation's timer prompt. Several
  matches stay unresolved; no match after an uncertain registration is not
  permission for a duplicate.
- `register`/`bind`: register once and bind the returned schedule ID. Missing
  scheduler tools mean manual continuation.
- `observations`: read this watch's timer fires (`proof`, `payload`, `key`,
  `observedAt`, `state`; at most 64, `more` when older rows remain). The hook
  stores timer payloads apart from the person's messages.
- `check`: pass the next observation's proof in `timer`, or omit `timer` for
  a manual check. Overlapping fires are coalesced into one read. A retired
  generation never acts.
- `suspend`/`stop`, then `reconcile`: retire the generation and cancel this
  watch's own schedule IDs. Unrelated schedules are untouched.

Explicit selection of another conversation retires the earlier session's
bindings; the new session never cancels schedules it cannot see. Without
scheduler tools or a selected conversation, continuation is manual.

Scheduler `tool-submit` uses `{subject,callId,capture,value:{result}}`. The
shared decoder reads direct JSON and MCP structured/text-JSON results; failed
or unknown outcomes are not success. Inventory results look like
`{complete?,schedules:[{id,prompt}]}` (rows may use `schedule_id`/`scheduleId`
and `message`, optionally under `data`, `tasks` or `task`). A stop is
acknowledged by the requested ID with `success`/`cancelled`/`canceled`; an
unknown stop outcome is checked with a fresh inventory, not a second stop.

If the timer hook was not installed, `controller capture-timer` keeps a
timer payload. Without any timer source, continue manually. Existing numeric
and local-keyed PR watches keep their five-to-sixty-minute backoff, resetting
to five on activity. An `ASDF_WATCH_TICK` timer is never a human answer.
Local design waits are chat-only. No daemon, do-next/background orchestrator or
portfolio loop is started.
