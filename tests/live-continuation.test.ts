import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, it } from 'node:test';
import { artifactPath } from '../scripts/lib/artifacts.ts';
import { newItem } from '../scripts/lib/items.ts';
import { fixtureItem as setItem, fixtureStage as setItemStage } from './helpers.ts';
import { lockItem, unlockItem } from '../scripts/lib/lock.ts';
import { bindLiveSchedule, enterLiveCheck, finishLiveCheck, prepareLiveWait, stopLiveWatch, suspendLiveWatch } from '../scripts/lib/liveContinuation.ts';
import { isLiveReserved, readLiveWatch } from '../scripts/lib/liveWatch.ts';
import { loadSetup, prepareSetupSave, saveSetup } from '../scripts/lib/setupState.ts';
import { settingsPath } from '../scripts/lib/settings.ts';
import { newContext, REPO, runCli, providerSnapshotFixture, fixtureLiveWatch, governingFixture, designPublicationFixture, questionPublicationFixture } from './helpers.ts';
import { getItem } from '../scripts/lib/items.ts';
import { designTarget } from '../scripts/lib/approval.ts';
import { publishDesignRequest } from '../scripts/lib/liveContinuation.ts';
import { applyEngineEvent } from '../scripts/lib/engine.ts';
import { adapterEvent } from '../scripts/lib/engineAdapters.ts';
import { resolveWork } from '../scripts/lib/work.ts';

describe('interactive check lifecycle', () => {
  let start: Date;
  beforeEach(() => {
    newContext(); start = new Date();
    newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Live' });
    setItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvalRequestedAt: start.toISOString() } });
    setItemStage(42, 'awaiting-approval');
    lockItem(42, 'initial');
  });
  const arm = (start: Date) => {
    const watch = prepareLiveWait(42, 'initial', randomUUID(), 42, start);
    assert.equal(watch.schemaVersion, 2);
    bindLiveSchedule(42, 'initial', watch, 123, start);
    unlockItem(42, 'initial');
    return watch;
  };
  it('continues ownerless session mutations and scheduled checks despite a legacy lock', () => {
    writeFileSync(artifactPath(42, '.lock'), JSON.stringify({
      owner: 'lost-operation', heartbeatAt: new Date().toISOString(),
    }));
    const prepared = runCli('live-prepare', '-Id', '42', '-ThreadId', randomUUID(), '-RootId', '42');
    assert.equal(prepared.code, 0, JSON.stringify(prepared.json));
    const watch = prepared.json;
    const key = ['-WatchId', watch.watchId, '-Generation', String(watch.generation)];
    assert.equal(runCli('live-bind', '-Id', '42', ...key, '-ScheduleId', '123').code, 0);
    assert.equal(runCli('live-enter', '-Id', '42', ...key).json.acquired, true);
    assert.equal(runCli('ledger-add', '-Id', '42', '-Text', 'Session continued').code, 0);
    const file = artifactPath(42, 'test-signals.json');
    writeFileSync(file, JSON.stringify(providerSnapshotFixture(42, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } })));
    assert.equal(runCli('signals', '-Id', '42', '-File', file).json.processed, true);
    const finished = runCli('live-finish', '-Id', '42', ...key, '-ReadsSucceeded', 'true');
    assert.equal(finished.code, 0, JSON.stringify(finished.json));
    assert.equal(finished.json.intervalSeconds, 600);
    assert.equal(runCli('live-enter', '-Id', '42', ...key).json.error, 'ASDF_LIVE_STALE');
    writeFileSync(file, JSON.stringify(providerSnapshotFixture(42, { hld: { comments: [{ id: 601, text: 'Approved', author: 'Reviewer', createdAt: new Date(start.getTime() + 1000).toISOString() }] } })));
    assert.equal(runCli('signals', '-Id', '42', '-File', file).json.to, 'approved');
  });
  it('lets an active session replace a different thread wait without lock ownership', () => {
    const previous = arm(start);
    const threadId = randomUUID();
    const result = runCli('live-prepare', '-Id', '42', '-ThreadId', threadId, '-RootId', '42');
    assert.equal(result.code, 0, JSON.stringify(result.json));
    assert.equal(result.json.threadId, threadId);
    assert.notEqual(result.json.watchId, previous.watchId);
    assert.throws(() => enterLiveCheck(42, previous, 'retired-timer'), { code: 'ASDF_LIVE_STALE' });
  });

  for (const schemaVersion of [1, 2]) {
    it(`preserves version ${schemaVersion} across check refresh and new-thread replacement`, () => {
      const previous = fixtureLiveWatch(42, randomUUID(), schemaVersion as 1 | 2, start);
      const file = artifactPath(42, 'live-watch.json');
      const bound = bindLiveSchedule(42, 'initial', previous, 123, start);
      enterLiveCheck(42, bound, 'poll', start);
      const finished = finishLiveCheck(42, bound, 'poll', true, start);
      assert.equal(finished.schemaVersion, schemaVersion);
      const replaced = prepareLiveWait(42, 'replacement', randomUUID(), 42, start);
      assert.equal(replaced.schemaVersion, schemaVersion);
      assert.notEqual(replaced.watchId, previous.watchId);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).schemaVersion, schemaVersion);
    });
  }
  it('increases unchanged waits from five to sixty minutes and reuses the capped timer', () => {
    let watch = arm(start);
    let tick = start;
    let scheduleId = 123;
    assert.equal(watch.intervalSeconds, 300);
    for (const intervalSeconds of [600, 900, 1200, 1500, 1800, 2100, 2400, 2700, 3000, 3300, 3600, 3600]) {
      tick = new Date(tick.getTime() + watch.intervalSeconds * 1000);
      assert.equal(enterLiveCheck(42, watch, 'poll', tick).acquired, true);
      const finished = finishLiveCheck(42, watch, 'poll', true, tick);
      assert.equal(finished.intervalSeconds, intervalSeconds);
      assert.equal(finished.lastSuccessfulCheckAt, tick.toISOString());
      assert.equal(finished.expiresAt, new Date(tick.getTime() + (intervalSeconds + 600) * 1000).toISOString());
      if (intervalSeconds !== watch.intervalSeconds) {
        assert.equal(finished.status, 'preparing');
        assert.equal(finished.operationOwner, null);
        assert.equal(finished.generation, watch.generation + 1);
        assert.equal(finished.scheduleId, null);
        assert.throws(() => enterLiveCheck(42, watch, 'queued', tick), { code: 'ASDF_LIVE_STALE' });
        watch = bindLiveSchedule(42, 'poll', finished, ++scheduleId, tick);
        unlockItem(42, 'poll');
      } else {
        assert.equal(finished.status, 'armed');
        assert.equal(finished.operationOwner, null);
        assert.equal(finished.generation, watch.generation);
        assert.equal(finished.scheduleId, scheduleId);
        watch = finished;
      }
      assert.equal(isLiveReserved(watch, new Date(tick.getTime() + intervalSeconds * 1000)), true);
    }
    assert.equal(enterLiveCheck(42, watch, 'missing-timer', tick).acquired, true);
    const restored = finishLiveCheck(42, watch, 'missing-timer', true, tick, true);
    assert.equal(restored.intervalSeconds, 3600);
    assert.equal(restored.status, 'preparing');
    assert.equal(restored.scheduleId, null);
    assert.equal(restored.generation, watch.generation + 1);
    bindLiveSchedule(42, 'missing-timer', restored, ++scheduleId, tick);
    unlockItem(42, 'missing-timer');
    assert.equal(lockItem(42, 'background', new Date(tick.getTime() + 70 * 60000)).acquired, true);
  });
  it('does not renew failed reads and allows fallback after expiry', () => {
    const watch = arm(start);
    const tick = new Date(start.getTime() + 5 * 60000);
    enterLiveCheck(42, watch, 'poll', tick);
    const finished = finishLiveCheck(42, watch, 'poll', false, tick);
    assert.equal(finished.expiresAt, watch.expiresAt);
    assert.equal(finished.lastSuccessfulCheckAt, null);
    assert.equal(finished.intervalSeconds, 600);
    bindLiveSchedule(42, 'poll', finished, 124, tick);
    unlockItem(42, 'poll');
    assert.equal(lockItem(42, 'background', new Date(start.getTime() + 16 * 60000)).acquired, true);
    assert.equal(enterLiveCheck(42, finished, 'late-poll', new Date(start.getTime() + 17 * 60000)).acquired, true);
  });
  it('preserves the increased delay when an interrupted timer replacement is restored', () => {
    const watch = arm(start);
    const tick = new Date(start.getTime() + 5 * 60000);
    enterLiveCheck(42, watch, 'poll', tick);
    const finished = finishLiveCheck(42, watch, 'poll', true, tick);
    const later = new Date(start.getTime() + 100 * 60000);
    assert.equal(enterLiveCheck(42, finished, 'restored', later).acquired, true);
    const restored = prepareLiveWait(42, 'restored', watch.threadId, 42, later);
    assert.equal(restored.intervalSeconds, 600);
    assert.equal(restored.lastSuccessfulCheckAt, tick.toISOString());
    assert.equal(restored.expiresAt, finished.expiresAt);
    assert.equal(bindLiveSchedule(42, 'restored', restored, 124, later).intervalSeconds, 600);
  });
  it('does not advance an unbound delay again during restoration with failed reads', () => {
    const watch = arm(start);
    const tick = new Date(start.getTime() + 5 * 60000);
    enterLiveCheck(42, watch, 'poll', tick);
    const finished = finishLiveCheck(42, watch, 'poll', true, tick);
    const later = new Date(start.getTime() + 100 * 60000);
    enterLiveCheck(42, finished, 'restored', later);
    const restored = finishLiveCheck(42, finished, 'restored', false, later);
    assert.equal(restored.intervalSeconds, 600);
    assert.equal(restored.expiresAt, finished.expiresAt);
    assert.equal(restored.lastSuccessfulCheckAt, tick.toISOString());
  });
  it('starts at five minutes after interrupted actionable work', () => {
    const watch = arm(start);
    enterLiveCheck(42, watch, 'poll', start);
    const finished = finishLiveCheck(42, watch, 'poll', true, start);
    const bound = bindLiveSchedule(42, 'poll', finished, 124, start);
    unlockItem(42, 'poll');
    enterLiveCheck(42, bound, 'activity', start);
    const working = suspendLiveWatch(42, bound, 'activity');
    const later = new Date(start.getTime() + 100 * 60000);
    enterLiveCheck(42, working, 'restored', later);
    const restored = finishLiveCheck(42, working, 'restored', true, later);
    assert.equal(restored.intervalSeconds, 300);
    assert.equal(restored.expiresAt, new Date(later.getTime() + 15 * 60000).toISOString());
    assert.equal(restored.status, 'preparing');
  });
  for (const activity of ['chat feedback', 'design revision', 'new wait', 'new thread'] as const) {
    it(`resets the delay to five minutes after ${activity}`, () => {
      const watch = arm(start);
      enterLiveCheck(42, watch, 'poll');
      const finished = finishLiveCheck(42, watch, 'poll', true);
      const bound = bindLiveSchedule(42, 'poll', finished, 124);
      unlockItem(42, 'poll');
      enterLiveCheck(42, bound, 'activity');
      if (activity === 'chat feedback') suspendLiveWatch(42, bound, 'activity');
      if (activity === 'design revision') {
        governingFixture(42);
        const target = designTarget(getItem(42))!, time = new Date(Date.now() + 1000).toISOString();
        const source = designPublicationFixture(42, target, 2, time);
        publishDesignRequest(42, '', target, 2, time, source);
      }
      if (activity === 'new wait') {
        governingFixture(42);
        const work = resolveWork('ado:contoso:42');
        applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'question', source: questionPublicationFixture(42, start.toISOString()) }));
      }
      if (activity === 'new thread') {
        stopLiveWatch(42, bound, 'activity');
        lockItem(42, 'activity');
      }
      const next = prepareLiveWait(42, 'activity', activity === 'new thread' ? randomUUID() : watch.threadId, 42);
      assert.equal(next.intervalSeconds, 300);
      assert.equal(next.lastSuccessfulCheckAt, null);
      assert.equal(next.status, 'preparing');
    });
  }
  it('exposes the next interval without requiring an owner for timer replacement', () => {
    const watch = arm(start);
    enterLiveCheck(42, watch, 'poll');
    const result = runCli('live-finish', '-Id', '42', '-Owner', 'poll',
      '-WatchId', watch.watchId, '-Generation', String(watch.generation), '-ReadsSucceeded', 'true');
    assert.equal(result.code, 0);
    assert.equal(result.json.status, 'preparing');
    assert.equal(result.json.intervalSeconds, 600);
    assert.equal(result.json.operationOwner, null);
    assert.equal(runCli('live-info', '-Id', '42').json.intervalSeconds, 600);
    assert.equal(runCli('live-bind', '-Id', '42', '-Owner', 'poll', '-WatchId', result.json.watchId,
      '-Generation', String(result.json.generation), '-ScheduleId', '124').code, 0);
    assert.equal(runCli('unlock', '-Id', '42', '-Owner', 'poll').code, 0);
    assert.equal(runCli('live-enter', '-Id', '42', '-Owner', 'restored', '-WatchId', result.json.watchId,
      '-Generation', String(result.json.generation)).json.acquired, true);
    const restored = runCli('live-finish', '-Id', '42', '-Owner', 'restored', '-WatchId', result.json.watchId,
      '-Generation', String(result.json.generation), '-ReadsSucceeded', 'true', '-ScheduleMissing', 'true');
    assert.equal(restored.code, 0);
    assert.equal(restored.json.intervalSeconds, 600);
    assert.equal(restored.json.status, 'preparing');
  });
  it('allows same-generation session entry but invalidates queued prompts before continuing', () => {
    const watch = arm(start);
    assert.equal(enterLiveCheck(42, watch, 'poll').acquired, true);
    assert.equal(enterLiveCheck(42, watch, 'duplicate').acquired, true);
    const working = suspendLiveWatch(42, watch, 'poll');
    assert.equal(working.generation, watch.generation + 1);
    assert.equal(working.scheduleId, 123);
    assert.throws(() => enterLiveCheck(42, watch, 'late'), { code: 'ASDF_LIVE_STALE' });
    stopLiveWatch(42, working, 'poll');
    assert.equal(lockItem(42, 'background').acquired, true);
  });
  it('allows session mutations and fresh signals while a live watch is armed', () => {
    const watch = arm(start);
    const file = artifactPath(42, 'test-signals.json');
    writeFileSync(file, JSON.stringify(providerSnapshotFixture(42, { hld: { comments: [{ id: 602, text: 'Approved', author: 'Reviewer', createdAt: new Date(start.getTime() + 1000).toISOString() }] } })));
    assert.equal(runCli('signals', '-Id', '42', '-File', file).json.to, 'approved');
    writeFileSync(file, JSON.stringify(providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } })));
    assert.equal(runCli('signals', '-Id', '42', '-File', file).json.to, 'paused');
    enterLiveCheck(42, watch, 'poll');
    writeFileSync(file, JSON.stringify(providerSnapshotFixture(42, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } })));
    assert.equal(runCli('signals', '-Id', '42', '-File', file, '-Owner', 'poll').json.to, 'approved');
    assert.equal(runCli('session-info', '-Id', '42').json.liveWatch.watchId, watch.watchId);
  });
  it('does not advertise polling before a host schedule is bound and refuses unattended entry', () => {
    const watch = prepareLiveWait(42, 'initial', randomUUID(), 42);
    assert.equal(watch.status, 'preparing');
    assert.equal(enterLiveCheck(42, watch, 'tick').acquired, true);
    const previous = process.env.ASDF_WORKER_REQUEST;
    process.env.ASDF_WORKER_REQUEST = 'background';
    try { assert.throws(() => prepareLiveWait(42, 'initial', watch.threadId, 42), { code: 'ASDF_LIVE_INTERACTIVE_ONLY' }); }
    finally { if (previous === undefined) delete process.env.ASDF_WORKER_REQUEST; else process.env.ASDF_WORKER_REQUEST = previous; }
    stopLiveWatch(42, watch, 'initial');
    assert.equal(readLiveWatch(42)?.status, 'stopped');
  });
  it('allows session checks without a cross-process operation owner', async () => {
    const watch = arm(start);
    const invoke = (owner: string) => promisify(execFile)(process.execPath,
      [join(REPO, 'tests', 'fixtures', 'enter-live.ts'), watch.watchId, String(watch.generation), owner], { env: process.env });
    const results = (await Promise.all([invoke('one'), invoke('two')])).map(r => JSON.parse(r.stdout));
    assert.equal(results.filter(r => r.acquired).length, 2);
    assert.equal(readLiveWatch(42)?.status, 'checking');
  });
  it('allows setup updates without changing a live reservation or its exclusion rules', () => {
    const watch = arm(start);
    const settingsFile = settingsPath();
    const loaded = loadSetup({ settingsFile, mcpFile: join(dirname(settingsFile), 'mcp.json'), copilotSettingsFile: join(dirname(settingsFile), 'copilot.json') });
    const before = readFileSync(artifactPath(42, 'live-watch.json'), 'utf8');
    loaded.draft.config.userName = 'updated';
    saveSetup(prepareSetupSave(loaded));
    assert.equal(readFileSync(artifactPath(42, 'live-watch.json'), 'utf8'), before);
    assert.equal(readLiveWatch(42)?.watchId, watch.watchId);
    assert.equal(isLiveReserved(readLiveWatch(42)), true);
    assert.equal(enterLiveCheck(42, watch, 'poll').acquired, true);
  });
  it('allows repeating the same successful bind without a second host schedule', () => {
    const watch = prepareLiveWait(42, 'initial', randomUUID(), 42);
    const bound = bindLiveSchedule(42, 'initial', watch, 123);
    assert.deepEqual(bindLiveSchedule(42, 'initial', watch, 123), bound);
    assert.throws(() => bindLiveSchedule(42, 'initial', watch, 124), { code: 'ASDF_LIVE_STALE' });
  });
  it('resumes an interrupted check immediately without an owner recovery delay', () => {
    const watch = arm(start);
    enterLiveCheck(42, watch, 'interrupted', start);
    const later = new Date(start.getTime() + 60000);
    const resumed = enterLiveCheck(42, watch, 'resumed', later);
    assert.equal(resumed.acquired, true);
    assert.equal(resumed.watch?.operationOwner, null);
    const finished = finishLiveCheck(42, watch, 'resumed', false, later);
    assert.equal(finished.status, 'preparing');
    assert.equal(finished.intervalSeconds, 600);
  });
  it('recovers a preparing watch and replaces an expired missing schedule', () => {
    const watch = prepareLiveWait(42, 'initial', randomUUID(), 42, start);
    const later = new Date(start.getTime() + 91 * 60000);
    assert.equal(enterLiveCheck(42, watch, 'rejoin', later).acquired, true);
    const next = prepareLiveWait(42, 'rejoin', watch.threadId, 42, later);
    bindLiveSchedule(42, 'rejoin', next, 124, later);
    unlockItem(42, 'rejoin');
    const after = new Date(start.getTime() + 120 * 60000);
    lockItem(42, 'manual', after);
    const rearmed = prepareLiveWait(42, 'manual', watch.threadId, 42, after);
    assert.equal(rearmed.status, 'preparing');
    assert.ok(rearmed.generation > next.generation);
    assert.equal(bindLiveSchedule(42, 'manual', rearmed, 125, after).scheduleId, 125);
  });
  it('requires timer reconciliation after recovering a suspended working generation', () => {
    const watch = arm(start);
    enterLiveCheck(42, watch, 'continuing', start);
    const working = suspendLiveWatch(42, watch, 'continuing');
    const later = new Date(start.getTime() + 100 * 60000);
    const resumed = enterLiveCheck(42, working, 'restored', later);
    assert.equal(resumed.acquired, true);
    assert.equal(resumed.reason, 'host schedule needs reconciliation');
    assert.equal(resumed.watch?.scheduleId, null);
    const again = new Date(start.getTime() + 200 * 60000);
    assert.equal(enterLiveCheck(42, working, 'restored-again', again).reason, 'host schedule needs reconciliation');
    const next = prepareLiveWait(42, 'restored-again', watch.threadId, 42, again);
    assert.ok(next.generation > working.generation);
    assert.equal(bindLiveSchedule(42, 'restored-again', next, 124, again).scheduleId, 124);
    assert.throws(() => enterLiveCheck(42, watch, 'old-timer', again), { code: 'ASDF_LIVE_STALE' });
  });
});
