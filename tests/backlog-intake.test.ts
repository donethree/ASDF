import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { newContext, newFolder, proofFixture, fixtureItem, sampleConfig } from './helpers.ts';
import { runEngine } from '../scripts/lib/engine.ts';
import { requestLocation, readSnapshot } from '../scripts/lib/engineStore.ts';
import { getItem, getItems, newItem } from '../scripts/lib/itemStore.ts';
import { setSettings, setConfig } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import type { EngineEvent } from '../scripts/lib/engineTypes.ts';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';

let seq = 0;
async function api() {
  assert.ok(existsSync(join(import.meta.dirname, '..', 'scripts', 'lib', 'backlogIntake.ts')),
    'normalized scoped intake must be implemented, not an ADO client');
  return await import('../scripts/lib/backlogIntake.ts');
}
function engine(root: string, op: string, body?: unknown, id?: string) {
  const result = runEngine(body === undefined ? [op, '-Request', id!]
    : [op, '-File', proofFixture(root, `input-${++seq}.json`, body).path]);
  if (result.exitCode) throw Object.assign(new Error(result.output), JSON.parse(result.output));
  return JSON.parse(result.output);
}
function event(root: string, id: string, kind: string, fields: object): EngineEvent {
  const s = readSnapshot(requestLocation(id))!, a = s.stages['create-work'] ?? s.stages['intake-confirmation'];
  assert.equal(s.plan.mode, 'request');
  if (s.plan.mode !== 'request') throw new Error('request fixture required');
  return { schemaVersion: 2, subject: s.subject, eventId: `event-${++seq}`, expectedRevision: s.revision,
    graphHash: s.plan.graphHash, stageId: a?.attemptId ? (s.stages['create-work'] === a ? 'create-work' : 'intake-confirmation') : 'workflow',
    attemptId: a?.attemptId ?? 'workflow', actionId: a?.actionId ?? 'workflow', kind, ...fields } as EngineEvent;
}
function user(text = 'Create exactly the item shown') {
  return { kind: 'host-message', sessionId: 'test-session', messageId: `user-${++seq}`, role: 'user', text,
    observedAt: '2026-11-08T07:00:00Z' };
}
function processFixture(scope: any, bugKind: 'parent' | 'task' = 'task') {
  return { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-process', observationId: `process-${++seq}`,
    revision: 12, observedAt: '2026-11-08T07:00:00Z', complete: true, connection: { id: 'arbitrary-host-connection', org: 'contoso' }, scope,
    source: { kind: 'mcp-result', callId: `read-process-${seq}` },
    levels: [{ id: 'portfolio', types: ['Feature'] }, { id: 'requirements', types: ['User Story', ...(bugKind === 'parent' ? ['Bug'] : [])] },
      { id: 'tasks', types: ['Task', ...(bugKind === 'task' ? ['Bug'] : [])] }],
    types: [
      { name: 'Feature', kind: 'feature', parent: { required: false, allowedTypes: [] }, requiredFields: [] },
      { name: 'User Story', kind: 'parent', parent: { required: false, allowedTypes: ['Feature'] }, requiredFields: [] },
      { name: 'Task', kind: 'task', parent: { required: true, allowedTypes: ['User Story'] }, requiredFields: ['Custom.Cost'] },
      { name: 'Bug', kind: bugKind, parent: { required: bugKind === 'task', allowedTypes: bugKind === 'task' ? ['User Story'] : ['Feature'] }, requiredFields: [] },
    ], areas: ['Storage\\Team'], iterations: ['Storage\\Sprint 1'],
    capabilities: { create: { id: 'host.create', fields: ['System.Title', 'System.AssignedTo', 'System.AreaPath', 'System.IterationPath', 'Custom.Cost'],
      parent: false }, linkParent: { id: 'host.link', relation: 'observed-parent-relation' } } };
}
function item(id = 81, type = 'User Story', assignedToMe = true) {
  return { org: 'contoso', project: 'Storage', id, revision: 4, type, title: 'Observed parent', parentId: null,
    assignee: assignedToMe ? 'jdoe@example.test' : 'another@example.test', assignedToMe,
    areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: {} };
}
function draft(type = 'Task', parent: any = item()) {
  return { levelId: type === 'User Story' ? 'requirements' : 'tasks', type, title: 'Intake from an idea', parent,
    assignee: 'jdoe@example.test', areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: type === 'Task' ? { 'Custom.Cost': 3 } : {} };
}
async function fixture() {
  const a = await api(), ctx = newContext();
  const scope = { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } };
  const opened = engine(ctx.context, 'open', { eventId: `open-${++seq}`, request: {
    title: 'Intake from an idea', tracking: 'ado', selection: { profile: 'bugfix', options: { delivery: 'pr', variant: 'full' } } } });
  const id = opened.directive.subject.id, root = requestLocation(id).root;
  const process = processFixture(scope), proof = proofFixture(root, 'process.json', process);
  return { a, ctx, scope, id, root, process, proof };
}
function preview(f: any, input = draft(), existing?: any) {
  const selected = existing ?? input.parent;
  const items = selected ? proofFixture(f.root, `items-${++seq}.json`, { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2',
    kind: 'backlog-items', connection: f.process.connection, scope: f.scope, observationId: `get-${seq}`,
    observedAt: '2026-11-08T07:00:00Z', complete: true, source: { kind: 'mcp-result', callId: `get-call-${seq}` }, items: [selected] }) : undefined;
  const source = proofFixture(f.root, `preview-${++seq}.json`, { schemaVersion: 2, kind: 'intake-preview',
    subject: { kind: 'request', id: f.id }, process: f.proof, ...(items ? { items } : {}), draft: existing ? { existing } : input });
  engine(f.root, 'observe', event(f.root, f.id, 'intake-preview', { source }));
  return engine(f.root, 'next', undefined, f.id);
}
function confirm(f: any, choice = 'create') {
  const d = engine(f.root, 'next', undefined, f.id);
  engine(f.root, 'start', d.ticket);
  const source = proofFixture(f.root, `decision-${++seq}.json`, { schemaVersion: 2, kind: 'human-decision',
    subject: d.subject, questionId: d.questionId, targetHash: d.target.hash, decision: choice, answer: choice, source: user(choice) });
  engine(f.root, 'decide', event(f.root, f.id, 'decision', { decision: choice, source }));
  return engine(f.root, 'next', undefined, f.id);
}
function startEffect(f: any) {
  const d = engine(f.root, 'next', undefined, f.id);
  assert.equal(d.kind, 'run-stage');
  engine(f.root, 'start', d.ticket);
  return d.ticket.effect;
}
function result(f: any, e: any, outcome: string, id: number | null, value: any) {
  const source = proofFixture(f.root, `result-${++seq}.json`, { schemaVersion: 2, kind: 'effect-observation',
    subject: e.subject, effectId: e.effectId, operation: e.operation, outcome, returnedId: id, result: value,
    source: { kind: 'provider-result', id: `actual-call-${seq}`, observedAt: '2026-11-08T07:01:00Z', complete: true } });
  engine(f.root, 'report', event(f.root, f.id, 'effect-result', { effectId: e.effectId, outcome, returnedId: id, source }));
  return source;
}

it('keeps configured scope roots and local work available after a source access failure', async () => {
  const a = await api(), ctx = newContext();
  const config: any = sampleConfig([ctx.workspace]);
  config.orgs[0].projects[0].watchScopes = [{ kind: 'team', team: 'Other Team' }, { kind: 'project', areaPaths: ['Storage\\Team'] }];
  setConfig(config);
  const roots = a.intakeRoots();
  assert.equal(roots.actions.at(-1)!.kind, 'local');
  assert.equal(roots.destinations.length, 2);
  const failure = a.unavailableScope(roots.destinations[0]!, { capability: 'read-backlog', connectionId: 'opaque', message: 'access denied' });
  assert.equal(failure.kind, 'unavailable');
  assert.equal(a.intakeRoots().destinations.length, 2);
  const root = newFolder('offline-intake');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  assert.deepEqual(a.intakeRoots().destinations, []);
  assert.equal(a.intakeRoots().actions[0]!.kind, 'local');
});

it('browses process-specific Bug levels with explicit breadcrumbs/page cursors and no membership filter', async () => {
  const f = await fixture();
  for (const kind of ['task', 'parent'] as const) {
    const process = processFixture(f.scope, kind);
    const request = f.a.browseRequest(process, kind === 'task' ? 'tasks' : 'requirements', [], 'page-2');
    const page = { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-page', observationId: 'page-2',
      request, connection: process.connection, observedAt: '2026-11-08T07:01:00Z', source: { kind: 'mcp-result', callId: 'read-2' },
      items: [{ ...item(95, 'Bug'), parentId: kind === 'task' ? 81 : null }], end: 'more', nextCursor: 'page-3' };
    const browser = f.a.browsePage(process, request, page);
    assert.equal(browser.items[0]!.type, 'Bug');
    assert.equal(browser.next!.cursor, 'page-3');
    assert.deepEqual(browser.request.breadcrumb, []);
    assert.equal('assignedToMe' in request, false);
    assert.throws(() => f.a.browsePage(process, { ...request, cursor: 'different' }, page), { code: 'ASDF_INTAKE_STALE' });
    assert.throws(() => f.a.browsePage(process, request, { ...page, connection: { ...process.connection, org: 'other' } }), { code: 'ASDF_INTAKE_SCOPE' });
  }
});

it('previews every creation field before a genuine selection and cancels without any effect', async () => {
  const f = await fixture(), d = preview(f);
  assert.equal(d.kind, 'ask');
  assert.deepEqual(d.choices, ['create', 'cancel']);
  const p = readSnapshot(requestLocation(f.id))!.plan as any;
  assert.equal(p.intake.preview.fields['Custom.Cost'], 3);
  assert.equal(p.intake.preview.parent.id, 81);
  assert.match(d.prompt, /jdoe@example.test/);
  assert.match(d.prompt, /Storage\\Sprint 1/);
  assert.equal(Object.keys(readSnapshot(requestLocation(f.id))!.effects).length, 0);
  confirm(f, 'cancel');
  assert.equal(engine(f.root, 'next', undefined, f.id).outcome, 'canceled');
  assert.equal(getItems().length, 0);
});

it('rejects incomplete capabilities, missing process fields and stale configured roots before mutation', async () => {
  const f = await fixture();
  assert.throws(() => f.a.creationPreview(f.process, { ...draft(), fields: {} }), { code: 'ASDF_INTAKE_FIELDS' });
  assert.throws(() => f.a.creationPreview({ ...f.process, capabilities: { create: { ...f.process.capabilities.create,
    fields: ['System.Title'] } } }, draft()), { code: 'ASDF_INTAKE_CAPABILITY' });
  assert.throws(() => f.a.creationPreview(f.process, draft('Task', { ...item(), type: 'Feature' })), { code: 'ASDF_INTAKE_PARENT' });
  assert.throws(() => f.a.creationPreview(f.process, draft('Task', null)), { code: 'ASDF_INTAKE_PARENT' });
  const config: any = sampleConfig([f.ctx.workspace]);
  config.orgs[0].projects[0].watchScopes = [{ kind: 'team', team: 'Changed' }];
  setConfig(config);
  assert.throws(() => preview(f), { error: 'ASDF_INTAKE_STALE' });
  assert.equal(Object.keys(readSnapshot(requestLocation(f.id))!.effects).length, 0);
});

it('composite creation preserves exact provider ID and reconciles an uncertain parent step before adoption', async () => {
  const f = await fixture();
  preview(f);
  confirm(f);
  let e = startEffect(f);
  assert.equal(e.operation, 'create-ado-work');
  assert.equal(e.inputs.fields['Custom.Cost'], 3);
  assert.equal(e.target.connectionId, 'arbitrary-host-connection');
  result(f, e, 'confirmed', 96, { ...item(96, 'Task'), title: 'Intake from an idea', fields: { 'Custom.Cost': 3 } });
  assert.equal(getItems().length, 0, 'partial creation is not completed enrollment');
  e = startEffect(f);
  assert.equal(e.operation, 'link-ado-parent');
  assert.equal(e.target.id, 96);
  result(f, e, 'uncertain', 96, null);
  const reconcile = engine(f.root, 'next', undefined, f.id);
  assert.equal(reconcile.kind, 'reconcile');
  assert.equal(reconcile.id, e.effectId);
  assert.equal(readSnapshot(requestLocation(f.id))!.effects[e.effectId]!.returnedId, 96);
  assert.throws(() => result(f, e, 'confirmed', 97, { ...item(97, 'Task'), parentId: 81 }), { error: 'ASDF_ENGINE_EFFECT' });
  result(f, e, 'confirmed', 96, { ...item(96, 'Task'), title: 'Intake from an idea', parentId: 81, fields: { 'Custom.Cost': 3 } });
  const adoption = startEffect(f);
  assert.equal(adoption.operation, 'adopt-ado-work');
  const adopted = f.a.adoptIntake(f.id);
  assert.equal(adopted.workKey, 'ado:contoso:96');
  assert.equal(getItem(96).ado.parentId, 81);
  assert.equal(getItem(96).route, null);
  assert.equal(getItem(96).size, null);
  assert.equal(getItem(96).profile, 'bugfix');
  assert.equal(engine(f.root, 'next', undefined, f.id).workKey, adopted.workKey);
  assert.equal(f.a.adoptIntake(f.id).workKey, adopted.workKey);
  assert.equal(getItems().length, 1);
});

it('an unknown create result never infers a duplicate by title or retries creation', async () => {
  const f = await fixture();
  preview(f, draft('User Story', null));
  confirm(f);
  const e = startEffect(f);
  result(f, e, 'uncertain', null, null);
  assert.equal(engine(f.root, 'next', undefined, f.id).kind, 'reconcile');
  assert.equal(Object.keys(readSnapshot(requestLocation(f.id))!.effects).length, 1);
  assert.throws(() => preview(f), { error: 'ASDF_ENGINE_EFFECT_PENDING' });
});

it('existing owned selection preserves v1 history and rejects managed children or unowned execution', async () => {
  const f = await fixture();
  newItem({ org: 'contoso', project: 'Storage', id: 81, kind: 'parent', type: 'User Story', title: 'Observed parent' });
  const file = join(f.ctx.context, '81-observed-parent', 'state.json');
  const state = getItem(81); state.schemaVersion = 1; state.size = 'complex';
  writeFileSync(file, JSON.stringify(state));
  preview(f, undefined, item());
  confirm(f, 'select');
  startEffect(f);
  assert.equal(f.a.adoptIntake(f.id).workKey, 'ado:contoso:81');
  assert.equal(getItem(81).schemaVersion, 1);
  assert.equal(getItem(81).size, 'complex');
  const unowned = await fixture();
  assert.throws(() => preview(unowned, undefined, item(82, 'User Story', false)), { error: 'ASDF_INTAKE_OWNERSHIP' });
  const child = await fixture();
  newItem({ org: 'contoso', project: 'Storage', id: 81, kind: 'parent', type: 'User Story', title: 'Observed parent' });
  fixtureItem(81, { ado: { implIds: [83] } });
  preview(child, undefined, { ...item(83, 'Task'), parentId: 81 });
  confirm(child, 'select');
  startEffect(child);
  assert.throws(() => child.a.adoptIntake(child.id), { code: 'ASDF_OWN_TASK' });
});

it('uses explicit profile variants without writing historical route/size', async () => {
  const f = await fixture();
  for (const [profile, variant, want] of [['bugfix', 'small', 'small'], ['refactor', 'small', 'small'], ['express', undefined, 'express']] as const) {
    const facts: any = {};
    for (const name of ['outcomeClear', 'acceptanceClear', 'smallIndependent', 'repositoryUnderstood', 'verificationUnderstood',
      'sourceOfTruthUnderstood', 'implementationRequested', 'standaloneTaskOrBug', 'fewLines']) facts[name] = { value: true, evidence: ['observed-fact.json'] };
    for (const name of ['breakdownRequired', 'crossRepository', 'contractDesignRequired', 'migrationRequired', 'newDependency', 'nfrDecisionRequired',
      'securityDesignRequired', 'governingDesignRequired', 'managedChild']) facts[name] = { value: false, evidence: ['observed-fact.json'] };
    const choice = f.a.intakeProfile({ profile, options: { delivery: 'pr', ...(variant ? { variant } : {}), facts } });
    assert.equal(choice.policy.eligibility.route, want);
    assert.equal('size' in choice.selection, false);
    assert.equal('route' in choice.selection, false);
  }
});

it('new direct ADO targets cannot bypass process observation and preview selection', async () => {
  const ctx = newContext();
  const opened = engine(ctx.context, 'open', { eventId: 'raw-target-without-process', request: {
    title: 'Raw target', tracking: 'ado', selection: { profile: 'bugfix', options: { delivery: 'pr' } },
    adoTarget: { org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', parentId: null,
      assignee: 'jdoe@example.test', areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1' } } });
  assert.equal(opened.directive.kind, 'error');
  assert.equal(Object.keys(readSnapshot(requestLocation(opened.directive.subject.id))!.effects).length, 0);
});

it('keeps unknown paging completeness truthful and validates children against the exact breadcrumb', async () => {
  const f = await fixture(), request = f.a.browseRequest(f.process, 'tasks', [{ id: 81, title: 'Observed parent', type: 'User Story' }]);
  const page = { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-page', observationId: 'unknown-completeness',
    connection: f.process.connection, request, observedAt: '2026-11-08T07:01:00Z', source: { kind: 'mcp-result', callId: 'one-page-only' },
    items: [{ ...item(95, 'Task'), parentId: 81 }], end: 'unknown', nextCursor: null };
  const browser = f.a.browsePage(f.process, request, page);
  assert.equal(browser.end, 'unknown');
  assert.equal(browser.next, null);
  assert.throws(() => f.a.browsePage(f.process, request, { ...page, items: [item(95, 'Task')] }), { code: 'ASDF_INTAKE_SCOPE' });
});

it('confirmed creation rejects lost fields/ownership while retaining the exact effect for reconciliation', async () => {
  const f = await fixture();
  preview(f); confirm(f);
  const e = startEffect(f);
  assert.throws(() => result(f, e, 'confirmed', 98, { ...item(98, 'Task'), title: 'Intake from an idea', fields: {} }),
    { error: 'ASDF_ENGINE_EFFECT' });
  assert.throws(() => result(f, e, 'confirmed', 98, { ...item(98, 'Task', false), title: 'Intake from an idea', fields: { 'Custom.Cost': 3 } }),
    { error: 'ASDF_ENGINE_EFFECT' });
  assert.equal(engine(f.root, 'next', undefined, f.id).kind, 'reconcile');
  assert.equal(getItems().length, 0);
});

it('replays actual local creation through the prepared identity with no ADO parent or configuration', async () => {
  const a = await api();
  assert.equal(typeof a.executeLocalIntake, 'function', 'actual local effect adapter required');
  const root = newFolder('local-intake');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const opened = engine(root, 'open', { eventId: 'local-idea', request: { title: 'Design locally', tracking: 'local',
    selection: { profile: 'bugfix', options: { delivery: 'local', variant: 'full' } } } });
  const id = opened.directive.subject.id;
  engine(root, 'start', opened.directive.ticket);
  const first = a.executeLocalIntake(id);
  const replay = a.executeLocalIntake(id);
  assert.equal(first.workKey, replay.workKey);
  assert.equal(engine(root, 'next', undefined, id).workKey, first.workKey);
  assert.equal(existsSync(join(root, 'context', 'asdf.config.json')), false);
  const work = JSON.parse(readFileSync(join(root, 'context', 'local', first.workKey.slice(6), 'work.json'), 'utf8'));
  assert.equal(work.schemaVersion, 2);
  assert.equal(work.profile, 'bugfix');
  assert.equal('ado' in work, false);
});

it('interrupted enrollment of an untracked provider selection retains its explicit profile on replay', async () => {
  const f = await fixture();
  preview(f, undefined, item(88));
  confirm(f, 'select'); startEffect(f);
  const original = fs.writeFileSync;
  let interrupted = false;
  const patched = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    Reflect.apply(original, fs, args);
    if (!interrupted && String(args[0]).endsWith('state.json')) {
      interrupted = true;
      throw new Error('controlled interruption after actual enrollment write');
    }
  });
  syncBuiltinESMExports();
  try { assert.throws(() => f.a.adoptIntake(f.id), /controlled interruption/); }
  finally { patched.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(getItem(88).profile ?? null, null);
  assert.equal(engine(f.root, 'next', undefined, f.id).kind, 'reconcile');
  assert.equal(f.a.adoptIntake(f.id).workKey, 'ado:contoso:88');
  assert.equal(getItem(88).profile, 'bugfix');
  assert.equal(getItems().length, 1);
});

it('changed provider preview evidence cannot enroll an item before engine admission refuses it', async () => {
  const f = await fixture();
  preview(f, undefined, item(89));
  confirm(f, 'select'); startEffect(f);
  writeFileSync(f.proof.path, '{}');
  assert.throws(() => f.a.adoptIntake(f.id), { code: 'ASDF_ENGINE_EVIDENCE_STALE' });
  assert.equal(getItems().length, 0);
});

it('offers child navigation only where observed parent rules permit it, including unowned parents', async () => {
  const f = await fixture(), request = f.a.browseRequest(f.process, 'requirements');
  const browser = f.a.browsePage(f.process, request, { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-page',
    observationId: 'parent-page', connection: f.process.connection, request, observedAt: '2026-11-08T07:01:00Z',
    source: { kind: 'mcp-result', callId: 'parents' }, items: [item(81, 'User Story', false)], end: 'complete', nextCursor: null });
  const navigation: any = browser.actions.find(a => a.kind === 'browse');
  assert.ok(navigation, 'the browser must expose supported child navigation');
  assert.equal(navigation.request.levelId, 'tasks');
  assert.deepEqual(navigation.request.breadcrumb, [{ id: 81, title: 'Observed parent', type: 'User Story' }]);
  assert.equal(navigation.request.cursor, null);
});
