---
name: using-asdf
description: Use when starting an ASDF conversation or continuing explicitly selected work
---

# ASDF: one engine, selected workers

The person drives the work. The engine chooses its next action. Use the quoted
`ASDF engine` path supplied by session bootstrap: `node "<plugin root>\asdf.js"`.
The `scripts/asdf.ts` entry remains a compatibility CLI, not another router.

**REQUIRED:** use `asdf:controller` for the next/start/selected-worker/report
contract. Its quick reference lists the commands and JSON inputs to start and
run work, so `--help` is not needed to begin. Start an idea with an engine
request; a work-item ID is optional.
Local work needs no ADO configuration. Setup remains a manual terminal command.

Exactly four profiles: Feature, Bugfix, Refactor and Express. Full designs have
one complete design approval; technical stages and plans add no routine gates.
An eligible explicit Express implementation request needs no HLD or mini-plan
approval, but still needs checkout, baseline, tests, task review and self-review.
Shared/governing and real PR approvals remain the engine's preconditions.

Azure DevOps is reached only through the Azure DevOps MCP server.
Nothing ASDF writes goes into the product repo except code changes on ASDF branches.
Keep it simple: make the smallest change that delivers the feature.
Every ADO comment it writes starts with `[ASDF]` and uses a template from `asdf:ado-work-items`.

Normal repository instructions and build/test/review helpers still apply.
Work, decisions, logs and adopted-rule evidence remain in the context.
No portfolio runner or phase-instruction handoff participates.
