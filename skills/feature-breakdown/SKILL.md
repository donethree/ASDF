---
name: feature-breakdown
description: Use when selected to produce an ASDF container breakdown
---

# Bounded breakdown

Use `asdf:stage-worker`. Investigate at the container's breadth and produce
only its declared breakdown: independent child deliveries, exact scope,
cross-child constraints, dependencies and each child's explicit profile.
Detailed design belongs in each child's HLD, not in the breakdown.

Write the human-readable proposal in `breakdown.md` and its creation list in
`breakdown-children.json`. Both describe the same deliveries and are presented
for the same approval. Read the parent and its current children in ADO first;
use `id` for an existing child rather than proposing a duplicate. The creation
list carries the parent's assignment, area and iteration, for example:

```json
{"team":"Storage Team","assignee":"owner@example.com","areaPath":"Project\\Storage","iterationPath":"Project\\Q4","items":[{"key":"readiness","title":"Inspect pool readiness","description":"Read deployed pools and report missing prerequisites without making changes.","acceptanceCriteria":"Disabled reads make no resource calls; unknown state is not ready.","profile":"feature","workspacePath":"C:\\src\\Storage","dependsOn":[]}]}
```

Each child has a stable `key`, human-readable `title`, `description`,
`acceptanceCriteria`, `profile`, `workspacePath`, and `dependsOn` delivery keys.
Include scope, constraints and exclusions in the description itself; a command
or reference to a local file is not the child's description. Return `complete`
with both output paths. The controller creates and links the children through
intake after approval, records their IDs/dependencies, and selects ready work.

An ADO Feature is a container, not an implementation profile. It does not
receive parent product code or a parent PR. Local children use real local work
references, never numeric ADO arrays.

The engine records one breakdown approval before the selected child effects.
Leave started or other-owned children untouched. Preserve their work
and reused designs. Child readiness/close-out comes from current actual
relation and completion observations, not a worker summary.

Report the package and indexes, then return to the controller. This station
does not switch profiles, write size or start another child's workflow.
