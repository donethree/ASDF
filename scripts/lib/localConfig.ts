// Separate local setup; the existing ADO business-config validator remains unchanged.
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicJson, inside, physical, stat } from './localState.ts';
import { contextPath, validateBranchUserName, validateContextPath, withSettingsGuard, adoBranchUserName } from './settings.ts';
import { readRecordVersion } from './recordVersion.ts';
import { fail, isObject } from './util.ts';
import { gitIdentityForOrigin, normalizeWorktreeRoot, resolveGitWorkspace, type GitIdentity, type GitWorkspace } from './workspaces.ts';

export interface LocalConfig {
  schemaVersion: 2;
  userName: string;
  workspaces: GitWorkspace[];
  worktreeRoot?: string;
}
export interface LocalConfigInput {
  schemaVersion: 2;
  userName: string;
  workspaces: (string | { path: string })[];
  worktreeRoot?: string;
}

function configPath(): string {
  const root = physical(validateContextPath(contextPath()), 'ASDF_LOCAL_CONFIG_INVALID');
  const file = join(root, 'local.config.json');
  if (stat(file)?.isSymbolicLink() || !inside(root, physical(file, 'ASDF_LOCAL_CONFIG_INVALID'))) {
    fail('ASDF_LOCAL_CONFIG_INVALID', 'local.config.json must be a plain file inside the context');
  }
  return file;
}

export function validateGitIdentity(input: unknown): GitIdentity {
  if (!isObject(input)) fail('ASDF_LOCAL_CONFIG_INVALID', 'invalid Git repository identity');
  const string = (key: string) => typeof input[key] === 'string' && input[key].trim() && !/[\u0000-\u001f]/.test(input[key]);
  if (input.provider === 'originless' && string('commonDir') && isAbsolute(input.commonDir)
    && (input.anchorCommit === null || typeof input.anchorCommit === 'string' && /^[0-9a-f]{40,64}$/.test(input.anchorCommit))) {
    return input as GitIdentity;
  }
  if (string('origin') && (input.provider === 'git'
    || input.provider === 'github' && string('owner') && string('name')
    || input.provider === 'ado' && string('org') && string('project') && string('name'))) {
    const expected = gitIdentityForOrigin(input.origin);
    if (expected.provider === input.provider && Object.entries(expected).every(([key, value]) => value === input[key])) return input as GitIdentity;
  }
  fail('ASDF_LOCAL_CONFIG_INVALID', 'invalid Git repository identity');
}

export function validateLocalConfig(input: unknown): LocalConfig {
  if (!isObject(input) || readRecordVersion(input, 'ASDF_LOCAL_CONFIG_INVALID', 'local config') !== 2) {
    fail('ASDF_LOCAL_CONFIG_INVALID', 'local config requires schemaVersion 2');
  }
  validateBranchUserName(input.userName, 'ASDF_LOCAL_CONFIG_INVALID');
  if (!Array.isArray(input.workspaces)) fail('ASDF_LOCAL_CONFIG_INVALID', 'local config needs explicit workspaces');
  const seen = new Set<string>();
  for (const entry of input.workspaces) {
    if (!isObject(entry) || !['path', 'physicalPath', 'name'].every(key => typeof entry[key] === 'string' && entry[key].trim())
      || !isAbsolute(entry.path) || !isAbsolute(entry.physicalPath)) fail('ASDF_LOCAL_CONFIG_INVALID', 'invalid local workspace');
    validateGitIdentity(entry.identity);
    const key = process.platform === 'win32' ? entry.physicalPath.toLowerCase() : entry.physicalPath;
    if (seen.has(key)) fail('ASDF_LOCAL_CONFIG_INVALID', 'duplicate local workspace');
    seen.add(key);
  }
  if (input.worktreeRoot !== undefined) normalizeWorktreeRoot(input.worktreeRoot);
  return input as unknown as LocalConfig;
}

export function getLocalConfig(): LocalConfig | null {
  const file = configPath();
  if (!stat(file)) return null;
  let input: unknown;
  try { input = JSON.parse(readFileSync(file, 'utf8')); }
  catch { fail('ASDF_LOCAL_CONFIG_INVALID', `cannot read ${file}`); }
  return validateLocalConfig(input);
}

export function prepareLocalConfig(input: unknown, ado: string | null): LocalConfig {
  if (!isObject(input) || readRecordVersion(input, 'ASDF_LOCAL_CONFIG_INVALID', 'local config') !== 2) {
    fail('ASDF_LOCAL_CONFIG_INVALID', 'local config requires schemaVersion 2');
  }
  validateBranchUserName(input.userName, 'ASDF_LOCAL_CONFIG_INVALID');
  if (ado !== null && ado !== input.userName) fail('ASDF_BRANCH_POLICY', 'ADO and local userName must agree');
  if (!Array.isArray(input.workspaces)) fail('ASDF_LOCAL_CONFIG_INVALID', 'local config needs explicit workspaces');
  const seen = new Set<string>();
  const workspaces = input.workspaces.map((entry: unknown) => {
    const path = typeof entry === 'string' ? entry : isObject(entry) ? entry.path : undefined;
    let workspace: GitWorkspace;
    try { workspace = resolveGitWorkspace(path); }
    catch (error) { fail('ASDF_LOCAL_CONFIG_INVALID', (error as Error).message); }
    const key = process.platform === 'win32' ? workspace.physicalPath.toLowerCase() : workspace.physicalPath;
    if (seen.has(key)) fail('ASDF_LOCAL_CONFIG_INVALID', 'two local workspaces resolve to the same Git checkout');
    seen.add(key);
    return workspace;
  });
  const config: LocalConfig = { schemaVersion: 2, userName: input.userName, workspaces };
  if (input.worktreeRoot !== undefined) config.worktreeRoot = validateContextPath(normalizeWorktreeRoot(input.worktreeRoot));
  return config;
}

export function setLocalConfig(input: unknown): LocalConfig {
  return withSettingsGuard(() => {
    const file = configPath();
    if (stat(file)) getLocalConfig();
    const config = prepareLocalConfig(input, adoBranchUserName());
    atomicJson(file, config);
    return config;
  });
}
