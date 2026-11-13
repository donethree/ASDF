---
name: live-continuation
description: Use when a selected ASDF session receives design answers, approval, PR feedback or its scoped live check
---

# Continue only this work

Use the "Waiting on a PR or a design answer" playbook in `asdf:controller`.

- A chat answer to an open question is recorded with `controller respond`.
- While work waits on other people (PR review, a design answer in Azure DevOps),
  `controller watch` prepares one timer for it; you create it with
  `manage_schedule` and bind its ID. Each tick's prompt starts
  `ASDF_WATCH_TICK=` and names the reads and the `controller check` to run. It is
  the timer, not the person, and never an answer or an approval.
- `controller check` reports what you read, taken as given. The reply says what
  is next; when the work no longer waits, it returns `stopSchedule`, and you stop
  that schedule. A tick for a watch that has ended replies `stopped`.
- Local design waits are answered in chat; there is nothing remote to poll.
- Without `manage_schedule` in this host, say the person checks back manually
  (`controller check` when they ask). No daemon or polling loop is started.

Reads never grant merge authority: the PR's own votes and policies approve its
gate, and the merge is recorded only when a read shows the PR completed. After
answers or approval, the same conversation continues through the engine's
current route, preserving completed work.
