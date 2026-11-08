// Actual public invocation bridge over a strictly modeled MCP runtime fixture.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { newContext, proofFixture, REPO, independentNodeTests } from './helpers.ts';
import { runEngine } from '../scripts/lib/engine.ts';
import { requestLocation } from '../scripts/lib/engineStore.ts';
import { readSnapshot } from '../scripts/lib/engineStore.ts';
import { newItem, itemPath, getItem } from '../scripts/lib/itemStore.ts';
import { newFolder } from './helpers.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { captureUserPrompt, selectControllerConversation, runController } from '../scripts/lib/controller.ts';
import providerHost from './fixtures/provider-host.ts';
let n = 0;
function fixture() {
  const ctx = newContext(), input = proofFixture(ctx.context, 'open.json', { eventId: `bridge-${++n}`, request: {
    title: 'Owned repair', tracking: 'ado', selection: { profile: 'bugfix', options: { delivery: 'pr' } } } });
  const open = runEngine(['open', '-File', input.path]);
  assert.equal(open.exitCode, 0, open.output);
  const id = JSON.parse(open.output).directive.subject.id;
  selectControllerConversation({ subject: { kind: 'request', id }, observation: { sessionId: 'fixture-session',
    timestamp: Date.now(), cwd: ctx.src, prompt: 'Continue this selected ASDF request.' } });
  return { ctx, id, root: requestLocation(id).root };
}
function cli(f: ReturnType<typeof fixture>, op: string, input: object, adapter = 'provider-host.ts') {
  const file = proofFixture(f.root, `input-${++n}.json`, input);
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'controller', op,
    '-File', file.path, '-Adapter', join(REPO, 'tests', 'fixtures', adapter)], { cwd: REPO, env: process.env, encoding: 'utf8' }));
  return { code: r.status, json: JSON.parse(r.stdout || '{}'), stderr: r.stderr };
}
const scope = { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } };
function observedPrompt(f: ReturnType<typeof fixture>, prompt: string) {
  return captureUserPrompt({ sessionId: 'fixture-session', timestamp: Date.now(), cwd: f.ctx.src ?? f.root, prompt })!.proof;
}
it('public browse keeps unowned-parent navigation when no authenticated current-user capability exists', () => {
  const f = fixture(), r = cli(f, 'intake', { requestId: f.id, operation: 'browse', scope, levelId: 'requirements' });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.json.creation.available, false);
  assert.equal(r.json.items[0].assignedToMe, false);
  assert.ok(r.json.actions.some((a: any) => a.kind === 'browse'));
});
it('actual discovered wire fields and separately captured principal authorize exact create/link/adopt', () => {
  const f = fixture();
  const r = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.json.directive.kind, 'ask');
  const prepare = cli(f, 'prepare', { subject: r.json.directive.subject });
  assert.equal(prepare.code, 0, JSON.stringify(prepare));
  const capture = observedPrompt(f, 'Create exactly the previewed work.');
  const decide = cli(f, 'respond', { subject: r.json.directive.subject, questionId: r.json.directive.questionId,
    targetHash: r.json.directive.target.hash, decision: 'create', answer: 'create', capture });
  assert.equal(decide.code, 0, JSON.stringify(decide));
  const created = cli(f, 'run', { subject: r.json.directive.subject });
  assert.equal(created.code, 0, JSON.stringify(created));
  const adopted = cli(f, 'run', { subject: r.json.directive.subject });
  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  const enrolled = cli(f, 'run', { subject: r.json.directive.subject });
  assert.equal(enrolled.code, 0, JSON.stringify(enrolled));
  assert.equal(enrolled.json.workKey, 'ado:contoso:96');
  const calls = JSON.parse(readFileSync(join(f.root, 'fixture-calls.json'), 'utf8'));
  assert.deepEqual(calls.create.fields.find((p: any) => p.name === 'System.AssignedTo'), { name: 'System.AssignedTo', value: 'owner@example.test' });
  assert.equal(calls.currentUser.operation, 'authenticated-current-principal');
  assert.equal(calls.create.project, 'Storage');
  assert.equal(calls.link.id, 96);
  assert.equal(calls.link.parentId, 81);
});

it('a returned foreign canonical owner preserves its actual ID as uncertain and never authorizes adoption', () => {
  const f = fixture(), adapter = 'provider-foreign-owner.ts';
  const r = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } }, adapter);
  assert.equal(r.code, 0, JSON.stringify(r));
  cli(f, 'prepare', { subject: r.json.directive.subject }, adapter);
  const capture = observedPrompt(f, 'Create exactly that owned repair.');
  const decision = cli(f, 'respond', { subject: r.json.directive.subject, questionId: r.json.directive.questionId,
    targetHash: r.json.directive.target.hash, decision: 'create', answer: 'create', capture }, adapter);
  assert.equal(decision.code, 0, JSON.stringify(decision));
  const result = cli(f, 'run', { subject: r.json.directive.subject }, adapter);
  assert.equal(result.code, 0, JSON.stringify(result));
  const state = readSnapshot(requestLocation(f.id))!;
  const effect = Object.values(state.effects).find(e => e.operation === 'create-ado-work')!;
  assert.equal(effect.status, 'uncertain');
  assert.equal(effect.returnedId, 96);
  assert.equal(result.json.directive.kind, 'reconcile');
});

it('owned existing v1 selection needs no creation identity and preserves its historical route', () => {
  const f = fixture();
  newItem({ id: 82, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Owned existing' });
  const path = join(itemPath(82)!, 'state.json'), old = JSON.parse(readFileSync(path, 'utf8'));
  old.schemaVersion = 1; old.size = 'one'; old.route = 'full';
  writeFileSync(path, JSON.stringify(old, null, 2) + '\n');
  const selected = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'requirements', existing: { id: 82 } }, 'provider-no-identity.ts');
  assert.equal(selected.code, 0, JSON.stringify(selected));
  const d = selected.json.directive;
  assert.equal(cli(f, 'prepare', { subject: d.subject }).code, 0);
  const capture = observedPrompt(f, 'Select this owned existing work.');
  assert.equal(cli(f, 'respond', { subject: d.subject, questionId: d.questionId, targetHash: d.target.hash,
    decision: 'select', answer: 'select', capture }).code, 0);
  const result = cli(f, 'run', { subject: d.subject }, 'provider-no-identity.ts');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.json.workKey, 'ado:contoso:82');
  assert.equal(getItem(82).schemaVersion, 1);
  assert.equal(getItem(82).size, 'one');
  assert.equal(getItem(82).route, 'full');
});

it('an uncertain create is reconciled by its returned ID before the next link and is never duplicated', () => {
  const f = fixture(), adapter = 'provider-uncertain.ts';
  const selected = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } }, adapter);
  assert.equal(selected.code, 0, JSON.stringify(selected));
  const d = selected.json.directive;
  assert.equal(cli(f, 'prepare', { subject: d.subject }, adapter).code, 0);
  const capture = observedPrompt(f, 'Create exactly this owned repair.');
  assert.equal(cli(f, 'respond', { subject: d.subject, questionId: d.questionId, targetHash: d.target.hash,
    decision: 'create', answer: 'create', capture }, adapter).code, 0);
  const first = cli(f, 'run', { subject: d.subject }, adapter);
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.json.directive.kind, 'reconcile');
  const again = cli(f, 'run', { subject: d.subject }, adapter);
  assert.equal(again.json.status, 'reconcile');
  const reconciled = cli(f, 'reconcile', { subject: d.subject }, adapter);
  assert.equal(reconciled.code, 0, JSON.stringify(reconciled));
  assert.equal(reconciled.json.directive.operation, 'link-ado-parent');
  assert.equal(JSON.parse(readFileSync(join(f.root, 'fixture-calls.json'), 'utf8')).createCount, 1);
});

it('a create capability from another transport cannot be added to the observed process preview', () => {
  const f = fixture();
  const result = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } }, 'provider-foreign-binding.ts');
  assert.equal(result.code, 1);
  assert.equal(Object.keys(readSnapshot(requestLocation(f.id))!.effects).length, 0);
});

it('public enrollment recovery binds fresh facts after canonical creation instead of re-keying foreign receipts', () => {
  const root = newFolder('enrollment-recovery');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const foreign = proofFixture(root, 'foreign.json', { schemaVersion: 2, kind: 'fact',
    workKey: 'local:00000000-0000-4000-a000-000000000001', fact: 'breakdownRequired', value: false,
    source: { kind: 'host-message', role: 'user', sessionId: 'foreign', messageId: 'foreign', text: 'Another subject', observedAt: new Date().toISOString() } });
  const foreignBytes = readFileSync(foreign.path);
  const input = proofFixture(root, 'open-recovery.json', { eventId: `recover-open-${++n}`, request: { title: 'Local design',
    tracking: 'local', selection: { profile: 'feature', options: { delivery: 'local', facts: {
      breakdownRequired: { value: false, evidence: [foreign.path] } } } } } });
  const opened = runEngine(['open', '-File', input.path]);
  assert.equal(opened.exitCode, 0, opened.output);
  const id = JSON.parse(opened.output).directive.subject.id, f = { root: requestLocation(id).root, id, ctx: {} } as any;
  selectControllerConversation({ subject: { kind: 'request', id }, observation: { sessionId: 'fixture-session',
    timestamp: Date.now(), cwd: root, prompt: 'Continue this exact local design.' } });
  const first = cli(f, 'run', { subject: { kind: 'request', id } });
  assert.equal(first.code, 1);
  const canonical = `local:${id}`;
  const capture = observedPrompt(f, 'Continue this exact local design; no child deliveries or affected existing contracts/NFRs.');
  const recovered = cli(f, 'enroll', { requestId: id, workKey: canonical, values: { breakdownRequired: false, contractAffected: false, nfrAffected: false }, capture });
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.json.workKey, canonical);
  const records = JSON.parse(readFileSync(join(root, 'context', 'local', id, 'workflow.json'), 'utf8'));
  const fact = JSON.parse(readFileSync(records.plan.compiled.facts.breakdownRequired.evidence[0], 'utf8'));
  assert.equal(fact.workKey, canonical);
  assert.notEqual(records.plan.compiled.facts.breakdownRequired.evidence[0], foreign.path);
  assert.deepEqual(readFileSync(foreign.path), foreignBytes);
});

it('normalization failure after an actual create retains the returned ID and original call before reconciliation', () => {
  const f = fixture(), adapter = 'provider-normalize-failure.ts';
  const selected = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } }, adapter);
  assert.equal(selected.code, 0, JSON.stringify(selected));
  const d = selected.json.directive;
  assert.equal(cli(f, 'prepare', { subject: d.subject }, adapter).code, 0);
  const capture = observedPrompt(f, 'Create this exact owned repair.');
  assert.equal(cli(f, 'respond', { subject: d.subject, questionId: d.questionId, targetHash: d.target.hash,
    decision: 'create', answer: 'create', capture }, adapter).code, 0);
  const result = cli(f, 'run', { subject: d.subject }, adapter);
  assert.equal(result.code, 0, JSON.stringify(result));
  const effect = Object.values(readSnapshot(requestLocation(f.id))!.effects).find(e => e.operation === 'create-ado-work')!;
  assert.equal(effect.status, 'uncertain');
  assert.equal(effect.returnedId, 96);
  assert.equal(result.json.directive.kind, 'reconcile');
  assert.equal(JSON.parse(readFileSync(join(f.root, 'fixture-calls.json'), 'utf8')).createCount, 1);
});

it('an unexpected actual provider scope stays unresolved instead of confirming an equal ID in the requested org', () => {
  const f = fixture(), adapter = 'provider-scope-changed.ts';
  const selected = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } }, adapter);
  assert.equal(selected.code, 0, JSON.stringify(selected));
  const d = selected.json.directive;
  assert.equal(cli(f, 'prepare', { subject: d.subject }, adapter).code, 0);
  const capture = observedPrompt(f, 'Create in this exact destination.');
  assert.equal(cli(f, 'respond', { subject: d.subject, questionId: d.questionId, targetHash: d.target.hash,
    decision: 'create', answer: 'create', capture }, adapter).code, 0);
  assert.equal(cli(f, 'run', { subject: d.subject }, adapter).code, 0);
  const reconciled = cli(f, 'reconcile', { subject: d.subject }, adapter);
  assert.equal(reconciled.code, 1);
  assert.equal(reconciled.json.error, 'ASDF_PROVIDER_SCOPE');
  const effect = Object.values(readSnapshot(requestLocation(f.id))!.effects).find(e => e.operation === 'create-ado-work')!;
  assert.equal(effect.status, 'uncertain');
  assert.equal(effect.returnedId, 96);
});

it('repair A a missing discovered provider effect refuses before preparation or mutation', async () => {
  const f = fixture();
  const preview = cli(f, 'intake', { requestId: f.id, operation: 'preview', scope, levelId: 'tasks',
    draft: { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 }, assignee: 'owner@example.test',
      areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } } });
  assert.equal(preview.code, 0, JSON.stringify(preview));
  const d = preview.json.directive;
  assert.equal(cli(f, 'prepare', { subject: d.subject }).code, 0);
  assert.equal(cli(f, 'respond', { subject: d.subject, questionId: d.questionId, targetHash: d.target.hash,
    decision: 'create', answer: 'create', capture: observedPrompt(f, 'Create this exact controlled fixture.') }).code, 0);
  const provider = { ...providerHost.provider,
    discover: async () => (await providerHost.provider.discover()).filter(c => c.operation !== 'create-ado-work'),
    call: async () => { throw new Error('No provider operation may run without the selected capability'); },
  };
  await assert.rejects(runController(d.subject, { provider }), { code: 'ASDF_PROVIDER_CAPABILITY' });
  const s = readSnapshot(requestLocation(f.id))!;
  assert.equal(Object.keys(s.effects).length, 0);
  assert.equal(s.stages['create-work'], undefined);
});
