---
name: live-continuation
description: Use when a selected ASDF session receives design answers, approval, PR feedback or its scoped live check
---

# Continue only this work

Use the "Waiting on a PR or a design answer" playbook in `asdf:controller`.

- A chat answer to an open question is recorded with `controller respond`.
- When work starts waiting on Azure DevOps (PR review, the merge after
  autocomplete, a design answer posted there), the reply that says so carries
  its timer as `next`: the `manage_schedule` call. Create it and bind its ID with
  `controller watch`. Each tick's prompt starts `ASDF_WATCH_TICK=` and names the
  reads (the PR, its active threads and its builds; or the work item and its
  comments) and the `controller check` to run. It is the timer, not the person,
  and never an answer or an approval.
- `controller check` reports what you read, taken as given. A new comment, a
  failed build or test, or a merge conflict sends the PR to its repair worker,
  with the errors and comments; the PR's next wait arms a new timer. When the
  work no longer waits, the reply returns `stopSchedule`, and you stop that
  schedule. A tick for a watch that has ended replies `stopped`. A reply with
  `attention` (a merge held by a failed build, comments or conflicts) is said to
  the person.
- Local design waits are answered in chat; there is nothing remote to poll.
- Without `manage_schedule` in this host, say the person checks back manually
  (`controller check` when they ask). No daemon or polling loop is started.

Reads never grant merge authority: the PR's own votes and policies approve its
gate, and the merge is recorded only when a read shows the PR completed. After
answers or approval, the same conversation continues through the engine's
current route, preserving completed work.
