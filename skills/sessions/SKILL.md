---
name: sessions
description: Use when selecting or inspecting recorded ASDF conversations and work associations
---

# Select a recorded conversation

`<root>` is the plugin root. Run each command directly in the shell.

1. List the recorded conversations and the work they belong to:
   `node "<root>\asdf.js" session-catalog`
2. Show the rows (title, work key, when) and let the person pick one with
   `ask_user`. Bind their choice to that row's exact opaque `selection`, not its
   position, title or ID prefix.
3. Prepare the resume:
   `node "<root>\asdf.js" session-prepare -Selection "<that row's selection>"`
   It revalidates the work, mode, native identity and history. Cancel writes
   nothing.
4. Its reply names the native `--resume` command for that conversation. If this
   host has no supported way to switch conversations, give the person that exact
   command and say no switch happened. To continue the work here instead, use
   "Continue existing work" in `asdf:controller`.

For a standalone terminal picker the person runs
`node "<root>\asdf.js" --sessions`. Bare `sessions` remains the legacy
read-only numeric listing. Neither query refreshes state.

Reserved bindings, missing native history, exports and ASDF-generated live
thread UUIDs are not native resume proof. Keep them readable; continuing their
work in another conversation is a separate explicit action. Never allocate a
hidden worker, infer a host API, import history or substitute the most recent
session.
