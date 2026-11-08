// Verified item-local execution roots. These checks do not grant host permissions or sandbox commands.
import { lstatSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getItem } from './itemStore.ts';
import { fail, git, readJson, same } from './util.ts';
import { resolveWorkspace } from './workspaces.ts';
import { artifactPath, inside, physical, stat } from './artifacts.ts';
import { readCustomInstructions, type RepositoryInstructions } from './customInstructions.ts';
import { contextPath } from './settings.ts';
import { branchPrefix } from './settings.ts';
import { refreshWork, resolveWork, workArtifactPath, workCheckouts, type WorkContext, type WorkDelivery, type WorkRef, type WorkRepository } from './work.ts';
import { resolveGitWorkspace, sameGitIdentity, type GitIdentity } from './workspaces.ts';
export { artifactPath } from './artifacts.ts';

export interface InstructionFiles {
  root: string[];
  directory: string[];
  scoped: string[];
}

export interface ExecutionContext {
  itemId: number;
  cli: { executable: string; script: string };
  workItem: { org: string; project: string };
  repository: { org: string; project: string; name: string };
  workspaceReadRoot: string;
  codeRoot: string;
  artifactRoot: string;
  branch: string;
  head: string;
  checkoutMode: 'worktree' | 'source';
  instructions: InstructionFiles;
  customInstructions: RepositoryInstructions;
}

export interface WorkExecutionContext {
  workKey: string;
  ref: WorkRef;
  legacyId?: number;
  cli: { executable: string; script: string };
  repository: GitIdentity;
  delivery: WorkDelivery;
  workspaceReadRoot: string;
  codeRoot: string;
  artifactRoot: string;
  branch: string;
  head: string;
  checkoutMode: 'worktree' | 'source';
  instructions: InstructionFiles;
}

const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function gitOutput(root: string, args: string[]): string {
  const result = git(root, args);
  if (result.code !== 0) fail('ASDF_EXECUTION_CONTEXT', `git ${args[0]} in ${root}: ${result.error.trim()}`);
  return result.out.trimEnd();
}

export function shellWorkingDirectory(path: string): string {
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(path))) {
    fail('ASDF_EXECUTION_CONTEXT', 'the command shell needs an absolute, drive-qualified worktree on Windows; UNC cwd is not supported');
  }
  return path;
}

function instructionPath(codeRoot: string, path: string): string | null {
  if (!stat(path)) return null;
  const actual = physical(path, 'ASDF_EXECUTION_CONTEXT');
  if (!inside(codeRoot, actual) || !lstatSync(actual).isFile()) {
    fail('ASDF_EXECUTION_CONTEXT', `instruction file is not a worktree file: ${path}`);
  }
  return path;
}

function instructionFiles(codeRoot: string): InstructionFiles {
  const roots = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md'];
  const files = new Set([
    ...roots,
    ...gitOutput(codeRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0'),
  ]);
  const scoped = (folder: string) => {
    const info = stat(folder);
    if (!info) return;
    const actual = physical(folder, 'ASDF_EXECUTION_CONTEXT');
    if (!inside(codeRoot, actual) || info.isSymbolicLink() || !info.isDirectory()) {
      fail('ASDF_EXECUTION_CONTEXT', `instruction directory is not a plain worktree directory: ${folder}`);
    }
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) scoped(path);
      else if (entry.isSymbolicLink() && lstatSync(physical(path, 'ASDF_EXECUTION_CONTEXT')).isDirectory()) {
        fail('ASDF_EXECUTION_CONTEXT', `instruction directory link is not supported: ${path}`);
      } else if (entry.name.endsWith('.md')) files.add(relative(codeRoot, path).split(sep).join('/'));
    }
  };
  scoped(join(codeRoot, '.github', 'instructions'));
  scoped(join(codeRoot, '.claude', 'rules'));
  const result: InstructionFiles = { root: [], directory: [], scoped: [] };
  for (const file of [...files].sort()) {
    const kind = roots.includes(file) ? 'root'
      : /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/.test(file) ? 'directory'
      : /^\.github\/instructions\/.*\.instructions\.md$/.test(file) || /^\.claude\/rules\/.*\.md$/.test(file) ? 'scoped'
      : null;
    if (!kind) continue;
    const path = join(codeRoot, ...file.split('/'));
    const checked = instructionPath(codeRoot, path);
    if (checked) result[kind].push(checked);
  }
  return result;
}

export function workspaceContext(id: number, _owner = '') {
  const state = getItem(id);
  const artifactRoot = artifactPath(id);

  const repo = state.repo;
  if (!repo || !['org', 'project', 'name', 'clonePath', 'branch'].every((key) => typeof repo[key] === 'string' && repo[key])) {
    fail('ASDF_EXECUTION_CONTEXT', `item ${id} needs a recorded repository and branch`);
  }
  if (!isAbsolute(repo.clonePath)) fail('ASDF_EXECUTION_CONTEXT', 'execution roots must be absolute');
  const workspaceReadRoot = physical(repo.clonePath, 'ASDF_EXECUTION_CONTEXT');
  sameRepository(repo, workspaceReadRoot);
  return { state, repo, artifactRoot, workspaceReadRoot };
}

// The checkout must hold the item's repository: its origin names the recorded org, project and repo.
function sameRepository(repo: { org: string; project: string; name: string }, root: string): void {
  let actual;
  try { actual = resolveWorkspace(root); }
  catch (error) { fail('ASDF_EXECUTION_CONTEXT', (error as Error).message); }
  if (!same(actual.org, repo.org) || !same(actual.project, repo.project) || !same(actual.repo, repo.name)
    || !samePath(physical(actual.path, 'ASDF_EXECUTION_CONTEXT'), root)) {
    fail('ASDF_EXECUTION_CONTEXT', `repository identity changed at ${root}`);
  }
}

function checkoutKey(path: string): string {
  const full = resolve(path);
  try { return stat(full) ? physical(full, 'ASDF_EXECUTION_CONTEXT') : full; }
  catch { return full; }
}

// Another unfinished item already working in this checkout, if any. Two items in one checkout would mix their commits.
export function checkoutUser(id: number, codeRoot: string): number | null {
  const item = getItem(id);
  const key = workCheckoutUser(resolveWork(`ado:${item.org}:${id}`), codeRoot);
  return key?.startsWith('ado:') ? Number(key.slice(key.lastIndexOf(':') + 1)) : null;
}

export function workCheckoutUser(work: WorkContext, codeRoot: string): string | null {
  const key = checkoutKey(codeRoot);
  const other = workCheckouts().find(w => w.key !== work.key && w.stage !== 'done'
    && (inside(checkoutKey(w.codeRoot), key) || inside(key, checkoutKey(w.codeRoot))));
  return other?.key ?? null;
}

export function executionContext(id: number, owner = '', requestedRepoPath?: string): ExecutionContext {
  const packet = executionPacket(id, owner, requestedRepoPath);
  return { ...packet, customInstructions: readCustomInstructions(contextPath(), getItem(id).repo) };
}

function executionPacket(id: number, owner = '', requestedRepoPath?: string): Omit<ExecutionContext, 'customInstructions'> {
  const { state, repo, artifactRoot, workspaceReadRoot } = workspaceContext(id, owner);
  if (typeof repo.worktreePath !== 'string' || !isAbsolute(repo.worktreePath)) {
    fail('ASDF_EXECUTION_CONTEXT', `item ${id} needs an absolute recorded code checkout`);
  }
  const codeRoot = physical(repo.worktreePath, 'ASDF_EXECUTION_CONTEXT');
  if (!stat(codeRoot)) fail('ASDF_EXECUTION_CONTEXT', `item ${id}'s recorded checkout ${repo.worktreePath} does not exist`);
  const checkoutMode = samePath(codeRoot, workspaceReadRoot) ? 'source' : 'worktree';
  if (requestedRepoPath !== undefined && (!isAbsolute(requestedRepoPath)
    || !samePath(physical(requestedRepoPath, 'ASDF_EXECUTION_CONTEXT'), codeRoot))) {
    fail('ASDF_EXECUTION_CONTEXT', `use item ${id}'s checkout, not ${requestedRepoPath}`);
  }
  sameRepository(repo, codeRoot);
  const shared = workCheckoutUser(resolveWork(`ado:${state.org}:${id}`), codeRoot);
  if (shared !== null) fail('ASDF_EXECUTION_CONTEXT', `unfinished work ${shared} also uses ${repo.worktreePath}`);
  const branch = gitOutput(codeRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch !== repo.branch) fail('ASDF_EXECUTION_CONTEXT', `expected branch ${repo.branch}, found ${branch}`);
  return {
    itemId: id, cli: { executable: process.execPath, script: resolve(dirname(fileURLToPath(import.meta.url)), '..', 'asdf.ts') },
    workItem: { org: state.org, project: state.project },
    repository: { org: repo.org, project: repo.project, name: repo.name },
    workspaceReadRoot, codeRoot: resolve(repo.worktreePath), artifactRoot, branch, checkoutMode,
    head: gitOutput(codeRoot, ['rev-parse', '--verify', 'HEAD']),
    instructions: instructionFiles(codeRoot),
  };
}

export function verifyWorkRepository(repo: WorkRepository, path: string, expectedPhysicalPath?: string): string {
  let actual;
  try { actual = resolveGitWorkspace(path); }
  catch (error) { fail('ASDF_EXECUTION_CONTEXT', (error as Error).message); }
  if ((expectedPhysicalPath !== undefined && actual.physicalPath !== expectedPhysicalPath) || !sameGitIdentity(repo.identity, actual)) {
    fail('ASDF_EXECUTION_CONTEXT', `repository path/origin identity changed at ${path}`);
  }

  return actual.physicalPath;
}

export function verifyCheckoutSeparation(codeRoot: string): void {
  const context = physical(contextPath(), 'ASDF_EXECUTION_CONTEXT');
  if (inside(codeRoot, context)) fail('ASDF_EXECUTION_CONTEXT', 'checkout cannot contain the context folder');
  for (const entry of readdirSync(context, { withFileTypes: true })) {
    if ((/^\d+-/.test(entry.name) || entry.name === 'local') && inside(physical(join(context, entry.name), 'ASDF_EXECUTION_CONTEXT'), codeRoot)) {
      fail('ASDF_EXECUTION_CONTEXT', 'code checkout must not overlap work artifacts');
    }
  }
}

export function workExecutionContext(work: WorkContext, requestedRepoPath?: string): WorkExecutionContext {
  const current = refreshWork(work);
  if (current.ref.kind === 'ado') {
    const packet = executionPacket(current.legacyId!, '', requestedRepoPath);
    const actual = resolveGitWorkspace(packet.codeRoot);
    return { workKey: current.key, ref: current.ref, legacyId: current.legacyId, cli: packet.cli,
      repository: actual.identity, delivery: current.delivery, workspaceReadRoot: packet.workspaceReadRoot,
      codeRoot: packet.codeRoot, artifactRoot: packet.artifactRoot, branch: packet.branch, head: packet.head,
      checkoutMode: packet.checkoutMode, instructions: packet.instructions };
  }
  const repo = current.repository;
  if (!repo?.checkout) fail('ASDF_EXECUTION_CONTEXT', 'record a real Git checkout and branch before execution');
  const workspaceReadRoot = verifyWorkRepository(repo, repo.workspacePath, repo.workspacePhysicalPath);
  const codeRoot = verifyWorkRepository(repo, repo.checkout.codeRoot, repo.checkout.physicalPath);
  verifyCheckoutSeparation(codeRoot);
  if (requestedRepoPath !== undefined && (!isAbsolute(requestedRepoPath)
    || !samePath(physical(requestedRepoPath, 'ASDF_EXECUTION_CONTEXT'), codeRoot))) fail('ASDF_EXECUTION_CONTEXT', 'use the recorded work checkout');
  const branch = gitOutput(codeRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const prefix = branchPrefix();
  if (!prefix || !branch.startsWith(`${prefix}/`) || branch !== repo.checkout.branch) {
    fail('ASDF_EXECUTION_CONTEXT', `expected recorded branch ${repo.checkout.branch} under ${prefix ?? 'user/<userName>'}/`);
  }
  const other = workCheckoutUser(current, codeRoot);
  if (other !== null) fail('ASDF_EXECUTION_CONTEXT', `unfinished work ${other} also uses this checkout`);
  return { workKey: current.key, ref: current.ref, cli: { executable: process.execPath, script: resolve(dirname(fileURLToPath(import.meta.url)), '..', 'asdf.ts') },
    repository: repo.identity, delivery: current.delivery, workspaceReadRoot, codeRoot: resolve(repo.checkout.codeRoot),
    artifactRoot: current.artifactRoot, branch, head: gitOutput(codeRoot, ['rev-parse', '--verify', 'HEAD']),
    checkoutMode: samePath(codeRoot, workspaceReadRoot) ? 'source' : 'worktree', instructions: instructionFiles(codeRoot) };
}

// A recorded baseline run (passing or with known failures) for this checkout and branch, at an ancestor of HEAD.
export function requireBaseline(context: ExecutionContext | WorkExecutionContext): { passed: boolean } & Record<string, unknown> {
  const file = 'workKey' in context ? workArtifactPath(resolveWork(context.workKey), 'baseline.json') : artifactPath(context.itemId, 'baseline.json');
  if (!stat(file)) fail('ASDF_BASELINE_REQUIRED', 'run baseline in the verified codeRoot before implementation');
  let baseline;
  try { baseline = readJson(file); }
  catch (error) { fail('ASDF_BASELINE_REQUIRED', `cannot read baseline evidence: ${(error as Error).message}`); }
  if (!Number.isInteger(baseline?.exitCode) || typeof baseline.passed !== 'boolean' || baseline.passed !== (baseline.exitCode === 0)
    || baseline.branch !== context.branch || baseline.codeRoot !== context.codeRoot
    || typeof baseline.buildCommand !== 'string' || !baseline.buildCommand.trim()
    || typeof baseline.head !== 'string' || !/^[0-9a-f]{40,64}$/.test(baseline.head)
    || ('workKey' in context && context.ref.kind === 'local' && baseline.workKey !== context.workKey)
    || git(context.codeRoot, ['merge-base', '--is-ancestor', baseline.head, context.head]).code !== 0) {
    fail('ASDF_BASELINE_REQUIRED', 'record a completed baseline run for the current checkout and branch');
  }
  return baseline;
}

export function codePath(id: number, owner: string, path: string): { path: string; instructions: InstructionFiles } {
  const context = executionContext(id, owner);
  if (getItem(id).stage === 'implementing') requireBaseline(context);
  return checkedCodePath(context, path);
}

export function workCodePath(work: WorkContext, path: string): { path: string; instructions: InstructionFiles } {
  const current = refreshWork(work);
  const context = workExecutionContext(current);
  if (current.ref.kind === 'local' || current.lifecycle.stage === 'implementing') requireBaseline(context);
  return checkedCodePath(context, path);
}

export function workCodePaths(work: WorkContext, paths: string[]): {
  paths: { path: string; requestedPath: string; instructions: InstructionFiles }[]; absentGitMetadata: string[];
} {
  const current = refreshWork(work), context = workExecutionContext(current), roots = new Map<string, string>(), absent = new Set<string>();
  if (current.ref.kind === 'local' || current.lifecycle.stage === 'implementing') requireBaseline(context);
  const checked = paths.map(path => {
    const value = checkedCodePath(context, path, roots);
    for (let folder = dirname(value.path); inside(context.codeRoot, folder) && !samePath(folder, context.codeRoot); folder = dirname(folder)) {
      const marker = join(folder, '.git');
      if (!stat(marker)) absent.add(marker);
    }
    return { ...value, requestedPath: resolve(context.codeRoot, path) };
  });
  return { paths: checked, absentGitMetadata: [...absent].sort() };
}

// Source grounding can precede checkout/baseline. This reads an explicitly
// named immutable Git object; it never authorizes edits on the source branch.
export function workGitSource(work: WorkContext, path: string, head: string): { path: string; sha256: string; head: string } {
  const current = refreshWork(work), repository = current.repository;
  if (!repository || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) fail('ASDF_ENGINE_SOURCE', 'use the genuine registered repository and exact source commit');
  const workspace = resolveGitWorkspace(repository.workspacePath);
  if (workspace.physicalPath !== repository.workspacePhysicalPath || !sameGitIdentity(repository.identity, workspace)) fail('ASDF_ENGINE_SOURCE', 'source repository identity changed');
  const requested = resolve(workspace.physicalPath, path);
  if (!inside(workspace.physicalPath, requested) || relative(workspace.physicalPath, requested).split(sep).some(p => p.toLowerCase() === '.git')) fail('ASDF_ENGINE_SOURCE', 'source path must belong to the registered repository tree');
  const object = `${head}:${relative(workspace.physicalPath, requested).split(sep).join('/')}`;
  if (git(workspace.path, ['cat-file', '-e', `${head}^{commit}`]).code !== 0 || git(workspace.path, ['cat-file', '-t', object]).out.trim() !== 'blob') fail('ASDF_ENGINE_SOURCE', 'source must name an actual commit and file blob');
  const result = spawnSync('git', ['-C', workspace.path, 'show', object], { maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) fail('ASDF_ENGINE_SOURCE', 'source object is unavailable or exceeds the bounded source size');
  return { path: requested, head, sha256: createHash('sha256').update(result.stdout).digest('hex') };
}

function checkedCodePath(context: ExecutionContext | WorkExecutionContext, path: string, roots?: Map<string, string>): { path: string; instructions: InstructionFiles } {
  const label = 'workKey' in context ? context.workKey : String(context.itemId);
  const codeRoot = physical(context.codeRoot, 'ASDF_EXECUTION_CONTEXT');
  const absolute = resolve(codeRoot, path);
  if (!inside(codeRoot, absolute) && !inside(context.codeRoot, absolute)) {
    fail('ASDF_CODE_PATH', `${path} is outside work ${label}'s checkout`);
  }
  const actual = physical(absolute, 'ASDF_CODE_PATH');
  if (!inside(codeRoot, actual) || relative(codeRoot, actual).split(sep).some((part) => part.toLowerCase() === '.git')) {
    fail('ASDF_CODE_PATH', `${path} is not a code path in work ${label}'s checkout`);
  }
  let existing = actual;
  while (!stat(existing)) existing = dirname(existing);
  if (!lstatSync(existing).isDirectory()) existing = dirname(existing);
  let repositoryRoot = roots?.get(existing);
  if (repositoryRoot === undefined) {
    const gitRoot = git(existing, ['rev-parse', '--show-toplevel']);
    if (gitRoot.code !== 0) fail('ASDF_CODE_PATH', `${path} belongs to a nested or different repository`);
    repositoryRoot = physical(gitRoot.out.trim(), 'ASDF_CODE_PATH');
    roots?.set(existing, repositoryRoot);
  }
  if (!samePath(repositoryRoot, codeRoot)) {
    fail('ASDF_CODE_PATH', `${path} belongs to a nested or different repository`);
  }
  const directory = new Set(context.instructions.directory.filter((file) => inside(dirname(file), actual)));
  for (let folder = dirname(actual); inside(codeRoot, folder) && !samePath(folder, codeRoot); folder = dirname(folder)) {
    for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      const file = instructionPath(codeRoot, join(folder, name));
      if (file) directory.add(file);
    }
  }
  return {
    path: actual,
    instructions: {
      ...context.instructions,
      directory: [...directory].sort(),
    },
  };
}
