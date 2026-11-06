---
name: writing-plans
description: Use when an ASDF item's HLD is approved - writes the implementation plan into the item folder and creates the implementation tasks
---

# Writing Plans

## ASDF: before you write

This runs on its own once the HLD is approved (stage `approved`). Nobody is asked anything.

Pending accepted feedback blocks planning until a revised request is published
and approved, or a shared owner's fresh approval resolves delegated feedback.
Preserve live origin/thread/root when supplied: continue the
same conversation, not bg-orch or another CLI worker. The live controller owns
wait scheduling; planning and its subagents never create their own watches.

Use the caller's session context (`asdf:using-asdf`), or refresh current state for a direct entry. Carry that context into implementation; no operation owner token is needed. On the standalone Task path, `item.md` defines the deliverable; the approved parent HLD supplies constraints, not additional work. Scope every task and the spec-coverage self-review to that deliverable.

For a PBI with an already-started standalone child, do not generate overlapping work. Block the parent until the child finishes or the scopes are explicitly separated, and reuse its completed changes when planning resumes.

Follow [the phase-instructions contract](../using-asdf/phase-instructions.md).
First verify the current approved target/ownership, including the spec refresh
in step 3 below. Read/apply `designApproval.after` once for that approved target
before closing the HLD or planning; changes to approved scope/dependencies
return to the existing approval path. Then read/apply `planning.before` for the
plan revision before drafting. These boundaries apply equally to direct, live,
inline and persistent entry; the router does not execute another copy.

1. **Close the HLD task.** Close the HLD task only when ado.hldOwned is true.
   Also recheck that this item currently drives it and it is still assigned
   to you. Then write `hld.closedAt` with `item-set` for reopen
   detection. Historical ownership alone is not authority; leave shared or
   delegated HLDs as their owners left them.
2. **Mark assumptions approved.** In `decisions.md`, change every `ASDF assumption` row to `ASDF assumption, approved with HLD v<N>`.
3. **The spec** is the approved `hld.v<N>.md` in the item folder. The plan argues
   from it and never contradicts it. For an adopted/shared/delegated HLD,
   reread the owner's current approved attachment/description even if a local
   copy exists. Preserve a superseded draft, copy the approved content into
   `hld.md` and its versioned snapshot, and record the source/approval
   provenance and current version before planning; never plan an obsolete draft.
4. **Decide, don't ask.** Record planning decisions as P-numbered decisions. Gaps, conflicts and choices the HLD leaves open become `P<n>` rows in `decisions.md`, with provenance `ASDF planning decision`, plus a line in the plan. They go in the PR description later.
5. **Unlisted dependencies block.** A dependency the HLD didn't list must not be planned in. Post the `blocker` comment, run `asdf.ts stage -Id <id> -Stage blocked -Reason "<short reason>"`, and stop.
6. **Keep it simple.** Plan the smallest change that delivers the item's scope, and nothing it didn't ask for. For a PBI that is the HLD; for a standalone Task it is the Task description within the HLD's constraints. Do not rebuild the rest of its parent.
7. **Re-planning.** On a re-plan, archive the old plan.md and sdd\ledger.md before writing the new plan. A re-plan happens when the HLD was reopened and approved again, so `plan.md` already exists. Rename `plan.md` to `plan.v<k>.md` and `sdd\ledger.md` to `sdd\ledger.v<k>.md`, where k is the next unused number, so implementation starts fresh from the new plan. Preserve/read archived hook checkpoints as well; do not lose an in-progress planning hook or replay completed older phases. Keep the branch, the worktree and any open PR.
8. **Keep what works.** Every entry in the HLD's What must keep working and Edge cases sections gets a test in the plan, or the plan names the existing test that covers it. A Task plan maps entries outside its scope to existing tests or an explicit unaffected rationale; it does not implement unrelated requirements.

## Overview

Write implementation plans for an engineer who has not seen this codebase or this spec. Assume they write idiomatic code in the project's language once they know the exact interface and the exact test, and that they will make a reasonable choice wherever the plan leaves one open. What they cannot know is what you decided: which files, which names and signatures, which values from the spec, which tests prove each task. Document those. Give them the whole plan as bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

**Announce at start:** "I'm using the writing-plans skill to create the implementation plan."

**Context:** The item's worktree is created at implementation time by `asdf:using-git-worktrees`. Read the code from the item's workspace (`repo.clonePath`) while planning, read-only, the way the deep dive does (`asdf:brainstorming`, "Which code"). Start from `deep-dive.md` if the item folder has one.

**Save plans to:** `<item>\plan.md` in the asdf-context item folder, never in the repo.

## File Structure

Before defining tasks, map out which files will be created or modified and what each one is responsible for. This is where decomposition decisions get locked in.

- Design units with clear boundaries and well-defined interfaces. Each file should have one clear responsibility.
- You reason best about code you can hold in context at once, and your edits are more reliable when files are focused. Prefer smaller, focused files over large ones that do too much.
- Files that change together should live together. Split by responsibility, not by technical layer.
- In existing codebases, follow established patterns. If the codebase uses large files, don't unilaterally restructure - but if a file you're modifying has grown unwieldy, including a split in the plan is reasonable.

This structure informs the task decomposition. Each task should produce self-contained changes that make sense independently.

## Task Right-Sizing

A task is the smallest unit that carries its own test cycle and is worth a
fresh reviewer's gate. When drawing task boundaries: fold setup,
configuration, scaffolding, and documentation steps into the task whose
deliverable needs them; split only where a reviewer could meaningfully
reject one task while approving its neighbor. Each task ends with an
independently testable deliverable.

## Step Granularity

**Each step is one action with a checkable result:**
- "Write the failing test" - step
- "Run it to make sure it fails" - step
- "Implement the minimal code to make the test pass" - step
- "Run the tests and make sure they pass" - step
- "Commit" - step

## Plan Document Header

**Every plan MUST start with this header:**

```markdown
# [Feature Name] Implementation Plan

> **For agentic workers:** REQUIRED: Follow the phase-instructions implementation-driver contract. Default to asdf:subagent-driven-development (fallback: asdf:executing-plans when unavailable); an explicit implementation.before replacement driver owns the same task/test/review gates instead. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** [One sentence describing what this builds]

**Architecture:** [2-3 sentences about approach]

**Tech Stack:** [Key technologies/libraries]

**Spec:** [the approved hld.v<N>.md in the item folder. The plan argues
from it, so it travels with the plan; executors read both]

## Global Constraints

[The spec's project-wide requirements — version floors, dependency limits,
naming and copy rules, platform requirements — one line each, with exact
values copied verbatim from the spec. Every task's requirements implicitly
include this section.]

## Review Focus

[The five input classes or failure modes the spec implies but no task's
tests exercise that are most likely to bite a person using this software
— one line each, naming the input or condition and the behavior a
reasonable person would expect, most likely first. The spec is a vision
document: it says what the software must do, not everything it will
meet, and its silence on an input is not permission for that input to
break the program. Write the list here, once, with the spec in front of
you. Then, for each line, add the test that pins it to the task that
owns the code, in that task's own step style.]

---
```

## Task Structure

````markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.py`
- Modify: `exact/path/to/existing.py:123-145`
- Test: `tests/exact/path/to/test.py`

**Interfaces:**
- Consumes: [what this task uses from earlier tasks — exact signatures]
- Produces: [what later tasks rely on — exact function names, parameter
  and return types. A task's implementer sees only their own task; this
  block is how they learn the names and types neighboring tasks use.]

- [ ] **Step 1: Write the failing test**

```python
def test_specific_behavior():
    result = function(input)
    assert result == expected
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/path/test.py::test_name -v`
Expected: FAIL with "function not defined"

- [ ] **Step 3: Implement `function(input: InputType) -> ResultType` in `exact/path/to/file.py`**

One line on the approach when the signature and the test leave a choice
(which library call, which data structure); a code block only for an
algorithm they do not determine.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/path/test.py::test_name -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add tests/path/test.py src/path/file.py
git commit -m "feat: add specific feature"
```
````

## What a Step Contains

A step is done when the implementer can write exactly one reasonable thing
from it. That is the whole requirement: unambiguous, not complete. Each kind
of step carries what makes it unambiguous and nothing more:

- **A test step:** the test's name and its assertions, as code, with the
  spec's exact values in them.
- **A code step:** the exact signature (name, parameters, return type), the
  file it lives in, and the specific values the spec pins. The implementer
  writes the body. A body appears only for an algorithm the signature and
  tests do not determine, or for exact copy the spec fixes.
- **A verification step:** the command to run and the output that means it
  passed.
- **A reference to another task:** that task's Interfaces block says what
  to use; the plan does not repeat that task's code.

A plan is the set of decisions the implementer cannot make alone. A plan
longer than the code it describes has written the code instead. Lines that
decide nothing ("TBD", "handle edge cases", "add appropriate validation",
"write tests for the above", a type or function no task defines) are the
opposite failure, and the self-review catches both.

## Self-Review

After writing the complete plan, look at the spec with fresh eyes and check the
plan against it. This default checklist runs inline; it does not replace or
forbid a plan-check skill/agent explicitly requested by `planning.after`.

**1. Spec coverage:** Skim each section/requirement in the spec. Can you point to a task that implements it? List any gaps.

**2. Step scan:** Every step must let the implementer write exactly one reasonable thing, and no step may carry more than that: a line that decides nothing is a gap, a function body the signature and tests already determine is a transcript. Fix both.

**3. Type consistency:** Do the types, method signatures, and property names you used in later tasks match what you defined in earlier tasks? A function called `clearLayers()` in Task 3 but `clearFullLayers()` in Task 7 is a bug.

**4. Review Focus:** For each input class or failure mode the spec implies, is there a task whose tests exercise it? The five uncovered ones most likely to bite a person go in the Review Focus section, and each line there gets its test added to the owning task. An empty section means you checked and found none, not that you skipped the check.

**5. Proportion:** Compare the plan's length to the spec's. A plan several times longer than the spec it implements is a transcript of the program, not a plan. If code blocks are most of the document, replace bodies with signatures, test names and assertions, and check that each step is still unambiguous.

If you find issues, fix them inline and recheck the affected checklist items.
If you find a spec requirement with no task, add the task.

## After saving: the implementation tasks, then build

No handoff question. On the completed plan, re-read/apply `planning.after`
**before creating or syncing any ADO implementation task descriptions or
dispatching implementation**. Run any named checker, incorporate its feedback
into plan/decisions and reapply the normal plan checks. Checkpoint the finalized
revision with `ledger-add`; a changed approved design/dependency returns to
approval instead of being silently planned in. Task descriptions below use
that final plan, never the pre-hook draft.

1. **Create the implementation tasks.** On a re-plan, first move the old plan's implementation tasks that aren't Completed to the `Removed` category. Create one `Impl <n>: <title>` task under the parent for each plan task, through `asdf:ado-work-items`. Small, related plan tasks may share one task; when they do, say how they were grouped in the plan header. Then store the ids: write `{"ado":{"implIds":[...]}}` and run `asdf.ts item-set`.
2. **On the Task path** (a single complex Task under someone's PBI), the Task itself is the only implementation task. Create no new tasks. Store `{"ado":{"implIds":[<item id>]}}` on the Task's item and map every plan task to it; mark it complete only after the last plan task passes.
3. Run `asdf.ts stage -Id <id> -Stage implementing`, then enter
   `asdf:subagent-driven-development` for preflight and `implementation.before`
   driver selection before any default task dispatch. Use
   `asdf:executing-plans` only if subagents can't be dispatched and no
   replacement driver was selected. A selected driver replaces the default
   loop; it does not run before another copy of that loop.