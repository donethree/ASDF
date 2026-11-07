// Shared test setup. node --test runs each test file in its own process, so setting ASDF_SETTINGS here
// never leaks between files, and every test gets its own folders under one temp root.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setConfig, setSettings } from '../scripts/lib/settings.ts';
import { getItem, itemPath } from '../scripts/lib/items.ts';
import { getConfig } from '../scripts/lib/settings.ts';
import { lockItem } from '../scripts/lib/lock.ts';
import { isObject, now, stamp } from '../scripts/lib/util.ts';
import { designTarget } from '../scripts/lib/approval.ts';
import { createHash } from 'node:crypto';
import { invokeSignals } from '../scripts/lib/signals.ts';
import { applyEngineEvent } from '../scripts/lib/engine.ts';
import { adapterEvent } from '../scripts/lib/engineAdapters.ts';

// Only independent fixture commands lose Node's private parent-runner tag.
// Restore it before returning so the enclosing runner retains its own protocol.
export function independentNodeTests<T>(action: () => T): T {
  const previous = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try { return action(); }
  finally {
    if (previous === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = previous;
  }
}

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = join(REPO, 'scripts', 'asdf.ts');
export const STORAGE_URL = 'https://contoso@dev.azure.com/contoso/Storage/_git/Storage';

// Historical authority is fixture input, never a production metadata operation.
export function fixtureItem(id: number, patch: Record<string, any>): any {
  const file = join(itemPath(id)!, 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  const merge = (target: any, input: any) => {
    for (const [key, value] of Object.entries(input)) {
      if (['__proto__', 'prototype', 'constructor', 'schemaVersion'].includes(key)) continue;
      if (isObject(value) && isObject(target[key])) merge(target[key], value);
      else target[key] = value;
    }
  };
  merge(state, patch);
  writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
  return getItem(id);
}
export function fixtureStage(id: number, stage: string, reason?: string, workItemId?: number | null, at?: string | Date): any {
  const state = getItem(id), time = stamp(now(at));
  const paused = ['blocked', 'paused'].includes(stage);
  const resumeStage = paused ? state.resumeStage ?? state.stage : null;
  const blocker = stage === 'blocked' ? { workItemId: workItemId ?? id, commentAt: time, reason }
    : stage === 'paused' ? state.blocker : { workItemId: null, commentAt: null, reason: null };
  return fixtureItem(id, { stage, resumeStage, blocker, ...(reason === undefined ? {} : { lastReason: reason }),
    stats: { stageEnteredAt: { [stage]: time },
      questionRounds: Number(state.stats.questionRounds ?? 0) + Number(stage === 'awaiting-answers'),
      prRounds: Number(state.stats.prRounds ?? 0) + Number(stage === 'pr-feedback') } });
}
export function fixtureRepo(id: number, name: string, org?: string, project?: string): any {
  const workspace = getConfig().workspaces.find((w: any) => (w.repo === name || w.name === name)
    && (org === undefined || w.org === org) && (project === undefined || w.project === project));
  if (!workspace) throw new Error('No fixture workspace');
  return fixtureItem(id, { repo: { name: workspace.repo, org: workspace.org, project: workspace.project, clonePath: workspace.path } });
}
export function proofFixture(root: string, name: string, value: unknown) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  writeFileSync(path, bytes);
  return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
}
export function feedbackResolutionFixture(id: number, feedbackId: string, summary: string) {
  const root = itemPath(id)!, workKey = `ado:${getItem(id).org}:${id}`, subject = { kind: 'work', key: workKey };
  const originalPath = join(root, 'live-interactions', `${feedbackId}.json`);
  const original = JSON.parse(readFileSync(originalPath, 'utf8'));
  const receipt = { path: originalPath, sha256: createHash('sha256').update(readFileSync(originalPath)).digest('hex') };
  const outputs = [proofFixture(root, `revised-${feedbackId}.md`, `# Revised draft\n${summary}\n`)];
  const observedAt = new Date().toISOString(), target = original.target, runId = `revision-${feedbackId}`;
  const capture = proofFixture(root, `capture-${feedbackId}.json`, {
    schemaVersion: 2, kind: 'feedback-resolution-capture', subject, feedbackId, target, runId, observedAt,
    status: 'completed', outputs, finalMessage: { id: 'actual-result', text: JSON.stringify({ summary, feedbackId, outputs }) },
  });
  return proofFixture(root, join('live-interactions', `${feedbackId}.resolution.json`), {
    schemaVersion: 2, kind: 'feedback-resolution', subject, feedbackId, target, receipt, summary, outputs,
    source: { kind: 'host-run', runId, observedAt, status: 'completed', capture },
  });
}
export function designPublicationFixture(id: number, target: unknown, version: number, requestedAt: string) {
  const root = itemPath(id)!, state = getItem(id), subject = { kind: 'work', key: `ado:${state.org}:${id}` };
  const artifacts = [proofFixture(root, `hld.v${version}.md`, '# Published design\nActual revised design in the fixture.\n')];
  const manifest = proofFixture(root, `hld.v${version}.manifest.json`, { schemaVersion: 2, kind: 'design-manifest', subject, version, artifacts });
  return proofFixture(root, `hld.v${version}.publication.json`, {
    schemaVersion: 2, kind: 'design-publication', subject, target, version, requestedAt, manifest, artifacts,
    source: { kind: 'provider-result', id: `publication-${version}`, observedAt: requestedAt, complete: true,
      designId: state.ado.hldId, org: state.org, project: state.project, commentId: 202, attachmentId: 'attachment-result' },
  });
}
export function designDriverFixture(id: number, mode: 'owned' | 'shared') {
  const state = getItem(id);
  return proofFixture(itemPath(id)!, `design-driver.${mode}.json`, {
    schemaVersion: 2, kind: 'design-driver-input', workKey: `ado:${state.org}:${id}`, target: designTarget(state), mode,
    source: { kind: 'host-message', role: 'user', sessionId: 'fixture-session', messageId: `driver-${mode}`,
      text: mode === 'shared' ? 'Hand the design back to its owner' : 'Continue the design here', observedAt: new Date().toISOString() },
  });
}
let providerSequence = 0;
export function providerSnapshotFixture(id: number, signals: any, observedAt = new Date().toISOString()) {
  const state = getItem(id), normalized = structuredClone(signals);
  if (normalized.workItem) normalized.workItem = { id, parentId: state.ado?.parentId ?? null, ...normalized.workItem };
  if (normalized.hld) normalized.hld = { id: state.ado.hldId, comments: [], ...normalized.hld };
  if (normalized.pbis) normalized.pbis = normalized.pbis.map((p: any) => ({ parentId: id, ...p }));
  return { schemaVersion: 2, kind: 'provider-observation', subject: { kind: 'work', key: `ado:${state.org}:${id}` },
    provider: 'ado', target: { org: state.org, id }, revision: ++providerSequence, observedAt, complete: true, signals: normalized };
}
export function governingFixture(id: number) {
  return invokeSignals(id, providerSnapshotFixture(id, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } }));
}
export function fixtureLiveWatch(id: number, threadId: string, schemaVersion: 1 | 2, at: Date) {
  const state = getItem(id);
  const watch = { schemaVersion, watchId: 'b06bb5c8-1024-45b1-b5c8-28e310981a2b', generation: 1, threadId,
    rootItemId: id, item: { id, org: state.org, project: state.project }, scheduleId: null, status: 'preparing', waitStage: state.stage,
    target: designTarget(state), prId: state.ado.prId, operationOwner: null, intervalSeconds: 300,
    expiresAt: new Date(at.getTime() + 900000).toISOString(), lastSuccessfulCheckAt: null };
  writeFileSync(join(itemPath(id)!, 'live-watch.json'), JSON.stringify(watch, null, 2) + '\n');
  return watch;
}
export function questionPublicationFixture(id: number, postedAt: string) {
  const root = itemPath(id)!, state = getItem(id), subject = { kind: 'work', key: `ado:${state.org}:${id}` };
  const version = state.hld.version, target = designTarget(state);
  const artifacts = [proofFixture(root, `questions-${++providerSequence}.md`, '# Question round\nQ1: A or B?\n')];
  const manifest = proofFixture(root, `question-manifest-${providerSequence}.json`, { schemaVersion: 2, kind: 'design-manifest', subject, version, artifacts });
  const question = { id: `actual-round-${providerSequence}`, prompt: 'Choose A or B', choices: ['A', 'B'],
    target: { hash: manifest.sha256, artifacts } };
  return proofFixture(root, `question-publication-${providerSequence}.json`, { schemaVersion: 2, kind: 'question-publication',
    subject, target, version, postedAt, manifest, artifacts, question,
    source: { kind: 'provider-result', id: `actual-question-result-${providerSequence}`, observedAt: postedAt, complete: true,
      designId: state.ado.hldId, org: state.org, project: state.project, commentId: providerSequence + 1000 } });
}
export function blockerPublicationFixture(id: number, reason: string, workItemId: number, postedAt: string) {
  const state = getItem(id);
  return proofFixture(itemPath(id)!, `blocker-${++providerSequence}.json`, { schemaVersion: 2, kind: 'blocker-publication',
    subject: { kind: 'work', key: `ado:${state.org}:${id}` }, reason, workItemId, commentId: 1000 + providerSequence, postedAt,
    source: { kind: 'provider-result', id: `actual-blocker-result-${providerSequence}`, observedAt: postedAt, complete: true } });
}

const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'asdf-tests-'));
process.on('exit', () => rmSync(TEMP_ROOT, { recursive: true, force: true, maxRetries: 3 }));

let folders = 0;

// A new empty folder for one test.
export function newFolder(name = 'case'): string {
  const path = join(TEMP_ROOT, `${name}-${++folders}`);
  mkdirSync(path, { recursive: true });
  return path;
}

export function git(...args: string[]): string {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// A git checkout at `path` whose origin remote is `url`.
export function newWorkspace(path: string, url: string): string {
  mkdirSync(path, { recursive: true });
  git('init', '-q', path);
  git('-C', path, 'remote', 'add', 'origin', url);
  return path;
}

// A git repo with two commits, for the SDD helpers: `base` is the first commit and `head` the second.
export function newRepoWithTwoCommits(): { repo: string; base: string; head: string } {
  const repo = join(newFolder('repo'), 'repo');
  mkdirSync(repo, { recursive: true });
  git('init', '-q', repo);
  git('-C', repo, 'config', 'user.email', 'test@example.com');
  git('-C', repo, 'config', 'user.name', 'Test');
  git('-C', repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'first');
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  git('-C', repo, 'commit', '-qam', 'second change');
  return { repo, base, head: git('-C', repo, 'rev-parse', 'HEAD') };
}

// A config for user jdoe in org contoso (MCP server ado-contoso, project Storage) with the given workspaces.
export function sampleConfig(workspaces: unknown[], userName: unknown = 'jdoe'): Record<string, unknown> {
  return {
    schemaVersion: 2,
    userName,
    orgs: [{ org: 'contoso', mcpServer: 'ado-contoso', projects: [{ project: 'Storage', watchScopes: [{ kind: 'project', areaPaths: [] }] }] }],
    workspaces,
  };
}

export interface TestContext {
  settings: string;
  context: string;
  src: string;
  workspace: string;
}

// An initialized ASDF install of its own: settings file, context folder, and the sample config with one
// workspace, a checkout of contoso/Storage/_git/Storage. Points ASDF_SETTINGS at it.
export function newContext(): TestContext {
  const root = newFolder('ctx');
  const settings = join(root, 'settings.json');
  const context = join(root, 'ctx');
  const src = join(root, 'src');
  const workspace = newWorkspace(join(src, 'Storage'), STORAGE_URL);
  process.env.ASDF_SETTINGS = settings;
  setSettings(context);
  setConfig(sampleConfig([workspace]));
  return { settings, context, src, workspace };
}

// A real linked worktree bound to an already-created item, without contacting its origin.
export function newItemWorktree(ctx: TestContext, id: number, name = 'Storage'): {
  repo: string; workspace: string; base: string; head: string; owner: string;
} {
  const workspace = ctx.workspace;
  git('-C', workspace, 'config', 'user.email', 'test@example.com');
  git('-C', workspace, 'config', 'user.name', 'Test');
  git('-C', workspace, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(workspace, 'a.txt'), 'one\n');
  git('-C', workspace, 'add', '.');
  git('-C', workspace, 'commit', '-qm', 'first');
  const base = git('-C', workspace, 'rev-parse', 'HEAD');
  writeFileSync(join(workspace, 'a.txt'), 'two\n');
  git('-C', workspace, 'commit', '-qam', 'second change');
  const head = git('-C', workspace, 'rev-parse', 'HEAD');
  fixtureRepo(id, name);
  const repo = join(ctx.context, 'worktrees', basename(itemPath(id)!));
  git('-C', workspace, 'worktree', 'add', '-q', '-b', getItem(id).repo.branch, repo);
  fixtureItem(id, { repo: { worktreePath: repo } });
  const owner = `test-owner-${id}`;
  lockItem(id, owner);
  return { repo, workspace, base, head, owner };
}

// Points ASDF_SETTINGS at a settings file that doesn't exist yet: ASDF is not initialized.
export function uninitialized(): string {
  const settings = join(newFolder('settings'), 'settings.json');
  process.env.ASDF_SETTINGS = settings;
  return settings;
}

// Runs the CLI in its own process, as skills do, and parses what it prints.
export function runCli(...args: string[]): { code: number | null; json: any } {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: process.env });
  return { code: result.status, json: JSON.parse(result.stdout) };
}

// A copy of the plugin in a folder whose name has a space, as an install might be.
export function copyPlugin(): string {
  const root = join(newFolder('plugin'), 'plugin root');
  for (const part of ['hooks', 'scripts', 'skills', 'workflows', 'package.json', 'asdf.js']) cpSync(join(REPO, part), join(root, part), { recursive: true });
  return root;
}

// Runs a hook from a plugin copy the way Copilot does: hook input on stdin, ASDF_PLUGIN_ROOT set.
export function runHook(pluginRoot: string, hook: string, input: string, env: Record<string, string> = {}): { code: number | null; out: string } {
  const result = spawnSync(process.execPath, [join(pluginRoot, 'hooks', hook)], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ASDF_PLUGIN_ROOT: pluginRoot, ...env },
  });
  return { code: result.status, out: result.stdout.trim() };
}
