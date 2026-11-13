// Settings (where asdf-context lives) and asdf.config.json (orgs, projects, workspaces, user name).
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsdfError, fail, isObject, prop, readJson, same, toList, writeJson, type Json } from './util.ts';
import { normalizeWorktreeRoot, resolveWorkspace, type Workspace } from './workspaces.ts';
import { DEFAULT_TYPES, normalizeConfig, type AsdfConfig } from './watchScopes.ts';
import { withDirectoryGuard, physical } from './localState.ts';
import { getLocalConfig } from './localConfig.ts';

const TYPE_LISTS = ['parent', 'task', 'feature'];

export function settingsPath(): string {
  return process.env.ASDF_SETTINGS || join(homedir(), '.copilot', 'asdf', 'settings.json');
}

export function withSettingsGuard<T>(action: () => T, file = settingsPath()): T {
  return withDirectoryGuard(`${physical(file, 'ASDF_SETTINGS_INVALID')}.setup-guard`, action);
}

export function getSettings(): Json {
  const path = settingsPath();
  if (!existsSync(path)) return null;
  let settings: Json;
  try {
    settings = readJson(path);
  } catch {
    fail('ASDF_SETTINGS_INVALID', `${path} is not valid JSON`);
  }
  return prop(settings, 'contextPath') ? settings : null;
}

// A full path with a root: a drive or share on Windows (not "\x" or "C:x"), "/..." elsewhere.
function isFullyQualified(path: string): boolean {
  if (process.platform === 'win32') return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path);
  return isAbsolute(path);
}

// One command validates the same context folder many times; its ancestors do
// not change while it runs, so an existing folder's answer is remembered.
const validatedContexts = new Map<string, string>();
export function validateContextPath(contextPath: string): string {
  const known = validatedContexts.get(contextPath);
  if (known !== undefined) return known;
  if (!isFullyQualified(contextPath)) fail('ASDF_CONTEXT_NOT_ABSOLUTE', contextPath);
  const full = resolve(contextPath);
  for (let dir = full; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) fail('ASDF_CONTEXT_INSIDE_REPO', `${full} is inside the git work tree ${dir}`);
    if (dirname(dir) === dir) break;
  }
  let existing = full;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  for (let dir = physical(existing, 'ASDF_CONTEXT_UNAVAILABLE'); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) fail('ASDF_CONTEXT_INSIDE_REPO', `${full} resolves inside the git work tree ${dir}`);
    if (dirname(dir) === dir) break;
  }
  if (existing === full) validatedContexts.set(contextPath, full);
  return full;
}

export function setSettings(contextPath: string): Json {
  return withSettingsGuard(() => saveSettings(contextPath));
}
function saveSettings(contextPath: string): Json {
  const full = validateContextPath(contextPath);
  mkdirSync(full, { recursive: true });
  const previous = getSettings();
  const settings = { ...previous, schemaVersion: previous?.schemaVersion ?? 2, contextPath: full };
  writeJson(settingsPath(), settings);
  return settings;
}

export function contextPath(): string {
  const settings = getSettings();
  if (!settings) fail('ASDF_NOT_INITIALIZED', `run node "${resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'asdf.js')}" --init manually`);
  return settings.contextPath;
}

export function memoryPath(org: string, project: string, repo: string): string {
  const segment = (value: string) => {
    if (!value.trim()) fail('ASDF_BAD_ARGUMENT', 'memory identity needs an org, project and repo');
    return encodeURIComponent(value.toLowerCase()).replace(/\./g, '%2E');
  };
  return join(contextPath(), 'memory', `org-${segment(org)}`, `project-${segment(project)}`, `repo-${segment(repo)}.md`);
}

export function getConfig(): Json {
  const path = join(contextPath(), 'asdf.config.json');
  if (!existsSync(path)) return null;
  return normalizeConfig(readJson(path));
}

export function validateBranchUserName(value: unknown, code = 'ASDF_BRANCH_POLICY'): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || /\.\.|\.lock$|\.$/i.test(value)) {
    fail(code, 'userName must be a safe branch name: letters, digits, dots, dashes and underscores');
  }
}

// Policy does not require an ADO backlog, MCP access or a workspace lookup.
function adoPolicyConfig(): Json {
  if (!getSettings()) return null;
  const file = join(validateContextPath(contextPath()), 'asdf.config.json');
  if (!existsSync(file)) return null;
  let config: Json;
  try { config = readJson(file); }
  catch { fail('ASDF_BRANCH_POLICY', 'cannot read configured ADO branch policy'); }
  if (config?.schemaVersion !== 2) fail('ASDF_BRANCH_POLICY', 'ADO branch policy requires config version 2');
  return config;
}

export function adoBranchUserName(): string | null {
  const config = adoPolicyConfig();
  if (config === null) return null;
  validateBranchUserName(config.userName);
  return config.userName;
}

// Only the recorded repository subset is needed for local selection/nonoverlap.
// This does not validate or authorize any ADO tracking operation.
export function adoWorkspaceRecords(): Workspace[] {
  const config = adoPolicyConfig();
  if (config === null || config.workspaces === undefined) return [];
  if (!Array.isArray(config.workspaces)) fail('ASDF_CONFIG_INVALID', 'configured workspaces must be an array');
  return config.workspaces.map((entry: Json) => {
    if (!isObject(entry) || !['path', 'org', 'project', 'repo', 'name'].every(k => typeof entry[k] === 'string' && entry[k].trim())
      || !isAbsolute(entry.path)) fail('ASDF_CONFIG_INVALID', 'invalid configured workspace record');
    return entry as unknown as Workspace;
  });
}

// Null means no configuration, not a broken configured policy.
export function branchPrefix(): string | null {
  if (!getSettings()) return null;
  const ado = adoBranchUserName();
  const local = getLocalConfig()?.userName ?? null;
  if (ado !== null && local !== null && ado !== local) fail('ASDF_BRANCH_POLICY', 'ADO and local userName must agree');
  const name = ado ?? local;
  return name ? `user/${name}` : null;
}

function isPositiveNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

// Every problem with a config, in a fixed order; empty when it is valid.
export function checkConfig(config: Json): string[] {
  const errors: string[] = [];
  if (prop(config, 'schemaVersion') !== 2) errors.push('schemaVersion must be 2');
  try { validateBranchUserName(prop(config, 'userName')); }
  catch {
    errors.push('userName must be set to a name that is safe in a branch name: letters, digits, dots, dashes and underscores');
  }
  const orgs = toList(prop(config, 'orgs'));
  if (orgs.length === 0) errors.push('orgs must list at least one org');
  for (const org of orgs) {
    const name = prop(org, 'org');
    if (!name) errors.push('every org needs an org name');
    const hint = prop(org, 'mcpServer');
    if (hint !== undefined && (typeof hint !== 'string' || !hint.trim()
      || /[\u0000-\u001f\u007f]/.test(hint))) errors.push(`org '${name ?? ''}' has an invalid mcpServer hint`);
    const projects = toList(prop(org, 'projects'));
    if (projects.length === 0) errors.push(`org '${name ?? ''}' needs at least one project`);
    for (const project of projects) {
      if (!prop(project, 'project')) errors.push(`org '${name ?? ''}' has a project without a name`);
    }
  }
  const workspaces = toList(prop(config, 'workspaces'));
  if (workspaces.length === 0) errors.push('workspaces must list at least one local checkout');
  const orgNames = orgs.map((org) => prop(org, 'org'));
  const seen = new Map<string, string>();
  for (const workspace of workspaces) {
    const path = prop(workspace, 'path');
    const org = prop(workspace, 'org');
    const repo = prop(workspace, 'repo');
    if (!path || !org || !repo) {
      errors.push(`workspace '${JSON.stringify(workspace)}' needs a path and the org and repo it holds`);
      continue;
    }
    if (!orgNames.some((name) => same(name, org))) {
      errors.push(`workspace ${path} holds a repo in org '${org}', which isn't one of the configured orgs`);
    }
    const key = JSON.stringify([org, prop(workspace, 'project'), repo].map((v) => String(v).toLowerCase()));
    const other = seen.get(key);
    if (other !== undefined) errors.push(`repo ${repo} is in two workspaces: ${other} and ${path}`);
    else seen.set(key, path);
  }
  for (const name of ['lockStaleMinutes', 'maxQuestionsPerRound']) {
    const value = prop(config, name);
    if (value !== null && value !== undefined && !isPositiveNumber(value)) errors.push(`${name} must be a positive number`);
  }
  const types = prop(config, 'workItemTypes');
  if (types !== null && types !== undefined) {
    if (!Array.isArray(prop(types, 'feature'))) errors.push('workItemTypes.feature must be an array');
    for (const kind of ['parent', 'task']) {
      if (toList(prop(types, kind)).length === 0) errors.push(`workItemTypes.${kind} must list at least one type`);
    }
    const listOf = new Map<string, string>();
    for (const kind of TYPE_LISTS) {
      for (const type of toList(prop(types, kind))) {
        const key = String(type).toLowerCase();
        const first = listOf.get(key);
        if (first === undefined) listOf.set(key, kind);
        else if (first !== kind) errors.push(`work item type '${type}' is in more than one workItemTypes list`);
      }
    }
  }
  return errors;
}

// Saves the config with its defaults filled in. Workspaces arrive as paths (or entries with a path) and are
// stored with the repo each one holds.
export function prepareConfig(input: unknown): AsdfConfig {
  if (!isObject(input)) fail('ASDF_CONFIG_INVALID', 'the config must be a JSON object');
  const config = structuredClone(input);
  config.lockStaleMinutes ??= 90;
  config.maxQuestionsPerRound ??= 4;
  if (config.worktreeRoot !== undefined) config.worktreeRoot = validateContextPath(normalizeWorktreeRoot(config.worktreeRoot));
  config.workItemTypes ??= structuredClone(DEFAULT_TYPES);
  config.workspaces = toList(config.workspaces)
    .filter((entry) => entry)
    .map((entry) => {
      const path = String(isObject(entry) ? (entry.path ?? '') : entry);
      try {
        return resolveWorkspace(path);
      } catch (error) {
        const message = error instanceof AsdfError ? error.message : String((error as Error)?.message ?? error);
        fail('ASDF_CONFIG_INVALID', message);
      }
    });
  const errors = checkConfig(config);
  if (errors.length > 0) fail('ASDF_CONFIG_INVALID', errors[0]);
  return normalizeConfig(config);
}

export function setConfig(input: Json): Json {
  return withSettingsGuard(() => {
    const config = prepareConfig(input);
    const local = getLocalConfig();
    if (local && local.userName !== config.userName) fail('ASDF_BRANCH_POLICY', 'ADO and local userName must agree');
    writeJson(join(contextPath(), 'asdf.config.json'), config);
    return getConfig();
  });
}
