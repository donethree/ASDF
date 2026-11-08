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
4. `normalization-needed`: submit the source-bound projection with
   `controller tool-submit`:

```ts
{
  subject, callId, capture,
  value: { connection: {id,org}, scope: {org,project,scope}, result }
}
```

5. Repeat the original bounded operation to consume the capture, not the
   host tool. `awaiting-tool-result` means the invocation may have happened:
   retain/reconcile its original outcome, never invoke it again.

Projection is the conductor's interpretation of the actual result, not a
worker-authored provider/human/test/review receipt. ASDF constructs those
envelopes and admits them through the existing owners. Positive scope must
occur in the raw result (actual org/project URL or fields; team when selected).
Metadata alone cannot establish it. Original and normalized sources remain
linked. An uncertain write's ID survives immediately before normalization.
Foreign scope remains foreign; no lookup of an equal numeric ID here settles it.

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
- `check`: an actual tick supplies its original host payload in `timer`.
  Manual `live check` uses the actual selected key without inventing a timer.
- `suspend`/`stop`, then `reconcile`: retire the generation and cancel only
  actual inventoried IDs of this watch. Unrelated schedules are untouched.

Supported original inventory is `{complete:true,schedules:[{id,prompt,...}]}`;
registration retains the actual `{id,prompt,...}`. If the host does not supply
a complete interpretable inventory or known ID, continue manually rather
than infer one. Every host call uses the same start/capture path.

Existing numeric v1/v2 watches and local-keyed PR watches remain separate.
The shared owner retains five-to-sixty-minute backoff and actionable reset
to five. Stale generations cannot advance/rearm or authorize delivery/merge.
Exact own `ASDF_WATCH_TICK` protocol is an observation, not human judgement,
including under host framing. Its original payload cannot enter native human
approval capture. Local design waits are chat-only. No daemon, worker
allocation, do-next/background orchestrator or portfolio loop is started.
