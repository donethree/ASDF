---
name: using-git-worktrees
description: Use when the selected ASDF checkout stage needs a real branch, checkout or baseline
---

# Actual checkout and baseline

Use the invocation's registered repository, not the host launcher cwd.
Read normal root/scoped instructions, README and repository worktree/build/test
helpers (`repo-skills -RepoPath "<workspace>" -Kind worktree|build|test`).
Follow that repository's procedure. Reuse the existing item branch/checkout;
never reset or recreate its completed work.

Worktrees may live outside asdf-context, but never inside another checkout or item artifact folder.
Branches must be under user/<userName>/, the only branches the guard lets ASDF push.
Never search the disk for code, and never clone a repo.

Record the actual result with the canonical CLI:
`checkout-record -Work <key> -Path "<checkout>" -Reason "<actual procedure>"`.
Then `baseline -Work <key> -BuildCommand "<repo command>" -TestCommand "<repo command>"`.
A matching recorded baseline is reused; a red baseline retains known failures.
`execution-context -Work <key>` returns the verified packet for every code/
review/repair worker. `code-path -Work <key> -Path "<target>"` checks each edit.

Return only the declared checkout output and evidence. The controller starts
the checkout station after the required actual context is established. Missing
repository/tools/permission remains explicit; no drive mappings or settings
changes are made to bypass it.
