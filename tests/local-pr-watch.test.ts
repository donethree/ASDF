import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { it } from 'node:test';
import { REPO, proofFixture, git } from './helpers.ts';
import { localPRFixture, treeBytes } from './task7-helpers.ts';
import { loadWorkflow } from '../scripts/lib/engine.ts';
import { readTransition, workLocation } from '../scripts/lib/engineStore.ts';

async function api(): Promise<any> {
  const path = join(REPO, 'scripts', 'lib', 'localPRWatch.ts');
  assert.ok(existsSync(path), 'local-keyed PR watch API is required');
  return import(pathToFileURL(path).href);
}
it('local PR watch uses real work/PR identity and the shared typed journal, not numeric aliases', async () => {
  const a = await api(), f = localPRFixture(), now = new Date('2026-11-07T12:01:00Z');
  const watch = a.prepareLocalPRWait(f.work, f.threadId, f.key, now);
  assert.equal(watch.schemaVersion, 2);
  assert.equal(watch.kind, 'local-pr-watch');
  assert.equal(watch.workKey, f.key);
  assert.equal(watch.rootWorkKey, f.key);
  assert.equal(watch.target.prId, 71);
  assert.equal('itemId' in watch, false);
  assert.equal('rootItemId' in watch, false);
  assert.equal(watch.intervalSeconds, 300);
  const file = join(f.root, 'session', 'live-watch.local.json');
  assert.equal(a.readLocalPRWatch(f.work).watchId, watch.watchId);
  const snapshot = loadWorkflow(f.work).snapshot;
  assert.equal(snapshot.revision, 1);
  const journal = Object.values(a.localPRWatchActions(f.work, watch, { scheduling: 'unavailable' }));
  assert.ok(JSON.stringify(journal).includes('manual-only'));
  assert.equal(a.prepareLocalPRWait(f.work, f.threadId, f.key, now).generation, watch.generation);
  const before = treeBytes(f.root);
  assert.equal(a.localPRWatchActions(f.work, watch, { scheduling: 'available' }).actions[0].kind, 'read-pr');
  assert.deepEqual(treeBytes(f.root), before);
  const lost = a.reconcileLocalPRSchedules(f.work, watch, [], false);
  assert.equal(lost.actions.some((action: any) => action.kind === 'register-schedule'), false);
  assert.equal(lost.continuation, 'manual-only');
  const discovered = a.reconcileLocalPRSchedules(f.work, watch,
    [{ id: 123, workKey: f.key, key: { watchId: watch.watchId, generation: watch.generation } }], true);
  assert.equal(discovered.continuation, 'scheduled');
  assert.equal(discovered.actions.some((action: any) => action.kind === 'register-schedule'), false);
  const empty = a.reconcileLocalPRSchedules(f.work, watch, [], true);
  assert.equal(empty.actions[0].kind, 'register-schedule');
  const invalid = { ...watch, schemaVersion: 99 };
  writeFileSync(file, JSON.stringify(invalid));
  assert.throws(() => a.readLocalPRWatch(f.work), /version|watch/i);
});
it('local watch cadence, generation, missing-schedule reconciliation and actionable reset remain five-to-sixty', async () => {
  const a = await api(), f = localPRFixture();
  let watch = a.prepareLocalPRWait(f.work, f.threadId, f.key, new Date('2026-11-07T12:00:00Z'));
  const original = watch;
  for (let i = 0; i < 13; i++) {
    if (watch.status === 'preparing') watch = a.bindLocalPRSchedule(f.work, watch, 100 + i);
    watch = a.enterLocalPRCheck(f.work, watch);
    watch = a.finishLocalPRCheck(f.work, watch, null, new Date(`2026-11-07T${String(13 + Math.floor(i / 4)).padStart(2, '0')}:00:00Z`));
    assert.equal(watch.intervalSeconds, Math.min(600 + i * 300, 3600));
  }
  assert.throws(() => a.bindLocalPRSchedule(f.work, original, 99), { code: 'ASDF_LIVE_STALE' });
  watch = a.suspendLocalPRWatch(f.work, watch);
  assert.equal(watch.intervalSeconds, 300);
  assert.equal(watch.lastSuccessfulCheckAt, null);
  watch = a.prepareLocalPRWait(f.work, f.threadId, f.key);
  const generation = watch.generation;
  watch = a.enterLocalPRCheck(f.work, watch);
  watch = a.finishLocalPRCheck(f.work, watch, null, new Date(), true);
  assert.equal(watch.generation, generation + 1);
  assert.equal(watch.intervalSeconds, 300);
  assert.equal(watch.status, 'preparing');
});
it('resume requires fresh complete source/current PR and generation before returning eligibility', async () => {
  const a = await api(), f = localPRFixture();
  let watch = a.prepareLocalPRWait(f.work, f.threadId, f.key);
  const target = watch.target;
  const observation = proofFixture(f.root, 'watch-pr-observation.json', {
    schemaVersion: 2, kind: 'local-pr-watch-observation', workKey: f.key, key: { watchId: watch.watchId, generation: watch.generation },
    target, observedAt: new Date().toISOString(), complete: true, source: { kind: 'provider-result', id: 'fixture-read', complete: true },
    pr: { provider: 'ado', repository: target.repository, id: 71, sourceHead: target.sourceHead, status: 'active' } });
  const before = treeBytes(f.root);
  const resumed = a.validateLocalPRResume(f.work, watch, observation);
  assert.equal(resumed.status, 'validated');
  assert.equal(resumed.mergeAuthorized, false);
  assert.deepEqual(treeBytes(f.root), before);
  const originalSource = JSON.parse(readFileSync(observation.path, 'utf8'));
  for (const pr of [null, { ...originalSource.pr, id: 72 }, { ...originalSource.pr, sourceHead: 'a'.repeat(40) }]) {
    const wrong = proofFixture(f.root, 'wrong-pr.json', { ...originalSource, pr });
    assert.throws(() => a.validateLocalPRResume(f.work, watch, wrong), { code: 'ASDF_LIVE_TARGET_CHANGED' });
  }
  const incomplete = proofFixture(f.root, 'incomplete-pr.json', { ...originalSource, complete: false });
  assert.throws(() => a.validateLocalPRResume(f.work, watch, incomplete), { code: 'ASDF_LIVE_TARGET_CHANGED' });
  watch = a.enterLocalPRCheck(f.work, watch);
  watch = a.finishLocalPRCheck(f.work, watch, observation, new Date());
  assert.ok(watch.lastSuccessfulCheckAt);
  const oldGeneration = { ...watch, generation: watch.generation - 1 };
  assert.throws(() => a.validateLocalPRResume(f.work, oldGeneration, observation), { code: 'ASDF_LIVE_STALE' });
  const file = join(f.root, 'work.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  // A restored historical projection with no journal is separately validated.
  const other = localPRFixture();
  const otherWatch = a.prepareLocalPRWait(other.work, other.threadId, other.key);
  assert.throws(() => a.validateLocalPRResume(other.work, otherWatch, observation), /work|target|generation/i);
  assert.throws(() => a.prepareLocalPRWait(other.work, other.threadId, f.key), /root|relation/i);
  assert.equal(raw.delivery.prId, 71);
  process.env.ASDF_SETTINGS = f.ctx.settings;
  const currentSource = proofFixture(f.root, 'current-generation-pr.json', { ...originalSource,
    key: { watchId: watch.watchId, generation: watch.generation }, observedAt: new Date().toISOString() });
  writeFileSync(join(f.ctx.workspace, 'source.txt'), 'changed real PR source\n');
  git('-C', f.ctx.workspace, 'add', '.');
  git('-C', f.ctx.workspace, 'commit', '-qm', 'Changed fixture PR source');
  assert.throws(() => a.validateLocalPRResume(f.work, watch, currentSource), { code: 'ASDF_LIVE_TARGET_CHANGED' });
});
