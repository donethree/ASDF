import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { beforeEach, describe, it } from 'node:test';
import { itemPath, newItem } from '../scripts/lib/items.ts';
import { fixtureStage as setItemStage } from './helpers.ts';
import { heartbeat, isLocked, lockItem, unlockItem } from '../scripts/lib/lock.ts';
import { getQueueReport } from '../scripts/lib/queue.ts';
import { invokeSignals } from '../scripts/lib/signals.ts';
import { readWorkerClaim, removeWorkerClaim, withItemGuard, writeWorkerClaim, type WorkerClaim } from '../scripts/lib/workerLease.ts';
import { REPO, newContext, runCli, providerSnapshotFixture } from './helpers.ts';

const START = new Date('2026-10-20T08:00:00Z');
const LATER = new Date('2026-10-20T12:00:00Z');
describe('worker ownership', () => {
  let owner: string;
  let claim: WorkerClaim;
  beforeEach(() => {
    newContext();
    for (const id of [42, 43]) {
      newItem({ id, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Work' });
      setItemStage(id, 'new');
    }
    owner = randomUUID();
    lockItem(42, owner, START);
    claim = { schemaVersion: 1, itemId: 42, owner, runId: owner, sessionId: randomUUID(), host: 'test',
      runnerPid: process.pid, childPid: null, phase: 'reserved', heartbeatAt: START.toISOString() };
  });

  it('keeps duplicate workers out of dispatch without blocking session work', () => {
    writeWorkerClaim(42, claim);
    assert.equal(lockItem(42, 'other', LATER).acquired, true);
    assert.equal(isLocked(42, LATER), true);
    assert.equal(unlockItem(42, owner).removed, false);
    assert.deepEqual(getQueueReport(LATER).items.map(x => x.id), [43]);
    assert.equal(getQueueReport(LATER).deferred[0].id, 42);
    heartbeat(42, owner, LATER);
    assert.equal(readWorkerClaim(42)?.heartbeatAt, LATER.toISOString().replace('.000Z', 'Z'));
  });

  it('applies fresh assignment signals without a worker owner token', () => {
    writeWorkerClaim(42, claim);
    assert.equal(invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } }, LATER.toISOString()), LATER).to, 'paused');
    assert.equal(readWorkerClaim(42)?.runId, owner);
  });

  it('allows ownerless manual work without replacing the worker claim', () => {
    writeWorkerClaim(42, claim);
    const path = join(itemPath(42)!, 'session', 'active-run.json');
    const before = readFileSync(path, 'utf8');
    const display = join(itemPath(42)!, 'display.json');
    writeFileSync(display, JSON.stringify({ title: 'Manual display update' }));
    const result = runCli('item-set', '-Id', '42', '-File', display);
    assert.equal(result.code, 0, JSON.stringify(result.json));
    assert.equal(invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } }, LATER.toISOString()), LATER).to, 'paused');
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual(getQueueReport(LATER).items.map(x => x.id), [43]);
  });

  it('permits only matching finalization and preserves other owners', () => {
    writeWorkerClaim(42, claim);
    assert.throws(() => removeWorkerClaim(42, owner, 'other'), { code: 'ASDF_SESSION_STATE_INVALID' });
    withItemGuard(42, () => {
      removeWorkerClaim(42, owner, owner);
      assert.equal(unlockItem(42, owner).removed, false);
    });
    assert.equal(readWorkerClaim(42), null);
    assert.equal(lockItem(42, 'new', LATER).acquired, true);
    assert.equal(heartbeat(42, owner, LATER), true);
    assert.equal(unlockItem(42, owner).removed, false);
  });

  it('reports corrupt claims without discarding healthy queue items', () => {
    writeWorkerClaim(42, claim);
    writeFileSync(join(itemPath(42)!, 'session', 'active-run.json'), '{}');
    const queue = getQueueReport(LATER);
    assert.deepEqual(queue.items.map(x => x.id), [43]);
    assert.equal(queue.deferred[0].error?.code, 'ASDF_SESSION_STATE_INVALID');
    assert.throws(() => isLocked(42, LATER), { code: 'ASDF_SESSION_STATE_INVALID' });
  });

  it('reclaims a guard whose same-host holder was killed', async () => {
    const child = spawn(process.execPath, [join(REPO, 'tests', 'fixtures', 'hold-guard.ts')], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    try {
      const [output] = await once(child.stdout, 'data');
      assert.match(String(output), /holding/);
      child.kill('SIGKILL');
      await closed;
      assert.equal(lockItem(42, 'recovered', LATER).acquired, true);
    } finally { child.kill('SIGKILL'); }
  });
});
