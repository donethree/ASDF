import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { artifactPath } from '../scripts/lib/artifacts.ts';
import { newItem } from '../scripts/lib/items.ts';
import { fixtureItem as setItem, fixtureStage as setItemStage } from './helpers.ts';
import { isLocked, lockItem } from '../scripts/lib/lock.ts';
import { getQueueReport } from '../scripts/lib/queue.ts';
import { isLiveReserved, readLiveWatch, validateLiveKey, writeLiveWatch, type LiveWatch } from '../scripts/lib/liveWatch.ts';
import { writeWorkerClaim } from '../scripts/lib/workerLease.ts';
import { enterLiveCheck, prepareLiveWait } from '../scripts/lib/liveContinuation.ts';
import { newContext } from './helpers.ts';

const START = new Date('2026-10-23T18:00:00Z');
const minute = (n: number) => new Date(START.getTime() + n * 60000);
describe('live reservations', () => {
  let watch: LiveWatch;
  beforeEach(() => {
    newContext();
    newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Live' });
    setItem(42, { ado: { hldId: 43 }, hld: { version: 1, approvalRequestedAt: START.toISOString() } });
    setItemStage(42, 'awaiting-approval');
    watch = { schemaVersion: 1, item: { id: 42, org: 'contoso', project: 'Storage' }, threadId: randomUUID(), rootItemId: 42,
      watchId: randomUUID(), generation: 1, status: 'armed', waitStage: 'awaiting-approval',
      target: { designId: 43, version: 1, requestedAt: START.toISOString(), roundPostedAt: null },
      prId: null, scheduleId: 1, operationOwner: null, intervalSeconds: 300,
      lastSuccessfulCheckAt: START.toISOString(), expiresAt: minute(15).toISOString() };
  });
  it('reserves background dispatch without restricting session operations', () => {
    writeFileSync(artifactPath(42, 'live-watch.json'), JSON.stringify(watch));
    assert.equal(isLocked(42, minute(5)), true);
    assert.equal(lockItem(42, 'automatic', minute(5)).acquired, true);
    assert.equal(lockItem(42, 'poll', minute(5), watch).acquired, true);
    assert.equal(isLocked(42, minute(15)), false);
  });
  it('rejects foreign identities and stale generations', () => {
    assert.throws(() => writeLiveWatch(42, { ...watch, item: { ...watch.item, org: 'other' } }), { code: 'ASDF_LIVE_INVALID' });
    writeFileSync(artifactPath(42, 'live-watch.json'), JSON.stringify(watch));
    assert.throws(() => validateLiveKey(42, { ...watch, generation: 2 }), { code: 'ASDF_LIVE_STALE' });
    assert.throws(() => lockItem(42, 'poll', minute(5), { ...watch, generation: 2 }), { code: 'ASDF_LIVE_STALE' });
  });
  it('keeps malformed watches visible as ownership errors rather than unlocked', () => {
    writeFileSync(artifactPath(42, 'live-watch.json'), '{}');
    setItemStage(42, 'new');
    assert.throws(() => readLiveWatch(42), { code: 'ASDF_LIVE_INVALID' });
    assert.equal(getQueueReport(minute(5)).deferred[0].error?.code, 'ASDF_LIVE_INVALID');
  });
  it('loads legacy watches at five minutes and rejects malformed persisted delays', () => {
    const { intervalSeconds: _, ...legacy } = watch;
    writeFileSync(artifactPath(42, 'live-watch.json'), JSON.stringify(legacy));
    assert.equal(readLiveWatch(42)?.intervalSeconds, 300);
    for (const intervalSeconds of [null, 0, 299, 301, 3900, '600']) {
      writeFileSync(artifactPath(42, 'live-watch.json'), JSON.stringify({ ...watch, intervalSeconds }));
      assert.throws(() => readLiveWatch(42), { code: 'ASDF_LIVE_INVALID' });
    }
  });

  for (const schemaVersion of [1, 2]) {
    it(`validates version ${schemaVersion} watches without weakening numeric identities`, () => {
      const file = artifactPath(42, 'live-watch.json');
      writeFileSync(file, JSON.stringify({ ...watch, schemaVersion }));
      assert.equal(readLiveWatch(42)?.schemaVersion, schemaVersion);
      enterLiveCheck(42, watch, '', minute(5));
      assert.equal(readLiveWatch(42)?.schemaVersion, schemaVersion);
      writeFileSync(file, JSON.stringify({ ...watch, schemaVersion, item: { ...watch.item, id: '42' } }));
      assert.throws(() => readLiveWatch(42), { code: 'ASDF_LIVE_INVALID' });
    });
  }

  it('refuses to replace an unknown-version watch', () => {
    const file = artifactPath(42, 'live-watch.json');
    writeFileSync(file, JSON.stringify({ ...watch, schemaVersion: 99 }));
    const before = readFileSync(file, 'utf8');
    assert.throws(() => prepareLiveWait(42, 'owner', randomUUID(), 42), { code: 'ASDF_LIVE_INVALID' });
    assert.throws(() => writeLiveWatch(42, watch), { code: 'ASDF_LIVE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  });
  it('does not use a stopped or working watch as a permanent idle claim', () => {
    assert.equal(isLiveReserved(watch, minute(14)), true);
    assert.equal(isLiveReserved(watch, minute(15)), false);
    assert.equal(isLiveReserved({ ...watch, status: 'stopped' }, minute(5)), false);
    assert.equal(isLiveReserved({ ...watch, status: 'working' }, minute(5)), false);
  });
  it('allows session work while retaining persistent-worker dispatch exclusion', () => {
    const owner = randomUUID();
    lockItem(42, owner, START);
    writeWorkerClaim(42, { schemaVersion: 1, itemId: 42, runId: owner, owner, sessionId: randomUUID(), host: 'test',
      runnerPid: process.pid, childPid: null, phase: 'running', heartbeatAt: START.toISOString() });
    writeFileSync(artifactPath(42, 'live-watch.json'), JSON.stringify(watch));
    const claimFile = artifactPath(42, 'session', 'active-run.json');
    const before = readFileSync(claimFile, 'utf8');
    assert.equal(enterLiveCheck(42, watch, 'poll', minute(16)).acquired, true);
    assert.equal(readFileSync(claimFile, 'utf8'), before);
    assert.equal(isLocked(42, minute(16)), true);
  });
});
