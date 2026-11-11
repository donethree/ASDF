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

Run or read the repository's tests and checks and note the visible advisories.
An advisory failure is said in the review/delivery summary, not relabelled
passing or made into an extra approval gate. Traceability shows structure, not
that a test is useful.

The review invocation declares ReviewReturn:

```json
{"verdict":"pass","findings":[],"report":"<original complete review Markdown>"}
```

`findings` is an array of strings. Use `"fail"` with the actual unresolved
findings when the review does not pass. This is the whole final reply; the
controller keeps the report as the stage's output and the engine owns the next
stage. A reviewer does not write approvals.
