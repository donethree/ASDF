---
name: finishing-a-development-branch
description: Use when the engine selects delivery preparation, merge effects, or close-out
---

# Selected delivery or close-out

Use `asdf:stage-worker`. The invocation's operation/delivery mode selects only
this station; it is not an instruction to open/merge/clean up a whole workflow.

- Local preparation: report the actual reviewed branch/HEAD, final checks,
  scope coverage, known baseline failures and advisory outcomes. Keep the
  delivered branch and checkout. No fabricated item/PR/vote/merge is recorded.
- PR preparation: the controller's `ado-write` reply names the push and the
  exact PR create call; write its description from the repository's PR template,
  the actual verification and review results and `asdf:ado-work-items`. An
  uncertain create is looked up by its source branch, not repeated.
- Merge: real current reviewer votes/policies/build/threads and repository
  identity are required. Chat approval and worker claims are not votes.
- Close-out: write as-built notes; retain captured
  decisions, adopted-rule sources/journals, check logs and review evidence.
  Close owned provider tasks only through actual typed effects and governing
  assignment checks. Leave other people's items untouched. Close-out does not
  create memories or cast votes; recorded history stays in the work context.

The controller reports the exact result. Engine `done` determines whether the
actual outcome is a retained reviewed-local branch, merged PR or completed
children. It is the only terminal authority.
