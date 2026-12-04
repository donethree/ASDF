---
name: intake
description: Use when opening an ASDF idea, selecting existing tracked work, or executing the intake stage
---

# Intake: one form, one command

Intake gets out of the way. Ask once, start once, then the work runs. The
bootstrap's `ASDF_INTAKE` line has what you need to ask without looking
anything up: `teams` (each with cached `features`, or the two `readFeatures`
calls when the cache is cold), `workspace` (the configured repository this
session runs in), `adoIdentity`, `lastDestination` and the `profiles`.

`<root>` is the plugin root. Run each command directly in the shell. A new
`intentId` is a fresh UUID per piece of work; reuse it only to change answers
before the item is created.

## New local work

1. One `ask_user` form: where (Local, branch only | Local, PR to this repository),
   workflow (feature, bugfix, refactor, express; recommend one), title (prefilled
   from the request).
2. Run:
   `node "<root>\asdf.js" controller start -Json '{"intentId":"<new uuid>","title":"<title>","description":"<human-readable scope>","entry":"<the person''s whole message>","sessionStart":<ASDF_NATIVE_SESSION_START>,"tracking":"local","profile":"<feature|bugfix|refactor|express>","delivery":"<local|pr>","workspacePath":"<repository folder, for pr>"}'`
3. The reply is the work's first stage (`workKey`, `next`). Continue with the
   main loop in `asdf:controller`.

## New Azure DevOps work

1. One `ask_user` form, every question at once:
   - where: each team in `ASDF_INTAKE.teams` (last used first) | Local;
   - parent: that team's cached Features (mine and recent first, at most 15)
     | New Feature (ask its title) | No parent | an ID typed in;
   - type: the configured parent type (Bug for a bugfix) or Task;
   - workflow and title, as for local work.
   When the chosen team's `features` is null, run its two `readFeatures` calls
   first (`<server>-wit_backlog` list_work_items, then `<server>-wit_work_item`
   get_batch with those IDs) and pass what they returned as `featureCache`.
2. Run:
   `node "<root>\asdf.js" controller start -Json '{"intentId":"<new uuid>","title":"<title>","description":"<human-readable scope>","acceptanceCriteria":"<acceptance criteria, if known>","entry":"<the person''s whole message>","sessionStart":<ASDF_NATIVE_SESSION_START>,"tracking":"ado","profile":"<feature|bugfix|refactor|express>","workspacePath":"<ASDF_INTAKE.workspace.path>","ado":{"team":"<team>","type":"<type>","parent":{"id":<feature id>}},"featureCache":{"team":"<team>","items":[<features you read, optional>]}}'`
   Use `"parent":{"create":{"title":"<feature title>"}}` for a new Feature,
   `"parent":null` for none, or `"existing":{"id":<id>}` instead of `parent`
   to work on an item that already exists. Optional: `"areaPath"`,
   `"iterationPath"`, `"assignee"` inherit the selected parent's values first,
   then the team's last defaults and `adoIdentity`.
   `description` is readable scope, constraints and exclusions, not a command
   or a local-file pointer. `acceptanceCriteria` is optional when not yet known.
   `entry` preserves the original message only; it is never published as scope.
3. The reply is `question`: its `next.ask` is the Create preview. Ask it with
   `ask_user` (Create | Change | Cancel):
   - Create or Cancel: `node "<root>\asdf.js" controller respond -Json '{"subject":<subject>,"questionId":"<directive.question.id>","decision":"<create|cancel>","answer":"<the person''s words>"}'`
   - Change: run step 2 again with the same `intentId` and the edited answers.
4. Each `ado-write` reply names one call: `tool`, `arguments`. Make that call,
   then report what it returned:
   `node "<root>\asdf.js" controller report -Json '{"subject":<subject>,"actionId":"<actionId>","result":{"outcome":"confirmed","id":<the ID it returned>}}'`
   The next reply is the next write (the item, then its parent link) or, once
   the work exists, its first stage with its `workKey`. Continue with the main
   loop in `asdf:controller`.

Every created item carries the tag `asdf-<first 8 of intentId>`, so a lost reply
is looked up, never created twice: a `lookup` reply names the read; report
`{"outcome":"confirmed","id":<found id>}`, or `{"outcome":"not-applied"}` when
the read finds nothing, and the write is issued again. A call that failed is
`not-applied`; a call whose outcome you cannot tell is `uncertain`.

Domain questions (what exactly to change) belong to requirements, never to the
intake form. The work's own `intake` stage is recorded by `start`; no worker runs
for it.
