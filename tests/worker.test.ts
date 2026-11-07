import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, it } from 'node:test';
import { getItem, newItem } from '../scripts/lib/items.ts';
import { fixtureStage as setItemStage } from './helpers.ts';
import { getQueueReport } from '../scripts/lib/queue.ts';
import { runWorker } from '../scripts/lib/worker.ts';
import { completeWorker, listRuns, readBinding, recoverSession, runPath, sessionPath } from '../scripts/lib/sessions.ts';
import { readWorkerClaim } from '../scripts/lib/workerLease.ts';
import { getConfig, setConfig } from '../scripts/lib/settings.ts';
import { getSessionStatus } from '../scripts/lib/sessionStatus.ts';
import { CLI, REPO, newContext, newFolder, runCli, providerSnapshotFixture } from './helpers.ts';
import { invokeSignals } from '../scripts/lib/signals.ts';
import { fakeExecutable } from './session-fixtures.ts';

describe('persistent item runner', () => {
  beforeEach(() => {
    newContext();
    delete process.env.ASDF_WORKER_REQUEST;
    newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Export' });
    setItemStage(42, 'new');
  });

  it('resumes a stable conversation with new ownership across runs', async () => {
    const first = await runWorker({ id: 42, passId: 'pass-a' }, fakeExecutable('worker'));
    const diagnostics = (runId: string | null) => {
      const file = runId && runPath(42, runId, 'stderr.log');
      return file && existsSync(file) ? readFileSync(file, 'utf8') : '';
    };
    assert.equal(first.status, 'completed', `${JSON.stringify(first)}\n${diagnostics(first.runId)}`);
    assert.equal(first.toStage, 'awaiting-answers');
    const firstRun = listRuns(42)[0];
    assert.equal(firstRun.schemaVersion, 2);
    assert.equal(firstRun.request.schemaVersion, 2);
    assert.equal(JSON.parse(readFileSync(runPath(42, first.runId!, 'request.json'), 'utf8')).schemaVersion, 2);
    assert.equal(JSON.parse(readFileSync(runPath(42, first.runId!, 'worker-result.json'), 'utf8')).schemaVersion, 2);
    const bindingFile = sessionPath(42, 'binding.json');
    const statusFile = sessionPath(42, 'status.json');
    for (const file of [bindingFile, statusFile]) {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), schemaVersion: 1 }));
    }
    const runFile = runPath(42, first.runId!, 'run.json');
    const requestFile = runPath(42, first.runId!, 'request.json');
    const historicalRequest = { ...firstRun.request, schemaVersion: 1 };
    writeFileSync(requestFile, JSON.stringify(historicalRequest));
    writeFileSync(runFile, JSON.stringify({ ...firstRun, schemaVersion: 1, request: historicalRequest }));
    const historicalRunBytes = readFileSync(runFile, 'utf8');
    const historicalRequestBytes = readFileSync(requestFile, 'utf8');
    const answeredAt = new Date(Date.now() + 1000).toISOString();
    invokeSignals(42, providerSnapshotFixture(42, { hld: { comments: [{ id: 201, text: 'Choose the compatible API', author: 'User', createdAt: answeredAt }] } }, answeredAt));
    const second = await runWorker({ id: 42, passId: 'pass-b' }, fakeExecutable('worker'));
    assert.equal(second.status, 'completed', `${JSON.stringify(second)}\n${diagnostics(second.runId)}`);
    assert.equal(second.sessionId, first.sessionId);
    assert.notEqual(second.runId, first.runId);
    assert.equal(second.toStage, 'awaiting-approval');
    assert.equal(readBinding(42)?.schemaVersion, 1);
    assert.equal(JSON.parse(readFileSync(statusFile, 'utf8')).schemaVersion, 1);
    assert.equal(readFileSync(runFile, 'utf8'), historicalRunBytes);
    assert.equal(readFileSync(requestFile, 'utf8'), historicalRequestBytes);
    const secondRun = listRuns(42).find(run => run.request.runId === second.runId)!;
    assert.equal(secondRun.schemaVersion, 2);
    assert.equal(secondRun.request.schemaVersion, 2);
    assert.equal(readWorkerClaim(42), null);
    const transcript = JSON.parse(readFileSync(sessionPath(42, 'transcript.md'), 'utf8'));
    assert.ok(transcript.args.includes('--resume'));
    assert.equal(transcript.args.includes('--session-id'), false);
  });
  it('leaves MCP discovery to the item session when no server hint was configured', async () => {
    const config = getConfig();
    delete config.orgs[0].mcpServer;
    setConfig(config);
    const result = await runWorker({ id: 42, passId: 'runtime-discovery' }, fakeExecutable('worker'));
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(listRuns(42)[0].request.mcpServer, undefined);
    assert.equal(result.toStage, 'awaiting-answers');
  });

  it('defers competing workers without a second CLI launch', async () => {
    const first = runWorker({ id: 42, passId: 'pass-a' }, fakeExecutable('worker-hold'));
    const second = await runWorker({ id: 42, passId: 'pass-b' }, fakeExecutable('worker'));
    assert.equal(second.status, 'deferred');
    assert.equal((await first).status, 'completed');
    assert.equal(listRuns(42).length, 1);
  });

  it('does not confuse a zero exit without acknowledgement with finished work', async () => {
    const result = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker-incomplete'));
    assert.equal(result.status, 'incomplete');
    assert.equal(getItem(42).stage, 'awaiting-answers');
    assert.equal(readBinding(42)?.provisioning, 'confirmed');
    assert.equal(readWorkerClaim(42), null);
  });

  it('keeps infrastructure failures out of workflow stages', async () => {
    const result = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker-infra'));
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'ASDF_WORKER_MCP_UNAVAILABLE');
    assert.equal(getItem(42).stage, 'new');
  });

  it('retains unresolved ownership for unknown termination', async () => {
    const pending = runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker-hold'));
    process.emit('SIGTERM');
    const result = await pending;
    assert.equal(result.status, 'recovery-needed');
    assert.equal(readWorkerClaim(42)?.phase, 'recovery-needed');
    assert.equal(getQueueReport().items.length, 0);
    assert.throws(() => recoverSession(42, result.runId!, 'retry', 'investigated'), { code: 'ASDF_SESSION_RECOVERY_REQUIRED' });
  });

  it('rejects stale acknowledgements without changing binding or workflow', async () => {
    const result = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker'));
    const before = readFileSync(sessionPath(42, 'binding.json'), 'utf8');
    assert.throws(() => completeWorker(42, result.runId!, randomUUID(), { sessionId: result.sessionId, outcome: 'waiting', summary: 'fake' }));
    assert.equal(readFileSync(sessionPath(42, 'binding.json'), 'utf8'), before);
    assert.equal(getItem(42).stage, 'awaiting-answers');
  });

  it('does not dispatch waiting items or managed children', async () => {
    setItemStage(42, 'awaiting-answers');
    assert.equal((await runWorker({ id: 42, passId: 'a' }, fakeExecutable())).status, 'deferred');
    assert.equal(readBinding(42), null);
    assert.equal(runCli('queue-report').code, 0);
  });

  it('rejects nested worker dispatch before any allocation', async () => {
    process.env.ASDF_WORKER_REQUEST = 'parent request';
    try {
      const result = await runWorker({ id: 42, passId: 'a' }, fakeExecutable());
      assert.equal(result.error?.code, 'ASDF_WORKER_RECURSION');
      assert.equal(readBinding(42), null);
    } finally { delete process.env.ASDF_WORKER_REQUEST; }
  });

  it('allows one winner across independent runner processes', async () => {
    const invoke = (pass: string) => promisify(execFile)(process.execPath, [join(REPO, 'tests', 'fixtures', 'run-worker.ts'), pass], { env: process.env });
    const values = await Promise.all([invoke('a'), invoke('b')]);
    const results = values.map(v => JSON.parse(v.stdout));
    assert.equal(results.filter(r => r.status === 'completed').length, 1, JSON.stringify(results));
    assert.equal(results.filter(r => r.status === 'deferred').length, 1, JSON.stringify(results));
    assert.equal(listRuns(42).length, 1);
  });

  it('requires exact resume after a closed failed session and records explicit replacement', async () => {
    const first = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('nonzero'));
    assert.equal(first.status, 'failed');
    const replaced = recoverSession(42, first.runId!, 'replace', 'local history was explicitly retired');
    assert.notEqual(replaced.sessionId, first.sessionId);
    assert.equal(replaced.previous[0].sessionId, first.sessionId);
    assert.equal(listRuns(42).length, 1);
    const next = await runWorker({ id: 42, passId: 'b' }, fakeExecutable('worker'));
    assert.equal(next.status, 'completed');
    assert.equal(next.sessionId, replaced.sessionId);
  });

  it('does not dispatch an already-tracked child newly owned by a parent', async () => {
    newItem({ id: 43, org: 'contoso', project: 'Storage', kind: 'task', type: 'Task', title: 'Code change' });
    setItemStage(43, 'new');
    const file = join(newFolder(), 'child-patch.json');
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, kind: 'provider-relation-result', subject: { kind: 'work', key: 'ado:contoso:43' },
      role: 'parent', provider: 'ado', observedAt: new Date().toISOString(), complete: true, resultId: 'actual-parent-link',
      workItem: { id: 43, parentId: 42, assignedToMe: true, stateCategory: 'InProgress' }, parent: { stateCategory: 'InProgress' },
      records: [{ id: 42, org: 'contoso', project: 'Storage', type: 'User Story', parentId: null, assignedToMe: true, stateCategory: 'InProgress' }] }));
    assert.equal(runCli('work-relations', '-Id', '43', '-Role', 'parent', '-File', file).code, 0);
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, kind: 'provider-relation-result', subject: { kind: 'work', key: 'ado:contoso:42' },
      role: 'implementation', provider: 'ado', observedAt: new Date().toISOString(), complete: true, resultId: 'actual-implementation-child',
      workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' },
      records: [{ id: 43, org: 'contoso', project: 'Storage', type: 'Task', parentId: 42, assignedToMe: true }] }));
    assert.equal(runCli('work-relations', '-Id', '42', '-Role', 'implementation', '-File', file).code, 0);
    assert.equal((await runWorker({ id: 43, passId: 'a' }, fakeExecutable())).status, 'deferred');
    assert.equal(readBinding(43), null);
  });

  it('refuses obsolete request paths even for ordinary CLI mutations', async () => {
    const first = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker'));
    const result = await promisify(execFile)(process.execPath, [CLI, 'stage', '-Id', '42', '-Stage', 'done'], {
      env: { ...process.env, ASDF_WORKER_REQUEST: runPath(42, first.runId!, 'request.json') },
    }).then(r => ({ code: 0, stdout: r.stdout }), e => ({ code: e.code, stdout: e.stdout }));
    assert.notEqual(result.code, 0);
    assert.equal(JSON.parse(result.stdout).error, 'ASDF_SESSION_STATE_INVALID');
    assert.equal(getItem(42).stage, 'awaiting-answers');
  });

  it('releases a CLI that exited normally with stderr and no result', async () => {
    const result = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('no-terminal'));
    assert.equal(result.status, 'failed');
    assert.equal(readWorkerClaim(42), null);
    const next = await runWorker({ id: 42, passId: 'b' }, fakeExecutable('worker'));
    assert.equal(next.sessionId, result.sessionId);
    assert.equal(next.status, 'completed');
    const transcript = JSON.parse(readFileSync(sessionPath(42, 'transcript.md'), 'utf8'));
    assert.ok(transcript.args.includes('--resume'));
  });

  it('recovers a killed reservation only after explicit stopped-process confirmation', async () => {
    const child = spawn(process.execPath, [join(REPO, 'tests', 'fixtures', 'hold-run.ts')], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    try {
      const [chunk] = await once(child.stdout, 'data');
      const runId = String(chunk).trim();
      const sessionId = readBinding(42)!.sessionId;
      child.kill('SIGKILL');
      await closed;
      const runFile = runPath(42, runId, 'run.json');
      const historical = JSON.parse(readFileSync(runFile, 'utf8'));
      writeFileSync(runFile, JSON.stringify({ ...historical, schemaVersion: 1,
        request: { ...historical.request, schemaVersion: 1 } }));
      assert.equal(getSessionStatus(42).error?.code, 'ASDF_SESSION_RECOVERY_REQUIRED');
      assert.match(getQueueReport().deferred[0].reason, /recovery/);
      assert.throws(() => recoverSession(42, runId, 'retry', 'stopped'), { code: 'ASDF_SESSION_RECOVERY_REQUIRED' });
      assert.equal(recoverSession(42, runId, 'retry', 'Operator verified the test process has no surviving descendants', true).sessionId, sessionId);
      const recovered = listRuns(42).find(run => run.request.runId === runId)!;
      assert.equal(recovered.schemaVersion, 1);
      assert.equal(recovered.request.schemaVersion, 1);
      assert.equal(recovered.termination, 'closed');
      assert.equal(readWorkerClaim(42), null);
      const next = await runWorker({ id: 42, passId: 'resume' }, fakeExecutable('worker'));
      assert.equal(next.sessionId, sessionId);
      assert.equal(next.status, 'completed');
      const transcript = JSON.parse(readFileSync(sessionPath(42, 'transcript.md'), 'utf8'));
      assert.ok(transcript.args.includes('--resume'));
    } finally { child.kill('SIGKILL'); }
  });

  it('does not kill a healthy worker on transient heartbeat guard contention', async () => {
    setConfig({ ...getConfig(), lockStaleMinutes: 0.03 });
    const pending = runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker-wait'));
    const guard = spawn(process.execPath, [join(REPO, 'tests', 'fixtures', 'hold-guard.ts'), '4000'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(guard, 'close');
    await closed;
    const result = await pending;
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(readWorkerClaim(42), null);
  });

  it('records a pre-spawn capture failure as not-started and permits a later attempt', async () => {
    const first = await runWorker({ id: 42, passId: 'a' }, fakeExecutable('fail-capture'));
    assert.equal(first.status, 'failed');
    assert.equal(listRuns(42)[0].termination, 'not-started');
    assert.equal(readWorkerClaim(42), null);
    const next = await runWorker({ id: 42, passId: 'b' }, fakeExecutable('worker'));
    assert.equal(next.status, 'completed');
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(listRuns(42)[0].cliMode, 'create');
  });
});
