import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, mock } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { git } from './helpers.ts';
import { newItem, getItem, itemPath, setItem, setItemStage } from '../scripts/lib/items.ts';
import { invokeSignals } from '../scripts/lib/signals.ts';
import { newContext, runCli, providerSnapshotFixture, designPublicationFixture, designDriverFixture, independentNodeTests } from './helpers.ts';
import { fixtureItem, fixtureStage, governingFixture } from './helpers.ts';
import { designTarget } from '../scripts/lib/approval.ts';
import { consumeDesignFeedback, publishDesignRequest, observeDesignDriver } from '../scripts/lib/liveContinuation.ts';
import { runEngine } from '../scripts/lib/engine.ts';
import { fingerprint } from '../scripts/lib/engineEvidence.ts';
import { randomUUID } from 'node:crypto';
import { applyEngineEvent } from '../scripts/lib/engine.ts';
import { adapterEvent, captureAdapterSource } from '../scripts/lib/engineAdapters.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { prepareLiveWait, suspendLiveWatch } from '../scripts/lib/liveContinuation.ts';
import { writeLiveWatch } from '../scripts/lib/liveWatch.ts';
import { newItemWorktree } from './helpers.ts';
import { runBaseline, taskDone, runVerificationCommand } from '../scripts/lib/sdd.ts';

function receipt(root: string, name: string, value: unknown) {
  const path = join(root, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  return fingerprint(path);
}

function parent() {
  newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Authority' });
  return join(itemPath(42)!, 'state.json');
}

it('generic public and command patches refuse every authority container and unregistered value without writing', () => {
  const file = parent(), before = readFileSync(file, 'utf8');
  for (const patch of [
    { hld: { approvedAt: '2026-11-07T12:00:00Z' } }, { hld: null }, { hld: [] },
    { ado: { hldOwned: true } }, { ado: null }, { repo: { baseline: { passed: true } } },
    { org: 'another' }, { project: 'Another' }, { kind: 'feature' }, { type: 'Feature' },
    { slug: 'renamed' }, { schemaVersion: 1 }, { blocker: null }, { route: 'small' },
    { size: 'one' }, { profile: 'express' }, { stage: 'done' }, { resumeStage: 'done' },
    { stats: { questionRounds: 200 } }, { 'hld.approvedAt': '2026-11-07T12:00:00Z' },
    { unknown: 'value' }, { title: null }, { title: [] }, { title: { text: 'Escaped' } },
  ]) {
    assert.throws(() => setItem(42, patch), /typed|display|title|registered/i, JSON.stringify(patch));
    const input = join(itemPath(42)!, 'patch-input.json');
    writeFileSync(input, JSON.stringify(patch));
    assert.equal(runCli('item-set', '-Id', '42', '-File', input).code, 1, JSON.stringify(patch));
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  assert.equal(setItem(42, { title: 'Renamed' }).title, 'Renamed');
  assert.equal(getItem(42).slug, 'authority');
});

it('source-bound legacy signals adopt through one journal and replay one stage counter', () => {
  const file = parent();
  const input = {
    schemaVersion: 2, kind: 'provider-observation', subject: { kind: 'work', key: 'ado:contoso:42' },
    provider: 'ado', target: { org: 'contoso', id: 42 }, revision: 7,
    observedAt: '2026-11-07T12:00:00Z', complete: true,
    signals: { workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress', parentId: null } },
  };
  assert.equal(invokeSignals(42, input).to, 'new');
  const workflow = JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8'));
  assert.equal(workflow.revision, 1);
  assert.equal(getItem(42).stage, 'new');
  const beforeReplay = readFileSync(file, 'utf8');
  assert.equal(invokeSignals(42, input).to, 'new');
  assert.equal(readFileSync(file, 'utf8'), beforeReplay);
  assert.equal(JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8')).revision, 1);
  assert.equal(readdirSync(join(itemPath(42)!, 'engine', 'transitions')).length, 1);
});
it('a new label for the same remaining stages keeps a pre-engine item\'s plan identity', () => {
  parent();
  const status = () => {
    const r = runEngine(['status', '-Work', 'ado:contoso:42']);
    assert.equal(r.exitCode, 0, r.output); return JSON.parse(r.output);
  };
  const before = status();
  assert.equal(before.planMode, 'legacy');
  const observed = invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } }, '2026-11-07T12:00:00Z'));
  assert.equal(observed.to, 'new');
  const after = status();
  assert.equal(after.revision, 1);
  assert.equal(after.graphHash, before.graphHash, 'tickets issued before the label change stay valid');
});
it('non-checkout signal observation preparation and adoption do not require unrelated executable guidance', () => {
  const context = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Observed only' });
  assert.equal(runCli('item-repo', '-Id', '42', '-Name', 'Storage').code, 0);
  const work = resolveWork('ado:contoso:42');
  assert.equal(work.repository?.checkout ?? null, null, 'observation fixture has a repository binding, not a recorded checkout');
  const config = join(context.context, 'workflow-config.json'), moved = join(context.src, 'moved-observation-source');
  for (const [index, unavailable] of ['unsupported-config', 'malformed-config', 'moved-workspace'].entries()) {
    if (unavailable === 'moved-workspace') fs.renameSync(context.workspace, moved);
    else writeFileSync(config, unavailable === 'unsupported-config' ? '{"schemaVersion":1,"ruleMemberships":[]}' : '{invalid');
    try {
      const observed = invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } }, `2026-11-07T18:0${index}:00Z`));
      assert.equal(observed.processed, true);
    } finally {
      if (unavailable === 'moved-workspace') fs.renameSync(moved, context.workspace);
      else fs.rmSync(config);
    }
  }
  assert.equal(getItem(42).stage, 'new');
});

it('a legacy BOM-prefixed record remains readable and keeps its original version through a public update', () => {
  const path = parent(), original = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, '\uFEFF' + JSON.stringify({ ...original, schemaVersion: 1, hld: { ...original.hld, opaque: 'keep' } }));
  const result = setItem(42, { title: 'Updated display' });
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.hld.opaque, 'keep');
  assert.equal(result.title, 'Updated display');
});

it('actual observation order compares instants rather than the spelling of timezone offsets', () => {
  parent();
  invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: true, stateCategory: 'InProgress' } }, '2026-11-07T08:00:00+01:00'));
  const result = invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } }, '2026-11-07T12:30:00+06:00'));
  assert.equal(result.to, 'new');
  assert.equal(result.reason, null);
  assert.equal(getItem(42).stage, 'new');
  invokeSignals(42, providerSnapshotFixture(42, { workItem: { assignedToMe: false, stateCategory: 'InProgress' } }, '2026-11-07T07:05:00Z'));
  assert.equal(JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8')).authority.assignedToMe, false);
});

it('an identical actual design publication replays its original journal instead of failing a stale preflight', () => {
  parent();
  fixtureItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvalRequestedAt: '2026-11-07T06:00:00Z' } });
  fixtureStage(42, 'answers-received');
  governingFixture(42);
  const target = designTarget(getItem(42))!, time = '2026-11-07T08:00:00Z';
  const source = designPublicationFixture(42, target, 2, time);
  const first = publishDesignRequest(42, '', target, 2, time, source);
  const bytes = readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8');
  assert.deepEqual(publishDesignRequest(42, '', target, 2, time, source), first);
  assert.equal(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8'), bytes);
});

it('a design driver change requires its original scoped choice rather than a worker mode assertion', () => {
  parent();
  fixtureItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvalRequestedAt: '2026-11-07T06:00:00Z' } });
  fixtureStage(42, 'awaiting-approval');
  governingFixture(42);
  assert.throws(() => observeDesignDriver(42, '', 'shared'), { code: 'ASDF_ENGINE_TYPED_OPERATION_REQUIRED' });
  const source = designDriverFixture(42, 'shared');
  assert.equal(observeDesignDriver(42, '', 'shared', source).hld.designDriver, 'shared');
  const file = join(itemPath(42)!, 'workflow.json'), bytes = readFileSync(file, 'utf8');
  observeDesignDriver(42, '', 'shared', source);
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

it('a complete child snapshot must include every recorded actual child', () => {
  parent();
  fixtureItem(42, { kind: 'feature', type: 'Feature', ado: { pbis: [{ id: 51, waitsFor: [] }, { id: 52, waitsFor: [] }] } });
  fixtureStage(42, 'awaiting-pbis');
  assert.throws(() => invokeSignals(42, providerSnapshotFixture(42, { pbis: [{ id: 51, stateCategory: 'Completed' }] })), { code: 'ASDF_ENGINE_CHILDREN_REQUIRED' });
  assert.equal(getItem(42).stage, 'awaiting-pbis');
});

it('legacy stage syntax with missing actual authority names the typed correction, never succeeds', () => {
  parent();
  for (const stage of ['tracked', 'approved', 'awaiting-answers', 'awaiting-approval', 'implementing', 'pr-open', 'awaiting-pbis', 'done']) {
    assert.throws(() => setItemStage(42, stage), /engine|typed|source|publication|evidence/i, stage);
    assert.equal(getItem(42).stage, 'tracked');
  }
});

for (const schemaVersion of [1, 2]) it(`receipt-only legacy version ${schemaVersion} stays pure and consumes only original source-bound feedback`, () => {
  parent();
  const root = itemPath(42)!;
  fixtureItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvalRequestedAt: '2026-11-07T11:00:00Z' } });
  fixtureStage(42, 'awaiting-approval');
  const target = designTarget(getItem(42))!, feedbackId = randomUUID();
  governingFixture(42);
  const proof = receipt(root, `live-interactions\\${feedbackId}.json`, {
    schemaVersion, interactionId: feedbackId, itemId: 42, key: { watchId: randomUUID(), generation: 2 },
    kind: 'feedback', target, receivedAt: '2026-11-07T12:00:00Z', author: 'Reviewer', summary: 'Fix the contract',
    recordedCommentId: 301, status: 'recorded',
  });

  const stateBefore = readFileSync(join(root, 'state.json'), 'utf8'), receiptBefore = readFileSync(proof.path, 'utf8');
  const next = runEngine(['next', '-Work', 'ado:contoso:42']);
  assert.equal(next.exitCode, 0);
  assert.equal(JSON.parse(next.output).kind, 'reconcile');
  assert.equal(readFileSync(join(root, 'state.json'), 'utf8'), stateBefore);
  assert.equal(readFileSync(proof.path, 'utf8'), receiptBefore);
  assert.throws(() => setItemStage(42, 'approved'), { code: 'ASDF_DESIGN_REVISION_PENDING' });
  const repaired = runEngine(['recover', '-Work', 'ado:contoso:42']);
  assert.equal(repaired.exitCode, 0, repaired.output);
  assert.equal(getItem(42).stage, 'answers-received');
  assert.equal(getItem(42).hld.pendingFeedback.feedbackId, feedbackId);
  const output = receipt(root, 'hld.md', '# Revised design\nThe actual contract was corrected.\n');
  const summary = 'Corrected the draft contract';
  const capture = receipt(root, 'resolution-capture.json', {
    schemaVersion: 2, kind: 'feedback-resolution-capture', subject: { kind: 'work', key: 'ado:contoso:42' },
    feedbackId, target, runId: 'resolution-run', observedAt: '2026-11-07T12:01:00Z', status: 'completed',
    outputs: [output], finalMessage: { id: 'result-1', text: JSON.stringify({ summary, feedbackId, outputs: [output] }) },
  });
  const resolution = receipt(root, 'resolution.json', {
    schemaVersion: 2, kind: 'feedback-resolution', subject: { kind: 'work', key: 'ado:contoso:42' }, feedbackId, target,
    receipt: proof, summary, outputs: [output],
    source: { kind: 'host-run', runId: 'resolution-run', observedAt: '2026-11-07T12:01:00Z', status: 'completed', capture },
  });
  const consumed = consumeDesignFeedback(42, '', feedbackId, summary, resolution);
  assert.ok(consumed.consumedAt);
  const workflow = JSON.parse(readFileSync(join(root, 'workflow.json'), 'utf8'));
  assert.equal(workflow.revision, 3);
  assert.ok(workflow.feedbackMarkers[feedbackId].consumedAt);
  assert.equal(JSON.parse(readFileSync(proof.path, 'utf8')).schemaVersion, schemaVersion);
  const replay = consumeDesignFeedback(42, '', feedbackId, summary, resolution);
  assert.equal(replay.consumedAt, consumed.consumedAt);
  assert.equal(JSON.parse(readFileSync(join(root, 'workflow.json'), 'utf8')).revision, 3);
});

it('typed actual child/task adoption and design closure never require a generic authority patch', () => {
  parent();
  const work = resolveWork('ado:contoso:42');
  const source = captureAdapterSource(work, {
    schemaVersion: 2, kind: 'provider-relation-result', subject: { kind: 'work', key: work.key },
    role: 'hld', provider: 'ado', observedAt: '2026-11-07T12:00:00Z', complete: true, resultId: 'tool-result-hld-43',
    workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' },
    records: [{ id: 43, org: 'contoso', project: 'Storage', type: 'Task', parentId: 42, assignedToMe: true }],
  });
  const adopted = adapterEvent(work, 'work-relation', { role: 'hld', source }, 'adopt-hld-43');
  applyEngineEvent(work, adopted);
  assert.equal(getItem(42).ado.hldId, 43);
  assert.equal(getItem(42).ado.hldOwned, true);
  assert.equal(JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8')).revision, 1);
  applyEngineEvent(work, adopted);
  assert.equal(JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8')).revision, 1);
  const closure = captureAdapterSource(work, {
    schemaVersion: 2, kind: 'design-closure', subject: { kind: 'work', key: work.key }, designId: 43,
    org: 'contoso', project: 'Storage', parentId: 42, assignedToMe: true, stateCategory: 'Completed',
    stateChangedAt: '2026-11-07T12:01:00Z',
    source: { kind: 'provider-result', id: 'actual-closure', complete: true, observedAt: '2026-11-07T12:01:00Z' },
  });
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'close', source: closure }, 'close-43'));
  assert.equal(getItem(42).hld.closedAt, '2026-11-07T12:01:00Z');
  assert.equal(getItem(42).stage, 'tracked');
});

it('actual shared-design adoption binds the other recorded owner without granting proxy ownership', () => {
  parent();
  newItem({ id: 41, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Design owner' });
  fixtureItem(41, { ado: { hldId: 43, hldOwned: true } });
  const work = resolveWork('ado:contoso:42');
  const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'provider-relation-result', subject: { kind: 'work', key: work.key },
    role: 'hld', provider: 'ado', observedAt: '2026-11-07T12:00:00Z', complete: true, resultId: 'actual-shared-design',
    workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' },
    records: [{ id: 43, org: 'contoso', project: 'Storage', type: 'Task', parentId: 41, assignedToMe: true }] });
  applyEngineEvent(work, adapterEvent(work, 'work-relation', { role: 'hld', source }));
  assert.equal(getItem(42).ado.hldId, 43);
  assert.equal(getItem(42).ado.hldOwned, false);
  assert.equal(getItem(41).ado.hldOwned, true);
});

it('recording existing Feature children updates both workflow children and dependency records', () => {
  newContext();
  newItem({ id: 50, org: 'contoso', project: 'Storage', kind: 'feature', type: 'Feature', title: 'Existing children' });
  fixtureStage(50, 'awaiting-pbis');
  const work = resolveWork('ado:contoso:50');
  const source = captureAdapterSource(work, {
    schemaVersion: 2, kind: 'provider-relation-result', subject: { kind: 'work', key: work.key }, role: 'children',
    provider: 'ado', observedAt: '2026-12-04T02:00:00Z', complete: true, resultId: 'read-existing-children',
    workItem: { id: 50, assignedToMe: true, stateCategory: 'InProgress' },
    records: [
      { id: 51, org: 'contoso', project: 'Storage', type: 'User Story', parentId: 50, assignedToMe: true, stateCategory: 'Completed', waitsFor: [] },
      { id: 52, org: 'contoso', project: 'Storage', type: 'User Story', parentId: 50, assignedToMe: true, stateCategory: 'Proposed', waitsFor: [51] },
    ],
  });
  const event = adapterEvent(work, 'work-relation', { role: 'children', source }, 'record-existing-children');
  applyEngineEvent(work, event);
  const snapshot = JSON.parse(readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.deepEqual(snapshot.children?.ids, [51, 52]);
  assert.equal(snapshot.children.completed, false);
  assert.deepEqual(getItem(50).ado.pbis, [{ id: 51, waitsFor: [] }, { id: 52, waitsFor: [51] }]);
  applyEngineEvent(work, event);
  assert.equal(JSON.parse(readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8')).revision, snapshot.revision);
});

it('a newer actual design reopening is not erased by an older task-result source', () => {
  parent();
  fixtureItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvedAt: '2026-11-07T06:00:00Z', closedAt: '2026-11-07T06:01:00Z' } });
  fixtureStage(42, 'approved');
  const work = resolveWork('ado:contoso:42');
  const result = (operation: string, stateCategory: string, observedAt: string) => captureAdapterSource(work, {
    schemaVersion: 2, kind: 'provider-task-result', subject: { kind: 'work', key: work.key }, operation,
    resultId: `actual-${operation}`, observedAt, complete: true,
    task: { id: 43, org: 'contoso', project: 'Storage', parentId: 42, assignedToMe: true, stateCategory, stateChangedAt: observedAt },
  });
  applyEngineEvent(work, adapterEvent(work, 'task-effect', { source: result('reopened', 'InProgress', '2026-11-07T08:00:00+01:00') }));
  assert.equal(getItem(42).hld.closedAt, null);
  applyEngineEvent(work, adapterEvent(work, 'task-effect', { source: result('closed', 'Completed', '2026-11-07T12:30:00+06:00') }));
  assert.equal(getItem(42).hld.closedAt, null);
  assert.equal(getItem(42).stage, 'answers-received');
});

it('live watch adapters journal generations without changing the design or exposing a raw public writer', () => {
  parent();
  fixtureItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvalRequestedAt: '2026-11-07T11:00:00Z' } });
  fixtureStage(42, 'awaiting-approval');
  const prepared = prepareLiveWait(42, '', randomUUID(), 42);
  assert.equal(JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8')).revision, 1);
  const suspended = suspendLiveWatch(42, prepared, '');
  assert.equal(suspended.generation, 2);
  assert.equal(JSON.parse(readFileSync(join(itemPath(42)!, 'workflow.json'), 'utf8')).revision, 2);
  assert.equal(getItem(42).stage, 'awaiting-approval');
  assert.throws(() => writeLiveWatch(42, { ...suspended, generation: 99 }), /typed|operation/i);
});

it('actual baseline and task test results use the same journal without asserting stage completion', () => {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Execution' });
  const { repo, base } = newItemWorktree(ctx, 42);
  const baseline = runBaseline(42, '', 'node -e "process.exit(0)"');
  assert.equal(baseline.recorded, true);
  const root = itemPath(42)!;
  assert.equal(JSON.parse(readFileSync(join(root, 'workflow.json'), 'utf8')).revision, 2);
  const done = taskDone(42, 1, base, repo, 'node -e "process.exit(0)"', '');
  assert.equal(done.recorded, true);
  assert.equal(JSON.parse(readFileSync(join(root, 'workflow.json'), 'utf8')).revision, 3);
  assert.equal(getItem(42).stage, 'tracked');
  assert.match(readFileSync(join(root, 'sdd', 'ledger.md'), 'utf8'), /Task 1: complete/);
});

it('checkout binding revalidates the actual HEAD inside its commit guard', () => {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Guarded checkout' });
  const { repo } = newItemWorktree(ctx, 42), original = fs.renameSync;
  let changed = false;
  const patched = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    const result = Reflect.apply(original, fs, args);
    if (!changed && String(args[1]).endsWith('.operation-guard')) {
      changed = true;
      writeFileSync(join(repo, 'changed.txt'), 'actual concurrent checkout change\n');
      git('-C', repo, 'add', '.');
      git('-C', repo, 'commit', '-qm', 'actual concurrent change');
    }
    return result;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => recordWorkCheckout(resolveWork('ado:contoso:42'), repo, 'Use this actual checkout'), { code: 'ASDF_ENGINE_EXECUTION_CHANGED' }); }
  finally { patched.mock.restore(); syncBuiltinESMExports(); assert.equal(changed, true); }
});

it('execution evidence tests really run in a fixture child process rather than inheriting the parent test-runner tag', () => {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Executable evidence' });
  const { repo, base } = newItemWorktree(ctx, 42);
  writeFileSync(join(repo, 'failure.test.mjs'), "import { test } from 'node:test'; test('actual failing acceptance', () => { throw new Error('actual failure'); });\n");
  runBaseline(42, '', 'node -e "process.exit(0)"');
  const work = resolveWork('ado:contoso:42');
  const result = independentNodeTests(() => runVerificationCommand(work, base, 'node --test failure.test.mjs', join('evidence', 'actual-failure.log')));
  assert.equal(result.exitCode, 1);
  assert.equal(result.recorded, false);
  assert.match(readFileSync(result.log, 'utf8'), /actual failing acceptance/);
});

it('actual local child effects retain WorkRefs without numeric aliases or profile-name container inference', () => {
  newContext();
  const parent = createLocalWork({ title: 'Local parent', profile: 'feature' });
  const child = createLocalWork({ title: 'Local child', parent: parent.ref });
  const source = captureAdapterSource(parent, {
    schemaVersion: 2, kind: 'local-relation-result', subject: { kind: 'work', key: parent.key }, role: 'children',
    resultId: 'actual-local-child-result', observedAt: '2026-11-07T12:00:00Z', complete: true,
    records: [{ key: child.key, parent: parent.ref }],
  });
  applyEngineEvent(parent, adapterEvent(parent, 'work-relation', { role: 'children', source }, 'local-child-adoption'));
  const raw = JSON.parse(readFileSync(join(parent.artifactRoot, 'work.json'), 'utf8'));
  assert.deepEqual(raw.relations.children, [child.ref]);
  assert.equal(raw.ado, undefined);
  const workflow = JSON.parse(readFileSync(join(parent.artifactRoot, 'workflow.json'), 'utf8'));
  assert.equal(workflow.children, null);
  assert.equal(workflow.plan.executionMode, undefined);
});
