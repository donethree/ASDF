# ASDF: Automated Software Development Flow

https://github.com/user-attachments/assets/c8d0a4b3-d73d-4a56-9f36-43b54ba5d26e

ASDF is a **GitHub Copilot** plugin that takes an idea or an explicitly selected
Azure DevOps work item through a source-backed development workflow. It can
deliver a tested, reviewed local branch without creating an ADO item or PR.

It follows the same cycle as Superpowers (design, plan, test-driven implementation, review, finish). What ASDF adds is the steering between those steps:

- Start through `/asdf:intake` with an idea, an owned work-item reference, or an
  explicit local implementation request. Assignment alone enrolls nothing.
- Choose Feature, Bugfix, Refactor or Express. Full routes gather one complete
  design approval; applicable contract/NFR stages add no routine approval gates.
- Eligible Express implements the bounded request without an HLD or mini-plan
  approval. Every delivering route still requires baseline, tests and review.
- The engine supplies the next action; the controller executes only its selected
  worker and reports actual evidence. Delivery is the explicitly selected local
  branch or supported ADO PR, never a fabricated merge.

You decide unresolved questions, applicable breakdown/design targets and real
PR review. Decisions and adopted-rule provenance remain durable in the context;
tracked work also uses its actual ADO transports. Workflow artifacts stay outside
product repositories; product code remains on its authorized branch.

## How it works

The diagram below is the full-design tracked PR route. Express omits its HLD/
planning gate; local delivery ends at a retained reviewed branch, not a PR merge.

```mermaid
flowchart LR
  A[Work item assigned to you,<br>enrolled through intake] --> B[Deep dive into the code,<br>HLD drafted, questions asked in rounds]
  B -->|you answer in ADO<br>or in a session| B
  B -->|you approve| C[Plan and<br>implementation tasks]
  C --> D[Implement task by task,<br>TDD and a review per task]
  D --> E[Self-review]
  E --> F[Pull request]
  F -->|review comments| F
  F -->|approved and green| G[Merge via auto-complete]
  G --> H[Close tasks, as-built notes,<br>memory bank]
```

- **Full-design routes.**
  - For each PBI or User Story, ASDF creates an **HLD task** and a **Review task** under it. A Feature gets a breakdown into PBIs instead (see [Large work](#large-work-features-and-their-pbis)).
  - Before drafting, it does a **deep dive** into the code:
    - how it works today;
    - what it can reuse;
    - what depends on what it will change, searched in every workspace you configured;
    - the edge cases the code already handles.

    Every claim cites a file and line.
  - It drafts the HLD from the work item, the deep dive, and the decisions recorded for earlier items in the same repo. The HLD lists what it reuses, what must keep working and the edge cases. Breaking something that works today is always your call, never ASDF's.
  - Questions it can't settle go out in **rounds**. Each round is one ADO comment with a table of multiple-choice questions, ASDF's recommendation listed first.
  - Before asking for approval, a fresh reviewer checks the HLD against the code: anything it reinvents, breaks, misses or gets wrong.
  - The full design, mermaid diagrams included, is attached to the HLD task as markdown.
  - ASDF's comments, and the descriptions it writes in full, are Markdown, with tables for questions, decisions and summaries. A description someone else wrote keeps its format; ASDF never converts it.
  - If the PBI already has an HLD task (tagged `asdf-hld`, or titled `HLD...` or `Design...`), ASDF uses it rather than creating a second one. It drives that design only if the task is assigned to you and this item owns the design. Replies on a shared HLD never authorize ASDF to rewrite it.
- **The applicable approval gate.** Full routes require the current complete
  design's approval; eligible Express/small routes have no HLD gate. Governing/
  shared approval still applies. Actual current ADO or captured chat decisions
  are admitted by the engine; a worker's summary is not approval.
- **Hands-off after approval.**
  - ASDF writes the plan and creates the **implementation tasks** under the PBI.
  - Before implementation starts, it reads the repo's README and worktree/
    bootstrap, build and test skills and follows them to make the checkout and
    feature branch. An existing branch for the item, even with commits, is
    adopted rather than recreated. It then records a real baseline build and
    tests once per checkout and reuses it on resume. A red baseline (say the
    default branch itself doesn't build) is recorded as known failures; only
    new failures block.
  - Without README guidance, ASDF makes a short linked worktree from the
    default branch. If that can't be initialized, it uses the configured
    checkout on the item branch from a fetched base the README names
    (`origin/main` or, say, a last-known-good build branch). Uncommitted
    changes are never switched away, reset or stashed.
  - It implements each task with a fresh subagent and reviews it.
  - It runs a self-review: its own reviewer, plus every review skill your repo provides.
  - Then it opens the PR.
- **The PR loop.**
  - ASDF fixes or answers review comments, and fixes builds.
  - Once the PR is approved, the build is green and no comment is left unanswered, ASDF sets auto-complete, and Azure DevOps merges when its policies pass.
  - After the merge, ASDF closes its tasks. It closes the parent too, but only if the parent is yours and all of its child tasks are done.
  - It then adds as-built notes to the HLD and records the HLD and its decisions in a local **memory bank**, which future designs reuse.
- **Changing your mind.** Reopening an approved HLD task stops build work and sends the item back to design. This works until the PR is set to auto-complete. After that, the PR still merges.
- **Single Tasks and Bugs.** Profile/variant selection records explicit evidence,
  rather than writing historical size/route fields.
  - Design tasks and implementation Tasks governed by an already tracked PBI stay in that parent's workflow, not separate branches.
  - **Small** (a few lines, no new interfaces or dependencies, nothing to decide): it goes straight to TDD and a PR, with no HLD and no new work items. Review uses the Task description, and its summary is in the PR rather than a nonexistent Review task.
  - **Complex, with no parent:** ASDF asks you to parent the Task to a PBI or User Story, and waits.
  - **Complex, under a parent with no HLD yet:** ASDF runs the full design flow. The Task becomes the implementation task.
  - **Complex, under a parent that has an HLD:** if the Task fits the approved design, ASDF plans only that Task. Otherwise it proposes changes to the shared HLD's owner and waits; it never edits the parent's design on behalf of a standalone Task.

## Requirements

- GitHub Copilot CLI or the GitHub Copilot app.
- **Node.js 22.18 or later**, installed before you install the plugin, with `node` on your PATH. Check with `node --version`. ASDF's hooks and CLI are TypeScript that Node runs directly, so there's nothing to build and no packages to install.
- git on your PATH.
- Local checkouts of the repos ASDF works on (workspaces), such as `C:\src\Payments`.
  ASDF follows each repo's README for feature branches and checkouts, and
  otherwise creates a short linked worktree. It can also work directly in the
  configured checkout, on a branch under `user/<userName>/`. It never
  searches the disk for repos or clones one.
- **ADO access through MCP when work needs it.** ASDF discovers available tools
  in the running host, including existing local ADO servers and shared services
  that accept an organization parameter. Manual init prepares a dedicated
  remote entry per organization so workflow tools do not depend on a local
  server's version or filters. ASDF uses MCP, never the `az` CLI or REST calls.

  The wizard stages these entries during review and writes them only at final
  **Save**, preserving existing local servers and unrelated MCP settings:

  ```json
  "asdf-ado-contoso": { "type": "http", "url": "https://mcp.dev.azure.com/contoso", "headers": { "X-MCP-Insiders": "true", "X-MCP-Toolsets": "wit,repos,pipelines" }, "tools": ["*"] }
  ```

  The Insiders header enables remote WIQL; toolsets cover work items,
  repositories/PRs and pipelines/builds. Name collisions or explicit restrictions
  on the dedicated entry require manual review, never silent removal. Setup
  does not start a server or authenticate. Runtime errors identify actual
  capability/access failures; an absent server hint alone is not an error.

## Install

First install [Node.js](https://nodejs.org) 22.18 or later, if `node --version` shows an older version or nothing. Then:

```shell
copilot plugin marketplace add donethree/ASDF     # or a git URL, or the path to a local clone
copilot plugin install asdf@asdf-dev
```

The GitHub Copilot app uses the same plugins as the CLI.

ASDF carries its own copy of the Superpowers engine, so **disable Superpowers and Superlite** while ASDF is enabled. Their skills share names with ASDF's (`brainstorming`, `writing-plans`, ...), and the wrong one could load. Disable them with `/plugin`.

Then run the manual setup command below in a terminal.

## Set up: installed plugin

After installing `asdf@asdf-dev`, run setup from **any directory** using the
installed plugin's full path. No cloned checkout is needed.

**Windows (PowerShell):**

```powershell
node "$HOME\.copilot\installed-plugins\asdf-dev\asdf\asdf.js" --init
```

This resolves to `C:\Users\<username>\.copilot\installed-plugins\asdf-dev\asdf\asdf.js`
with the standard Windows user profile.

**macOS/Linux:**

```shell
node "$HOME/.copilot/installed-plugins/asdf-dev/asdf/asdf.js" --init
```

These commands use Copilot's standard installed-plugin location. For direct/local
installs or a custom `COPILOT_HOME`, use the ASDF plugin root printed at session
startup instead.

Setup is **not a skill** and does not use a model, contact ADO, start an MCP server
or sign in. It reads local Git metadata and prepares configuration files only.
Agents and automation tell you to run it manually; they do not launch the wizard.

**Offline/local setup:** enter `:local` at the first prompt. Choose an external
context folder, a safe branch user name, and optionally register existing Git
checkouts. Review and Save writes only the context pointer and
`<context>\local.config.json`. No ADO/MCP configuration is required or changed.
Existing ADO files are preserved even when their backlog settings are invalid;
the common branch user name must agree. A non-Git project can begin a design
without registering a checkout. Normal Git/branch checks still apply before
implementation. New versioned records use schemaVersion 2; existing version-1
personal pointers retain their version and other fields.

For ADO setup, enter the context folder at the first prompt.
The numbered wizard explains every input with fictional examples and offers
Add/Edit/Remove/Continue. Organizations, projects, repositories and backlogs
each ask **Add another?** after an accepted entry. Enter one value at a time;
spaces and commas in a path are literal, not separators.

1. **Context folder:** for example `C:\asdf-context`, outside every Git repo.
   A separate prompt collects the **worktree parent folder**, such as `Q:\w`.
   ASDF reserves six-character names there so each newly created worktree's
   complete root path is at most 13 characters. The wizard rejects parents too
   long for that budget. Planning files, logs and sessions stay in the context.
2. **Organizations and projects:** `https://dev.azure.com/contoso/Commerce`
   identifies organization `contoso` and project `Commerce`. Paste the whole
   URL or use the prompt's name form. Registration alone does not watch a project.
3. **Code repositories:** `https://dev.azure.com/contoso/Commerce/_git/Payments`
   identifies repository `Payments`. The next prompt asks where its code is
   **already checked out**, for example `C:\src\Payments`. ASDF checks origin
   locally; it never clones. Browser view parameters such as `?path=/src` or
   `?version=GBmain` do not change the repository identity. You can also start
   with an existing checkout path; editing offers the saved values as defaults.
   Legacy URLs such as
   `https://onedrive.visualstudio.com/SharePoint%20Online/_git/SPO.Core`
   also work: organization `onedrive`, project `SharePoint Online`, repo
   `SPO.Core`. The matching checkout may use either the legacy or dev.azure.com
   spelling of its origin.
4. **Backlogs/project watches:** paste a team URL such as
   `https://dev.azure.com/contoso/Commerce/_backlogs/backlog/Data%20Movement/Features?showParents=false`.
   It registers team `Data Movement` as an explicit destination, not a
   membership/assignment filter. `%20` means a space; `Features` and
   `showParents=false` are browser view settings, not backlog-level identities.
   A project URL selects the whole
   project, with optional individually entered Area Paths.
5. **Work-item types and branch user name:** keep the shown defaults or edit
   them. `jdoe` produces branches such as `user/jdoe/12345-add-export`.
6. **Review, then Save:** nothing is written before confirmation. `:back` returns
   to editing; `:cancel`, Ctrl+C or EOF cancels without saving. Menu **9: MCP
   entries (required)** shows the dedicated remote ADO entries staged for each
   org. Save includes `mcp-config.json`; cancel writes nothing. Existing local
   server entries are preserved. Setup does not log in or contact ADO.

Save does not create or read retired phase-instruction files. Existing files
remain byte-for-byte unchanged, including malformed JSON.

The config is `<context>\asdf.config.json`; its pointer stays in
`~/.copilot/asdf/settings.json`, never `~/.asdf`. Only configs with numeric
`schemaVersion: 2` are supported; version 1 configs are rejected, not migrated.
Projects require explicit `watchScopes`. Custom `workItemTypes` must include
`parent`, `task` and `feature` lists; an empty `feature` list disables Feature handling.
At least one repo and one watch source are required by ADO setup, not local setup.
Watch settings are retained as explicit menu roots, never subscriptions.
Adding a repo does not
subscribe its project, and a backlog does not implicitly choose a code repo.
An org's `mcpServer` is optional. Existing values remain preference hints;
a missing or stale hint does not block runtime discovery of another usable server.

The normalized intake library offers configured destinations and **Run locally**.
Backlog browsing uses actual scoped process levels, supported types, parent
rules and explicit page/breadcrumb identities. One unavailable scope does not
remove other destinations or local work. Creation previews show destination,
type, title, parent, assignee, area, iteration and required/custom fields
together. Confirmation prepares an engine effect before any provider mutation;
partial creation retains the actual ID and reconciles before further steps.
Owned creation additionally requires a genuine, separately captured current-user
observation bound to the actual connection and process. The chosen assignment
must be its exact observed wire token, not a branch username or display label.
Without that observation creation is unavailable; browsing, owned existing
selection and local work do not gain an identity-lookup requirement.
New classification selects a profile/eligible variant through engine open or
explicit plan revision, never writes `route`/`size` patches, and preserves legacy
resume. Bugfix/Refactor small and Express remain distinct.
`controller intake` uses registered current-host tool schemas and the public
tool-start/capture/tool-submit path; no Node adapter is required. It retains
original results, observes scope and maps literal fields to the discovered
schema. Missing discovered capabilities remain explicit; local work is available.
Direct structured results and coherent MCP structured/text-content envelopes
are supported. When the host saves a large result to a temp file instead of
returning it, ASDF copies that whole file beside the original capture as the
result arrives; the notice and its preview are never used as the result.
Reads change nothing outside ASDF, so an unfinished read never holds up another
call, a supporting read (a binding's `reads`) completes without a projection,
and a failed, lost or no-longer-available read is simply invoked again under a
new call ID. Actual IDs survive before normalization; unsupported IDs,
assignee identities and relation URLs are refused before the projection is
frozen, so a corrected source-bound submission remains possible. Failed or
ambiguous originals never become success or proof that a write did not happen.
Scope comes from the item's own self URLs and structured organization/project
facts, not Hyperlinks, remote relations or attachments. A read needs only to not
contradict the selected organization/project/team; a write's result and the
read that settles an uncertain write still need positive scope in the original
result, where a GUID URL alone cannot establish a project name.

Re-run the same command to edit setup. All valid configuration updates are
allowed, including context, checkout, organization and branch-user changes,
while items are active, waiting or unresolved. Setup does not inspect item
state, restore removed connections, stop workers, release locks or move history.
Existing item records and worktrees keep their recorded values; subsequent
operations use the updated configuration and retain their normal ownership,
repository and branch checks. Setup does not change Git remotes or grant
permissions. Concurrent edits to configuration files involved in the save and
partial write failures are reported. General Copilot preferences are read only
for advisory plugin warnings and do not invalidate your setup draft.

ADO access is exercised during explicitly selected work, not
a separate first-run verification step. Tools are discovered by capability and
their org/project routing is checked through the step's required reads before
writes. Only a genuinely unavailable operation reports an access/capability
problem; no init rerun is required just to supply a server hint. Unattended runs
report problems without asking chat questions. If MCP configuration changed,
an already-running Copilot session may need its normal MCP reload.

## Stage customization

Select a custom harness's explicit stage worker, instruction files and skill
sequence. The compiler and current engine ticket are their single owner.
The removed `phase-instructions` command, phase before/after templates and
execution-packet `customInstructions` no longer execute or validate anything.
Old files and hook ledger text are retained, inert and never migrated or
replayed. Normal repository instructions and build/test/review helpers remain.

## Daily use

| You want to | Do this |
|---|---|
| Start work on something | Name an owned item, or describe an idea and choose a backlog/create preview or local work. |
| Small explicit implementation | Select eligible Express; no HLD or mini-plan approval, with actual tests and review. |
| Start large work | Name a Feature instead of a PBI. ASDF breaks it into PBIs, each with its own HLD and PR. If you name a PBI that looks too big for one PR, ASDF suggests making it a Feature, and you decide. |
| Answer design questions | Reply on the HLD task, for example `Q1 A, Q2 B` or `go with your recommendations`. Or, in a session: "let's go through the open questions for 12345". |
| Approve the HLD | Post `approved` on the HLD task, or mark that task Done after the request. You can also approve the current version in an interactive session. Conditional approval/change requests require revision. |
| Approve a Feature's breakdown | The same, on its Breakdown task. |
| Start a PBI that waits for another | Move it to In Progress. ASDF's run summary tells you when what it waits for is done. |
| Send a design back | Reopen the HLD task before the PR is set to auto-complete. |
| Review the PR | Review it as usual. ASDF fixes or answers each comment and merges once the PR is approved and green. |
| Unblock an item | Reply to the `[ASDF] Blocked:` comment on it. The next run picks it up. |
| Continue selected work | Resume its conversation or use the explicit work key with the engine. |
| Select a conversation | `/asdf:sessions`, or standalone `node "<plugin root>\asdf.js" --sessions`. |

**Name the package in the work item**, for example `Payments` in its title or description. ASDF matches it to one of your workspaces. If the work item names no package you have a workspace for, ASDF asks: in the first HLD question round for a PBI, or in a comment on a Task.

ASDF only works on a Feature, PBI or User Story while it's **In Progress**. If you start one from a session, ASDF offers to move it there. Every item assigned to you still gets a local folder, so it's ready when you move it.

### What ASDF creates in Azure DevOps

| Item | Title | Tags | When |
|---|---|---|---|
| HLD task | `HLD: <parent title>` | `asdf; asdf-hld` | At pickup. Holds the design attachment, the decisions table and the question rounds. |
| Review task | `Review: <parent title>` | `asdf; asdf-review` | At pickup. Holds the self-review summary. |
| Implementation tasks | `Impl <n>: <step>` | `asdf; asdf-impl` | After HLD approval, one per plan step. |
| Pull request | `<id>: <title>` | | After the self-review. Lists the planning decisions and the self-review results. |
| Feature | the PBI's title | | Only when you agree to make a large PBI a Feature. The PBI goes under it. |
| Breakdown task | `Breakdown: <feature title>` | `asdf; asdf-breakdown` | When ASDF picks up a Feature. Holds the breakdown attachment, the decisions table and the question rounds. |
| A Feature's PBIs | from the breakdown | none | After the breakdown is approved, assigned to you. They're ordinary PBIs, so they carry no ASDF tags. |

**ASDF acts under your name.** Every comment it posts starts with **`[ASDF]`**, which is how it tells its own comments apart from yours. It only posts a fixed set of comments: question rounds, approval requests, answers and approvals given in a session, blockers, task-size and parent requests, Feature splits, HLD updates and proposals, and the final and Feature summaries. It never posts progress updates.

Each decision is recorded with how it was made:

- **Design decisions** (`D1`, `D2`, ...) are listed on the HLD task. Each one is either decided by a person, in a session or an ADO comment, or an ASDF assumption that was approved along with the HLD.
- **Planning decisions** (`P1`, `P2`, ...) are made by ASDF after approval. They're listed in the PR description.

## Large work: Features and their PBIs

The project's actual process supplies hierarchy levels and supported types.
An ADO Feature container gets breakdown/approval and verified child deliveries;
it is not the same as the Feature implementation profile. Each child selects
its own profile and applicable approval/delivery route.

- **Name a Feature,** and ASDF goes straight to its breakdown: what the Feature needs, and the PBIs to build it in, in order. For example, "move the subscription files into a database" becomes two PBIs: import the existing data, then move the readers to the new tables.
- **Separate deliveries:** ASDF proposes explicit decomposition/applicability
  facts and a supported parent/type creation preview. You authorize that exact
  change. Existing work adopts a changed route only through admitted revision;
  historical size values are preserved, not patched.
- **The breakdown** works like a lighter HLD: a deep dive into the code across the Feature, then question rounds and approval on the Feature's **Breakdown task**, with every decision recorded. It holds the requirements, the PBIs, and only the decisions that span PBIs. Each PBI's detailed design stays in its own HLD.
- **After approval,** ASDF creates the PBIs the breakdown lists, assigned to you, and starts the ones that wait for nothing. Each one then runs the normal flow, and its HLD starts from the breakdown, so settled questions aren't asked again.
- **You start a PBI that waits for another,** by moving it to In Progress. ASDF never starts it; its run summary tells you when what it waits for is done. That way, for example, you can wait until an import has actually run in production.
- **When every PBI is finished,** ASDF closes the Feature, if it's yours and all its children are complete, and posts a summary.
- **Changing the plan.** Reopening the Breakdown task revises the breakdown. PBIs that have started keep their own HLDs, and ASDF never removes a PBI.

## Interactive continuation

Manually started item work stays in its conversation. When an HLD or Feature
breakdown waits for answers/approval, ASDF registers a session check when the
host exposes its recurring-prompt tools. **Checks start at five minutes and
increase by five each time, up to sixty minutes.** Actionable chat feedback or
a design/PR transition resets the next wait to five minutes. You can give feedback
or approve the current design in chat, post `approved` in ADO, or mark the owned
design task Done. Chat approval continues immediately; ADO changes are picked
up by the next check without a separate "continue" prompt.

The same live flow monitors PR feedback, build/check readiness and merge
completion. PR approval still requires real ADO reviewer votes and policy
checks; saying "approved" in chat cannot supply a PR vote. After a Feature
breakdown is approved, ready child PBIs continue one at a time in the same
conversation, with separate HLDs/worktrees/PRs. Dependency-gated Proposed
children still require a person to start them, and other workers' children
are never taken over.

Polling runs only while the host can process this interactive session.
Busy tools/question forms, suspension or closing it may delay ticks. If
scheduling is unavailable or disallowed, ASDF says so instead of installing
a daemon or claiming a check is running. There are no new setup settings.
Historical workers and subagents
do not create these live watches.

A reservation covering the next polling delay plus ten minutes of grace
(initially 15 minutes) is renewed only after a complete successful refresh.
It records the freshness of the waiting session and expires when checks stop
succeeding. Errors do not imply approval. Historical claims never impose an
item-authority lock or prevent manual continuation.
Unchanged polls are quiet; decisions/errors use the existing compact log,
never chat bodies or per-check heartbeat noise.

Ask to stop watching to cancel only this thread's watch. Local `live-info -Id`
and `session-info -Id` expose the current wait and expiry; they do not start a
model or polling. Rejoining manually revalidates state and the host schedule
rather than trusting stale chat/schedule IDs.

Approval is version-bound in all modes. Accepted feedback prevents the prior
version from being implemented, even after live priority expires. Later
feedback supersedes an earlier Done transition. ADO comment approvals use
`approved` or `approved, ship it` with optional `.`/`!`; `approved if ...` or
`approved, but change ...` are feedback, not unconditional approval. Shared
designs cannot be approved by proxy. Feature self-ID design fallbacks use
explicit approval, never closing the Feature as a design task.

## Retired automation and selectable sessions

Portfolio allocation (`bg-orch`, `do-next`, `queue`, `queue-report`) and new
persistent-worker launch are removed, without aliases. Stop old schedules using
their owning host/old runtime. ASDF never cancels unrelated schedules, kills
old processes or deletes historical state/transcripts/worktrees.

`session-catalog` returns version-2 local/ADO associations, exact opaque
selection tokens, deduplicated native targets and explicit unreadable-history
diagnostics. Ordinary inspection uses `loadWorkflow(work)` without executable
rule preview, so absent old clones or invalid unused rules do not erase history.
Bare `sessions` preserves the legacy read-only numeric JSON.

`session-prepare -Selection "<token>"` validates a fresh exact selection,
current work/mode/repository/native identity, readable native history and
historical attachment state. Confirmed binding IDs are native; generated ASDF
thread UUIDs are not. Optional version-2 `session\host.json` observations bind
workKey/threadId to `nativeSessionId` from actual sessionStart or
COPILOT_AGENT_SESSION_ID provenance. No import or native list/show API is used.
Missing/unverified/reserved/export-only history cannot resume a native client.

Standalone `node "<plugin root>\asdf.js" --sessions` presents a picker, then
launches exact `copilot -C <verified-directory> --resume <full-native-id>` with
inherited interactive stdio and no headless/permission-elevation flags. Cancel
writes/launches nothing. The result is `launched`, not `switched`; failures
remain failures. In-session/app switching has no established automatic adapter:
an exact printed command is `command-only`, with no switch claimed. Only an
actually supported host action confirming the exact ID can return `switched`.

Historical binding/request/run/claim/error/result/status/export readers remain.
An active or uncertain old worker on the same native conversation prevents
automatic attachment, not manual work in another conversation. Terminal-only
`session-recover -Id <id> -RunId <run-id> -Action retry -Reason "<why>"`
preserves that conversation. Uncertain runs additionally require explicitly
confirmed descendant termination (`-ProcessesStopped true`), same-host and
dead-PID checks. `-Action replace` cannot allocate a conversation.
Retain authoring-work engine journals and immutable adopted-rule sources even
after completion; active rule packs require their provenance.

### Local-keyed PR continuation

Local work with an actual selected ADO delivery PR uses
`local\<uuid>\session\live-watch.local.json` (schemaVersion 2), not the numeric
item/watch parser. `localPRWatch.ts` exports prepare/read/bind/enter/finish/
suspend/stop operations through the existing typed `watch-update` journal
owner. Records carry genuine workKey/rootWorkKey, ASDF thread, watch generation,
numeric schedule identity, five-to-sixty-minute cadence/freshness and the actual
PR repository/ID/source HEAD/branch. Native identity stays in `session\host.json`.

`localPRWatchActions` returns bounded `read-pr`/`list-schedules` actions;
`reconcileLocalPRSchedules` accepts actual inventory and explicit completeness.
Incomplete/unavailable inventory returns manual-only without registration or
cancellation. Complete inventory may request one registration, adopt an exact
matching schedule or cancel only an older generation of the same work/watch.
Binding requires the real returned schedule ID. The engine never calls ADO or
a scheduler. The public controller bridge reads only this selected PR and exact
watch generation. Unsupported scheduling returns manual continuation; no
daemon or portfolio loop is substituted.

`validateLocalPRResume` requires a current complete version-2
`local-pr-watch-observation`: exact work/watch/generation/target, observedAt,
identified complete provider-result source and actual PR repository/ID/source
HEAD/status. Missing/changed/foreign/stale source or target cannot authorize
continuation. It returns `validated` with `mergeAuthorized:false`: current
votes/policies and the existing engine's delivery admission remain mandatory.
Failed reads never renew freshness. Actionable activity resets to five minutes.
Numeric version-1/2 watches keep their original payload and recorded version.

Short operation guards record their owner. A guard from a provably dead local
process is reclaimed without removing a new holder's guard. Foreign-host,
corrupt or unverifiable guards remain explicit maintenance errors.

### Lightweight decision log

Live work writes compact operational decisions to
`<asdf-context>\automation-YYYY-MM-DD.log`, directly in the context root.
Dates and timestamps are UTC; the next append selects the current day's file.
Expired files are pruned on append only when their entire UTC day is older
than five days. This may retain today plus five preceding daily files.

The log records meaningful work outcomes and source failures, not unchanged
polls or heartbeat noise. Historical pass entries remain readable.

These are **not session logs**: no prompts, conversations, internal reasoning,
CLI session IDs, source code, raw ADO/tool output, or heartbeat chatter is copied.
Existing per-item transcripts and implementation ledgers remain separate.
Reasons are short operational explanations. Plain-text fields are escaped and
each record is limited to 2 KiB.

Skills use `automation-log -PassId <pass> -Action <action>` on the existing
ASDF CLI. A failed append or cleanup is an observation warning, not a business
blocker; it must not stop work or replay an already successful action. No
logging package, configuration step, background timer or external service is used.

### Execution across repositories

The coordinator may start in one folder and work on items in different configured repositories. Each code worker receives a verified `execution-context.json`: repository identity, original checkout (read-only), item worktree, branch, artifact folder, CLI entry and target-repo instruction files.

Workers use explicit checkout working directories and absolute file paths, load root and applicable nested/scoped repository instructions, and validate edit targets with `code-path`. Build/review CLI helpers reject another repo or branch before running. Code is edited only in the item's recorded checkout; two unfinished items never share one.

This is execution routing and validation, not a shell sandbox. Copilot must still have the appropriate narrowly scoped directory/tool permissions. Missing permissions block work rather than expanding access automatically.

On Windows, use a drive-qualified context/worktree path for shell builds. `task-done` rejects a UNC working directory instead of letting the command shell fall back elsewhere.

### Single authority for legacy and local updates

Lifecycle, approvals, design publications, live generations, feedback, child/task
results and execution bindings now use the deterministic engine's one journal
owner. Generic `item-set -Id -File` permits only a string `title`; all authority
containers (`hld`, `ado`, `repo` included), unknown/dotted keys, arrays and null
are rejected with `ASDF_PATCH_FORBIDDEN_KEY`.

`stage -Id -Stage -File` accepts the exact source-bound typed engine event whose
result is that stage. A missing source gives `ASDF_ENGINE_TYPED_OPERATION_REQUIRED`,
not approval or a same-stage success. `signals -Id -File` takes a complete
`provider-observation` with actual subject/target, revision, observed time and
signals; incomplete reads cannot infer business progress. Established pure
approval, assignment, PR and child rules still determine recognized progress.

Use `design-effect -Operation -File`, `work-relations -Role -File` and
`task-effect -File` to report actual typed publication/question/adoption/closure,
provider roles or local WorkRef relations, and task results. Each accepts
`-Id` or `-Work`; a local link never becomes a numeric ADO child. Publications
need their actual complete artifact manifest and returned comment/attachment or
captured local host result. `design-request` preserves its target-file syntax
and reads the matching `hld.v<N>.publication.json` receipt; preflight is not a
successful publication.

Feedback reads are pure. A valid receipt without its pending marker still blocks
approval and makes `engine next` request reconciliation. `engine recover` or
observe repairs it without duplicate comments, invented approval or task replay.
`design-feedback-consume -FeedbackId -Summary -File` requires the original receipt,
actual revised outputs and matching completed host capture, then records real
consumption. `local-feedback-receive` and `local-feedback-recorded` use `-Work
-File` with local-keyed records instead of numeric ADO comments. Existing numeric
watch generations and five-to-sixty-minute backoff are retained.

Old and nested numeric record versions stay 1 or 2 as originally stored; only
new engine sidecars use 2. Compiler eligibility remains runtime evidence, never
authorization. Shipped controller/stage skills use exact start/selected-worker/
report contracts instead of independently routing or patching lifecycle fields.

### Bounded controller captures

The user-message and tool-result hooks are observers, not approval gates.
They retain original host payloads, including extra metadata such as
`traceparent` and `toolCallId`. Capture errors are nonblocking warnings in
`asdf-hooks.log` under the temporary directory (`ASDF_HOOK_LOG` overrides it);
they do not reject input, replace a tool result, or request a repeated answer.
The engine still validates source, question, target and actual execution proof.

For a prepared question, the existing pre-tool hook records an `ask_user`
call's identity and question boundary without denying the form. Its result is
retained as `host-user-form`, not a fabricated chat prompt. `controller
user-captures` exposes that original proof and form action; `controller respond`
accepts a genuine accepted response for the matching question. Dismissal,
decline, unknown outcomes and stale forms never supply an approval.

`controller run -Adapter <absolute-module>` executes one selected action through
that actual adapter. Native conversational execution instead uses
`controller prepare -File <input>` with the host's actual `native` capabilities:
`agents`, `skills`, an `instructionExecutor` for instruction-file bindings and
`terminal: "synchronous"`. Named agents require their exact capability; a generic
instruction executor is not their replacement. Implementation also preflights
its separate task reviewer. Missing executors or blocking checks fail before
start.

The prepared task carries both `ASDF_RESULT_CAPTURE` and `ASDF_INVOCATION`
markers. Its return must match `responseContract`: StageReturn for domain work,
or `{verdict,findings,report}` for a review-only stage. Original reviewer text
becomes the report and observer-owned receipt without a redundant reviewer.
`controller review-prepare` selects task reviews with their own instructions,
runner, scope and actual range. Retained v2 invocations without the optional
contract still require genuine independent review evidence. Object and valid
JSON-string task arguments are supported; background acknowledgements do not
occupy terminal lanes.

Adapter worker/review promises return final `HostReturn` results; an adapter
that returns only a start must explicitly use `completion: "started"`.
For a selected synchronous native task, the hook retains the original
postToolUse payload and final text before interpreting its schema. Malformed
prose, fenced JSON or missing fields remain unchanged in their capture.
`controller reconcile` reports a sourced `terminal-return-failure`, not a
passing stage/review/check or a false not-applied effect. Partial files,
existing artifacts and actual check runs remain intact. Native task start
envelopes are retained separately, never as final results.
Retained v2 awaited adapter captures remain usable without the new optional
metadata/sidecars; old native captures with unestablished final mode stay
unresolved rather than being guessed terminal.

Use `controller select-session` to associate the explicitly selected subject
with an actual user-prompt observation, or with the original
`ASDF_NATIVE_SESSION_START` payload and the person's whole entry. SessionStart
supplies that payload as non-durable host context; it is not an invented native
message or a later answer. Confirmed request-to-work handoff carries the
association through its actual owner records, without another tracking choice.
Prompt hooks no-op before setup and for unselected conversations. Durable
capture/query paths are scoped to selected work, not an archive or scan of every
conversation.

The engine records a question/target boundary in the selected conversation.
`controller respond` accepts a genuine response observed after that boundary,
not an initial, old or unrelated prompt paired with a new timestamp. Exact
committed decisions replay, legacy held approvals remain valid, and explicit
selection/handoff remains possible without a routine re-approval. Genuine
provider approvals and PR votes retain their own source rules.

A failed attempt has its own owner-recorded response boundary and exact
`retry` target in the error/blocked directive. After addressing the failure,
an explicit retry uses `controller respond` with that target and a genuine
newly observed response in the selected conversation. It is not an extra
technical/design approval. Old, foreign or earlier-attempt messages cannot
authorize it; explicit conversation handoff and legacy retry sources retain
their applicable paths.

`controller reconcile` reuses actual captured results. Its `not-invoked` result
names `controller recover-not-invoked` and the exact action; only original proof
that the controller did not invoke it admits a new attempt. Invoked exceptions,
timeouts and unsupported native completion modes remain uncertain. They never
become false not-applied evidence or permission for another dispatch. Normal
host permissions and all retained histories remain intact.

After explicit conversation selection, an invoked native mutation keeps its
original call, target, tool binding and result. `controller tool-state` and
`tool-submit` can recover that exact earlier effect capture without relabeling
it into the new session. `run` cannot prepare another create for that effect;
use its returned pending-call instructions or `controller reconcile` for a
readonly lookup of the actual returned ID. Unrelated earlier captures remain
unavailable, and handoff does not ask for approval again.

Native scheduling also follows explicit conversation selection. Earlier
session-local IDs/calls remain history; the current session does not need to
inventory or cancel inaccessible older-session timers. Existing watch generation
and cadence owners retire those bindings. Manual checks/stop work without
native scheduling or a selected conversation. Known scheduler/provider schema
errors are checked before watch preparation or retirement.

`controller schedule` supports `prepare`, `inventory`, `reconcile`, `register`,
`bind`, `observations`, `check`, `suspend` and `stop`. `observations` reads the
selected watch's original durable timer-hook payloads; pass its proof in
`check`'s `timer`. Command userPromptSubmitted stdout is dropped, not injected
context. There is no documented guarantee that every scheduler injection fires
that hook. Without an actual source, check manually (omit `timer`), never invent
host timestamps/IDs or successful refresh. Stable-cadence distinct captured
fires read fresh provider data; same-source replay and retired generations
cannot advance/rearm twice or grant merge authority.

Scheduler `tool-submit` accepts source-bound `{value:{result}}` projections
without provider scope. Explicit original completeness/session-scope and exact
IDs/prompts are required; discovery metadata, diagnostics, failed/ambiguous/
truncated results cannot supply them. Corrected original-source submissions
remain possible. Supported JSON/MCP source contracts and aliases are documented
in [the native transport reference](skills/controller/native-tools.md); unknown
host output shapes remain unresolved/manual. Complete inventory precedes
registration/replacement, and no match after uncertain registration never
permits a duplicate. Only actual inventoried own retired-generation IDs are
cancelled. No adapter module, daemon or additional approval gate is required.

### Local work foundation

The CLI also supports local work without an ADO work item, MCP access or
`asdf.config.json`. The foundation below is shared with the deterministic
engine; conversational controller integration remains separate. The existing
setup wizard and skills remain ADO-oriented.

Local identity is stored at `<context>\local\<uuid>\work.json`. Creation writes
a complete version-2 record under `<context>\.local-work-pending` before
atomically publishing its UUID directory. Interrupted staging is not a work
record and does not block existing ADO or local execution. Broken canonical
records still block checkout inventory: the diagnostic names the path to
restore from backup. Only after confirming an entry has no checkout reservation
or retained work should you manually move an abandoned entry outside
`<context>\local`. ASDF never removes existing entries or repairs link targets.

Use the existing context pointer (`settings-set -ContextPath "<context>"`)
and a separate local config input:

```json
{
  "schemaVersion": 2,
  "userName": "jdoe",
  "workspaces": ["C:\\src\\Payments"]
}
```

Save it with `node "<plugin root>\scripts\asdf.ts" local-config-set -File
"<input.json>"`; `local-config` reads the saved configuration. Every listed
workspace must already be a Git checkout. ADO, GitHub, other Git remotes and
originless Git checkouts are supported; ASDF does not initialize, clone or
change remotes. Optional `worktreeRoot` uses the same short-path limit as ADO
setup. Reading the shared branch policy does not require a configured backlog.
ADO and local explicit `userName` values must agree; malformed/conflicting
policy blocks pushes rather than disabling their branch restriction.

Create a record with `work-new -File "<request.json>"`, where the input is:

```json
{
  "title": "Repair payment export",
  "profile": "bugfix",
  "workspacePath": "C:\\src\\Payments",
  "delivery": "local"
}
```

The result has a stable `local:<uuid>` key and artifact folder
`<context>\local\<uuid>\`. `work -Work "<key>"` reads it without changing it.
Omit `workspacePath` to record a design-only idea; implementation still requires
an explicitly selected real Git checkout. `profile` and `delivery` are optional
(no selected profile and local delivery by default). Choosing a profile does
not execute it or authorize bypassing its eventual approval/evidence checks.
Local config/work files are version-2-only.

After following the repository's branch/checkout procedure, use
`checkout-record -Work "<key>" -Path "<checkout>" -Reason "<procedure>"`.
The branch must be under `user/<userName>/`. Run `baseline -Work "<key>"
-BuildCommand "<build>" [-TestCommand "<tests>"]` before product edits.
`execution-context`, `code-path`, `worktree-path`, `source-fallback`, `baseline`,
`task-brief`, `task-start`, `task-done`, `review-package` and `ledger-add` accept
exactly one legacy `-Id <number>` or new `-Work "<key>"`; their other arguments
are unchanged. ADO keys use `ado:<org>:<positive-number>` and retain the existing
cross-organization ID-collision limitation. New work-aware packets carry
`workKey`/`ref`, and `legacyId` only for actual ADO work.

Commands verify the recorded Git identity, physical path and branch, reject
shared unfinished checkouts/path escapes, and run builds/tests in that checkout,
not the launcher. A failed recorded baseline is truthful known-failure evidence;
`task-done -KnownFailure` must explicitly name a matching baseline failure.
Local `source-fallback` never switches a remote branch automatically: adopt the
source using the repository procedure and `checkout-record`. A reserved
`worktree-path` is not a created checkout.

Local delivery retains the verified/reviewed branch; it does not push, delete
the delivered checkout or claim a PR merge. The engine owns completion
and review/verification evidence admission. An ADO repository may separately
select `delivery: "pr"` without a work item; its PR metadata contains no invented
work-item link. Actual PR operations still require real ADO MCP results,
reviewer votes and policies. GitHub PR delivery is not implemented.

## The guard

ASDF installs a `preToolUse` hook. While the plugin is enabled, it blocks these actions in every Copilot session. It checks the shell tools, and MCP tools that run processes, such as Desktop Commander's:

- force-pushing, and pushing to `main` or `master`;
- once setup has saved your user name, pushing to any branch outside `user/<name>/`. That includes a bare `git push` and `git push origin HEAD`, because the guard can't see which branch those reach. Pushing tags is fine;
- `az devops`, `az boards`, `az repos`, `az pipelines` and `az artifacts`;
- web requests to `dev.azure.com` or `*.visualstudio.com`, including `az rest`;
- voting on a pull request, and bypassing branch policies.

To check that it works, ask Copilot to run `echo ASDF-GUARD-SELFTEST`. It should be blocked with an `ASDF guard` reason. Git global options with separate values are parsed before checking push destinations. The guard remains a command-pattern check, not a shell sandbox; retain branch policies and tool permissions. If the guard itself fails, it lets the command through rather than block every shell command.
An invalid configured branch policy is handled separately: pushes are denied
with the configuration correction, while non-push tools continue normally.

## Where files go

```
<context>\
  asdf.config.json        orgs, projects, optional MCP hints, work item types, workspaces, user name
  local.config.json       independent local Git workspaces and branch user name (version 2)
  custom-instructions\org-<org>\project-<project>\repo-<repo>\instructions.json
                         legacy phase instructions retained from older installs; ignored, not migrated
  memory\org-<org>\project-<project>\repo-<repo>.md
                         merged items and decisions, isolated by full repository identity
  # Code worktrees are separate: <worktreeRoot>\<six-character-name>
  <id>-<slug>\            one folder per work item, kept after merge
    item.md               snapshot of the work item
    execution-context.json verified execution packet for code workers; refreshed, never treated as a permanent grant
    deep-dive.md          how the code works today, what depends on it, and its edge cases, with file and line
    hld.md                the design; hld.v<N>.md is each version sent to Azure DevOps
    breakdown.md          for a Feature, its breakdown into PBIs (breakdown.v<N>.md likewise)
    questions.md          question rounds and answers
    decisions.md          every decision, with how it was made
    plan.md               the implementation plan
    reviews\              self-review reports
    sdd\ledger.md         implementation progress, so a later run can resume
    session\             persistent CLI binding, current status, last complete transcript and per-run evidence
    state.json            stage, Azure DevOps ids, PR, branch and timestamps
  local\<uuid>\
    work.json             local identity, repository, lifecycle and separate delivery metadata (version 2)
    item.md, hld.md, plan.md, reviews\, sdd\, ...  familiar artifacts as work produces them
```

Nothing goes into your repos except the code changes on ASDF's branches.

New versioned item, live-watch, interaction and session records use
`schemaVersion: 2`. Supported legacy version-1 records remain readable; updates
preserve each existing record's version, including historical requests inside
session runs. Unsupported versions fail without overwriting the file. New
personal settings use version 2; updates preserve the existing pointer's
version. `asdf.config.json` stays at version 2. Legacy phase-instruction files
remain untouched and are neither loaded nor migrated.

`worktreeRoot` is selected during manual init and used only for new default
worktrees. A checkout made by the repo's own procedure, or an existing branch,
is recorded where it is with `checkout-record`; it only has to hold the item's
repository on a branch under `user/<userName>/`. Location selection
does not grant directory access. Re-run init on an older setup before creating
new worktrees. ASDF will not move or delete your work merely because the root changed.

Use `asdf.ts memory-path -Org <org> -Project <project> -Repo <repo>` for the encoded memory path. Legacy name-only indexes are left in place; an entry is reused only after its linked item's full repository identity is verified. Equal repository names in different projects are supported; use `item-repo -Org ... -Project ... -Name ...` to select one. Equal work-item ids across organizations still report an explicit collision.

## Troubleshooting

- **ASDF doesn't seem active in a session.** Its hooks run on Node.js. Check that `node --version` prints 22.18 or later in a new terminal, and that the plugin is enabled (`/plugin`).
- **"ASDF is not initialized".** Run the [installed-plugin setup command](#set-up-installed-plugin) manually.
- **A required ADO operation says "sign-in needed".** Use the owning host's normal sign-in procedure (`/mcp`); ASDF does not authenticate automatically.
- **ADO lookup or WIQL failure.** ASDF first discovers other available tools
  that can target the same org. If none can perform the required operation,
  check the reported server/capability/error. Re-run init only to correct
  org/project/team values or prepare the required remote MCP configuration.
  Unsupported team queries are reported without expanding scope.
- **An automation run stops at a permission prompt.** Configure only the required approvals through the host's normal permission controls. In sessions mode, check the child CLI separately; never disable safeguards to make it proceed.
- **A session run fails or is incomplete.** Inspect `session-info`, the run's `stderr.log` and `events.jsonl`. Progress already recorded in state/ledger is preserved; a failed transcript export does not undo completed work.
- **The wrong brainstorming skill runs.** Disable Superpowers or Superlite with `/plugin`.
- **The guard blocks too much, or nothing at all.** Run the self-test above. The guard logs its own errors to `asdf-hooks.log` in your temp folder (`%TEMP%` on Windows).

## Development

- **How it fits together:** [ARCHITECTURE.md](ARCHITECTURE.md) describes the flow, the hooks, the skills and the scripts.
- **Deterministic logic** is TypeScript under `scripts/lib/`, behind the CLI `scripts/asdf.ts`. Node runs it as is, with no build step and no runtime packages:
  - settings, and item state and stages;
  - approval evidence, atomic guards and one selected work's route;
  - repo-skill discovery and the SDD workspace;
  - the guard.
- **Judgment and Azure DevOps calls** live in the skills, under `skills/`.
- **Tests** use Node's built-in test runner:

  ```shell
  npm test
  ```

- **Type checking** needs the dev packages (TypeScript and Node's types) once: `npm install`, then `npm run typecheck`.
- **Skill behavior** is checked with the dry-run scenarios in `tests/scenarios/`. Use `asdf:writing-skills` when you change a skill.

## License

MIT, the same license as Superpowers. See [LICENSE](LICENSE), which also keeps Superpowers' copyright notice.

## Declarative workflow definitions

The library compiler in `scripts/lib/profiles.ts` prepares deterministic plans
from `workflows/profiles/` and `workflows/stages/`. It supports exactly Feature,
Bugfix, Refactor and Express, with explicit version-2 custom harness replacements.
The deterministic engine below consumes these plans. Compilation itself does
not run skills, approve a design, prove eligibility, perform checks or deliver
code. Conversational controller/worker integration and legacy setter adaptation
remain separate work; existing skills do not yet drive this protocol. See
[Declarative workflow compiler](ARCHITECTURE.md#declarative-workflow-compiler)
for the library contract and customization boundaries.

## Deterministic engine protocol

Both `node "<plugin root>\asdf.js" engine ...` and
`node "<plugin root>\scripts\asdf.ts" engine ...` call the same library.
Run `engine --help` for exact event fields. JSON fields are case-sensitive;
unknown fields, incompatible event kinds and duplicate flags are errors.
No engine command calls ADO or dispatches a host worker.

| Operation | Arguments |
|---|---|
| `open` | `-File <open.json>` |
| `next`, `status`, `resume`, `recover` | Exactly `-Work <key>` or `-Request <uuid>` |
| `start`, `report`, `decide`, `observe` | `-File <payload.json>` |
| `pause` | `-Work <key> -File <pause.json>` |
| `compile` | `-File <selection.json>` |
| `verify` | `-File <verification.json>`; actually runs configured repository checks |

Open existing work with `{eventId,work,selection?}`. A selection is
`{profile,options}`, using exactly `feature`, `bugfix`, `refactor` or `express`
and the compiler's `delivery`, optional `variant`, `facts`, `externalInputs`,
`harness`, `workSelection` and `capabilities`. `definitionRoot` is deliberately
not public. Without a selection, historical work uses an internal remaining-work
adapter, never a fifth profile or retroactive Feature conversion.

Before work exists, open `{eventId,request:{title,tracking?,workspacePath?,
selection?,adoTarget?}}`. Tracking is null, local or ado. ADO creation needs
the exact `{org,project,kind,type,parentId,assignee,areaPath,iterationPath}`;
`kind` is parent/task/feature and `parentId` is a positive ID or null.
The request is `<context>\engine-requests\<uuid>.json`; its journal, effects
and source files are under `<context>\engine-requests\<uuid>\`.
Creation is a prepared typed effect for the controller, not an implicit ADO
call. Confirmation binds the real returned identity, not title matching.
Resolved requests return their recorded work key; cancellation creates no work.
Pre-work selections use the same compiler validation as work plans. Supplying
the missing profile settles its intake question without a design approval.
PR intake without a repository asks for `observe` / `repository-bind`, carrying
`workspacePath` and a sourced `repository-selection` bound to that exact request.
The shared repository validator selects its registered ADO workspace; no
checkout is created. Local creation effects retain the chosen `delivery`, and
confirmation rejects a returned work record with another delivery mode.

`next`/`status` never write, including for legacy work without sidecars.
Equal authoritative inputs produce the same ticket. Start the entire emitted
ticket before work/questions/effects. The successful start returns the current
revision and ticket. A duplicate start means reconcile, **not dispatch again**.
Use that subject, graph, stage, action and attempt for the response:

```json
{
  "schemaVersion": 2,
  "eventId": "one-stable-outcome-id",
  "subject": {"kind": "work", "key": "local:<uuid>"},
  "expectedRevision": 2,
  "graphHash": "<sha256>",
  "stageId": "investigation",
  "attemptId": "<from-start>",
  "actionId": "<from-start>",
  "kind": "stage-result",
  "outcome": "complete",
  "outputs": [{"path": "<declared artifact>", "sha256": "<sha256>"}],
  "evidence": []
}
```

Other report outcomes are `input-required` (a recorded question), `failed`
(a sourced infrastructure/check/business failure), `ready-for-approval`
(only an applicable gate), or an evidence-backed applicability `skip`.
`effect-result` instead carries `effectId`, outcome confirmed/uncertain/not-applied,
the actual `returnedId` or null, and a source file proof.
`terminal-return-failure` carries `lane` (worker or the exact selected review
lane) and the original controller-return `source`. Shared admission verifies
the invocation, final delivery mode and malformed declared contract; a valid
return, nonterminal acknowledgement or callback throw cannot use this event.
`decide` accepts a `decision` event with approve/change/answer/retry/cancel/local/ado
and its source proof. `observe` accepts an `observation` with its source proof.
Pause input is `{schemaVersion:2,eventId,expectedRevision,reason,source}`.
Compile input is `{eventId,work|request,expectedRevision?,selection?}`:
without expectedRevision it materializes only a derived work cache; omitting
selection preserves the opened snapshot's admitted plan and facts (or previews
the existing profile/compatibility route when no snapshot exists). An explicit
selection without expectedRevision compiles a candidate, never adopts it.
An explicit selection and expectedRevision adopt a plan through the owner.
Plan revisions preserve unchanged content approvals and invalidate affected
dependent results, not all completed work. Concurrency reissuance is not a
new design target.

### Sources and mandatory evidence

A proof is `{path,sha256}`. Output/source paths must physically remain inside
that subject's artifact root, including through links. Fact evidence files
are version-2 `fact` records binding workKey, fact name, value and the original
captured user message. A user source is
`{kind:"host-message",sessionId,messageId,role:"user",text,observedAt}`;
the engine does not interpret approval keywords in that message.

Human decision records are
`{schemaVersion:2,kind:"human-decision",subject,questionId,targetHash,decision,
answer,source}`. Their original question/content target is mandatory.
Human pause records use `kind:"human-request"` and `request:"pause"`.
Receipts describe captured observations, not cryptographic proof of identity.
Controllers must supply actual host/provider sources, never invent them.

Review records bind subject, stageId, attemptId, actionId, scope task/self/design,
exact inputs/outputs, current head and ancestor base, verdict pass, empty
unresolved findings, a hashed report, and a captured completed host-run source
with reviewer role/runId/time **and a hashed original captured host result**.
That version-2 `host-observation` binds the same subject/stage/attempt/action,
runId, role, status, time, scope, inputs/outputs, head/base and optional taskNumber.
Its `finalMessage:{id,text}` is the original structured reviewer return
`{verdict,findings,report}`; report text must match the actual hashed report file.
A plausible receipt header without this original result is not admitted.
Task reviews also name their taskNumber.
Implementation needs distinct task numbers and a test/review receipt for every
task; full routes additionally match the actual plan's Task N sections.
Verification uses actual repository commands, not a worker `testsPassed` flag.
The library's `executeTestEvidence(work,ticket,scope,taskNumber,base)` runs
bounded real commands, without fictitious completed implementation tasks.
An explicit `.asdf-verification.json` takes precedence over package.json and
supports non-Node repositories; the repository's own file wins over one kept in
the work's ASDF folder. Otherwise every applicable
build/test/lint/typecheck package script runs for final scope. No tools are
installed and no user environment or tool configuration is rewritten.

PR review, merge and close-out require the verification and self-review stages
only when those stages are in the work's plan. Work adopted with an open PR
carries only its remaining stages; what ran before adoption is not demanded
again, and the PR's own builds, policies and votes gate it. A commit made after
verification or adoption (a PR repair) needs a fresh final run of the current
HEAD before merge: the controller runs the repository checks itself when merge,
delivery or close-out starts, never a redesign or another self-review. PR votes
observed on a repaired head approve that head; changed reviewed artifacts still
need their own revision.

A `change` answer at PR review, or PR feedback observed while the PR waits (a
human thread whose last comment is not ASDF's, a failed build or a merge
conflict), sends the PR to the PR review stage's repair worker
(`receiving-code-review`), never back to delivery. Work recorded as
`pr-feedback` before the engine existed starts with that repair. When the
worker reports, the gate waits again for the PR's own votes on the new head.

`test-execution` records include the actual runId, bindings, scope, current
head/base/root/branch, taskNumber, source-bound policy and individual command/
exit/log proofs. A baseline, diff package, structural delivery JSON or ledger
summary is not a review receipt. `check` records are the strict sensor seam:
exact definition hash, bindings, inputs/outputs, head/base, pass outcome,
findings, covered criteria/evidence and the actual captured executor.
Actual deterministic evaluators produce the check capture, including structured
acceptance traceability. A reviewer assertion is not sensor execution.
Missing blocking-check proof fails explicitly; advisory sensors are not passes.

Provider observations use
`{schemaVersion:2,kind:"provider-observation",subject,provider:"ado",target,
revision,observedAt,complete,signals}`. Assignment and governing state must be
actually observed before ADO execution. Incomplete reads yield infrastructure
errors, never approval or business completion. Existing legacy signal meaning
and source ordering remain in their shared helper.
The governing `signals.workItem.id` must match the explicitly selected work.

An ADO Feature container uses an engine-owned parent-route wrapper over the
compiler's selected profile: intake/breakdown/actual child wait/close-out, never
parent implementation or retrofitted HLD gates. Complete child observations
carry unique IDs, this actual parentId, and state categories; terminal outcome
is children-completed, not a fictitious parent PR merge.
Unstarted local records may use their already explicit stored profile; historical
in-progress work uses its remaining compatibility route and original progress.

PR effects bind repository and source HEAD before creation/merge.
`effect-observation` records bind the exact effect/operation/outcome/returnedId,
source identity/time/completeness, and actual result
`{provider:"ado",repository,id,sourceHead,status,mergeCommit}`.
Creation confirms an active real PR; merge confirmation requires completed
status and the provider's actual merge commit. `pr-approval` sources bind
subject/question/target, repository/prId/head, actual reviewers/votes,
policies, build, threads and a complete identified provider snapshot. Chat
cannot supply PR votes. Local delivery retains a verified, reviewed branch
and records done, never fictitious merged status.

### Persistence and recovery

The sole new mutation service prepares version-2 transition records with exact
before/after images and hashes **before** replacing workflow/projection files.
`workflow.json`, `engine\transitions\`, `engine\effects\` and the compiled-plan
cache are additive. Existing v1/v2 projections retain their version.
The compiled-plan cache is never authoritative: new transactions exclude it,
and recovery retains historical cache images as journal metadata without
checking or restoring the current cache file. Commit completes before the
cache is refreshed from the admitted snapshot. A failed refresh reports
`operationApplied:true`; rebuilding or deleting the cache cannot undo progress,
change approval, or wedge recovery.
Legacy queries/adoption preserve approval/task history; receipt-only legacy
or local feedback yields pure reconcile and blocks stale approval.
`inspectDesignFeedback` and `inspectLocalDesignFeedback` expose the pure seam
for the later legacy/live adapters; reconciliation records the existing receipt,
not another approval/comment. Feedback consumption/publication callers remain
the later shared-owner integration, never an unconditional guard bypass.

Prepared transitions recover only files matching recorded before/after states.
An unexpected third state is a conflict; no guessed rollback/overwrite occurs.
Identical committed reports return the recorded result; changed event-ID reuse
fails. Post-commit derived-view failure reports `operationApplied:true`, so
reread rather than repeat the work. Slow evidence checks/processes run outside
short write guards, with fingerprints/HEAD/authority revalidated at commit.
No session ownership lock or portfolio scheduler is introduced.

On Windows, a short native rename denial gets a bounded retry of the same
prepared file or directory, not another work creation or engine action.
Persistent denial still fails explicitly. If staging cleanup also fails, the
error retains the original failure and names the remaining staging path;
inspect it after releasing the conflicting handle before removing it. Existing
canonical records are never deleted to make replacement succeed.

This is process-interruption recovery for cooperating writers, not power-loss
durability or filesystem-based exactly-once external delivery. Missing result
identity means reconcile the exact provider target before retrying. Existing
legacy public setters are not yet adapted; a protected projection change outside
the journal is an explicit authority conflict, not another engine state owner.

## Deterministic sensors and scoped rules

### Actual configured verification

Put the repository's existing commands in `.asdf-verification.json` when it
does not use npm, or when its verification policy differs from package scripts.
Keep the file in the repository to share it with the team, or in the work's
ASDF folder (its artifact folder under the ASDF context) to keep ASDF files out
of the repository; a repository file wins when both exist:

```json
{
  "schemaVersion": 2,
  "kind": "verification-policy",
  "checks": [
    {
      "id": "test",
      "command": {"executable": "dotnet", "args": ["test", "--no-restore"]},
      "timeoutMs": 120000,
      "result": "exit-code"
    },
    {
      "id": "build",
      "command": {"shell": "dotnet build --no-restore"},
      "timeoutMs": 120000,
      "result": "exit-code"
    },
    {"id": "lint", "notApplicable": "This repository has no separate linter."},
    {"id": "typecheck", "notApplicable": "The configured build supplies this check."}
  ]
}
```

This is configuration for tools already supplied by the repository/user,
not an installation request. IDs are distinct `test`, `build`, `lint`,
`typecheck`; `test` cannot be not-applicable. A command chooses literal
`executable`/`args` or a `shell` string, never both. Explicit `timeoutMs` must
be an integer from 1 to 2147483647 ms, the supervisor's actual Node timer range.
The outer synchronous deadline is that exact budget plus 15000 ms of cleanup
grace (at most 2147498647 ms); it does not use the same JavaScript timer.
Invalid, nonfinite, fractional or unrepresentable budgets fail rather than
being clamped. Package-script fallback retains a 600000 ms default per check;
that default is not an explicit-policy maximum.
Large output never fails a check: each stream keeps its first 128 KiB and last
384 KiB with a note of how much was omitted, and the command's own exit code
decides the outcome.
`inputs` may declare additional repository-relative input files. Optional
`knownFailure` names the exact recorded baseline failure: its nonzero exit
and matching baseline/current logs remain failures, never relabeled passes.
`result:"json"` requires the command's sole structured return to be
`{outcome:"pass"|"fail",reason:string,findings:string[]}`; a pass has no findings.
Malformed output, missing executable, timeout and bounded-output overflow are
`could-not-run`. The supervisor terminates only its own command tree.

Run the actual command boundary after obtaining the stage ticket:

```text
node "<plugin root>\asdf.js" engine verify -File "<verification.json>"
```

The file is `{schemaVersion:2,work:"local:<uuid>",ticket:<complete ticket>,
scope:"task"|"final",taskNumber:1,base:"<ancestor commit>"}`.
The response contains `proof`, `outcome`, and current `revision`. Exit zero
means the result was delivered, **not** that checks passed. Task scope runs
the configured test; final scope accounts for every configured check.
Every attempted command has a real command/exit/outcome log. Invalid policy
has a `verification-unavailable` diagnostic with `COMMAND=NOT_RUN`.

`check-execution` is an internal event available only to the real executor's
in-process admission capability. Its exact proof is journaled in `checkRuns`.
A worker cannot manufacture a run by copying log fields or writing a plausible
capture. Later admission checks the original capture, commands, policy,
source hashes/path bindings, actual HEAD and checkout. Slow commands run
outside guards; exact sources/HEAD are checked again inside commit.
Fallback to package scripts records that the explicit policy file is absent,
so a newly introduced policy cannot bypass the commit-time recheck.
A newer actual run supersedes an older result for the same attempt/task/scope,
even when the repository files and HEAD are unchanged. Absolute tool paths
are fingerprinted canonically while preserving their configured path binding.
Bare PATH tools, transitive dependencies and external environment state are not
comprehensively fingerprinted; use explicit tools/inputs when that matters.
An unchanged action report may rebind a revision advanced only by that action's
own check recordings; other intervening authority still requires refresh.
Previously admitted historical version-2 command receipts remain historical
evidence under their existing committed journal, never a way to submit a new
source-free pass.

### Artifact and source indexes

`scripts/lib/sensors.ts` exports
`evaluateSensors(context,stage,inputs): SensorResult[]`. The context contains
the real `WorkContext`, snapshot, ticket, base and owning evidence callbacks;
inputs contain output/index proofs and actual test proofs.
The engine invokes these evaluators at stage handoff, saves actual `check`
captures, and exposes normalized results in the report response and the next
worker's `advisories`. Review/delivery consumers receive the same evidence.
Document checks remain advisory unless an explicit binding makes them blocking;
warnings add no routine human approval gate. Required nonempty outputs and
existing test/review/approval floors remain mandatory.

Supply owned output indexes in `stage-result.sensorInputs:{indexes:[proof]}`:

```json
{
  "schemaVersion": 2,
  "kind": "evidence-index",
  "subject": {"kind": "work", "key": "local:<uuid>"},
  "stageId": "requirements",
  "artifact": {"id":"scope","type":"scope","path":"<canonical item.md>","sha256":"<sha256>"},
  "entities": [{"id":"R-001","kind":"requirement"}],
  "claims": [],
  "coverage": []
}
```

Entity kinds are requirement/design/task/code/test/decision/source.
Other than requirement IDs, entities need exact targets:
`{kind:"artifact",artifactId,path,sha256}` for registered artifacts,
`{kind:"code",path,sha256}` for current checked-out files/tests, or
`{kind:"git-source",path,head,sha256}` for an explicit immutable source blob.
The latter is source attribution only, not current implementation/test proof;
it permits code grounding before checkout without claiming historical code is
unchanged today. All targets are canonical, source-bound and hash checked.
Claims use `{id,sources:[registered source/decision IDs]}`. Structural source
attribution does not establish semantic support; specification/code review
remains necessary.

Coverage rows are `{requirementId,status,targets:[entity IDs],sources:[IDs],
reason?,decision?}`. Status is covered/gap/not-applicable/deferred. Missing
upstream IDs become gaps from the authoritative registers; producer-covered
lists are not the universe. Contradictory current rows are ambiguous, never
resolved by file order. Targets must exist at the recorded hashes.
Full verification traces design/plan/code/tests; Express/small routes trace
acceptance directly to code and actual checks, without synthetic HLD/plan.
Indexes for explicitly accepted external artifacts use stage `external-input`
and `registerInputIndex(work,proof)` / `engine report` kind `input-index`.
They retain the current work subject and exact compiler-authorized artifact;
foreign/unregistered sources cannot silently become current authority.
Already consumed/approved inputs use explicit source/plan revision, not a
metadata patch. That revision revalidates changed external as well as owned
output indexes and invalidates the affected downstream content target.

Sections use a deliberately bounded template subset: top-level unformatted
ATX H2 headings, excluding backtick/tilde fences and HTML comments.
Setext/container/indented headings, raw HTML, ambiguous/duplicate headings and
unclosed delimiters are `could-not-run`. No Markdown dependency or arbitrary
CommonMark/prose-completeness claim is made. Scope requires `Scope` and
`Acceptance criteria`; HLD requires `Intent`, `Requirements`, `Design`,
`Compatibility`, `Verification`. Contract/NFR templates use their declared
requirements/design/verification sections.

Exclusions use an actual `sensor-exclusion` record binding subject, stage,
requirement ID, status, reason, source artifact hash, register proof and original
captured user message. `recordSensorDecision(work,proof)` (or `engine decide`
kind `sensor-decision`) records it through the existing owner. Full-route
deferral also binds `designTargetHash` to the actual complete approved target.
Unjournaled user-shaped JSON is not adoption. No exclusion waives tests,
reviews, host permissions or the applicable human approval.

### Explicit scoped standing guidance

Historical memory remains byte-for-byte history, not automatically active
policy. `resolveRules(work,stage)` reads only explicit `workflow-config.json`
membership and selected packs:

```json
{
  "schemaVersion": 2,
  "ruleMemberships": [{
    "repository": "<the actual GitIdentity object from WorkContext>",
    "scopes": [
      {"kind":"org","id":"explicit-org"},
      {"kind":"team","org":"explicit-org","id":"explicit-team"},
      {"kind":"repository","repository":"<the same actual GitIdentity object>"}
    ],
    "packs": ["engineering"]
  }]
}
```

The quoted identity placeholders must be replaced by genuine objects, not
repository names or invented ADO identities. Originless/local repositories
work too: their physical common Git directory identifies the repository; an
anchor commit is identity evidence, not a mutable HEAD-based rule scope.
Equal names in different identities stay isolated. No company/team
membership is inferred from a remote or folder spelling.

`proposeRule(work,{packId,scope,stages,key,text,rationale,supersedes,
sourceDecision})` creates an inactive content-hashed candidate. Its source is
the actual scoped correction/decision; stages are exact registered IDs.
`approveRule(work,candidateHash,proof)` accepts only a version-2 `rule-decision`
with operation `adopt`, exact candidate hash/pack/scope and original captured
user message. Generic code/PR approval is not adoption.
`promoteRule(work,candidateHash)` applies that approval; equivalent content
deduplicates and preserves provenance. Explicit `supersedes` names actual
active content in that pack. `revokeRules(work,packId,ruleIds,proof)` requires
operation `revoke` and the exact IDs/scope, preserving history.

These operations emit `rule-operation` through `report` (candidate/promote)
or `decide` (approve/revoke). All use the same admission/reducer/journal.
Shared writes are only exact typed `rule-pack` targets at
`rules/packs/<pack>-<scope hash>.json`, serialized by the shared scope guard.
Immutable adopted rule-source snapshots remain in the originating work's
engine records. Changed candidates, stale decisions, missing scopes and
unexpected third states fail without rewriting history. Same-key differing
guidance remains visible as conflicts, not silently overridden.

The first actual worker pins guidance and its source/content hashes.
`loadWorkflow(work)` and `engine status` inspect recorded workflow/history,
without resolving unused current Git workspaces or rule packs.
`loadWorkflow(work,{previewRules:true})` and `engine next` explicitly preview
guidance only for a ready actionable stage. Resolution errors remain genuine
errors, never an invented empty guide. Status reports `guidancePreview` as
`not-requested` or `pinned`; use `engine next`, not a status inspection's
coordination view, to obtain the guidance-bound start ticket.
Actual start/promotion still validate required current guidance and reject its
real error before ticket validation. Completed, waiting and paused history
does not force an unused executable preview; record/journal corruption remains
subject to its existing strict reader.
Operations that actually use a recorded checkout, including resume and
verification, retain their existing checkout validation; ordinary inspection
does not make an unavailable checkout executable.
Metadata operations do not pin an empty set prematurely, and later promotion
does not reshuffle a running worker or approved scope.
`refreshRules(work,proof)` / `engine decide` kind `rules-refresh` is optional,
explicit boundary adoption: its `rule-refresh` source binds subject,
`rulesHash`, `application:"guidance-only"` and the original user message.
It refuses active workers/questions; material scope changes remain the design
revision owner's work. There is no fifth profile or phase before/after feature.

## Credits

ASDF is heavily based on two projects, and we're grateful to both.

- **[Superpowers](https://github.com/obra/superpowers)** by Jesse Vincent. ASDF's engine is copied from Superpowers 7.0.0 and adapted for GitHub Copilot and Azure DevOps.
  - Adapted: brainstorming, writing-plans, subagent-driven-development, executing-plans, requesting-code-review, receiving-code-review, finishing-a-development-branch, using-git-worktrees, and using-asdf (from using-superpowers).
  - Copied with small edits: test-driven-development, systematic-debugging, verification-before-completion, writing-skills and dispatching-parallel-agents.

  Superpowers is MIT-licensed, and its copyright notice is kept in [LICENSE](LICENSE).
- **[Superlite](https://github.com/iha2/superlite)**. ASDF borrows two of its ideas: asking questions in batched rounds with a recommended answer for each, and recording the agent's own calls instead of stopping to ask. No Superlite code or text is copied.
