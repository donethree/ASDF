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

Intake and the PR steps name the exact tool and arguments in their replies
(`ado-write`, `lookup`, the timer prompt): call that tool, then report what it
returned with `controller report` or `controller check` (see `asdf:intake` and
`asdf:controller`). Results are taken as given. No operator-authored adapter
module is needed. Owned creation assigns the item to `adoIdentity` from the
configuration, or the assignee the person gave.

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
The PR is created into the repository's default branch unless the person names
another (`controller run` with `target`). An autocomplete acknowledgement
remains uncertain until a PR read (`controller check`) shows it completed.
