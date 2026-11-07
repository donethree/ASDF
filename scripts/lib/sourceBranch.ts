import { isAbsolute, relative, resolve } from 'node:path';
import { executionContext, workspaceContext, verifyWorkRepository, verifyCheckoutSeparation, workCheckoutUser, workExecutionContext } from './execution.ts';
import { applyEngineEvent } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { physical, stat } from './localState.ts';
import { branchPrefix, withSettingsGuard } from './settings.ts';
import { AsdfError, fail, git, now, same, stamp } from './util.ts';
import { withItemGuard } from './workerLease.ts';
import { resolveWorkspace } from './workspaces.ts';
import { internalWorkStore, refreshWork, resolveWork, withLocalWorkGuard, type WorkContext } from './work.ts';

// Records the checkout the repository's own README procedure created, or an existing branch to adopt.
// Nothing is switched, reset or moved: ASDF records what is there after checking it can be pushed.
export function recordCheckout(id: number, owner: string, path: string, reason: string) {
  const work = resolveWork(`ado:${workspaceContext(id, owner).state.org}:${id}`);
  recordWorkCheckout(work, path, reason);
  return executionContext(id, owner);
}

export function verifyCheckoutCandidate(work: WorkContext, path: string, reason: string) {
  const current = refreshWork(work);
  if (current.ref.kind === 'ado') {
    const id = current.legacyId!;
    const { state, repo, workspaceReadRoot } = workspaceContext(id, '');
    if (typeof reason !== 'string' || !reason.trim()) fail('ASDF_CHECKOUT_RECORD', 'say how this checkout was created');
    if (typeof path !== 'string' || !isAbsolute(path)) fail('ASDF_CHECKOUT_RECORD', 'use the absolute checkout folder');
    let actual;
    try { actual = resolveWorkspace(path); }
    catch (error) { fail('ASDF_CHECKOUT_RECORD', error instanceof AsdfError ? error.message : String(error)); }
    const root = physical(path, 'ASDF_CHECKOUT_RECORD');
    if (!same(actual.org, repo.org) || !same(actual.project, repo.project) || !same(actual.repo, repo.name)) {
      fail('ASDF_CHECKOUT_RECORD', `${path} holds ${actual.org}/${actual.project}/${actual.repo}, not ${repo.org}/${repo.project}/${repo.name}`);
    }
    if (relative(physical(actual.path, 'ASDF_CHECKOUT_RECORD'), root) !== '') fail('ASDF_CHECKOUT_RECORD', `use the checkout root ${actual.path}`);
    const head = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.code !== 0) fail('ASDF_CHECKOUT_RECORD', 'check out a branch first; a detached HEAD cannot be pushed');
    const branch = head.out.trim();
    const prefix = branchPrefix();
    if (!prefix || !branch.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) {
      fail('ASDF_CHECKOUT_RECORD', `branch ${branch} must be under ${prefix ?? 'user/<userName>'}/ so the guard lets ASDF push it`);
    }
    const shared = workCheckoutUser(resolveWork(`ado:${state.org}:${id}`), root);
    if (shared !== null) fail('ASDF_CHECKOUT_IN_USE', `unfinished work ${shared} also uses ${path}`);
    const commit = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (commit.code !== 0) fail('ASDF_CHECKOUT_RECORD', 'the checkout needs a committed HEAD before recording it');
    return { codeRoot: resolve(path), physicalPath: root, branch, reason: reason.trim(), head: commit.out.trim(),
      checkoutMode: relative(workspaceReadRoot, root) === '' ? 'source' as const : 'worktree' as const };
  }
    const record = internalWorkStore.readLocal(current.key);
    if (!record.repository) fail('ASDF_CHECKOUT_RECORD', 'select an explicit configured Git workspace before recording a checkout');
    if (typeof path !== 'string' || !isAbsolute(path) || typeof reason !== 'string' || !reason.trim()) {
      fail('ASDF_CHECKOUT_RECORD', 'use an absolute checkout and say how it was created');
    }
    verifyWorkRepository(record.repository, record.repository.workspacePath, record.repository.workspacePhysicalPath);
    const root = verifyWorkRepository(record.repository, path);
    verifyCheckoutSeparation(root);
    const branchResult = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const branch = branchResult.out.trim();
    const prefix = branchPrefix();
    if (branchResult.code !== 0 || !prefix || !branch.startsWith(`${prefix}/`)
      || git(root, ['check-ref-format', '--branch', branch]).code !== 0) fail('ASDF_CHECKOUT_RECORD', 'adopt a real branch under the configured user prefix');
    const other = workCheckoutUser(current, root);
    if (other !== null) fail('ASDF_CHECKOUT_IN_USE', `unfinished work ${other} also uses ${path}`);
    const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head.code !== 0) fail('ASDF_CHECKOUT_RECORD', 'the checkout needs a committed baseline before execution');
    return { codeRoot: resolve(path), physicalPath: root, branch, reason: reason.trim(), head: head.out.trim(),
      checkoutMode: root === record.repository.workspacePhysicalPath ? 'source' as const : 'worktree' as const };
}

export function recordWorkCheckout(work: WorkContext, path: string, reason: string) {
  return commitCheckout(work, path, reason);
}
function commitCheckout(work: WorkContext, path: string, reason: string, fallback?: Record<string, unknown>) {
  const current = refreshWork(work);
  const observed = verifyCheckoutCandidate(current, path, reason);
  const source = captureAdapterSource(current, { schemaVersion: 2, kind: 'checkout-observation',
    workKey: current.key, observed, ...(fallback ? { fallback } : {}) });
  applyEngineEvent(current, adapterEvent(current, 'checkout-binding', { path, reason, source }, `checkout-${source.sha256}`));
  return workExecutionContext(resolveWork(current.key));
}

// Local work adopts a repository-created checkout. A missing origin is not a
// fetched remote base and never authorizes an implicit source switch.
export function workSourceFallback(work: WorkContext, baseRef: string, reason: string) {
  const current = refreshWork(work);
  if (current.ref.kind === 'ado') {
    sourceFallback(current.legacyId!, '', baseRef, reason);
    return workExecutionContext(resolveWork(current.key));
  }
  const repo = current.repository;
  if (!repo) fail('ASDF_SOURCE_FALLBACK', 'establish the Git checkout through the repository procedure first');
  if (repo.checkout && repo.checkout.physicalPath === repo.workspacePhysicalPath) return workExecutionContext(current);
  fail('ASDF_SOURCE_FALLBACK', 'create/adopt the local branch using the repository procedure, then run checkout-record -Work; no automatic remote/source switch');
}

// Moves the configured source checkout onto the item branch when a separate worktree cannot be initialized.
export function sourceFallback(id: number, owner: string, baseRef: string, reason: string) {
  {
    const { state, repo, workspaceReadRoot } = workspaceContext(id, owner);
    if (repo.checkoutMode === 'source') return executionContext(id, owner);
    if (typeof baseRef !== 'string' || !/^[A-Za-z0-9][\w./-]*$/.test(baseRef) || baseRef.includes('..') || !reason.trim()) {
      fail('ASDF_SOURCE_FALLBACK', 'fallback requires a failure reason and a fetched remote base such as origin/main');
    }
    const prefix = branchPrefix();
    if (!prefix || !repo.branch.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)
      || git(workspaceReadRoot, ['check-ref-format', '--branch', repo.branch]).code !== 0) {
      fail('ASDF_SOURCE_FALLBACK', `fallback needs the item branch under ${prefix ?? 'user/<userName>'}/`);
    }
    const sameRoot = (path: string) => relative(workspaceReadRoot, physical(path, 'ASDF_SOURCE_FALLBACK')) === '';
    const shared = workCheckoutUser(resolveWork(`ado:${state.org}:${id}`), workspaceReadRoot);
    if (shared !== null) fail('ASDF_SOURCE_FALLBACK', `another unfinished work ${shared} reserves the source checkout`);
    const checked = (root: string, args: string[]) => {
      const result = git(root, args);
      if (result.code !== 0) fail('ASDF_SOURCE_FALLBACK', `git ${args[0]} in ${root}: ${result.error.trim()}`);
      return result.out.trim();
    };
    const clean = (root: string) => {
      if (checked(root, ['status', '--porcelain', '--untracked-files=normal'])) {
        fail('ASDF_SOURCE_FALLBACK', `preserve pending changes in ${root}; source fallback needs clean checkouts`);
      }
      for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
        const path = resolve(root, checked(root, ['rev-parse', '--git-path', marker]));
        if (stat(path)) fail('ASDF_SOURCE_FALLBACK', `finish the Git operation in ${root} before fallback`);
      }
    };
    clean(workspaceReadRoot);
    const base = git(workspaceReadRoot, ['rev-parse', '--verify', '--quiet', `refs/remotes/${baseRef}^{commit}`]);
    if (base.code !== 0) fail('ASDF_SOURCE_FALLBACK', `${baseRef} is not a fetched remote branch; fetch it first`);
    const baseCommit = base.out.trim();
    const previousBranch = checked(workspaceReadRoot, ['branch', '--show-current']);
    const previousHead = checked(workspaceReadRoot, ['rev-parse', 'HEAD']);
    const existing = git(workspaceReadRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${repo.branch}`]);
    if (existing.code !== 0 && existing.code !== 1) fail('ASDF_SOURCE_FALLBACK', existing.error);
    // A fresh failed bootstrap can leave the item branch checked out in its worktree.
    // Keep that directory and its ignored build outputs; release only the clean branch.
    const registrations = checked(workspaceReadRoot, ['worktree', 'list', '--porcelain', '-z']).split('\0\0');
    let detachedWorktree: string | null = null;
    for (const registration of registrations) {
      const fields = registration.split('\0');
      if (!fields.includes(`branch refs/heads/${repo.branch}`)) continue;
      const path = fields.find((field) => field.startsWith('worktree '))?.slice(9);
      if (!path || !repo.worktreePath || sameRoot(path)
        || relative(physical(path, 'ASDF_SOURCE_FALLBACK'), physical(repo.worktreePath, 'ASDF_SOURCE_FALLBACK')) !== '') {
        fail('ASDF_SOURCE_FALLBACK', 'the item branch is checked out outside its recorded worktree');
      }
      const context = executionContext(id, owner);
      clean(context.codeRoot);
      detachedWorktree = context.codeRoot;
    }
    if (detachedWorktree) checked(detachedWorktree, ['switch', '--detach']);
    const switched = git(workspaceReadRoot, existing.code === 0
      ? ['switch', '--no-overwrite-ignore', repo.branch]
      : ['switch', '--no-overwrite-ignore', '-c', repo.branch, `refs/remotes/${baseRef}`]);
    if (switched.code !== 0) {
      if (detachedWorktree) {
        const restored = git(detachedWorktree, ['switch', repo.branch]);
        if (restored.code !== 0) {
          fail('ASDF_SOURCE_FALLBACK', `${switched.error.trim()}; restoring the worktree branch also failed: ${restored.error.trim()}`);
        }
      }
      fail('ASDF_SOURCE_FALLBACK', switched.error.trim());
    }
    commitCheckout(resolveWork(`ado:${state.org}:${id}`), repo.clonePath, reason,
      { reason, baseRef, baseCommit, previousBranch, previousHead, worktreePath: detachedWorktree });
    return executionContext(id, owner);
  }
}
