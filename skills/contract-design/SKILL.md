---
name: contract-design
description: Use when selected to design an ASDF work item's affected contracts
---

# Contract design

Use `asdf:stage-worker`. Consume current contract requirements and scope.
Write `design/contract-design.md` with H2 `Design`, `Compatibility` and
`Verification`: exact interfaces/schemas/examples, failure semantics,
compatibility strategy and proof for every upstream requirement.
Cite current sources and genuine decisions, recording deferred/gap rows honestly.
This output feeds one complete HLD package; return it and its index without
asking for another approval.
