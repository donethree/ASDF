# ASDF architecture

This document is for people who change ASDF (Automated Software Development Workflow). It explains how the plugin fits together: the flow a work item goes through, the hooks, the skills, the scripts, and where state lives. For what ASDF does and how to use it, start with the [README](README.md).

## Overview

ASDF is a GitHub Copilot plugin with three kinds of parts:

| Part | Where | Role |
|---|---|---|
| Skills | `skills/<name>/SKILL.md` | Judgment, and every Azure DevOps (ADO) read and write. The agent follows them. |
| Scripts | [`asdf.js`](asdf.js) and `scripts/lib/*.ts` | One deterministic engine chooses this selected work's route and admits authority. Its bounded controller invokes the selected host/provider adapter and returns real results. |
| Hooks | [`hooks/hooks.json`](hooks/hooks.json) | Bootstrap and permissions, original user-prompt capture and actual task-result capture through postToolUse. |

A step needing knowledge belongs in a selected worker. The engine alone chooses
the next stage for an explicit subject and admits lifecycle/approval/evidence.
The controller interprets human meaning, invokes real host tools and reports;
skills never edit owner state or reconstruct a competing route.

```mermaid
flowchart LR
    who["You and your originating session<br>(Copilot CLI or app)"]
    start["sessionStart hook"]
    guard["preToolUse hook<br>(the guard)"]
    skills["Skills"]
    cli["CLI and its TypeScript library"]
    ctx[("asdf-context folder")]
    mcp["Available Azure DevOps MCP tools<br>(local or remote)"]
    ado[("Azure DevOps")]
    wt["git worktree<br>(branch user/name/id-slug)"]

    who --> start
    start -->|"rules and paths"| skills
    skills -.->|"every shell and PR-write call"| guard
    skills -->|"node asdf.ts"| cli
    cli --> ctx
    skills -->|"MCP tools"| mcp
    mcp --> ado
    skills -->|"git"| wt
    wt -->|"git push"| ado
```

Five constraints shape the design:

- **ADO is reached only through the Azure DevOps MCP server**. Skills discover
  available tools at runtime by capability and verify the target org/project;
  one server may serve several orgs. Saved `mcpServer` values are optional
  preference hints, not fixed prefixes. Never use `az` CLI or REST calls; the
  guard blocks both. Code moves with `git`.
- **Nothing ASDF writes goes into the product repo** except code on its `user/<userName>/<id>-<slug>` branches. Designs, plans, questions, decisions, reviews and state live in asdf-context; code worktrees use the separately configured short parent folder.
- **ASDF never searches the disk for code.** An item's code is in one of the workspaces (local checkouts) listed at init. The work item names its package, and ASDF matches it to a workspace.
- **Unattended runs retain host permissions.** Required approvals must be configured through normal host controls; the guard hook is supplementary, not a sandbox or permission bypass. Unattended skills never call `ask_user`; questions go to ADO as comments.
- **ASDF acts under your identity** in ADO and git. Every comment it posts starts with `[ASDF]`, and that marker is how the signal rules tell its comments from people's.

## The flow

### Declarative workflow compiler

The compiler library is preparation for the new workflow engine, not a second
execution loop. It does not load host skills, run checks, create approvals,
write runtime state or perform delivery.

| Module | Role |
|---|---|
| [workflowTypes.ts](scripts/lib/workflowTypes.ts) | Strict version-2 profile, stage, predicate, binding and compiled-plan contracts. |
| [profiles.ts](scripts/lib/profiles.ts) | `compilePlan(profile, options)` selects the approved route, validates artifact dependencies and produces a deterministic content-bound snapshot. |
| [harness.ts](scripts/lib/harness.ts) | `resolveHarness(selection, root)` validates explicit manifests, replacements, authorized physical file paths and source provenance. |

Definitions live in `workflows/profiles/` (exactly `feature`, `bugfix`,
`refactor`, `express`) and `workflows/stages/`. The default full routes require
design review, one design approval and planning. Only explicitly qualifying
Bugfix/Refactor small work, and eligible Express, omit those stages. Express
never acquires HLD/plan inputs or another approval ceremony. PR review/merge
exist only for PR delivery. Express rejects an explicit route variant.

Compile options carry recorded boolean facts with evidence references.
Applicability uses only the closed `always`, `never`, `fact`, `all`, `any`,
`not` predicates: absent facts remain conditional, not a fabricated skip.
The compiled eligibility policy always requires runtime evidence before
product edits; compilation is not implementation authorization or proof that
any check ran.

A selected version-2 manifest extends `asdf`, with `stageOverrides` and four
allowed `profileOverrides` keys. Each replacement uses `mode: "replace"`,
an optional exact `agent`, ordered `skills`, `instructionsFile`, `sensors`,
`dependsOn`, `consumes` and `produces`. Sensor names default to advisory;
`{ "id": "...", "mode": "blocking" }` explicitly strengthens a check. Mandatory
checks and approval contracts cannot be removed. Supplemental output changes
require replacing all consumers at the same precedence and validating inputs.
Profile entries may declare `detail`, `stageOverrides` and `addedStages` using
the full stage schema. Added IDs use the manifest's namespace. Output types must
fit the declared phase, including additional outputs on built-in replacements.
Product-edit outputs belong only to implementation after checkout/baseline and
the applicable design approval, and before final verification. Checkout itself
cannot introduce product-edit outputs.

Added intake work runs between intake and breakdown (or investigation when
breakdown skips). Design-producing work runs between requirements and HLD
synthesis; review-only design work runs between HLD and design approval.
Planning follows design approval and precedes checkout. Added implementation
follows checkout and precedes verification, with the full route's governing
approval as an explicit dependency. Review follows verification and precedes
self-review. Delivery follows self-review and precedes close-out; close-out
work follows delivery and, for PR routes, merge. Unknown applicability retains
these bounds. Known-false added work receives no gate edges, so a skipped
optional stage cannot move a gate or invent an approval.

Precedence is built-in, selected harness, then explicit work-specific selection.
Multiple replacements at one precedence fail. Custom named agents/skills/checks
need an explicit capability registry; readable registry files must name their
own authorized absolute root. Shipped `asdf:<skill>` references resolve to
instruction files in the plugin, not to an assumed installed host agent.
All bindings record `execution: "not-executed"`.

Manifest/instruction/capability/external paths are relative to their declared
absolute root and checked physically, including links. Output paths are safe
relative artifact paths; the engine enforces containment at actual
write time. Required inputs need a selected producer or a readable explicitly
supplied external artifact. Optional and unresolved conditional inputs retain
their distinct contracts. Plans pin definition/instruction hashes and resolved
paths; changes to either change `graphHash`. The compiler never reads legacy
phase customization. Shipped skills execute one supplied station; controller
entry points follow next/start/selected-worker/report/next.

### Provider-neutral work and local execution

[`work.ts`](scripts/lib/work.ts) exports `WorkRef`, `WorkContext`,
`LocalWorkInput`, `resolveWork(key)` and `createLocalWork(input)`. Exact keys are
`ado:<org>:<positive-number>` and `local:<uuid>` (org/UUID canonicalized to
lowercase). ADO resolution uses the existing numeric record and collision
checks; local records never enter `itemPath`, numeric child arrays or ADO RPCs.
`WorkContext` contains the reference/key, artifact root, version, title, optional
profile, current lifecycle, repository and independent delivery. Only ADO work
has a genuine `legacyId`. Reads do not create sidecars or rewrite legacy records.
`resolveWorkRepository(workspacePath)` resolves an explicitly registered
repository without assigning it or creating a checkout, so the engine
can bind a design-only local record using the same selection check as creation.

Local identity resides in `<context>\local\<uuid>\work.json`. Record paths reject
links; artifact paths use the shared physical-containment helpers. Creation
stages a complete record under the checked sibling `<context>\.local-work-pending`
and atomically renames its directory into the canonical UUID inventory under
the settings guard, without overwriting an existing collision. Interrupted
staging stays outside that inventory. Missing, malformed or linked canonical
entries still fail closed with the affected path and manual recovery guidance;
existing entries and linked targets are never removed. New-only
local formats reject version 1. `internalWorkStore` exposes read/validation only.
The private `workRecordStore.writeLocalRecord(work, record)` persistence seam is imported only
by the journal store; storage cannot admit an event or select a route.

`localState.renamePrepared` shares one bounded operation policy between atomic
file replacement and local-directory publication. Only Windows rename
`EPERM`/`-4048` is retried, at most ten retries with waits of up to 20 ms within
a 200 ms monotonic budget after the first denial. Filesystem calls and OS
scheduling can add elapsed time. The source, destination and prepared bytes
never change; directory publication checks for a destination before every
attempt, preserving external collisions, including empty directories.
Other errors and non-Windows renames retain single-attempt behavior.
No work/engine/provider operation is replayed. Guard acquisition retains its
own raw-rename loop; the new budget is not nested inside its attempts.
Failed staging cleanup rethrows the original error with its native fields,
the cleanup error and the retained staging path, rather than reporting success
or removing the canonical target.

[`localConfig.ts`](scripts/lib/localConfig.ts) exports `getLocalConfig()` and
`setLocalConfig(input)` for independent version-2 `local.config.json`, using
the existing personal settings pointer. It validates `userName`, explicit
existing Git workspaces (including duplicate physical aliases), and optional
short `worktreeRoot`. It never creates a dummy ADO config or relaxes `getConfig`.
`branchPrefix()` is the single resolver for guard, checkout and reservation
policy. It reads the ADO username/repository subset without validating business
backlogs; both explicit names must agree. A configured policy error denies
pushes, including tags, while unrelated tools and unconfigured legacy behavior
retain their prior handling. Both config-save directions reject conflicts.

[`workspaces.ts`](scripts/lib/workspaces.ts) keeps strict ADO `resolveWorkspace`
and adds `resolveGitWorkspace`, `GitIdentity` and `GitWorkspace`. Local repository
identities record the actual origin (ADO, GitHub or another Git remote); originless
identity pins the physical common Git directory and an existing anchor commit.
Execution rechecks both source/checkout physical roots and identity, the recorded
branch and all unfinished ADO/local checkout overlaps. An ADO legacy record
whose origin was never stored reports `origin: null`; actual execution still
verifies its recorded organization/project/repository through the legacy owner.

`workExecutionContext(work, requestedRepoPath?)` returns `workKey`, `ref`,
optional genuine `legacyId`, CLI entry, repository identity, delivery, source/
code/artifact roots, branch, HEAD, checkout mode and normal repository instruction
files. It has no numeric `itemId`, ADO work-item identity or retired
`customInstructions`. Numeric packets likewise no longer emit or consume that
retired field; normal repository instruction paths remain.
`workCodePath(work, path)` shares the existing code-path interpreter; local
product paths always require a current baseline. Both forms of `requireBaseline`
use the same branch/root/ancestor/exit-result check. Local baselines also bind
`workKey`. An interrupted or HEAD-changing command is never completed evidence.

SDD exports accept `WorkTarget = number | WorkContext`: `sddPath`, `taskBrief`,
`taskStart`, `taskDone`, `reviewPackage`, `ledgerAdd`, `runBaseline`. Builds/tests
run in verified, absolute shell cwd (drive-qualified on Windows); logs retain the
exact command/exit code. Review packages are real Git diffs, not proof a reviewer
ran. `recordWorkCheckout`, `reserveWorkWorktreePath`,
`validateWorkWorktreeLocation` and `workSourceFallback` cover checkout adoption
and location checks without fabricated IDs. Local fallback adopts the
repository-created source with `checkout-record`; it does not infer permission
to fetch/clone/switch from missing origin. Local worktree reservation does not
create the checkout.

Local delivery metadata distinguishes a pending result from
`deliveryOutcome: "reviewed-local-branch"` with retained branch/commit/evidence.
A local-format completed record needs that shape and cannot claim a PR/merge
lifecycle. Evidence authenticity remains the engine's responsibility. A local
work tracking record can independently contain `{mode: "pr", provider: "ado",
repository, prId}` for genuine ADO PR delivery without work-item links.
No GitHub PR adapter, approval/observation transport, close-out transition,
worker/controller integration or setup menus are implemented by these foundations.

### Live interactive continuation

[`live-continuation`](skills/live-continuation/SKILL.md) drives the originating
manual conversation through design and PR waits using the host's recurring
prompt capability (five minutes initially, increasing by five to a sixty-minute
cap while waiting). Actionable activity resets the delay. It does not launch a CLI worker or contain
its own ADO client. [`work-item`](skills/work-item/SKILL.md) continues one explicit
work key using the engine's current selected worker, never a portfolio router.

| Module | Role |
|---|---|
| [approval.ts](scripts/lib/approval.ts) | Design target identity and pending-feedback guards shared by all modes. |
| [liveWatch.ts](scripts/lib/liveWatch.ts) | Validated item-local live-watch intervals and reservation eligibility through the next delay plus ten minutes. |
| [liveContinuation.ts](scripts/lib/liveContinuation.ts) | Generation-checked session lifecycle, interaction receipts, publication and sequential child selection. |
| [localPRWatch.ts](scripts/lib/localPRWatch.ts) | Genuine local-keyed ADO PR watch, source/current-generation validation and bounded host read/schedule actions. |
| [watchCadence.ts](scripts/lib/watchCadence.ts) | Shared numeric/local backoff, reset, generation and reconciliation admission. |

Local watch storage is exactly `local\<uuid>\session\live-watch.local.json`,
schemaVersion 2, with workKey/rootWorkKey, threadId, watchId/generation/status,
scheduleId, interval/freshness and an actual ADO delivery PR target. The same
`watch-update` admission/reducer/journal owns it; numeric IDs are not widened.
Local design waits use chat, not empty remote polling.
`localPRWatchActions` returns typed bounded host reads; explicit complete
inventory through `reconcileLocalPRSchedules` may request schedule adoption/
registration or same-watch older-generation cancellation. Missing scheduling
or incomplete inventory stays manual-only. `reconcileLiveSchedules` delegates
numeric work to the same pure schedule reconciliation owner.
Resumed local PR identity/source/generation is checked by
`validateLocalPRResume`; `mergeAuthorized:false` preserves actual engine
votes/policy/evidence admission. No engine ADO/scheduler call or daemon exists.

`live-prepare`, `live-bind`, `live-enter`, `live-finish`, `live-suspend`,
`live-stop` and read-only `live-info` expose the watch lifecycle. `live-interaction`
records version-bound chat input, `live-recorded` binds confirmed ADO comment
receipts, and `live-child` chooses from a complete refreshed child snapshot.
`design-feedback-info` recovers interrupted feedback receipts in the current
session; `design-feedback-recorded` reconciles confirmed ADO comments without
requiring the retired live key; `design-feedback-consume` records how the
feedback was incorporated or forwarded. `design-role` records the currently
observed owned/shared design driver without discarding ownership history.
`design-request-check` preflights publication before external effects, and
`design-request` rechecks and publishes a newer approval cutoff. Neither
publication nor approval may discard unconsumed feedback.
Host schedule creation/
cancellation and ADO calls stay in the skill. No local file claims a timer
exists without a successful host bind.

Interrupted checks/arming resume immediately in the session without acquiring
an operation owner token. Legacy locks and worker claims do not gate session
mutations. Restoration reconciles the exact host prompt before reusing or
replacing a timer; terminal items cancel their own monitor.

Success renews waiting priority through the next delay plus ten minutes; read
failure preserves its previous deadline. `live-finish` returns a new preparing
generation when the timer needs replacement. The host
binds its actual replacement schedule before ending that turn. At the cap,
an existing timer is reused; `-ScheduleMissing true` restores a lost timer
without resetting or advancing the persisted delay.
Stale generations cannot reenter. Historical worker claims remain inspectable
until explicit terminal reconciliation. Session mutations do not acquire locks. Pending feedback remains durable across resume, while
nonowning shared-design waiters do not gain publication rights.

### Automation decision log

[`automationLog.ts`](scripts/lib/automationLog.ts) implements the small
`automation-log` CLI command. It appends bounded, escaped plain-text events
to UTC daily `automation-YYYY-MM-DD.log` files at the context root, with a
short dedicated guard around append/prune. Only regular, non-link files with
the exact valid dated filename are eligible for retention cleanup; an entire
day must be older than five elapsed days.

The coordinator logs discovery/selection and pass completion; the shared item
router logs observed phase outcomes using the same pass ID. This does not trace
all CLI calls or duplicate session transcripts. Idle passes have one summary.
The JSON command result distinguishes append success from cleanup warnings;
append failure exits nonzero, but callers treat it as observation-only and do
not change workflow state, approvals or permissions.

### Manual local setup

[`asdf.js`](asdf.js) dispatches `--init` to the deterministic numbered wizard.
It is not a skill and never invokes a model, MCP server, login or ADO request.
Other arguments retain the existing JSON CLI behavior.
Entering `:local` selects offline setup. The local draft uses the shared
snapshots/concurrency/rollback save path but writes only `local.config.json`
and the context pointer. It reads only the common ADO branch policy, never
requires valid ADO business settings or loads MCP configuration. Existing ADO
and MCP bytes are preserved. Both configuration paths require agreement with
any existing local/ADO userName. New personal pointers use version 2; updating
a genuine version-1 pointer retains its original version.

For ADO setup, MCP preparation is required at draft review: `prepareSetupSave` loads and
snapshots `mcp-config.json` and stages a dedicated `asdf-ado-<org>` remote
entry for every configured org. These entries expose wit/repos/pipelines,
with the Insiders header for WIQL. Existing local entries and unrelated data
are preserved; name collisions, malformed files and explicitly restricted
dedicated entries block Save instead of being overwritten or unrestricted.
Only final Save persists edits, retaining concurrency and rollback checks.
Setup makes no ADO calls and cannot establish authentication or availability.

Setup neither creates nor reads/validates retired phase-instruction templates.
Existing bytes and historical hook ledger entries remain inert. Selected
harness stage bindings are the sole customization owner.

| Module | Responsibility |
|---|---|
| [watchScopes.ts](scripts/lib/watchScopes.ts) | Typed explicit project/team scopes, v2 config normalization and validation. |
| [setupInputs.ts](scripts/lib/setupInputs.ts) | Local URL/identity parsing and existing checkout validation. |
| [localState.ts](scripts/lib/localState.ts) | Shared atomic file primitives and owner-marked short directory guards. |
| [setupState.ts](scripts/lib/setupState.ts) | Draft/snapshots, approved local MCP edits, configuration validation and conditional rollback. |

### Normalized backlog intake

[`backlogIntake.ts`](scripts/lib/backlogIntake.ts) consumes explicit
`asdf-backlog-v2` process, item-read and page observations. Provider connection
scope, tool capability identities, levels, required fields and parent rules
are observed facts, not server-name conventions or universal process guesses.
The browser retains scope/process/breadcrumb/cursor identities and distinguishes
complete, more and unknown paging. It emits select/create/child-navigation
actions, without assignment-only discovery. Inaccessible roots remain visible.

`engine observe` accepts `intake-preview` for an already durable request. The
engine validates contained source proofs and current configured roots, then
issues `intake-confirmation`; a genuine source-bound create/select/cancel answer
is required before effects. New direct `adoTarget` requests cannot bypass this
process contract. Already-recorded older requests retain their existing shape.
The recipe validates every preview field before its first mutation and separates
`create-ado-work`, optional `link-ado-parent`, and `adopt-ado-work`. Each has a
prepared effect identity; intermediate actual IDs survive uncertainty. No title
matching or sibling enrollment is allowed.

Owned creation also requires an `identity` proof in its intake-preview source.
This separate version-2 `backlog-current-user` observation binds the actual
connection, scope, process observation/revision and original captured
`mcp-current-user-result`. Immutable provider ID/descriptor and supported wire
assignment token must match that capture; another assignee, display text,
unsupported worker assertion or stale connection/process cannot authorize an
effect. Canonical identity is connection + scheme + opaque provider ID; the
wire token is preserved exactly, without case folding or alias inference.
Missing/unverifiable identity makes create actions unavailable, not reads:
ordinary browsing/navigation, owned existing selection/history and local work
do not require this extra observation. The public provider bridge observes the
authenticated current user and accepted assignment mapping through discovered
capabilities; these record-kind names do not invent a live identity API.

`adoptIntake` performs only local enrollment after confirmed provider results.
`executeLocalIntake` fulfills an explicitly started local request with the
request's durable UUID, without ADO or a synthetic parent. New enrollment carries
its exact `intakeRequestId`, making interrupted replay distinct from an existing
legacy workflow. Existing work keeps its historical progress and profile.
Selection uses the shared profile compiler and engine open/plan-revision owner;
there is no second route/size classifier. `controller.ts` and `providerBridge.ts`
provide bounded public/host invocation and capture. No HTTP client is present.
| [setupPrompt.ts](scripts/lib/setupPrompt.ts) | Line-oriented terminal IO, cancellation and concrete input examples. |
| [setup.ts](scripts/lib/setup.ts) | Add/Edit/Remove collection loops, Add-another prompts and final review/save. |
| [discovery.ts](scripts/lib/discovery.ts) | Escaped scoped discovery queries, independent assignment queries and paging validation. |
| [worktreePaths.ts](scripts/lib/worktreePaths.ts) | `worktree-path` reserves a short item path under init-selected worktreeRoot; verifies nonoverlap with source/artifacts/other items. |
| [sourceBranch.ts](scripts/lib/sourceBranch.ts) | Validated source-checkout fallback after worktree initialization failure; preserves branches, requires clean checkouts and reserves the source for one item. |

Only numeric config `schemaVersion: 2` is supported; other versions are rejected.
Projects require explicit `watchScopes`; empty means no discovery. Custom
`workItemTypes` require `parent`, `task` and `feature` lists without legacy migration.
Code workspaces and watch sources are independent. A repository registration
does not imply a project-wide watch or a default mapping from backlog to repo.

Setup writes only after review/confirmation. A settings-scoped guard serializes
save with item creation, lock acquisition and short state mutations, always
before an item guard. All valid config changes are allowed regardless of active
operations, unresolved workers, live reservations or unfinished items. Setup
neither reads nor mutates item artifacts, locks or claims and does not restore
removed org/project connections. Context changes update the settings pointer
without migrating history. Item execution retains its normal ownership,
repository and branch validation against the current configuration.
File snapshots, atomic replacement and conditional rollback still protect
against conflicting configuration writes. Existing JSON CLI setters remain
available for programmatic callers.
Org configuration and worker requests accept an absent `mcpServer` while still
validating any supplied hint. Old requests/configs retain their values without
forcing local entry creation. The controller discovers actual host MCP access
when needed. Skills verify relevant
reads before writes, try existing alternative candidates on read/access failure,
and reconcile uncertain write outcomes rather than replaying them on another
server. Actual inaccessible operations report their target/capability/error.

`discovery-sources` enumerates explicit watches; `discovery-query` verifies the
source snapshot/index and generates its escaped query. These legacy helpers
perform no allocation; watch settings never enroll background work.
`assignment-query`
checks tracked IDs independently of discovery filters. `query-page` validates
ascending ID pages and returns a continuation cursor; these helpers perform
no network calls. Skills execute the returned queries through ADO MCP.

### Session selection and retained worker history

The `bg-orch` skill, `do-next`, queue allocation, runner entry and headless
client transport are retired. No compatibility alias or replacement loop exists.
Owners stop old schedules on their owning host/old runtime; this runtime never
kills processes, cancels unrelated schedules or deletes retained user history.

| Module | Responsibility |
|---|---|
| [artifacts.ts](scripts/lib/artifacts.ts) | Item-local physical path containment, atomic sidecar writes and record primitives. |
| [recordVersion.ts](scripts/lib/recordVersion.ts) | Numeric version-1/2 validation and version-preserving write selection; record-specific identity/schema checks remain with their readers. |
| [itemGuard.ts](scripts/lib/itemGuard.ts) | Extracted short filesystem serialization, not session authority. |
| [workerLease.ts](scripts/lib/workerLease.ts) | Historical typed claim reader and observation, no allocator/writer. |
| [sessions.ts](scripts/lib/sessions.ts) | Historical binding/request/run/result/error readers and terminal-only reconciliation. |
| [copilotProcess.ts](scripts/lib/copilotProcess.ts) | Safe shell-free installed executable resolution only. |
| [sessionStatus.ts](scripts/lib/sessionStatus.ts) | Read-only current status, ADO wait targets and transcript promotion. |
| [sessionResume.ts](scripts/lib/sessionResume.ts) | Pure rich catalog, exact fresh selection and truthful terminal/native-action/fallback handoff. |

`session-catalog` exposes version-2 ADO/local association rows and deduplicated
native targets, including explicit unreadable/unsupported-record diagnostics.
`session-prepare` takes `-Selection` and validates its opaque token freshly. Bare `sessions`
preserves legacy numeric JSON. Ordinary loading does not preview unused rules.
Confirmed native binding.sessionId differs from an ASDF-generated threadId.
Version-2 `session\host.json` accepts observed sessionStart or environment
provenance only; actual readable local native event history is still required.

`node asdf.js --sessions` maps a terminal choice to the exact stable token and
launches full native `--resume` with inherited stdio, without shell evaluation
or a headless prompt. Cancel writes/launches nothing. Results distinguish
`command-only`, `launched`, `switched` and `failed`; no programmatic app switch
API is assumed. A caller-supplied supported native action must confirm the
exact chosen ID. Active/uncertain old same-conversation attachment prevents
automatic launch, not manual work elsewhere.

`session-info` remains read-only. `session-recover` permits terminal-only
reconciliation, not allocation/replacement. Unknown/interrupted lifetime needs
explicit descendant-stop confirmation, same-host/dead-PID checks and a reason.
Old results are historical, not required to equal today's lifecycle stage.
Original record versions/extensions survive terminal reconciliation. Keep
authoring-work engine journals and immutable adopted-rule sources.

### Shipped bounded controller

| Surface | Owner |
|---|---|
| [`controller.ts`](scripts/lib/controller.ts) | Canonical `asdf.js controller` prepare/run/respond/reconcile, actual worker/reviewer return capture, scope history, current-key fact classification, native association/handoff and local PR manual continuation. |
| [`controllerReturn.ts`](scripts/lib/controllerReturn.ts) | Shared parsing of original stage/reviewer finals and exact synchronous native task-return binding; start acknowledgements are not terminal results. |
| [`nativeHookInput.ts`](scripts/lib/nativeHookInput.ts) | Extensible host-envelope projection and nonblocking capture diagnostics. Engine command schemas remain strict; original capture bytes retain unconsumed metadata. |
| [`engineNativeChat.ts`](scripts/lib/engineNativeChat.ts) | Selected-conversation/question admission, scoped original observations, exact observation replay and confirmed request-to-work association. No lifetime work/session lock or timestamp-based approval. |
| [`providerBridge.ts`](scripts/lib/providerBridge.ts) | Preflights the actual selected bridge's discovered capabilities/arguments before start; retains original calls, scope/current-principal/wire assignment, exact create/link fields and ID-based reconciliation. No new native transport, HTTP client or hardcoded server prefix. |
| [`nativeTools.ts`](scripts/lib/nativeTools.ts) | Public discovered-tool binding, original host capture and source-bound provider projection. One decoder interprets direct JSON and coherent MCP structured/text lanes; failed/unknown outcomes and actual operation IDs survive normalization failure. Exact effect/call lineage prevents duplicate mutations across explicit selection and permits recovery of that earlier result without changing its session or target. |
| [`nativeScheduleResult.ts`](scripts/lib/nativeScheduleResult.ts) | Bounded source-bound scheduler row/identity/completeness interpretation after that shared decoder. Diagnostics, contradictory/failed/truncated sources and invented projection facts remain unresolved; rejection does not freeze normalization. |
| [`nativeScheduler.ts`](scripts/lib/nativeScheduler.ts) | Selected-session transport rotation/history, complete actual inventory and own retired-ID cancellation, original timer capture/read/check claims and fresh per-observation native reads. Numeric/local watch owners retain cadence/generation; unavailable tools remain truthful manual continuation. |
| [`watchTimer.ts`](scripts/lib/watchTimer.ts) | Exact version-2 timer marker parsing and scoped prompt construction; timer observations are not human decisions. |
| [`controller`](skills/controller/SKILL.md) | Positive next/start/selected-worker/report/next contract, stopping at real waits. |
| [`stage-worker`](skills/stage-worker/SKILL.md) | Only declared stage outputs/indexes; domain claims are not human/check receipts. |
| [`contract-requirements`](skills/contract-requirements/SKILL.md) | Affected boundaries, ownership and compatibility requirements. |
| [`contract-design`](skills/contract-design/SKILL.md) | Exact contracts, compatibility and verification. |
| [`nfr-requirements`](skills/nfr-requirements/SKILL.md) | Source-bound quality requirements and unknowns. |
| [`nfr-design`](skills/nfr-design/SKILL.md) | Mechanisms and proof bound to current NFR IDs. |

`ControllerHost` is a typed runtime adapter, supplied explicitly with
`-Adapter <absolute module>` or directly to `runController`. The module exports
default `{executeInstructions?,workers?,skills?,review?,effect?,provider?,
session?,readPR?}`. Named host bindings invoke their exact map entry; readable
instruction bindings execute their supplied texts. Missing capabilities fail
explicitly. No module is installed, model client launched or permission widened.

Native conversational preparation declares actual synchronous capabilities
before start. Both invocation-file/hash and result-lane markers bind the
selected task; object and JSON-string arguments retain their original payload.
General-purpose workers need no subagentStop event. Terminal schema validation
precedes receipt creation: StageReturn for domain work, ReviewReturn for a
review-only stage. Task review has a separate selected invocation and range.
Acknowledgements and unsupported completion capture remain unresolved; they
are not an immutable terminal result or another dispatch authorization.

| Hook | Source and result |
|---|---|
| [`user-prompt.ts`](hooks/user-prompt.ts) | No-op before setup or outside selected ASDF work/conversations. Scoped original userPromptSubmitted observations record the owner's exact question boundary and observer ID; capture errors warn without rejecting or altering the prompt. |
| [`tool-result.ts`](hooks/tool-result.ts) | Retains original selected worker/provider results and form replies. Extra host metadata is preserved. Capture errors are nonblocking diagnostics, not permission decisions or lifecycle commands. |
| [`session-start.ts`](hooks/session-start.ts) | Supplies original sessionStart payload as non-durable host context for first-entry selection. Durable capture is selected-session-only; no unrelated-message archive or native ID manufacture. |

All captured decisions, host results, history envelopes and rule-authority
sources remain in durable context-owned paths at close-out. Required tests run
through `engine verify`; stage workers cannot supply human/reviewer receipts.
Advisory findings stay visible in the next directive and review/delivery context.
An existing provider `item.md` is retained byte-for-byte under
`evidence/history` before a new scope producer can write acceptance sections.
Existing canonical review bytes are similarly retained before an actual new
report replaces them. No automatic heading rewrite is used.

Native decisions bind to a shared-owner question/target/conversation boundary,
not caller-picked clocks. Initial selection entries and exact old observation
replay cannot become responses to later questions. Request-to-work association
uses the confirmed request relation and its committed original selection.
Explicit conversation handoff preserves the question and already-held
approvals; genuine provider approval/vote admission is unchanged.

The existing pre-tool hook observes selected `ask_user` invocation IDs before
the form opens, supporting both native batched and singular envelopes. Each
immutable invocation binds the original arguments and current question boundary.
A repeated notification never rebinds an old form. Post-tool observations retain
accepted, declined and cancelled replies as version-2 `host-user-form` records.
Only accepted, successful responses with the original call/arguments and exact
question/session/selection are admissible through the shared decision owner.
The recorder does not interpret the answer, advance work or manufacture a
`userPromptSubmitted` event.

An applied mutation followed by failed derived refresh returns the original
`operationApplied:true`/committed result plus actual owner status readback.
Reconcile reads the current owner/journal and stored results before another
dispatch. Captured results/checks/reports are reused, not rerun on lost status.
An invocation/not-invoked observation exists before controller start. The short
preparation guard ends before any worker, skill, command or provider execution.
`dispatch-not-invoked` is owner-admitted recovery, distinct from provider
not-applied evidence. Invoked worker/reviewer exceptions remain reconcilable
and cannot trigger duplicate dispatch.

### Entry points

| You run | Skill | What happens |
|---|---|---|
| `node asdf.js --init` in a terminal | [Manual wizard](scripts/lib/setup.ts) | Local-only context/config/MCP preparation with examples and repeated individual entries. |
| Idea, explicit local request or owned item | [`intake`](skills/intake/SKILL.md) | Open/continue the exact engine subject with its selected profile; no size/route patch or invented ID. |
| "work on Feature 4120" | [`intake`](skills/intake/SKILL.md), then [`feature-breakdown`](skills/feature-breakdown/SKILL.md) | Breaks the Feature into PBIs, each with its own HLD and PR. |
| `/asdf:sessions` or `node asdf.js --sessions` | [`sessions`](skills/sessions/SKILL.md) | Select an exact recorded native target, or report truthful unsupported-host fallback. |
| "let's go through the open questions for 12345" | [`brainstorming`](skills/brainstorming/SKILL.md) | Answers a question round in a live session. |

Every session also gets [`using-asdf`](skills/using-asdf/SKILL.md) from the sessionStart hook: the rules, and which skill to use when.

### Which repo

- **Matching.** The work item names its package, for example `Payments`. `brainstorming` (for a parent) or Task routing in `intake` (for a Task) matches it to a workspace with `asdf.ts item-repo`.
- **What gets recorded.** `item-repo` saves the repo's org, project and name, and the workspace's path, on the item.
- **No match.** If the work item names no package that has a workspace, ASDF asks. For a parent, that's question 1 of the first HLD round; for a Task, a blocker comment.
- **Pull requests** are made in that repo's project, which can differ from the work item's.

### Stages

Every tracked work item has a folder in the asdf-context, and its `state.json` holds exactly one stage. Stages change in two ways:

- **Signals.** The selected work's controller captures actual ADO observations and submits `signals`; the shared typed owner admits their identities and pure transition rules.
- **Skills.** Actual source-bound stage results enter the engine's shared transition owner, never a generic authority patch.

The following is the **legacy tracked full-design PR lifecycle projection**,
not an independent router or the Express/local stage matrix:

```mermaid
stateDiagram-v2
    state "awaiting-answers" as awaiting_answers
    state "answers-received" as answers_received
    state "awaiting-approval" as awaiting_approval
    state "self-review" as self_review
    state "pr-open" as pr_open
    state "pr-feedback" as pr_feedback
    state "pr-ready" as pr_ready

    [*] --> tracked: item-new
    tracked --> new: work item In Progress
    new --> awaiting_answers: question round posted
    awaiting_answers --> answers_received: someone answers
    answers_received --> awaiting_answers: next round
    new --> awaiting_approval: HLD ready
    answers_received --> awaiting_approval: HLD ready
    awaiting_approval --> answers_received: changes requested
    awaiting_approval --> approved: approved
    approved --> implementing: plan and implementation tasks
    implementing --> self_review: all plan tasks done
    self_review --> pr_open: PR opened
    pr_open --> pr_feedback: comments, failed build, conflicts
    pr_feedback --> pr_open: fixed or answered
    pr_open --> pr_ready: approved and green
    pr_ready --> merging: auto-complete set
    merging --> merged: PR completed
    merged --> done: close-out
    done --> [*]
```

Off the main path:

- **`blocked`**: a skill can't go on. It posts a `blocker` comment, then runs `stage blocked -Reason`, which records when the item was blocked. A person's reply after that returns the item to the stage it left.
- **`paused`**: the governing work item is no longer active. It was closed, it's no longer assigned to you, or it moved back out of In Progress.
  - A parent item governs itself.
  - A Task under a parent is governed by the parent, unless the Task itself is closed or removed.
  - A Task without a parent governs itself, and counts as active from its first state.

  When the governing item is active again, the item returns to the stage it left. An item paused while its PR is open or merging still goes to `merged` when the PR completes, and gets the normal close-out.
- **`awaiting-parent`**: a complex Task with no parent waits until someone parents it.
- **A reopened HLD**: reopening an HLD task that ASDF closed sends any stage from `approved` to `pr-ready` back to `answers-received`. Once auto-complete is set (`merging`), the PR is left to merge.
- **A small Task** goes from `new` straight to `implementing`: TDD with no HLD and no plan, then the normal review and PR path.

#### A Feature's path

A Feature (kind `feature`) is never built itself. [`feature-breakdown`](skills/feature-breakdown/SKILL.md) breaks it into PBIs, and each PBI then takes the main path on its own.

```mermaid
stateDiagram-v2
    state "awaiting-answers" as awaiting_answers
    state "answers-received" as answers_received
    state "awaiting-approval" as awaiting_approval
    state "awaiting-pbis" as awaiting_pbis
    state "pbis-done" as pbis_done

    [*] --> tracked: item-new -Kind feature
    tracked --> new: Feature In Progress
    new --> awaiting_answers: question round on the Breakdown task
    awaiting_answers --> answers_received: someone answers
    new --> awaiting_approval: breakdown ready
    answers_received --> awaiting_approval: breakdown ready
    awaiting_approval --> approved: approved
    approved --> awaiting_pbis: PBIs created, the ones that wait for nothing started
    awaiting_pbis --> answers_received: Breakdown task reopened
    awaiting_pbis --> pbis_done: every PBI Completed or Removed
    pbis_done --> done: close-out
    done --> [*]
```

- **The design task** of a Feature is its Breakdown task, kept in the same fields as an HLD task (`ado.hldId`, `hld.*`), so the round and approval rules apply unchanged.
- **The PBIs** are recorded in `ado.pbis`, each with the PBIs it waits for. A PBI that waits for another stays Proposed until a person starts it; `signals` reports it as `ready` once what it waits for is Completed.
- **A large PBI** can become a Feature before its design starts: `intake` asks in a session, and `brainstorming` asks in the first round. On a yes, the PBI is parked at `tracked` (Proposed in ADO) until the breakdown is approved, and its `size` is `phase`.

### Who handles each stage

The engine chooses the next stage for one explicit work reference. The numeric
priority column below is historical classification, never an allocation order.

| Stage | Waiting for | Priority | Handled by | Usually moves to |
|---|---|---|---|---|
| `tracked` | the work item to reach In Progress | — | signals | `new` |
| `awaiting-parent` | someone to parent the Task | — | signals | `new` |
| `new` | — | 6 | `brainstorming` (a parent); Task routing in `intake` (a Task); `feature-breakdown` (a Feature) | `awaiting-answers`, `awaiting-approval`, `implementing`, `tracked` (a PBI made into a Feature) |
| `awaiting-answers` | answers on the design task | — | signals | `answers-received` |
| `answers-received` | — | 5 | `brainstorming`; `feature-breakdown` (a Feature) | `awaiting-answers`, `awaiting-approval` |
| `awaiting-approval` | approval of the HLD or breakdown | — | signals | `approved`, `answers-received` |
| `approved` | — | 4 | `writing-plans`; `feature-breakdown` (a Feature: creates its PBIs) | `implementing`, `awaiting-pbis` |
| `awaiting-pbis` | a Feature's PBIs to finish | — | signals | `pbis-done`, `answers-received` |
| `pbis-done` | — | 2 | `feature-breakdown` (close out the Feature) | `done` |
| `implementing` | — | 3 | `subagent-driven-development` (or `executing-plans`); TDD for a small Task | `self-review` |
| `self-review` | — | 3 | `requesting-code-review`, then `finishing-a-development-branch` | `pr-open` |
| `pr-open` | reviewers and the build | — | signals | `pr-feedback`, `pr-ready`, `merged` |
| `pr-feedback` | — | 1 | `receiving-code-review` | `pr-open` |
| `pr-ready` | — | 2 | `finishing-a-development-branch` (merge) | `merging` |
| `merging` | ADO to complete the PR | — | signals | `merged`, `pr-feedback` |
| `merged` | — | 2 | `finishing-a-development-branch` (close out) | `done` |
| `done` | — | — | — | — |
| `blocked` | a reply to the blocker | — | signals | the stage it left |
| `paused` | the work item to be active again | — | signals | the stage it left |

### The signal rules

`getTransition` in [`signals.ts`](scripts/lib/signals.ts) is a pure function of an item's state and a signals object. The first rule that matches wins:

1. `done`, `merged` and `pbis-done` never move.
2. Any item with `ado.prId` and a completed PR goes to `merged`, even from feedback, ready, blocked, paused or design-revision stages, and even if the work item was closed or reassigned. Legacy PR stages also recognize completion without a recorded id. A blocker raised during close-out (`resumeStage: merged`) instead waits for a reply, even after the governing item closes; repeated PR completion must not retry that failure every pass.
3. If the governing work item is inactive, the item goes to `paused` (from any stage except `tracked`, `awaiting-parent` and `paused`). A `paused` item goes back to `resumeStage` once it's active again. A `tracked` item whose work item is active goes to `new`.
4. `awaiting-parent` pauses if reassigned, Completed or Removed. Otherwise a parent moves it to `new` if active, or `tracked` if inactive.
5. `awaiting-answers` with a human comment newer than `hld.roundPostedAt` goes to `answers-received`.
6. `awaiting-approval` accepts a fresh design-task Completed transition unless
   later human feedback supersedes it, or an unconditional latest approval
   comment after `hld.approvalRequestedAt`. Accepted comments are `approved`
   or `approved, ship it` with optional `.`/`!`; conditions/changes require
   revision. Accepted pending feedback gates advancement until a newer request
   is published. Feature self-ID fallback cannot approve by Feature completion.
7. Any stage from `approved` to `pr-ready`, and a Feature at `awaiting-pbis`, goes to `answers-received` if its design task, closed by ASDF (`hld.closedAt`), is back in Proposed or InProgress. The reason is `HLD reopened`, or `breakdown reopened` for a Feature.
8. `awaiting-pbis` goes to `pbis-done` when the signals list the Feature's PBIs and every one is Completed or Removed.
9. An abandoned PR blocks an eligible item with a PR, including `pr-feedback` and `pr-ready`, without repeatedly resetting an existing blocker. For `pr-open` or `merging`:
   - an active thread whose last comment is a person's, a failed build, or a merge conflict goes to `pr-feedback`;
   - from `pr-open`, approved and green with no active thread goes to `pr-ready`.
10. `blocked` with a human comment on the blocker's work item, newer than `blocker.commentAt`, goes back to `resumeStage`.

A *human comment* is one whose plain text doesn't start with `[ASDF]`. Plain text means HTML stripped, `@mention` anchors and Markdown `@<id>` mentions removed, entities decoded, and Markdown escapes and emphasis (`*`, `_`, `~`, backticks) dropped. `invokeSignals` applies the result without operation-owner checks. For a Feature at `awaiting-pbis`, it also returns `ready` from `readyPbis`: the PBIs still Proposed whose every prerequisite is Completed.

Historical normalized signal flags are recognized by the pure compatibility
rules; current admission still requires actual source-bound provider evidence.

### Retired feature boundary

No portfolio pass, queue or new persistent-worker allocator is exposed.
Historical allocation/phase records are retained, not replayed or migrated.
The engine selects one work's stage; the shipped host controller performs bounded
actions and reports their real results.

### Work items and comments in ADO

- **At pickup,** ASDF creates an HLD task and a Review task under the parent. A Feature gets only a Breakdown task (`Breakdown: <feature title>`, tag `asdf-breakdown`).
- **After approval,** it creates one implementation task per plan step. On the Task path, the Task itself is the implementation task. After a Feature's breakdown is approved, it creates and tracks the PBIs the breakdown lists: ordinary PBIs with no ASDF tags, within the tracked Feature's background scope.
- **A Feature,** with the person's OK, when a large PBI becomes one. The PBI goes under it.
- **Tags and assignee.** ASDF's tasks are tagged `asdf`, plus `asdf-hld`, `asdf-review`, `asdf-impl` or `asdf-breakdown`, and assigned to the parent's assignee.
- **An existing HLD task** on the parent is adopted instead of creating a second one, and so is an existing Breakdown task on a Feature. `ado.hldOwned` records whether this item created, or drives, its design task. ASDF only closes or reopens design tasks it owns.
- **Comments.** Every comment comes from a template in [`templates.md`](skills/ado-work-items/templates.md) and starts with `[ASDF]`. Comments are posted as Markdown, with the format selected explicitly; HTML is used only when a server's comment tool has no format option.
- **The HLD on the task.** The HLD is uploaded as `hld.v<N>.md`, and the HLD task's description holds the decisions table. Descriptions ASDF writes in full are saved as Markdown (`/multilineFieldsFormat`, permanent per field); descriptions others wrote keep their format.
- **The PR** is created from the item's branch, `user/<userName>/<id>-<slug>`, with a description from [`pr-description-template.md`](skills/finishing-a-development-branch/pr-description-template.md). ASDF merges it by setting auto-complete once its own checks pass. It never votes, never bypasses a policy, and never merges locally.

## Hooks

[`hooks/hooks.json`](hooks/hooks.json) registers four TypeScript hooks, run with
`node` and `ASDF_PLUGIN_ROOT` set to the plugin root. Capture failures produce
nonblocking diagnostics; only the guard's explicit permission checks can deny
an action. Engine admission remains separate from observation.

| Hook | Script | Timeout | Runs |
|---|---|---|---|
| `sessionStart` | [`hooks/session-start.ts`](hooks/session-start.ts) | 30 s | at the start of every session |
| `userPromptSubmitted` | [`hooks/user-prompt.ts`](hooks/user-prompt.ts) | 30 s | on user messages; retains only selected ASDF observations |
| `postToolUse` | [`hooks/tool-result.ts`](hooks/tool-result.ts) | 30 s | after tool results; retains only selected ASDF calls |
| `preToolUse` | [`hooks/guard.ts`](hooks/guard.ts) | 15 s | before each call to a tool its matcher selects |

### sessionStart: the bootstrap

`session-start.ts` prints one JSON object, `{"additionalContext": "..."}`, which Copilot adds to the session. The text is:

```
ASDF is active.
ASDF plugin root: <root>
ASDF CLI: node "<root>/scripts/asdf.ts" <command>
asdf-context: <path>

<the body of skills/using-asdf/SKILL.md>
```

When ASDF isn't set up, the context tells the user to run `node "<resolved plugin root>\asdf.js" --init` manually. The `ASDF setup` line always supplies that command. Skills take the CLI path and context folder from the bootstrap and write `asdf.ts <command>` as shorthand. Missing/unreadable settings report "not initialized"; the hook never starts setup and always exits 0.

### preToolUse: the guard

[`hooks/guard.ts`](hooks/guard.ts) reads the tool call from stdin and asks `guardDecision` in [`scripts/lib/guard.ts`](scripts/lib/guard.ts). To block the call, it prints `{"permissionDecision":"deny","permissionDecisionReason":"ASDF guard: ..."}`. Copilot runs the hook before its permission check, so a deny stands even in runs that approve every tool.

The matcher (`ask_user|powershell|bash|.*repo_pull_request_write|.*start_process|.*interact_with_process`) selects:

- the shell tools;
- MCP tools that run processes, such as Desktop Commander's;
- the ADO PR write tool.
- form calls, solely to record their original invocation and current question
  boundary. Failure to record a form cannot deny it.

It denies:

- `git push` with any of these:
  - `--force` or `--force-with-lease`;
  - `-f`, alone or inside combined flags;
  - a `+` refspec;
  - `--mirror` or `--all`;
  - a destination of `main` or `master`, including their `refs/heads/` forms;
  - once init has saved a user name: a destination outside `user/<userName>/` (including `HEAD`), or no destination at all (a bare `git push`), because the guard can't see which branch those reach. Pushing tags is fine;
- `az devops`, `az boards`, `az repos`, `az pipelines` and `az artifacts`;
- an HTTP client (`Invoke-RestMethod`, `Invoke-WebRequest`, `irm`, `iwr`, `curl`, `wget`, `WebClient`, `HttpClient`, `az rest`) in a command that names `dev.azure.com` or `*.visualstudio.com`;
- `repo_pull_request_write` with `action` set to `vote`, and any call that sets `bypassPolicy` to anything but false;
- the self-test token `ASDF-GUARD-SELFTEST`.

Before the git check, a command given as a list of words is joined with spaces, and commands are split on `&&`, `||`, `;`, `|` and newlines, so `cd x; git push origin main` is caught.

The guard **fails open**. If it hits an error itself, such as input it can't parse, it allows the call and logs the error to `asdf-hooks.log` in the temp folder (or to `ASDF_HOOK_LOG`). A broken guard must never block every shell command in every session. To stay fast, the hook loads only `guard.ts`, which is pure, plus `settings.ts` to read the user name from `asdf.config.json`, not the whole CLI. Until init saves a user name, the branch-prefix rule is off.

## Skills

A skill is invoked as `asdf:<name>`, where `<name>` is its folder. Its frontmatter `name` matches the folder, and Copilot decides when to load it from its `description`, which starts with "Use when".

| Skill | Role | Origin |
|---|---|---|
| [`using-asdf`](skills/using-asdf/SKILL.md) | The bootstrap: ASDF's rules, and which skill to use when. Injected into every session. | Adapted (from `using-superpowers`) |
| [`intake`](skills/intake/SKILL.md) | Engine request/work entry and bounded scoped-request producer. Profile eligibility and provider preview are explicit facts/effects. | ASDF |
| [`sessions`](skills/sessions/SKILL.md) | Read-only table of recorded sessions, Feature/PBI associations, stages and current work/status. | ASDF |
| [`ado-work-items`](skills/ado-work-items/SKILL.md) | Every ADO convention: MCP tools, the WIQL, states by category, task titles and tags, comments, the signals recipe. [`templates.md`](skills/ado-work-items/templates.md) holds every comment. | ASDF |
| [`brainstorming`](skills/brainstorming/SKILL.md) | Only selected investigation, requirements or synthesis outputs. [Builder](skills/brainstorming/builder-check-prompt.md)/[code](skills/brainstorming/code-check-prompt.md) checks belong to selected design review. | Adapted |
| [`feature-breakdown`](skills/feature-breakdown/SKILL.md) | Bounded container breakdown, child profiles/constraints and its [domain check](skills/feature-breakdown/breakdown-check-prompt.md); the engine owns approval/child effects/close-out. | ASDF |
| [`writing-plans`](skills/writing-plans/SKILL.md) | Selected automatic planning after applicable approval: scoped tasks, plan/index and durable P-decisions. | Adapted |
| [`using-git-worktrees`](skills/using-git-worktrees/SKILL.md) | The item's checkout: the repo README's procedure or an adopted existing branch (recorded with `checkout-record`), else a short linked worktree. Records the baseline once per checkout; red is known failures. | Adapted |
| [`subagent-driven-development`](skills/subagent-driven-development/SKILL.md) | Controller-selected bounded [implementers](skills/subagent-driven-development/implementer-prompt.md), [task reviewers](skills/subagent-driven-development/task-reviewer-prompt.md) and [repair reviewers](skills/subagent-driven-development/re-review-prompt.md); no second workflow loop. | Adapted |
| [`executing-plans`](skills/executing-plans/SKILL.md) | One selected implementation stage, full plan or eligible no-HLD scope, with actual tests/review. | Adapted |
| [`test-driven-development`](skills/test-driven-development/SKILL.md) | Every code change starts with a failing test. | Copied |
| [`systematic-debugging`](skills/systematic-debugging/SKILL.md) | Root cause before any fix. Includes [`find-polluter.ts`](skills/systematic-debugging/find-polluter.ts), a TypeScript port of the upstream script. | Copied |
| [`verification-before-completion`](skills/verification-before-completion/SKILL.md) | Evidence before any claim that something is done. | Copied |
| [`requesting-code-review`](skills/requesting-code-review/SKILL.md) | Selected design/whole-change review, using the [reviewer contract](skills/requesting-code-review/code-reviewer.md) and repository helpers. Returns original scoped findings, not a human receipt. | Adapted |
| [`receiving-code-review`](skills/receiving-code-review/SKILL.md) | PR feedback: fixes or answers each human thread, failed build and merge conflict. | Adapted |
| [`finishing-a-development-branch`](skills/finishing-a-development-branch/SKILL.md) | Only the selected delivery/merge/close-out station; local branch and durable evidence are retained. | Adapted |
| [`dispatching-parallel-agents`](skills/dispatching-parallel-agents/SKILL.md) | Runs independent investigations in parallel. | Copied |
| [`writing-skills`](skills/writing-skills/SKILL.md) | How to change ASDF's own skills, test first. | Copied |

*Copied* means copied from Superpowers 7.0.0 with small edits. *Adapted* means rewritten for ASDF from the Superpowers skill of the same name. *ASDF* means written new.

How the skills fit together:

- **Paths come from the session context:** the CLI line and the `asdf-context` line from the sessionStart hook. Skills don't guess paths.
- **Upstream engine skills start with an ASDF section** ("ASDF overlay", "ASDF: before you write", "ASDF: PR feedback"). It overrides the upstream text for unattended work:
  - post a blocker instead of asking;
  - use the item's `sdd\` folder;
  - treat the Review task as the final review.
- **Any skill that can't go on** posts the `blocker` comment and runs `stage blocked -Reason`.
- **`decisions.md` holds every decision.**
  - `D<n>` rows are design decisions. Each is either decided by a person, or an ASDF assumption approved with the HLD.
  - `P<n>` rows are ASDF's planning decisions after approval. They're listed in the PR description.
- **Every design stands on a deep dive.**
  - Before drafting, `brainstorming` writes `deep-dive.md`: how the code works today, what can be reused, what depends on what will change, and the edge cases, each with a file and line. `feature-breakdown` writes one at the Feature's breadth.
  - The HLD's Reuse, What must keep working and Edge cases sections come from it.
  - The code check tests the HLD against the code before approval. `writing-plans` gives each must-keep-working and edge-case entry a test, and the self-review searches for every caller.
- **Rules that must not drift** are pinned as sentences that each skill must contain verbatim, in [`tests/skill-rules.json`](tests/skill-rules.json).

## Scripts

### The CLI

[`scripts/asdf.ts`](scripts/asdf.ts) is how skills read and change ASDF state. Skills write it as `asdf.ts <command>`, short for the CLI line in the session context:

```
node "<plugin root>/scripts/asdf.ts" <command> -Name value ...
```

- **Output.** Success prints JSON on stdout and exits 0. Errors print `{"error":"ASDF_<CODE>","message":"..."}` and exit 1. An unexpected exception becomes `ASDF_INTERNAL`. `task-done` preserves its `{exitCode, log, recorded}` result; it exits 0 when recorded (a pass, or a failure matched to known baseline failures) and otherwise propagates the test's nonzero exit code.
- **JSON input** goes in a file. `-File <path>` is the JSON input of `config-set`, `item-set` and `signals`.
- **It never prompts.** A missing parameter is `ASDF_MISSING_ARGUMENT`, because an unattended run has nobody to answer a prompt. Parameter names are case-insensitive. An unknown parameter, or a value that should be a whole number and isn't, is `ASDF_BAD_ARGUMENT`.
- **One table.** The command table in [`cli.ts`](scripts/lib/cli.ts) gives each command's parameters and the library function it calls, so a new command or parameter is one entry there.

`execution-context`, `code-path`, `baseline`, `checkout-record`, `worktree-path`,
`source-fallback`, `task-brief`, `task-start`, `task-done`, `review-package` and
`ledger-add` accept exactly one `-Id <positive-number>` or `-Work <key>`.
Duplicate/mixed/missing selectors fail before any command executes. Tables
below retain the legacy `-Id` spelling; all other flags retain their meaning.
`work -Work <key>` reads a provider-neutral record; `work-new -File <input>`
creates local identity only. `local-config` reads the independent config and
`local-config-set -File <input>` saves it. See the
[local work foundation](README.md#local-work-foundation) for their input forms.

| Command | Parameters | Result |
|---|---|---|
| `work` | `-Work <key>` | Read-only provider-neutral work context. |
| `work-new` | `-File <input>` | A new local work record; no lifecycle advancement. |
| `local-config` | None | Read-only independent local config. |
| `local-config-set` | `-File <input>` | Validated version-2 local configuration. |

| Command | Function | What it does |
|---|---|---|
| `settings` | `getSettings` | The settings file's path, whether ASDF is initialized, and the context folder. |
| `settings-set` | `setSettings` | `-ContextPath`: must be absolute and outside every git work tree. Created if missing. |
| `config` | `getConfig` | Reads/normalizes v2 config without writing it. Other versions and missing explicit scopes or custom type lists fail explicitly; no legacy migration. |
| `config-set` | `setConfig` | `-File`: validates the config, fills in defaults, reads each workspace's repo from its git remote, and writes it. |
| `item-new` | `newItem` | `-Org -Project -Id -Kind -Type -Title [-ParentId]`: creates the item folder in `tracked`, with its branch name (none for a Feature). `-Kind` is `parent`, `task` or `feature`. Repeating it is harmless. Refuses another item's own task (`ASDF_OWN_TASK`) and an id another org's item already uses (`ASDF_ID_CLASH`). |
| `item` | `getItem` | `-Id`: the item's state, plus its folder `path`. |
| `items` | `getItems` | Every item, or only those in `-Stage a,b`, each with its `path`. |
| `item-set` | `setItem` | `-Id -File`: journaled display-only `title` update; all other fields, containers, dotted keys and non-string values fail. |
| `item-repo` | `setItemRepo` | `-Id -Name [-Org -Project]`: records the workspace, matched by repo name then folder name within optional identity qualifiers. Ambiguity fails explicitly. |
| `memory-path` | `memoryPath` | `-Org -Project -Repo`: returns the qualified, filesystem-safe memory index path; creates no files. |
| `source-fallback` | `sourceFallback` | `-Id -BaseRef -Reason`: switches the clean configured checkout to the item branch: an existing branch is adopted with its commits; a new one starts at the fetched remote base (`refs/remotes/<BaseRef>`, any branch). Preserves the previous branch/HEAD and any clean detached worktree. Rejects uncommitted changes, Git operations in progress and competing reservations; never resets or stashes. |
| `checkout-record` | `recordCheckout` | `-Id -Path -Reason`: records a checkout made by the repo's README procedure, or an existing branch to adopt. Requires the item's repository origin, a branch under `user/<userName>/` and no other unfinished item in that checkout. Switches, resets and moves nothing. |
| `baseline` | `runBaseline` | `-Id -BuildCommand [-TestCommand]`: runs the repo build then baseline tests in verified codeRoot, retaining baseline.json/log in artifactRoot. A failing build skips tests. Always exits 0 once recorded; `passed: false` means known failures, not a blocker. |
| `execution-context` | `executionContext` | `-Id`: verifies the checkout's repository origin, the recorded branch and that no other unfinished item uses the checkout. Returns checkoutMode (`source` when codeRoot is the configured checkout), CLI entry, roots, HEAD and instructions without granting permissions. |
| `code-path` | `codePath` | `-Id -Path`: resolves an edit target against the verified code root and returns an absolute path plus applicable directory-instruction files. Rejects escapes, metadata and nested repos. Scoped instruction files remain candidates whose scope must be evaluated by the worker. |
| `stage` | `setItemStage` | `-Id -Stage [-Reason] [-WorkItemId]`: moves the item and records when and why. `blocked` needs `-Reason`, and records the blocker. |
| `signals` | `invokeSignals` | `-Id -File`: applies fresh signal rules without operation-owner checks. A waiting Feature also returns `ready`. |
| `sessions` | `getSessions` | Read-only local session/work-item associations with Feature, PBI, stage and work/status; no ADO access or resumption. |
| `lock` | `lockItem` | `-Id [-Owner]`: compatibility response with `acquired: true, locking: "disabled"`; creates no operation lock. |
| `heartbeat` | `heartbeat` | `-Id [-Owner]`: requires no operation lock; a matching persistent run updates its observation heartbeat. |
| `unlock` | `unlockItem` | `-Id [-Owner]`: compatibility response with `removed: false, locking: "disabled"`; does not delete old files or worker records. |
| `repo-skills` | `findRepoSkills` | `-RepoPath -Kind`: the repo's own skills and agents for `review`, `build`, `test` or `worktree`, including bootstrap/setup guidance in .github, .agents, .claude and .copilot skill folders. |
| `task-brief` | `taskBrief` | `-Id -PlanPath -TaskNumber`: cuts one task from an item-local plan into `sdd\`; rejects a foreign plan path. |
| `task-start` | `taskStart` | `-Id -PlanPath -TaskNumber -RepoPath`: verifies the item checkout and its recorded baseline before producing the brief, base commit and execution context. |
| `task-done` | `taskDone` | `-Id -TaskNumber -Base -RepoPath -TestCommand [-KnownFailure]`: runs the test in the verified item checkout through the system shell (cmd on Windows, sh elsewhere). A pass is written to the ledger; so is a failure with `-KnownFailure`, which is accepted only when the recorded baseline was red. |
| `review-package` | `reviewPackage` | `-Id -RepoPath -Base -Head`: verifies the item worktree and produces commit list, stat and diff. Every Git command must succeed before an artifact is written. |
| `ledger-add` | `ledgerAdd` | `-Id -Text`: appends a timestamped line to the ledger. |

### The library

[`asdf.ts`](scripts/asdf.ts) only runs the CLI. Each file in `scripts/lib/` owns one area:

| File | Owns |
|---|---|
| [`cli.ts`](scripts/lib/cli.ts) | The command table, argument parsing, `-File` input, and the JSON output and errors. |
| [`util.ts`](scripts/lib/util.ts) | Shared helpers: `AsdfError`, JSON files, timestamps, case-insensitive lookups for JSON that others write, and running git. |
| [`settings.ts`](scripts/lib/settings.ts) | The settings file and `asdf.config.json`: paths, validation, defaults (including the `feature` type list), and the branch prefix `user/<userName>`. |
| [`workspaces.ts`](scripts/lib/workspaces.ts) | Reading an Azure DevOps remote URL, and resolving a checkout to its org, project and repo. |
| [`items.ts`](scripts/lib/items.ts) | Public compatibility adapters: display-only metadata, source-bound lifecycle results, and explicit registered workspace selection. No raw update export. |
| [`itemStore.ts`](scripts/lib/itemStore.ts) | Acyclic numeric item lookup, initial creation, slugs, stage constants, and managed-child recognition. No update/reducer API. |
| [`lock.ts`](scripts/lib/lock.ts) | Legacy command compatibility, worker observation heartbeats and background dispatch reservation checks. No operation lock authorization. |
| [`execution.ts`](scripts/lib/execution.ts) | Validated per-item execution context, instruction inventory, code-path containment and artifact-path containment. Uses native canonical paths for Windows short-name/junction identity. |
| [`signals.ts`](scripts/lib/signals.ts) | Source-bound provider observation adapter; original command result shape comes from admitted normalized signals. |
| [`signalRules.ts`](scripts/lib/signalRules.ts) | The single pure legacy transition/approval/comment/assignment/PR/child recognizer, re-exported by signals for compatibility. |
| [`repoSkills.ts`](scripts/lib/repoSkills.ts) | Finds a repo's review, build and test skills (under `.github/skills`, `.agents/skills` and `.claude/skills`) and agents (under `.github/agents`). |
| [`sdd.ts`](scripts/lib/sdd.ts) | The SDD folder (`<item>\sdd\`): task briefs, review packages, test runs and the ledger. Ports of Superpowers' workspace scripts. |
| [`guard.ts`](scripts/lib/guard.ts) | The guard rules. Pure, and it imports only `util.ts`, because the guard hook runs before every shell call. |

Conventions:

- **Node runs the TypeScript as is.** Only erasable syntax (no `enum`, `namespace` or parameter properties), imports with their `.ts` extension, and `import type` for types. `npm run typecheck` holds the code to this (`erasableSyntaxOnly` and `verbatimModuleSyntax` in [`tsconfig.json`](tsconfig.json)).
- **No runtime packages.** Only Node's built-in modules, so the plugin needs nothing but Node.
- **Execution paths.** Comparisons use native canonical paths, while `codeRoot` retains the verified recorded path for commands, preserving drive mappings and short-path enlistments. Windows `task-done` rejects UNC cwd rather than allowing cmd to fall back to another directory.
- **Imports:** `util`, `workspaces`, `settings` and `items` provide shared primitives. `queue` uses worker/live reservation checks; `signals` uses design-feedback and item helpers. `sdd` uses `execution` and `util`; `repoSkills` and `guard` use `util`; `cli` registers the commands.
- **JSON:** timestamps stay strings, written as UTC `yyyy-MM-ddTHH:mm:ssZ`. Names and states from ADO or from people compare case-insensitively.
- **Time:** functions that depend on the time take an optional `now` (the CLI's `-Now`), so tests can fix the clock.
- **Errors:** functions throw an `AsdfError` with its `ASDF_<CODE>`, and the CLI turns that into its JSON error.

| Error | Raised when |
|---|---|
| `ASDF_NOT_INITIALIZED` | There's no settings file yet. Run the manual `node "<plugin root>\asdf.js" --init` command. |
| `ASDF_SETTINGS_INVALID` | The settings file isn't valid JSON. |
| `ASDF_CONTEXT_NOT_ABSOLUTE`, `ASDF_CONTEXT_INSIDE_REPO` | The context folder isn't an absolute path, or is inside a git work tree. |
| `ASDF_CONFIG_INVALID` | `config-set` validation failed, for example a workspace that isn't a git checkout of an Azure DevOps repo. The message gives the first reason. |
| `ASDF_ITEM_NOT_FOUND` | No folder exists for that id. |
| `ASDF_OWN_TASK` | `item-new` was given another item's HLD, Review or implementation task. |
| `ASDF_ID_CLASH` | `item-new` was given an id that another org's item already uses. |
| `ASDF_NO_WORKSPACE` | `item-repo` found no single workspace for the package. The message lists the configured workspaces. |
| `ASDF_PATCH_FORBIDDEN_KEY` | An item patch is not registered display text: protected/unknown keys, containers, dotted keys, arrays/null and non-string titles are refused. |
| `ASDF_STAGE_UNKNOWN`, `ASDF_REASON_REQUIRED` | `stage` got an unknown stage, or `blocked` without `-Reason`. |
| `ASDF_LOCK_BUSY` | A short atomic file guard is busy or its process metadata cannot be verified. No session owner token is required. |
| `ASDF_BAD_REF`, `ASDF_TASK_NOT_FOUND` | A git ref doesn't resolve, or the plan has no task with that number. |
| `ASDF_GIT_FAILED` | A Git command failed while generating a review package; no incomplete artifact is returned. |
| `ASDF_EXECUTION_CONTEXT` | The recorded/configured repo, checkout registration, physical slot or branch does not match. Stop rather than switching or choosing an unregistered fallback checkout. |
| `ASDF_SOURCE_FALLBACK` | Source fallback cannot safely switch the configured checkout to the item branch: uncommitted changes, a Git operation in progress, an unfetched base or a competing reservation. Preserve user files and branches; block rather than reset. |
| `ASDF_CHECKOUT_RECORD` | `checkout-record` was given a checkout of another repository, a detached HEAD, or a branch outside `user/<userName>/`. Nothing was recorded. |
| `ASDF_CHECKOUT_IN_USE` | Another unfinished item already works in that checkout. |
| `ASDF_BASELINE_REQUIRED` | Implementation needs a completed baseline run (passing or red) for the current checkout and branch, at an ancestor of current HEAD. Run `baseline` after changing checkout or branch. |
| `ASDF_BASELINE_PASSED` | `task-done -KnownFailure` was used although the recorded baseline passed: the failure is new. |
| `ASDF_CODE_PATH`, `ASDF_ARTIFACT_PATH` | A code edit or artifact path escapes the item's respective root, crosses into a nested repo, or targets Git metadata. |
| `ASDF_BAD_ARGUMENT`, `ASDF_MISSING_ARGUMENT`, `ASDF_UNKNOWN_COMMAND` | The CLI call is malformed. |
| `ASDF_INTERNAL` | Anything else. |

## State on disk

```
~\.copilot\asdf\settings.json    the context folder's path (the ASDF_SETTINGS environment variable overrides where this file lives)
<asdf-context>\
  asdf.config.json               orgs, optional MCP hints, projects, work item types, workspaces, user name, limits
  memory\org-<org>\project-<project>\repo-<repo>.md
                                one entry per merged item, scoped to the full repository identity
  # The item's code worktree is elsewhere: <worktreeRoot>\<six-character-name>
  <id>-<slug>\                   one folder per work item
    state.json                   stage, ADO ids, HLD times, blocker, stats
    item.md                      snapshot of the work item
    execution-context.json       refreshed CLI-produced execution packet passed to code workers
    deep-dive.md                 the deep dive into the existing code that the design stands on
    hld.md, hld.v<N>.md          the design, and each version sent for approval
    breakdown.md, breakdown.v<N>.md   a Feature's breakdown into PBIs, and each version sent for approval
    questions.md, decisions.md   question rounds, and every decision with its provenance
    plan.md                      the implementation plan (earlier plans: plan.v<k>.md)
    diagrams\, reviews\          design diagrams and self-review reports
    sdd\                         ledger.md, task briefs, review packages, test logs
    patch.json, signals.json     inputs for item-set and signals
```

| File | Written by |
|---|---|
| `settings.json`, `asdf.config.json` | Manual guided setup with confirmed local save; programmatic `settings-set` and `config-set` remain compatible |
| `state.json` | the CLI only; legacy `.lock` files are ignored |
| `item.md` | Explicitly selected intake/stage work |
| `execution-context.json` | The controller saves `execution-context` output after worktree setup and refreshes it before dispatch/resume. Workers revalidate; it is not a host permission grant. |
| `baseline.json`, `baseline.log` | `baseline` records the actual build/test commands, codeRoot, branch, HEAD, exit code and result. It is reused across sessions while checkout and branch are unchanged and HEAD descends from it. A red result means known failures, summarized by the controller in `known-failures.md`; only other failures block tasks and the PR. |
| `deep-dive.md` | `brainstorming`, or `feature-breakdown` for a Feature. `writing-plans` and `requesting-code-review` read it. |
| `hld.md`, `questions.md`, `decisions.md` | `brainstorming`. `writing-plans`, the implementation skills and `requesting-code-review` add `P<n>` decisions. |
| `breakdown.md` | `feature-breakdown`, which also writes the Feature's `questions.md` and `decisions.md` |
| `plan.md` | `writing-plans` |
| `sdd\` | the CLI, driven by `subagent-driven-development` or `executing-plans` |
| `reviews\` | `requesting-code-review` |
| Qualified `memory-path` result | `finishing-a-development-branch`, at close-out. `brainstorming` reads it. Legacy name-only entries require identity verification before reuse. |
| `<worktreeRoot>\<short-name>` | `worktree-path` reserves it; using-git-worktrees creates it. Removed at close-out only after ownership/merge checks. |

The memory path encodes lowercase org, project and repo independently, with safe prefixes and escaped dots/separators. `memory-path` is the authority for its spelling. Repository names can repeat across projects; work-item folders remain numeric-id keyed with explicit cross-org collision rejection.

`state.json` fields:

| Field | Holds |
|---|---|
| `schemaVersion`, `id`, `org`, `project`, `kind`, `type`, `title`, `slug` | Which work item this is, set by `item-new`. `kind` is `parent`, `task` or `feature`. |
| `stage`, `resumeStage`, `lastReason` | The stage, the stage that `blocked` and `paused` return to, and why the item last moved. |
| `route` | Historical `small` or `full` routing, preserved on ordinary legacy resume. New work uses its explicit compiled profile/variant. |
| `size` | Historical `one`/`phase` metadata, preserved without migration. New classification never writes it. |
| `ado` | `parentId`, `hldId` (the design task: an HLD task, or a Feature's Breakdown task), `hldOwned`, `reviewId`, `implIds`, `prId`, and for a Feature `pbis`: each of its PBIs as `{id, waitsFor}`. |
| `repo` | The repo's `name`, `org` and `project`, and `clonePath`, the workspace holding it (all set by `item-repo`); `worktreePath` (the active code checkout); and `branch` (`user/<userName>/<id>-<slug>`, set by `item-new`; none for a Feature). Optional checkoutMode is `worktree` or `source` (codeRoot is the configured checkout); `checkoutRecord` holds the reason, time and HEAD when `checkout-record` adopted a README-made or existing checkout; source fallback adds sourceFallback reason, remote base/ref, previous branch/HEAD and detached worktree path. `branch` may be any branch under `user/<userName>/` once recorded. |
| `hld` | `version`, signal cutoffs (`roundPostedAt`, `approvalRequestedAt`, `closedAt`), `approvedBy`, `approvedAt`, observed `designDriver`, and optional `pendingFeedback` with target, provenance, recording, consumption and delegation timestamps. |
| `blocker` | The open blocker's `workItemId`, `commentAt` and `reason`. |
| `stats` | `stageEnteredAt` for each stage, `questionRounds` and `prRounds`. |

## Deterministic engine

The `engine` entry is shared by root `asdf.js` and `scripts/asdf.ts`, through
[`cli.ts`](scripts/lib/cli.ts); no separate command stub or routing writer exists.
The implementation is split into:

- [`engineTypes.ts`](scripts/lib/engineTypes.ts): closed directives, tickets,
  events, workflow/attempt/effect states and payload validation.
- [`engineTransitions.ts`](scripts/lib/engineTransitions.ts): pure next/reducer,
  one admitted transition table, explicit plan changes and content-bound gates.
- [`engineStore.ts`](scripts/lib/engineStore.ts): short shared guards, prepared
  before/after images, atomic version-preserving writes, deduplication/recovery,
  explicit third-state/authority conflicts, and post-commit derived-plan refresh.
  Historical cache images remain readable metadata, not recovery participants.
- [`engineEvidence.ts`](scripts/lib/engineEvidence.ts): physical fingerprints,
  actual execution/baseline checks, source-bound decisions/reviews/provider
  results, actual configured-test execution admission and deterministic check
  capture. Only the real executor can register a new command run; historical
  admitted receipts retain their journal-bound compatibility.
- [`verification.ts`](scripts/lib/verification.ts) and
  [`verificationProcess.ts`](scripts/lib/verificationProcess.ts): explicit
  repository policies, real bounded command supervision, source/path/log
  fingerprints and truthful pass/fail/could-not-run/not-applicable results.
- [`sensors.ts`](scripts/lib/sensors.ts): the bounded section interpreter,
  structured sources, authoritative upstream ID coverage and active-route
  design/plan/code/test traces. No Markdown dependency or semantic-review parity.
- [`rules.ts`](scripts/lib/rules.ts): explicit genuine repository/org/team
  membership, inactive candidates, exact human adoption and shared-journal
  promotion/supersession/revocation. Historical memory is not rewritten.
- [`engine.ts`](scripts/lib/engine.ts): operation admission/dispatch, bounded
  request and legacy adapters, lifecycle projections and public `runEngine`.

`nextAction(WorkContext, CompiledPlan, WorkflowSnapshot)` is pure.
`applyEngineEvent` captures time/checks outside the reducer and owns commit.
No reducer calls ADO/Git, schedules, dispatches workers or holds a session lock.
The public operations are open/next/start/report/decide/observe/verify/pause/resume/
recover/compile/status; exact schemas and receipts are documented in
[Deterministic engine protocol](README.md#deterministic-engine-protocol).
Legacy lifecycle/design/live/execution commands now enter this same owner.
Conversational controller/worker orchestration remains a separate integration.

### Public authority adapters

| Module | Boundary |
|---|---|
| [`engineAdapters.ts`](scripts/lib/engineAdapters.ts) | Content-addressed original result capture and stable event envelopes; retries reuse their original revision/body. |
| [`engineDesign.ts`](scripts/lib/engineDesign.ts) | Source/target-bound publication, question, approval/adoption, feedback receipt/recording/consumption and driver admission. |
| [`engineRelations.ts`](scripts/lib/engineRelations.ts) | Actual provider child/task roles and separate local WorkRef links; selected Feature profile never implies an ADO container. |
| [`engineTaskEffects.ts`](scripts/lib/engineTaskEffects.ts) | Actual assigned provider closure/reopening and linked local committed completion. |
| [`engineWatch.ts`](scripts/lib/engineWatch.ts) | Exact generation/target/backoff admission for existing numeric watch operations. |
| [`engineExecution.ts`](scripts/lib/engineExecution.ts) | Actual baseline command/log receipts and task-result/ledger participants; execution evidence alone does not advance a stage. |
| [`engineNativeChat.ts`](scripts/lib/engineNativeChat.ts) | Question-scoped native response authority and confirmed selection lineage; provider decision paths retain their existing owner. |
| [`workRecordStore.ts`](scripts/lib/workRecordStore.ts) | Narrow private local projection write, below engineStore; identity/version validation only, never event admission. |

The dependency direction is public adapters → engine/admission → journal
store → private persistence. Read consumers use `itemStore`, not public setters.
Numeric initial creation remains there; its exports cannot update an item.
Local initial creation still publishes a complete checked identity atomically.
The store never calls an item/stage setter, so journal persistence cannot recurse.

Typed `display-update`, `design-operation`, `work-relation`, `task-effect`,
`blocker-result`, `workspace-binding`, `checkout-binding`, `worktree-reservation`,
`watch-update`, `execution-record`, `check-execution`, `input-index`,
`sensor-decision`, `rule-operation` and `rules-refresh` events share admission,
reduction, source deduplication and audit-before-commit. Exact source/artifact
hashes and checkout HEAD/branch/physical identity are rechecked before commit.
Slow Git/provider/command work is outside short guards. Original numeric record
and nested versions remain unchanged; new-only sidecars/receipts are version 2.

Profile publications bind the actual completed/reviewed complete artifact target
to its recorded approval attempt, not just a waiting lifecycle label. An
unchanged already-approved target keeps its approval. Accepted feedback and
recognized reopening share the reducer's design-revision owner: governing
design/review/approval state revises with history retained, without replaying
completed implementation. A profile question publication must match the actual
recorded information question.

`stage -File` accepts an exact typed engine event and requires that its recorded
result produces the requested stage. Missing evidence returns
`ASDF_ENGINE_TYPED_OPERATION_REQUIRED`, including a same-stage request without
its original event; no bare success or raw update escape remains.
`signals -File` requires an actual `provider-observation` envelope. The normalized
legacy reason/readiness are journaled rather than recomputed from raw PR booleans.
Completed observations are ordered by actual instants, including timezone offsets.

`design-effect -Operation <operation> -File <receipt>` and
`work-relations -Role <role> -File <result>` capture actual scoped sources and
commit the typed result; `task-effect -File <result>` records actual closure,
reopening or local child completion. These accept `-Id` or `-Work`.
`local-feedback-receive -Work -File` and `local-feedback-recorded -Work
-FeedbackId -File` use local receipts, not numeric comments.
Standalone command names: `local-feedback-receive`, `local-feedback-recorded`,
`work-relations`, `task-effect`, `design-effect`.
`design-feedback-consume` accepts the source-bound resolution with actual revised
outputs and matching completed host capture. It sets the original marker's
`consumedAt` without approval, duplicate comments or automatic implementation.
`design-role -Mode -File` uses the captured scoped driver choice with `-Id` or
`-Work`; numeric callers may use the matching `design-driver.<mode>.json`
receipt with their established flag syntax. Missing source never selects a driver.

`readDesignFeedback`/`inspectDesignFeedback` and local inspection are pure.
A valid unapplied original receipt is effective even without a pending marker:
`next` yields reconcile byte-purely, approval blocks immediately, and observe/
recover repairs through the same journal. Different/newer receipts are retained.
Derived compiled-plan cache remains outside authority and recovery participants.

### Evidence and standing-guidance boundaries

`engine verify -File` invokes actual configured tools; it does not accept a
worker result as proof of invocation. The internal executor capability admits
its original `test-execution` capture through `check-execution`; the snapshot
and committed journal bind the exact reusable proof. Commands are outside
guards. Admission/commit recheck source hashes, logical-to-physical bindings,
absence facts, policy and actual HEAD/branch. Source verification batches the
existing code-path owner instead of rebuilding execution context per file.
Package-script fallback captures absence of an explicit policy so introducing
one during commit cannot silently replace the admitted configuration.
Failed/malformed/unavailable checks retain real logs and outcomes; known failures
use the existing actual baseline/current-log owner, never a fabricated pass.
Explicit budgets are positive integer milliseconds through Node's supervisor
timer limit (2147483647), with a separately representable 15000 ms outer cleanup
grace. Package-script fallback retains its 600000 ms default, not a policy ceiling;
invalid budgets are rejected without clamping or disabling timeout enforcement.
Later actual runs supersede older receipts in the same attempt/task/scope.
Explicit tool paths are canonical hashes plus configured-to-physical bindings;
PATH/environment/transitive dependency state is not a comprehensive fingerprint.

Stage reports may supply `sensorInputs.indexes`. The engine performs actual
document/tool checks, records captures and exposes check results/advisories to
workers and review/delivery context without another approval node. Current
code/test targets use the existing execution path owner; immutable Git source
attribution uses the registered repository's actual file blob before checkout.
External registers require explicit compiler-authorized artifact identity and
the `input-index` adapter. Unsupported/ambiguous markup and missing/stale
indexes are could-not-run, not guessed success.
Conflicting current coverage rows have no last-writer precedence. Explicit
source/plan revisions adopt changed external registers through that same
index validator and dependency invalidation owner.
Explicit scope exclusions use `sensor-decision` and exact register/requirement/
source hashes; deferral binds the current approved design when it applies.
That is the same decision/journal owner, not a sensor's private approval writer.

Scoped rule resolution returns content/source hashes and visible same-key
conflicts. A candidate's complete content/scope/source hash must match its
recorded explicit adoption. Shared images are permitted only at the exact typed
rule-pack target and share the context's promotion guard, including recovery.
Source-absence facts prevent a pack created during admission from erasing another
promotion. Immutable adopted-source records remain readable after later pack
changes. The first real worker pins guidance; ordinary metadata cannot pin
an empty set prematurely. Later adoption does not change the active worker,
profile, route or approved scope. Ordinary `loadWorkflow`/status/history/adapter
reads do not resolve unused current guidance. Explicit `previewRules:true` or executable `engine next`
resolves only a ready actionable stage; source errors remain real failures.
Status's typed `guidancePreview` distinguishes inspection from pinned guidance.
Record/journal validation is not caught or weakened, and actual start/promotion
still resolve required guidance before validating the executable ticket.
Actual checkout operations retain their independent execution-context admission.
Optional explicit boundary refresh retains the existing scope; a material
change uses the existing design owner.
All new versioned evidence/rule records are 2; old memory and supported
historical context versions retain their original meaning/version.
Originless repository rule scope uses its physical common Git directory rather
than its changing HEAD/anchor snapshot, so future work retains the same explicitly
selected local guidance without conflating same-name repositories.

[`engine.test.ts`](tests/engine.test.ts) exercises public CLI, real Git/commands,
Feature/Express/PR receipts, pure repeated reads and filesystem/process recovery;
[`engine-reducer.test.ts`](tests/engine-reducer.test.ts) exercises literal
allowed/refused transitions. New records are v2 beside unchanged v1 projections.

## Tests

Run every test from the repo root, on Node's built-in test runner:

```shell
npm test
```

`npm test` runs `node --test "tests/**/*.test.ts"`. Node runs each test file in its own process, several at a time. `npm run typecheck` checks the types of the plugin and its tests with `tsc`; run `npm install` once first, for the dev packages.

| File | Covers |
|---|---|
| [`settings.test.ts`](tests/settings.test.ts) | The settings location, the context-folder checks, config validation and defaults, and workspaces in the config |
| [`workspaces.test.ts`](tests/workspaces.test.ts) | Reading Azure DevOps remote URLs, resolving workspaces, and recording an item's workspace |
| [`items.test.ts`](tests/items.test.ts) | Slugs, item folders, id lookup, stages, blocker bookkeeping, patches, refusing ASDF's own tasks |
| [`lock.test.ts`](tests/lock.test.ts) | Ownerless legacy command compatibility and ignored legacy lock files |
| [`retirement.test.ts`](tests/retirement.test.ts) | Retired public commands, old packets/templates and hook-ledger inertness |
| [`signals.test.ts`](tests/signals.test.ts) | Comment parsing, approval text, every transition rule (one table row each), and ownerless signals |
| [`repo-skills.test.ts`](tests/repo-skills.test.ts) | Finding a repo's review, build and test skills and agents |
| [`sdd.test.ts`](tests/sdd.test.ts) | Task briefs (including code fences), review packages, and the test log and ledger line `task-done` writes |
| [`cli.test.ts`](tests/cli.test.ts) | The CLI contract: JSON output, errors and exit codes, `-File`, no prompts |
| [`guard.test.ts`](tests/guard.test.ts) | Guard decisions, and the guard hook end to end |
| [`hooks.test.ts`](tests/hooks.test.ts) | The sessionStart hook end to end |
| [`find-polluter.test.ts`](tests/find-polluter.test.ts) | `find-polluter.ts` |
| [`plugin.test.ts`](tests/plugin.test.ts) | The manifests and `hooks.json`; no PowerShell scripts and no runtime packages; LICENSE, README (including the Node.js version) and this document; skill frontmatter, `asdf:` references and links; Copilot-only text |
| [`skill-rules.test.ts`](tests/skill-rules.test.ts) | The sentences in [`skill-rules.json`](tests/skill-rules.json) that each skill must keep verbatim |

- **Isolation.** [`helpers.ts`](tests/helpers.ts) gives each test its own settings file (through `ASDF_SETTINGS`) and context folder, under a temp folder that is removed when the test file ends, so tests never touch your real settings. `newContext()` sets up an initialized install with one workspace.
- **Real scripts.** The CLI, lock-race and hook tests run the real scripts in separate `node` processes. The hook tests run a copy of the plugin from a folder whose name contains a space.
- **Scenarios.** Skill behavior can't be unit-tested. Each scenario in [`tests/scenarios/`](tests/scenarios) describes a situation and the behavior expected. A fresh agent does a dry run against the skills, and the result is recorded at the bottom of the scenario.

## Changing ASDF

| To change | Edit | Also update |
|---|---|---|
| A stage or a transition | Engine admission/reducer and shared signal rules | Engine, signals and items tests; current stage definitions |
| A CLI command | The library function, and its entry in the command table in `cli.ts` | `cli.test.ts`; the command table above (a test checks it) |
| A guard rule | `scripts/lib/guard.ts`, plus the matcher in `hooks.json` for a new tool | `guard.test.ts`; the guard section of the README |
| An ADO comment | `skills/ado-work-items/templates.md` | The skill that posts it |
| A skill | Its `SKILL.md`, following `asdf:writing-skills` | `skill-rules.json` if a pinned sentence changes; the matching scenario |

**Packaging:**

- [`.plugin/plugin.json`](.plugin/plugin.json) declares the skills folder and the hooks file.
- [`.plugin/marketplace.json`](.plugin/marketplace.json) publishes the repo root as the marketplace `asdf-dev`, so `copilot plugin install asdf@asdf-dev` works from a clone or from GitHub.
- [`package.json`](package.json) makes the `.ts` files ES modules (`"type": "module"`), states the minimum Node version (`engines`, which the README repeats), and holds the `test` and `typecheck` scripts. It has dev packages only, for type checking.
- `.gitattributes` keeps `.md`, `.json` and `.ts` files LF.
