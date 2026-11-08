---
name: nfr-design
description: Use when selected to design ASDF nonfunctional mechanisms and verification
---

# NFR design

Use `asdf:stage-worker`. Consume exact NFR requirements and scope.
Write `design/nfr-design.md` with H2 `Design` and `Verification`: mechanisms,
budgets, failure/recovery behavior, instrumentation and planned proof for every
upstream ID. Bind targets to actual sources or captured decisions, not assumed
performance/security claims. Return artifact/index into the complete HLD
package; the engine's existing design gate covers the complete revision.
