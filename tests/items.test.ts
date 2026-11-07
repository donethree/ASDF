import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { getItem, itemPath, newItem, setItem, setItemStage, slugify } from '../scripts/lib/items.ts';
import { newContext, fixtureItem, fixtureStage, providerSnapshotFixture, governingFixture, questionPublicationFixture, blockerPublicationFixture, proofFixture, type TestContext } from './helpers.ts';
import { resolveWork } from '../scripts/lib/work.ts';
import { adapterEvent, captureAdapterSource } from '../scripts/lib/engineAdapters.ts';
import { applyEngineEvent } from '../scripts/lib/engine.ts';
import { invokeSignals } from '../scripts/lib/signals.ts';

const NOW = '2026-10-20T12:00:00Z';

function newParent(id: number, title = 'T') {
  return newItem({ org: 'contoso', project: 'Storage', id, kind: 'parent', type: 'Product Backlog Item', title, now: NOW });
}

function newTask(id: number, title: string) {
  return newItem({ org: 'contoso', project: 'Storage', id, kind: 'task', type: 'Task', title });
}

describe('slugify', () => {
  it('lower-cases and puts dashes between words', () => {
    assert.equal(slugify('Add CSV export (v2)!'), 'add-csv-export-v2');
  });

  it('drops accents', () => {
    assert.equal(slugify('Ünïcödé — CSV'), 'unicode-csv');
  });

  it('stops at 40 characters, on a word boundary', () => {
    const slug = slugify('word '.repeat(20));
    assert.ok(slug.length <= 40);
    assert.doesNotMatch(slug, /-$/);
  });

  it('falls back to "item" when nothing is left', () => {
    assert.equal(slugify('!!!'), 'item');
  });
});

describe('items', () => {
  let ctx: TestContext;
  beforeEach(() => {
    ctx = newContext();
  });

  it('creates the folder layout at stage tracked', () => {
    const item = newParent(12345, 'Add CSV export');
    const folder = join(ctx.context, '12345-add-csv-export');
    for (const part of ['state.json', 'diagrams', 'reviews']) assert.ok(existsSync(join(folder, part)), part);
    assert.equal(item.stage, 'tracked');
    assert.equal(item.schemaVersion, 2);
    assert.equal(item.stats.stageEnteredAt.tracked, NOW);
    assert.equal(item.ado.hldOwned, false);
    assert.deepEqual(Object.keys(item.repo), ['name', 'org', 'project', 'clonePath', 'worktreePath', 'branch']);
    assert.equal(item.size, null);
    assert.deepEqual(item.ado.pbis, []);
  });

  it('tracks a Feature, with no branch', () => {
    const feature = newItem({ org: 'contoso', project: 'Storage', id: 50, kind: 'feature', type: 'Feature', title: 'Move subscription files' });
    assert.equal(feature.kind, 'feature');
    assert.equal(feature.repo.branch, null);
  });

  it('moves a Feature through its own stages', () => {
    newItem({ org: 'contoso', project: 'Storage', id: 50, kind: 'feature', type: 'Feature', title: 'Move subscription files' });
    fixtureStage(50, 'approved');
    const work = resolveWork('ado:contoso:50');
    const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'provider-relation-result', subject: { kind: 'work', key: work.key },
      role: 'children', provider: 'ado', observedAt: NOW, complete: true, resultId: 'created-child-51',
      workItem: { id: 50, assignedToMe: true, stateCategory: 'InProgress' },
      records: [{ id: 51, org: 'contoso', project: 'Storage', type: 'User Story', parentId: 50, assignedToMe: true }] });
    applyEngineEvent(work, adapterEvent(work, 'work-relation', { role: 'children', source }));
    assert.equal(getItem(50).stage, 'awaiting-pbis');
    assert.equal(invokeSignals(50, providerSnapshotFixture(50, { pbis: [{ id: 51, stateCategory: 'Completed' }] }, NOW)).to, 'pbis-done');
  });

  it('rejects an unknown kind', () => {
    const epic = { org: 'contoso', project: 'Storage', id: 60, kind: 'epic', type: 'Epic', title: 'Too big' };
    assert.throws(() => newItem(epic), { code: 'ASDF_BAD_ARGUMENT', message: /parent, task or feature/ });
  });

  it('is idempotent, and keeps the folder when the title changes', () => {
    newParent(12345, 'Add CSV export');
    newParent(12345, 'Renamed');
    assert.deepEqual(readdirSync(ctx.context).filter((name) => name.startsWith('12345-')), ['12345-add-csv-export']);
    assert.match(itemPath(12345) ?? '', /12345-add-csv-export$/);
  });

  it('does not confuse item 123 with item 12345', () => {
    newParent(12345);
    assert.equal(itemPath(123), null);
  });

  it('counts actual question publications and remembers the stage to resume', () => {
    newParent(1);
    fixtureItem(1, { ado: { hldId: 2, hldOwned: true } });
    governingFixture(1);
    const work = resolveWork('ado:contoso:1');
    const source = questionPublicationFixture(1, NOW);
    const publication = adapterEvent(work, 'design-operation', { operation: 'question', source }, 'actual-round-1');
    applyEngineEvent(work, publication);
    assert.equal(getItem(1).stats.questionRounds, 1);
    applyEngineEvent(work, publication);
    assert.equal(getItem(1).stats.questionRounds, 1);
    const block = blockerPublicationFixture(1, 'build broken', 1, NOW);
    applyEngineEvent(work, adapterEvent(work, 'blocker-result', { source: block }));
    const request = proofFixture(itemPath(1)!, 'pause-request.json', { schemaVersion: 2, kind: 'human-request',
      subject: { kind: 'work', key: work.key }, request: 'pause', source: { kind: 'host-message', role: 'user',
        sessionId: 'test-session', messageId: 'pause-1', text: 'Pause this work', observedAt: NOW } });
    applyEngineEvent(work, adapterEvent(work, 'pause', { reason: 'build broken', source: request }));
    const paused = getItem(1);
    assert.equal(paused.resumeStage, 'awaiting-answers');
    assert.equal(paused.lastReason, 'build broken');
    applyEngineEvent(work, adapterEvent(work, 'resume', {}));
    assert.equal(getItem(1).resumeStage, null);
    assert.equal(getItem(1).stage, 'awaiting-answers');
  });

  it('rejects an unknown stage', () => {
    newParent(1);
    assert.throws(() => setItemStage(1, 'bogus'), { code: 'ASDF_STAGE_UNKNOWN' });
  });

  it('names the branch user/<userName>/<id>-<slug>', () => {
    assert.equal(newParent(12345, 'Add CSV export').repo.branch, 'user/jdoe/12345-add-csv-export');
  });

  it('refuses an id that another org already uses', () => {
    newParent(30);
    const otherOrg = { org: 'fabrikam', project: 'Web', id: 30, kind: 'parent', type: 'User Story', title: 'Other org' };
    assert.throws(() => newItem(otherOrg), { code: 'ASDF_ID_CLASH' });
    assert.equal(newParent(30).org, 'contoso');
  });

  it('records the blocker comment time, work item and reason when blocking', () => {
    newParent(1);
    fixtureStage(1, 'implementing');
    const work = resolveWork('ado:contoso:1');
    const event = adapterEvent(work, 'blocker-result', { source: blockerPublicationFixture(1, 'no clone', 1, NOW) });
    assert.deepEqual(setItemStage(1, 'blocked', 'no clone', null, NOW, event).blocker, { workItemId: 1, commentAt: NOW, reason: 'no clone' });
    const another = adapterEvent(work, 'blocker-result', { source: blockerPublicationFixture(1, 'x', 77, NOW) });
    assert.equal(setItemStage(1, 'blocked', 'x', 77, NOW, another).blocker.workItemId, 77);
  });

  it('requires a reason to block', () => {
    newParent(1);
    assert.throws(() => setItemStage(1, 'blocked'), { code: 'ASDF_REASON_REQUIRED' });
  });

  it('refuses to track a task ASDF created or adopted for another item', () => {
    newParent(1);
    fixtureItem(1, { ado: { hldId: 501, reviewId: 502, implIds: [503, 504] } });
    for (const ownTask of [501, 502, 504]) {
      assert.throws(() => newTask(ownTask, 'HLD: T'), { code: 'ASDF_OWN_TASK' }, String(ownTask));
    }
    assert.equal(itemPath(501), null);
    assert.equal(newTask(505, 'Other').stage, 'tracked');
  });

  it('updates display text but rejects authority patches without rewriting containers', () => {
    newParent(1);
    assert.throws(() => setItem(1, { ado: { hldId: 12346 } }), { code: 'ASDF_PATCH_FORBIDDEN_KEY' });
    setItem(1, { title: 'Display update' });
    const item = getItem(1);
    assert.equal(item.title, 'Display update');
    assert.equal(item.ado.hldId, null);
    assert.deepEqual(item.ado.implIds, []);
    assert.throws(() => setItem(1, { stage: 'done' }), { code: 'ASDF_PATCH_FORBIDDEN_KEY' });
  });

  for (const schemaVersion of [1, 2]) {
    it(`preserves version ${schemaVersion} and nested payloads when patching and moving an item`, () => {
      const original = newParent(1);
      const file = join(itemPath(1)!, 'state.json');
      writeFileSync(file, JSON.stringify({ ...original, schemaVersion, history: [{ schemaVersion: 1, title: 'Older request' }] }));
      assert.throws(() => setItem(1, { title: 'Renamed', schemaVersion: schemaVersion === 1 ? 2 : 1 }), { code: 'ASDF_PATCH_FORBIDDEN_KEY' });
      setItem(1, { title: 'Renamed' });
      invokeSignals(1, providerSnapshotFixture(1, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } }, NOW), NOW);
      const result = getItem(1);
      assert.equal(result.schemaVersion, schemaVersion);
      assert.equal(result.title, 'Renamed');
      assert.deepEqual(result.history, [{ schemaVersion: 1, title: 'Older request' }]);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).schemaVersion, schemaVersion);
      assert.equal(newParent(2).schemaVersion, 2);
    });
  }

  it('fails for an item that is not tracked', () => {
    assert.throws(() => getItem(999), { code: 'ASDF_ITEM_NOT_FOUND' });
  });
});
