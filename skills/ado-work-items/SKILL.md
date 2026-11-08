---
name: ado-work-items
description: Use when reading or writing Azure DevOps work items, comments, attachments or pull requests for selected ASDF work
---

# Actual MCP operations, exact selected scope

ADO is reached only through the current host's Azure DevOps MCP tools. Discover
their actual descriptions/schemas; never assume a server prefix, tool name,
org binding, pagination or identity API. No direct HTTP, `az` or auth/config
changes are made by a worker.

The selected work/request gives the destination. A successful relevant read
must positively establish the actual connection and org/project/team scope.
Metadata-only discovery is not access or identity proof. Preserve original
call results and distinguish observer IDs from host-returned IDs.
Missing capabilities/reads are unknown, not empty backlogs or reassignment.
Other configured destinations and local work remain available.

Use the public `controller intake` bridge and the
[native tool contract](../controller/native-tools.md). Register actual discovered
schemas, start the emitted exact host call, invoke the real MCP tool, retain its
original hook result and submit the actual typed projection. No operator-authored
McpRuntime/ControllerHost module is required; those remain optional embeddings.
The existing preview/effect owners map exact fields to the actual wire shape.
Owned creation requires separately captured authenticated current-principal
identity and a supported exact assignment token; branch/OS/display names and
directory-user lookup are not substitutes. Browse and owned existing selection
do not acquire this creation-only prerequisite.

Every non-read effect is the engine's exact started target. Preserve actual
IDs, fields and parent relations through multi-call create/link/adopt. Re-read
current ownership/relations before affected writes. Uncertainty requires an
exact-target read, not a second create or a switch to another server. If the
provider has no unique reconciliation proof, leave the effect unresolved.

Current signal/approval/relation/design/task helpers enter the same engine
owner. No item-set patch or stage-label sequence grants authority.
Shared designs/managed children keep their governing assignment and approval
rules. Only owned permitted tasks are closed; a root does not prove child
ownership. Source snapshots/history are retained, not rewritten into headings.

Every ASDF comment starts with [ASDF]. Use [templates.md](templates.md).
Post one comment per actual question round, not progress chatter.
Never vote on a pull request. Never set bypassPolicy.
PR calls use the genuine delivery repository, which may differ from the item
org/project. Real votes, policies, builds and thread states come from current
provider reads. A general PR approval is not rule adoption.
`controller pr-target` records the actual repository ID, source/target refs and
commits. Native `run` refreshes that binding before PR mutation. An autocomplete
acknowledgement remains uncertain until the exact PR read confirms completion.
