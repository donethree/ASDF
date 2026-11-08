---
name: feature-breakdown
description: Use when selected to produce an ASDF container breakdown
---

# Bounded breakdown

Use `asdf:stage-worker`. Investigate at the container's breadth and produce
only its declared breakdown: independent child deliveries, exact scope,
cross-child constraints, dependencies and each child's explicit profile.
Detailed design belongs in each child's HLD, not in the breakdown.

An ADO Feature is a container, not an implementation profile. It does not
receive parent product code or a parent PR. Local children use real local work
references, never numeric ADO arrays.

The engine binds one breakdown approval before the selected child effects.
Create only the children the approved breakdown lists. Re-read assignment
first; leave started or other-owned children untouched. Preserve their work
and reused designs. Child readiness/close-out comes from current actual
relation and completion observations, not a worker summary.

Report the package and indexes, then return to the controller. This station
does not switch profiles, write size or start another child's workflow.
