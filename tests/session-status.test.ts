import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { fixtureItem as setItem, fixtureStage as setItemStage } from './helpers.ts';
import { getSessionStatus, refreshSessionStatus } from '../scripts/lib/sessionStatus.ts';
import { sessionPath } from '../scripts/lib/sessions.ts';
import { artifactPath } from '../scripts/lib/artifacts.ts';
import { runWorker } from '../scripts/lib/worker.ts';
import { writeWorkerClaim } from '../scripts/lib/workerLease.ts';
import { unlockItem } from '../scripts/lib/lock.ts';
import { runCli, providerSnapshotFixture } from './helpers.ts';
import { invokeSignals } from '../scripts/lib/signals.ts';
import { fakeExecutable, sessionFixture } from './session-fixtures.ts';

describe('session observation', () => {
  let fixture: ReturnType<typeof sessionFixture>;
  beforeEach(() => { fixture = sessionFixture(false); });

  it('links waiting answers to HLD and preserves last sync on later stage changes', () => {
    setItem(42, { ado: { hldId: 43 } });
    setItemStage(42, 'awaiting-answers');
    const first = refreshSessionStatus(42, '2026-10-22T06:00:00Z');
    assert.equal(first.schemaVersion, 2);
    assert.equal(first.waiting?.targetUrl, 'https://dev.azure.com/contoso/Storage/_workitems/edit/43');
    assert.equal(first.lastSyncedAt, '2026-10-22T06:00:00Z');
    setItemStage(42, 'awaiting-approval');
    assert.equal(refreshSessionStatus(42).lastSyncedAt, first.lastSyncedAt);
    assert.match(readFileSync(sessionPath(42, 'status.md'), 'utf8'), /approval/);
  });

  it('uses repository identity and escaped URL segments for PR links', () => {
    setItem(42, { ado: { prId: 50 }, repo: { org: 'fabrikam', project: 'Shared Tools', name: 'A&B' } });
    setItemStage(42, 'pr-open');
    assert.equal(getSessionStatus(42).waiting?.targetUrl, 'https://dev.azure.com/fabrikam/Shared%20Tools/_git/A%26B/pullrequest/50');
  });

  for (const schemaVersion of [1, 2]) {
    it(`refreshes version ${schemaVersion} status while retaining nested binding history`, () => {
      const bindingFile = sessionPath(42, 'binding.json');
      writeFileSync(bindingFile, JSON.stringify({ ...fixture.binding, schemaVersion: 1 }));
      const first = refreshSessionStatus(42, '2026-10-22T06:00:00Z');
      const file = sessionPath(42, 'status.json');
      writeFileSync(file, JSON.stringify({ ...first, schemaVersion }));
      setItemStage(42, 'awaiting-answers');
      const refreshed = refreshSessionStatus(42);
      assert.equal(refreshed.schemaVersion, schemaVersion);
      assert.equal(refreshed.binding?.schemaVersion, 1);
      assert.equal(refreshed.stage, 'awaiting-answers');
      assert.equal(refreshed.lastSyncedAt, '2026-10-22T06:00:00Z');
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).schemaVersion, schemaVersion);
    });
  }

  it('does not overwrite unknown-version status or its readable projection', () => {
    refreshSessionStatus(42);
    const file = sessionPath(42, 'status.json');
    const markdown = readFileSync(sessionPath(42, 'status.md'), 'utf8');
    writeFileSync(file, JSON.stringify({ schemaVersion: 99, lastSyncedAt: null }));
    const before = readFileSync(file, 'utf8');
    assert.throws(() => refreshSessionStatus(42), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(readFileSync(sessionPath(42, 'status.md'), 'utf8'), markdown);
  });

  for (const stage of ['tracked', 'awaiting-parent', 'awaiting-pbis', 'merging', 'blocked', 'paused']) {
    it(`explains ${stage} without inventing a PR`, () => {
      setItemStage(42, stage, 'reason');
      const result = getSessionStatus(42);
      assert.ok(result.waiting?.reason);
      assert.equal(Boolean(result.waiting?.targetUrl?.includes('pullrequest')), false);
    });
  }

  it('reads status without writing and refreshes it for ownerless session changes', () => {
    refreshSessionStatus(42);
    const before = readFileSync(sessionPath(42, 'status.json'), 'utf8');
    assert.equal(runCli('session-info', '-Id', '42').code, 0);
    assert.equal(readFileSync(sessionPath(42, 'status.json'), 'utf8'), before);
    const { request } = fixture;
    writeWorkerClaim(42, { schemaVersion: 1, itemId: 42, runId: request.runId, owner: request.owner, sessionId: request.sessionId,
      host: 'test', runnerPid: process.pid, childPid: null, phase: 'running', heartbeatAt: new Date().toISOString() });
    const signals = artifactPath(42, 'test-signals.json');
    writeFileSync(signals, JSON.stringify(providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } })));
    assert.equal(runCli('signals', '-Id', '42', '-File', signals).json.processed, true);
    assert.equal(getSessionStatus(42).stage, 'paused');
    writeFileSync(signals, JSON.stringify({ title: 'Updated display' }));
    assert.equal(runCli('item-set', '-Id', '42', '-File', signals).code, 0);
    assert.equal(JSON.parse(readFileSync(sessionPath(42, 'status.json'), 'utf8')).stage, 'paused');
  });

  it('reports projection failure after applied workflow progress', () => {
    mkdirSync(sessionPath(42, 'status.md'));
    const file = artifactPath(42, 'observed-reassignment.json');
    writeFileSync(file, JSON.stringify(providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } })));
    const result = runCli('signals', '-Id', '42', '-File', file);
    assert.equal(result.code, 1);
    assert.equal(result.json.error, 'ASDF_SESSION_STATUS_FAILED');
    assert.equal(result.json.operationApplied, true);
    assert.equal(runCli('item', '-Id', '42').json.stage, 'paused');
  });

  it('keeps a good transcript when a later export is absent', async () => {
    unlockItem(42, fixture.request.owner);
    assert.equal((await runWorker({ id: 42, passId: 'a' }, fakeExecutable('worker'))).status, 'completed');
    const before = readFileSync(sessionPath(42, 'transcript.md'), 'utf8');
    const answeredAt = new Date(Date.now() + 1000).toISOString();
    invokeSignals(42, providerSnapshotFixture(42, { hld: { comments: [{ id: 201, text: 'Keep it compatible', author: 'User', createdAt: answeredAt }] } }, answeredAt));
    const next = await runWorker({ id: 42, passId: 'b' }, fakeExecutable('worker-no-export'));
    assert.equal(next.status, 'completed');
    assert.equal(next.observationError?.code, 'ASDF_SESSION_EXPORT_FAILED');
    assert.equal(readFileSync(sessionPath(42, 'transcript.md'), 'utf8'), before);
    assert.equal(getSessionStatus(42).stage, 'awaiting-approval');
  });
});
