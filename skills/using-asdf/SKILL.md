---
name: using-asdf
description: Use when starting an ASDF conversation or continuing explicitly selected work
---

# ASDF: one engine, selected workers

The person drives the work. The engine chooses its next action. Run every ASDF
command as `node "<plugin root>\asdf.js" ...` with the root from the session
bootstrap, directly in the shell (one command, its whole JSON reply), never in
a sub-agent. Input goes inline with `-Json '<json>'`.

**Every reply names its next command** in `next` (`command` plus `input`, an
`ask` to put to the person, or `say`). Follow it. The playbooks in
`asdf:intake` (new work) and `asdf:controller` (everything after) give the exact
command for each routine step; do not run `--help` for anything they list. If a
call fails, its `expected` field shows the input it takes.

- **New work:** use `asdf:intake`; a work-item ID is optional. One form, then
  `controller start` with every answer. The bootstrap's `ASDF_INTAKE` line
  already holds the teams, this repository, the person's ADO identity and
  cached Features; ask nothing it answers, and keep domain questions for
  requirements.
- **Existing work:** use `asdf:controller` (playbook "Continue existing work").
- **Pick a recorded session:** use `asdf:sessions`.

Local work needs no ADO configuration. Setup remains a manual terminal command.

Exactly four profiles: Feature, Bugfix, Refactor and Express. Full designs have
one complete design approval; technical stages and plans add no routine gates.
An eligible explicit Express implementation request needs no HLD or mini-plan
approval, but still needs checkout, baseline, tests, task review and self-review.

Azure DevOps is reached only through the Azure DevOps MCP server.
ASDF never calls it itself: a reply names the exact tool and arguments, you call
it, and report what it returned.
Nothing ASDF writes goes into the product repo except code changes on ASDF branches.
Keep it simple: make the smallest change that delivers the feature.
Every ADO comment it writes starts with `[ASDF]` and uses a template from `asdf:ado-work-items`.

Normal repository instructions and build/test/review helpers still apply.
Work, decisions, logs and adopted-rule evidence remain in the context.
