---
name: live-continuation
description: Use when a selected ASDF session receives design answers, approval, PR feedback or its scoped live check
---

# Continue only this work/session

Use `asdf:controller`. A chat answer uses its original captured user message
and current question/target. A timer reads only the recorded work, native
conversation/ASDF thread mapping, watch ID and generation, then submits actual
observations and asks the engine for next.

Local design waits are chat-only: there is nothing remote to poll.
Local work with a genuine selected ADO PR uses `controller live` or
`controller schedule`, never a numeric work-item parser. `controller schedule`
also preserves genuine numeric watch records through their existing owner.
Follow the [native tool contract](../controller/native-tools.md) for complete
host inventories, one registration, actual-ID binding and selected cancellation.
Reads never grant merge authority.

The supported cadence is five minutes increasing by five to sixty; actionable
input resets it. Refresh the exact PR/design target and successful-read time.
Stale generations stop; failed reads stay unknown. Reconcile exact schedule
inventory before registration and retain actual returned IDs on uncertainty.
An actual timer supplies its original protocol payload to `schedule check`.
The scoped prompt hook excludes that protocol, including under host framing,
from human decision capture. A manual `live check` instead records a manual
observation; it does not fabricate a timer or approval.

When no actual host scheduler capability exists, say manual continuation is
required. No daemon, portfolio worker or substitute polling loop is launched.
After answers/approval, the same selected conversation continues through the
engine's current route, preserving completed work and real evidence.
