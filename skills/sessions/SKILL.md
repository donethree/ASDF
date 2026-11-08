---
name: sessions
description: Use when selecting or inspecting recorded ASDF conversations and work associations
---

# Select a recorded conversation

Run the session CLI's `session-catalog` for local/ADO associations, native
targets and explicit unreadable-history diagnostics. Bare `sessions` remains
the legacy read-only numeric JSON listing. Neither query refreshes state.

Present associations while deduplicating native targets. Bind the person's
choice to that row's exact opaque `selection`, not its position, title or ID
prefix. `session-prepare -Selection "<token>"` revalidates fresh context,
work/mode/native identity, history and uncertain historical attachment.
Cancel performs no write or launch.

For standalone terminal selection the person runs
`node "<plugin root>\asdf.js" --sessions`. It uses exact native `--resume`
and inherited interactive stdio. A launched client is not a confirmed native
switch. In-session/app selection uses `sessionResume.handoffSession` only
with an actually supported host switch capability. Without one, return its
exact command and say no switch occurred (`command-only`).

Reserved bindings, missing native history, exports and ASDF-generated live
thread UUIDs are not native resume proof. Keep them readable; continuing their
work in another conversation is a separate explicit action. Active/uncertain
historical workers on the selected conversation need terminal reconciliation
before automatic attachment. Never allocate a hidden worker, infer a host API,
import history or substitute the most-recent session.
