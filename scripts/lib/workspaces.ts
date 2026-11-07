// Workspaces: the local checkouts listed in init, and the Azure DevOps repo each one holds.
// ASDF never searches the disk for code; an item's code is in the workspace of the package its work item names.
import { statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fail, git } from './util.ts';
import { physical } from './localState.ts';

export interface RemoteRepo {
  org: string;
  project: string;
  repo: string;
}

export interface Workspace extends RemoteRepo {
  path: string;
  name: string;
}

export const MAX_WORKTREE_PATH_LENGTH = 13;
export function normalizeWorktreeRoot(input: string): string {
  if (typeof input !== 'string' || !isAbsolute(input) || /[\u0000-\u001f]/.test(input)
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(input))) {
    fail('ASDF_WORKTREE_ROOT_INVALID', 'enter an absolute worktree parent folder, for example Q:\\w');
  }
  const root = resolve(input);
  if (join(root, '000000').length > MAX_WORKTREE_PATH_LENGTH) {
    fail('ASDF_WORKTREE_PATH_TOO_LONG', `choose a shorter parent: ${root} plus a six-character name must be at most 13 characters`);
  }
  return root;
}

const REMOTE_PATTERNS = [
  /^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/(?<org>[^/]+)\/(?<project>[^/]+)\/_git\/(?:_(?:full|optimized)\/)?(?<repo>[^/?#]+?)(?:\.git)?\/?$/i,
  /^https:\/\/(?:[^@/]+@)?(?<org>[^./@]+)\.visualstudio\.com\/(?:DefaultCollection\/)?(?<project>[^/]+)\/_git\/(?:_(?:full|optimized)\/)?(?<repo>[^/?#]+?)(?:\.git)?\/?$/i,
  /^(?:ssh:\/\/)?git@ssh\.dev\.azure\.com[:/]v3\/(?<org>[^/]+)\/(?<project>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?\/?$/i,
  /^(?:ssh:\/\/)?[^@/]+@vs-ssh\.visualstudio\.com[:/]v3\/(?<org>[^/]+)\/(?<project>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?\/?$/i,
];

function unescape(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// An Azure DevOps remote URL as org, project and repo; null for any other URL.
export function convertRemoteUrl(url: string): RemoteRepo | null {
  for (const pattern of REMOTE_PATTERNS) {
    const groups = pattern.exec(url.trim())?.groups;
    if (groups) return { org: unescape(groups.org), project: unescape(groups.project), repo: unescape(groups.repo) };
  }
  return null;
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// A local checkout as its root folder, folder name, and the Azure DevOps repo its origin remote points to.
export function resolveWorkspace(path: string): Workspace {
  if (!isFolder(path)) fail('ASDF_WORKSPACE_INVALID', `workspace ${path} does not exist`);
  const prefix = git(path, ['rev-parse', '--show-prefix']);
  if (prefix.code !== 0) fail('ASDF_WORKSPACE_INVALID', `workspace ${path} is not a git checkout`);
  // Keep the folder as given when it is the checkout's root; otherwise use the root git reports.
  const root = prefix.out.trim() ? git(path, ['rev-parse', '--show-toplevel']).out.trim() : path;
  const origin = git(path, ['remote', 'get-url', 'origin']);
  const repo = origin.code === 0 ? convertRemoteUrl(origin.out) : null;
  if (!repo) fail('ASDF_WORKSPACE_INVALID', `the origin remote of workspace ${path} is not an Azure DevOps repo`);
  const full = resolve(root.trim());
  return { path: full, name: basename(full), ...repo };
}

export type GitIdentity =
  | { provider: 'ado'; origin: string | null; org: string; project: string; name: string }
  | { provider: 'github'; origin: string; owner: string; name: string }
  | { provider: 'git'; origin: string }
  | { provider: 'originless'; commonDir: string; anchorCommit: string | null };

export interface GitWorkspace {
  path: string;
  physicalPath: string;
  name: string;
  identity: GitIdentity;
}

export function gitIdentityForOrigin(origin: string): Exclude<GitIdentity, { provider: 'originless' }> {
  const ado = convertRemoteUrl(origin);
  const github = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+)\/([^/?#]+?)(?:\.git)?\/?$/i.exec(origin);
  return ado ? { provider: 'ado', origin, org: ado.org, project: ado.project, name: ado.repo }
    : github ? { provider: 'github', origin, owner: github[1], name: github[2] }
    : { provider: 'git', origin };
}

// Local tracking is independent of the remote provider. Missing origin is a
// recorded identity, never permission to initialize, clone or change a remote.
export function resolveGitWorkspace(path: string): GitWorkspace {
  if (typeof path !== 'string' || !isAbsolute(path) || !isFolder(path)) fail('ASDF_WORKSPACE_INVALID', 'use an absolute existing Git checkout');
  const actual = physical(path, 'ASDF_WORKSPACE_INVALID');
  const top = git(actual, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0 || physical(top.out.trim(), 'ASDF_WORKSPACE_INVALID') !== actual) {
    fail('ASDF_WORKSPACE_INVALID', `use the Git checkout root, not ${path}`);
  }
  const remotes = git(actual, ['remote']);
  if (remotes.code !== 0) fail('ASDF_WORKSPACE_INVALID', remotes.error);
  let identity: GitIdentity;
  if (remotes.out.trim().split(/\r?\n/).includes('origin')) {
    const remote = git(actual, ['remote', 'get-url', 'origin']);
    if (remote.code !== 0 || !remote.out.trim()) fail('ASDF_WORKSPACE_INVALID', 'cannot read configured origin');
    const origin = remote.out.trim();
    identity = gitIdentityForOrigin(origin);
  } else {
    const common = git(actual, ['rev-parse', '--git-common-dir']);
    if (common.code !== 0) fail('ASDF_WORKSPACE_INVALID', common.error);
    const head = git(actual, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    identity = { provider: 'originless', commonDir: physical(resolve(actual, common.out.trim()), 'ASDF_WORKSPACE_INVALID'),
      anchorCommit: head.code === 0 ? head.out.trim() : null };
  }
  return { path: resolve(path), physicalPath: actual, name: basename(actual), identity };
}

export function sameGitIdentity(expected: GitIdentity, actual: GitWorkspace): boolean {
  const observed = actual.identity;
  if (expected.provider !== observed.provider) return false;
  if (expected.provider === 'ado') return observed.provider === 'ado'
    && (expected.origin === null || expected.origin === observed.origin)
    && expected.org.toLowerCase() === observed.org.toLowerCase() && expected.project.toLowerCase() === observed.project.toLowerCase()
    && expected.name.toLowerCase() === observed.name.toLowerCase();
  if (expected.provider === 'github') return observed.provider === 'github' && expected.origin === observed.origin
    && expected.owner.toLowerCase() === observed.owner.toLowerCase() && expected.name.toLowerCase() === observed.name.toLowerCase();
  if (expected.provider === 'git') return observed.provider === 'git' && expected.origin === observed.origin;
  return observed.provider === 'originless' && expected.commonDir === observed.commonDir
    && (expected.anchorCommit === null || git(actual.path, ['cat-file', '-e', `${expected.anchorCommit}^{commit}`]).code === 0);
}
