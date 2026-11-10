// Upstream checks use real fixture commands; PR effects use public native capture.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { newContext, git, proofFixture, REPO, independentNodeTests } from './helpers.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';
import { runEngine, loadWorkflow } from '../scripts/lib/engine.ts';
import { runController, selectControllerConversation } from '../scripts/lib/controller.ts';
import stageHost from './fixtures/controller-host.ts';
import { localPRFixture } from './task7-helpers.ts';
import { prepareLocalPRWait } from '../scripts/lib/localPRWatch.ts';

let sequence = 0;
const schema = (properties: object, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string' }, int = { type: 'integer' };
const connection = { id: 'native-pr-controlled-transport', org: 'contoso' };
const repo = { org: 'contoso', project: 'Storage', name: 'Storage' };
const scope = { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } };
const tools = [
  { id: 'pr-target', operation: 'pr-target', connectionId: connection.id, toolName: 'current-server.repo_branch',
    parameters: { project: 'project', repository: 'repositoryId', sourceRef: 'branchName' }, fixed: { action: 'get' },
    inputSchema: schema({ action: str, project: str, repositoryId: str, branchName: str }, ['action', 'repositoryId', 'branchName']),
    reads: [{ toolName: 'current-server.repo_branch', inputSchema: schema({ action: str, project: str, repositoryId: str, branchName: str },
      ['action', 'repositoryId', 'branchName']), arguments: { action: 'get', project: 'Storage', repositoryId: 'Storage', branchName: 'refs/heads/main' } }] },
  { id: 'create-pr', operation: 'create-pr', connectionId: connection.id, toolName: 'current-server.repo_pull_request_write',
    parameters: { project: 'project', repository: 'repositoryId', sourceRef: 'sourceRefName', targetRef: 'targetRefName', title: 'title' },
    fixed: { action: 'create' }, inputSchema: schema({ action: str, project: str, repositoryId: str, sourceRefName: str,
      targetRefName: str, title: str }, ['action', 'repositoryId', 'sourceRefName', 'targetRefName', 'title']) },
  { id: 'read-pr', operation: 'read-effect', connectionId: connection.id, toolName: 'current-server.repo_pull_request',
    parameters: { project: 'project', repository: 'repositoryId', id: 'pullRequestId' }, fixed: { action: 'get' },
    inputSchema: schema({ action: str, project: str, repositoryId: str, pullRequestId: int }, ['action', 'repositoryId', 'project', 'pullRequestId']) },
  { id: 'pr-observation', operation: 'observation', connectionId: connection.id, toolName: 'current-server.repo_pull_request',
    parameters: { project: 'project', repository: 'repositoryId', id: 'pullRequestId' }, fixed: { action: 'get' },
    inputSchema: schema({ action: str, project: str, repositoryId: str, pullRequestId: int }, ['action', 'repositoryId', 'project', 'pullRequestId']) },
  { id: 'merge-pr', operation: 'merge-pr', connectionId: connection.id, toolName: 'current-server.repo_pull_request_write',
    parameters: { project: 'project', repository: 'repositoryId', id: 'pullRequestId' },
    fixed: { action: 'update', autoComplete: true, deleteSourceBranch: false, transitionWorkItems: false },
    inputSchema: schema({ action: str, project: str, repositoryId: str, pullRequestId: int, autoComplete: { type: 'boolean' },
      deleteSourceBranch: { type: 'boolean' }, transitionWorkItems: { type: 'boolean' } }, ['action', 'repositoryId', 'project', 'pullRequestId']) },
];
function cli(root: string, op: string, input: unknown) {
  const file = proofFixture(root, `pr-command-${++sequence}.json`, input);
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'controller', op, '-File', file.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  return { code: r.status, value: JSON.parse(r.stdout || '{}'), stderr: r.stderr };
}
async function fixture() {
  const ctx = newContext();
  git('-C', ctx.workspace, 'config', 'user.name', 'Fixture');
  git('-C', ctx.workspace, 'config', 'user.email', 'fixture@example.test');
  git('-C', ctx.workspace, 'config', 'commit.gpgsign', 'false');
  proofFixture(ctx.workspace, 'app.js', 'export const answer = 42;\n');
  proofFixture(ctx.workspace, 'acceptance.test.js', "import {test} from 'node:test';import assert from 'node:assert/strict';import {answer} from './app.js';test('answer',()=>assert.equal(answer,42));\n");
  proofFixture(ctx.workspace, 'package.json', { type: 'module', scripts: { test: 'node --test acceptance.test.js', typecheck: 'node --check app.js' } });
  git('-C', ctx.workspace, 'add', '.'); git('-C', ctx.workspace, 'commit', '-qm', 'Actual PR fixture source');
  const base = git('-C', ctx.workspace, 'rev-parse', 'HEAD');
  git('-C', ctx.workspace, 'branch', 'main');
  git('-C', ctx.workspace, 'branch', '-m', 'user/jdoe/native-pr');
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [ctx.workspace] });
  const work = createLocalWork({ title: 'Exactly scoped native PR', profile: 'express', workspacePath: ctx.workspace, delivery: 'pr' });
  recordWorkCheckout(work, ctx.workspace, 'Existing fixture checkout');
  independentNodeTests(() => runBaseline(resolveWork(work.key), '', 'npm test', 'npm run typecheck'));
  const facts = Object.fromEntries(Object.entries({ breakdownRequired: false, contractAffected: false, nfrAffected: false,
    outcomeClear: true, acceptanceClear: true, smallIndependent: true, crossRepository: false, contractDesignRequired: false,
    migrationRequired: false, newDependency: false, nfrDecisionRequired: false, securityDesignRequired: false,
    repositoryUnderstood: true, verificationUnderstood: true, sourceOfTruthUnderstood: true,
    governingDesignRequired: false, implementationRequested: true }).map(([fact, value]) => [fact, { value, evidence: [
      proofFixture(work.artifactRoot, `fact-${fact}.json`, { schemaVersion: 2, kind: 'fact', workKey: work.key, fact, value,
        source: { kind: 'host-message', role: 'user', sessionId: 'controlled-pr-stage-context', messageId: fact,
          text: 'Implement the exact bounded fixture.', observedAt: new Date().toISOString() } }).path,
    ] }]));
  const opened = runEngine(['open', '-File', proofFixture(work.artifactRoot, 'open.json', { eventId: `pr-open-${++sequence}`,
    work: work.key, selection: { profile: 'express', options: { delivery: 'pr', facts } } }).path]);
  assert.equal(opened.exitCode, 0, opened.output);
  const subject = { kind: 'work' as const, key: work.key };
  // Only setup to the affected delivery boundary, not a full profile journey.
  for (let n = 0; n < 10; n++) {
    const d = JSON.parse(runEngine(['next', '-Work', work.key]).output);
    if (d.operation === 'create-pr') break;
    const r = await runController(subject, stageHost, base);
    assert.equal(r.status, 'reported', JSON.stringify(r));
  }
  assert.equal(JSON.parse(runEngine(['next', '-Work', work.key]).output).operation, 'create-pr');
  selectControllerConversation({ subject, observation: { sessionId: 'native-pr-session', timestamp: Date.now(),
    cwd: ctx.workspace, prompt: 'Continue the exact PR delivery after actual checks and review.' } });
  const registered = cli(work.artifactRoot, 'tools', { subject, tools });
  assert.equal(registered.code, 0, JSON.stringify(registered));
  return { ctx, work, subject, base, head: git('-C', ctx.workspace, 'rev-parse', 'HEAD'), root: work.artifactRoot };
}
function captured(f: Awaited<ReturnType<typeof fixture>>, p: any, original: unknown, normalized: unknown) {
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: p.callId }).code, 0);
  const payload = { sessionId: 'native-pr-session', timestamp: Date.now(), cwd: f.ctx.workspace, toolName: p.toolName,
    toolArgs: p.arguments, toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(original) } };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(payload), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const call = cli(f.root, 'tool-state', { subject: f.subject, callId: p.callId }).value;
  assert.deepEqual(JSON.parse(readFileSync(call.capture.path, 'utf8')).payload, payload);
  const submitted = cli(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: call.capture,
    value: { connection, scope, result: normalized } });
  assert.equal(submitted.code, 0, JSON.stringify(submitted));
}
const raw = (result: any) => ({ ...result, url: 'https://dev.azure.com/contoso/Storage/_apis/git/repositories/repo-guid', project: 'Storage' });
function capturedText(f: any, p: any, text: string) {
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: p.callId }).code, 0);
  const payload = { sessionId: 'native-pr-session', timestamp: Date.now(), cwd: f.ctx.workspace, toolName: p.toolName,
    toolArgs: p.arguments, toolResult: { resultType: 'success', textResultForLlm: text } };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(payload), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
}
it('a large target-branch read saved by the host still binds the actual PR target from the complete result', () => {
  const local = localPRFixture();
  independentNodeTests(() => runBaseline(local.work, '', 'node --version'));
  prepareLocalPRWait(local.work, local.threadId, local.key);
  const subject = { kind: 'work' as const, key: local.key };
  selectControllerConversation({ subject, observation: { sessionId: 'native-pr-session', timestamp: Date.now(),
    cwd: local.ctx.workspace, prompt: 'Bind the actual PR target branch.' } });
  const f = { ...local, subject, head: git('-C', local.ctx.workspace, 'rev-parse', 'HEAD') } as any;
  assert.equal(cli(f.root, 'tools', { subject, tools: tools.filter(t => t.operation === 'pr-target') }).code, 0);
  const input = { subject, targetRefName: 'refs/heads/main' };
  let r = cli(f.root, 'pr-target', input);
  assert.equal(r.value.call.operation, 'process-source');
  const saved = join(tmpdir(), `${Date.now()}-copilot-tool-output-${randomBytes(16).toString('hex')}.txt`);
  writeFileSync(saved, JSON.stringify(raw({ name: 'refs/heads/main', commit: { commitId: f.head } }), null, 2));
  capturedText(f, r.value.call, `Output too large to read at once (51.2 KB). Saved to: ${saved}\n`
    + 'Consider using tools like rg (for searching) to examine portions of the output.\n\nPreview (first 500 chars):\n{"name":"refs/he');
  r = cli(f.root, 'pr-target', input);
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.call.operation, 'pr-target', 'the supporting read needs no projection');
  const target = { repository: repo, repositoryId: 'repo-guid', sourceRefName: 'refs/heads/user/jdoe/local',
    sourceHead: f.head, targetRefName: 'refs/heads/main', targetHead: f.head };
  captured(f, r.value.call, raw({ name: target.sourceRefName, commit: { commitId: f.head } }), target);
  const bound = cli(f.root, 'pr-target', input);
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.binding.targetRefName, 'refs/heads/main');
});
it('repair B native PR binds actual source and target before creation, reconciles exact ID and never treats autocomplete as merged', async () => {
  const f = await fixture();
  const missing = cli(f.root, 'run', { subject: f.subject });
  assert.equal(missing.code, 1);
  assert.deepEqual(loadWorkflow(f.work).snapshot.effects, {}, 'missing target binding must preflight before effect start');
  const target = { repository: repo, repositoryId: 'repo-guid', sourceRefName: 'refs/heads/user/jdoe/native-pr',
    sourceHead: f.head, targetRefName: 'refs/heads/main', targetHead: f.base };
  const input = { subject: f.subject, targetRefName: 'refs/heads/main' };
  let p = cli(f.root, 'pr-target', input);
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.deepEqual(p.value.call.arguments, { action: 'get', project: 'Storage', repositoryId: 'Storage', branchName: 'refs/heads/main' });
  captured(f, p.value.call, raw({ name: 'refs/heads/main', commit: { commitId: f.base } }), { complete: true });
  p = cli(f.root, 'pr-target', input);
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.equal(p.value.call.arguments.branchName, 'refs/heads/user/jdoe/native-pr');
  captured(f, p.value.call, raw({ ...target, name: target.sourceRefName, commit: { commitId: f.head } }), target);
  const bound = cli(f.root, 'pr-target', input);
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.binding.targetRefName, 'refs/heads/main');
  p = cli(f.root, 'run', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  for (let n = 0; p.value.call.operation === 'pr-target' || p.value.call.operation === 'process-source'; n++) {
    assert.ok(n < 3);
    assert.deepEqual(loadWorkflow(f.work).snapshot.effects, {}, 'fresh target preflight does not start a mutation');
    const result = p.value.call.arguments.branchName === 'refs/heads/main' ? { name: 'refs/heads/main', commit: { commitId: f.base } }
      : { ...target, name: target.sourceRefName, commit: { commitId: f.head } };
    captured(f, p.value.call, raw(result), p.value.call.operation === 'process-source' ? { complete: true } : target);
    p = cli(f.root, 'run', { subject: f.subject });
    assert.equal(p.code, 0, JSON.stringify(p));
  }
  assert.deepEqual(p.value.call.arguments, { action: 'create', project: 'Storage', repositoryId: 'repo-guid',
    sourceRefName: 'refs/heads/user/jdoe/native-pr', targetRefName: 'refs/heads/main', title: 'Exactly scoped native PR' });
  assert.equal('workItems' in p.value.call.arguments, false);
  const pr = { provider: 'ado', repository: repo, id: 404, sourceHead: f.head, sourceRefName: target.sourceRefName,
    targetRefName: target.targetRefName, targetHead: target.targetHead, status: 'active', mergeCommit: null };
  captured(f, p.value.call, raw({ ...pr, pullRequestId: 404 }), pr);
  assert.equal(Object.values(loadWorkflow(f.work).snapshot.effects).find(e => e.operation === 'create-pr')!.returnedId, 404);
  const created = cli(f.root, 'run', { subject: f.subject });
  assert.equal(created.code, 0, JSON.stringify(created));
  assert.equal(resolveWork(f.work.key).delivery.mode, 'pr');
  assert.equal(cli(f.root, 'run', { subject: f.subject }).value.status, 'question');
  const observation = { revision: 12, complete: true, signals: { pr: {
    id: 404, repository: repo, head: f.head, status: 'active', mergeCommit: null,
    reviewers: [{ id: 'real-controlled-reviewer', vote: 10, isRequired: true }], policies: [],
    build: 'none', threads: [], mergeConflicts: false,
  } } };
  p = cli(f.root, 'refresh', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.deepEqual(p.value.call.arguments, { action: 'get', project: 'Storage', repositoryId: 'Storage', pullRequestId: 404 });
  captured(f, p.value.call, raw(observation), observation);
  assert.equal(cli(f.root, 'refresh', { subject: f.subject }).code, 0);
  p = cli(f.root, 'run', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  for (let n = 0; p.value.call.operation === 'pr-target' || p.value.call.operation === 'process-source'; n++) {
    assert.ok(n < 3);
    const result = p.value.call.arguments.branchName === 'refs/heads/main' ? { name: 'refs/heads/main', commit: { commitId: f.base } }
      : { ...target, name: target.sourceRefName, commit: { commitId: f.head } };
    captured(f, p.value.call, raw(result), p.value.call.operation === 'process-source' ? { complete: true } : target);
    p = cli(f.root, 'run', { subject: f.subject });
    assert.equal(p.code, 0, JSON.stringify(p));
  }
  assert.equal(p.value.call.operation, 'merge-pr');
  assert.deepEqual(p.value.call.arguments, { action: 'update', autoComplete: true, deleteSourceBranch: false,
    transitionWorkItems: false, project: 'Storage', repositoryId: 'repo-guid', pullRequestId: 404 });
  captured(f, p.value.call, raw({ ...pr, pullRequestId: 404 }), { outcome: 'uncertain', returnedId: 404, result: pr });
  const uncertain = cli(f.root, 'run', { subject: f.subject });
  assert.equal(uncertain.code, 0, JSON.stringify(uncertain));
  assert.equal(uncertain.value.directive.kind, 'reconcile');
  assert.notEqual(resolveWork(f.work.key).lifecycle.stage, 'merged');
  p = cli(f.root, 'reconcile', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.equal(p.value.call.arguments.pullRequestId, 404);
  const merged = { ...pr, status: 'completed', mergeCommit: f.head };
  captured(f, p.value.call, raw({ ...merged, pullRequestId: 404 }), merged);
  const complete = cli(f.root, 'reconcile', { subject: f.subject });
  assert.equal(complete.code, 0, JSON.stringify(complete));
  assert.equal(resolveWork(f.work.key).lifecycle.stage, 'merged');
  const createEffect = Object.values(loadWorkflow(f.work).snapshot.effects).find(e => e.operation === 'create-pr')!;
  assert.equal((createEffect.target.binding as any).sourceRefName, target.sourceRefName);
  assert.equal((createEffect.target.binding as any).targetRefName, target.targetRefName);
});
it('repair B native PR explicit refresh prepares a new actual target read instead of replaying an old binding', () => {
  const local = localPRFixture();
  independentNodeTests(() => runBaseline(local.work, '', 'node --version'));
  prepareLocalPRWait(local.work, local.threadId, local.key);
  const subject = { kind: 'work' as const, key: local.key };
  selectControllerConversation({ subject, observation: { sessionId: 'native-pr-session', timestamp: Date.now(),
    cwd: local.ctx.workspace, prompt: 'Refresh only this selected actual PR target.' } });
  const f = { ...local, subject, head: git('-C', local.ctx.workspace, 'rev-parse', 'HEAD') } as any;
  assert.equal(cli(f.root, 'tools', { subject, tools: tools.filter(t => t.operation === 'pr-target') }).code, 0);
  const target = { repository: repo, repositoryId: 'repo-guid', sourceRefName: 'refs/heads/user/jdoe/local',
    sourceHead: f.head, targetRefName: 'refs/heads/main', targetHead: f.head };
  const input = { subject, targetRefName: target.targetRefName };
  let r = cli(f.root, 'pr-target', input);
  captured(f, r.value.call, raw({ name: 'refs/heads/main', commit: { commitId: f.head } }), { complete: true });
  r = cli(f.root, 'pr-target', input);
  captured(f, r.value.call, raw(target), target);
  assert.equal(cli(f.root, 'pr-target', input).code, 0);
  const refresh = cli(f.root, 'pr-target', { ...input, refresh: true });
  assert.equal(refresh.code, 0, JSON.stringify(refresh));
  assert.equal(refresh.value.status, 'tool-needed');
  assert.notEqual(refresh.value.call.callId, r.value.call.callId);
  assert.equal(refresh.value.call.operation, 'process-source');
});
