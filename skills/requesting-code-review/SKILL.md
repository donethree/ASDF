---
name: requesting-code-review
description: Use when selected for ASDF independent design review or whole-change self-review
---

# Exact scoped review

Use `asdf:stage-worker`. Review the supplied current artifacts/indexes and
actual base..HEAD. Run every review skill the repo provides.
Check for over-engineering and bloat, not just bugs.

Design review checks source-grounding, builder feasibility, complete contracts,
NFR proof and unchanged behavior. Whole-change review checks the approved
package and plan on full routes; Express/small review uses the scoped request
and acceptance criteria, without requiring nonexistent HLD/plan files.

Inspect actual test/check receipts and visible advisories. Advisory failure
is said in the review/delivery summary, not relabelled passing or made into an
extra approval gate. Traceability proves structure, not that a test is useful.

The reviewer returns original JSON `{verdict,findings,report}`; actual host
capture binds the exact scope, inputs, outputs and range. A worker cannot write
its own authoritative review/human receipt. Return findings or the review;
the controller and engine own the next stage.
