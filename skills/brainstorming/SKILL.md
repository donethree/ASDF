---
name: brainstorming
description: Use when selected for investigation, requirements, or HLD synthesis in an ASDF invocation
---

# Design work at the selected station

Use `asdf:stage-worker`, not an end-to-end HLD loop. The invocation names this
station, its supplied upstream inputs and exact outputs.

- **investigation:** inspect the registered repositories and actual source
  revisions. Record affected callers/readers, reuse, evidence-backed cause or
  preservation invariants, uncertainty and applicability facts in `analysis.json`.
- **requirements:** write `item.md` with H2 `Scope` and `Acceptance criteria`,
  stable requirement IDs, boundaries/exclusions and sourced applicability.
  Preserve historical provider snapshots separately.
- **HLD synthesis:** integrate the selected contract/NFR outputs into one
  complete package. H2s: `Intent`, `Requirements`, `Design`, `Compatibility`,
  `Verification`. Include reuse, unchanged behavior, edge cases, dependencies
  and captured decisions within that structure.

List every new dependency in the HLD. Breaking something that works today is
not an assumed approval. Cite actual source files/commits and register them in
the output's evidence index. An unanswered question stays open.

The engine selects independent design review and the one complete-target
approval. Technical stages do not ask for approval individually. Eligible
Express and qualifying Bugfix/Refactor small routes have no HLD station.
Existing/shared HLDs remain under their recorded governing owner; report
unresolved inputs rather than creating a second design or changing ownership.
