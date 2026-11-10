// Original controlled postToolUse payloads exercise the public no-Adapter route.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { newContext, proofFixture, independentNodeTests, REPO } from './helpers.ts';
import { runEngine } from '../scripts/lib/engine.ts';
import { requestLocation, readSnapshot } from '../scripts/lib/engineStore.ts';
import { captureUserPrompt, selectControllerConversation } from '../scripts/lib/controller.ts';
import { newItem, itemPath, getItem } from '../scripts/lib/itemStore.ts';
import { writeFileSync } from 'node:fs';

let sequence = 0;
const scope = { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } };
const connection = { id: 'controlled-native-connection', org: 'contoso' };
const schema = (properties: object, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string' }, int = { type: 'integer' };
const tools = [
  { id: 'levels', connectionId: connection.id, operation: 'process', toolName: 'arbitrary-prefix.backlogs',
    parameters: { project: 'project' }, fixed: { action: 'list', team: 'Storage Team' },
    inputSchema: schema({ action: str, team: str, project: str }, ['action', 'project', 'team']) },
  { id: 'page', connectionId: connection.id, operation: 'page', toolName: 'arbitrary-prefix.backlogs',
    parameters: { project: 'project', level: 'backlogId' }, fixed: { action: 'list_work_items', team: 'Storage Team' },
    inputSchema: schema({ action: str, team: str, project: str, backlogId: str }, ['action', 'project', 'team', 'backlogId']) },
  { id: 'item', connectionId: connection.id, operation: 'items', toolName: 'arbitrary-prefix.workitem',
    parameters: { project: 'project', id: 'id' }, fixed: { action: 'get', expand: 'Relations' },
    inputSchema: schema({ action: str, project: str, id: int, expand: str }, ['action', 'id']) },
  // A controlled principal endpoint, not a claim that any inspected ADO server has one.
  { id: 'principal', connectionId: connection.id, operation: 'current-user', toolName: 'fixture-current-principal',
    parameters: {}, fixed: { action: 'current' }, inputSchema: schema({ action: str }, ['action']) },
  { id: 'create', connectionId: connection.id, operation: 'create-ado-work', toolName: 'arbitrary-prefix.write',
    parameters: { project: 'project', type: 'workItemType', fields: 'fields' }, fixed: { action: 'create' },
    inputSchema: schema({ action: str, project: str, workItemType: str, fields: { type: 'array',
      items: schema({ name: str, value: {} }, ['name', 'value']) } }, ['action', 'project', 'workItemType', 'fields']),
    fields: ['System.Title', 'System.AssignedTo', 'System.AreaPath', 'System.IterationPath', 'Custom.Cost'],
    fieldFormat: 'name-value-array', assignmentFormats: ['unique-name'], parent: false },
  { id: 'link', connectionId: connection.id, operation: 'link-ado-parent', toolName: 'arbitrary-prefix.links',
    parameters: { project: 'project', id: 'id', parentId: 'linkToId', relation: 'linkType' }, fixed: { action: 'link' },
    inputSchema: schema({ action: str, project: str, id: int, linkToId: int, linkType: str }, ['action', 'id', 'linkToId', 'linkType']),
    relation: 'System.LinkTypes.Hierarchy-Reverse' },
  { id: 'read-exact', connectionId: connection.id, operation: 'read-effect', toolName: 'arbitrary-prefix.workitem',
    parameters: { project: 'project', id: 'id' }, fixed: { action: 'get', expand: 'Relations' },
    inputSchema: schema({ action: str, project: str, id: int, expand: str }, ['action', 'id']) },
];
const processResult = { revision: 12, complete: true,
  levels: [{ id: 'requirements', types: ['User Story'] }, { id: 'tasks', types: ['Task'] }],
  types: [{ name: 'User Story', kind: 'parent', parent: { required: false, allowedTypes: [] }, requiredFields: [] },
    { name: 'Task', kind: 'task', parent: { required: false, allowedTypes: ['User Story'] }, requiredFields: ['Custom.Cost'] }],
  areas: ['Storage\\Team'], iterations: ['Storage\\Sprint 1'] };
const parent = { org: 'contoso', project: 'Storage', id: 81, revision: 4, type: 'User Story', title: 'Unowned parent',
  parentId: null, assignee: 'other@example.test', assignedToMe: false, areaPath: 'Storage\\Team',
  iterationPath: 'Storage\\Sprint 1', fields: {} };
const principal = { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner',
  assignment: { format: 'unique-name', value: 'owner@example.test' } };
function command(root: string, operation: string, input: unknown) {
  const file = proofFixture(root, `input-${++sequence}.json`, input);
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'controller', operation, '-File', file.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  return { code: r.status, value: JSON.parse(r.stdout || '{}'), stderr: r.stderr };
}
function fixture(bindings = tools) {
  const ctx = newContext();
  const open = runEngine(['open', '-File', proofFixture(ctx.context, 'open-native.json', { eventId: `native-open-${++sequence}`,
    request: { title: 'Owned repair', tracking: 'ado', selection: { profile: 'bugfix', options: { delivery: 'pr' } } } }).path]);
  assert.equal(open.exitCode, 0, open.output);
  const subject = JSON.parse(open.output).directive.subject, root = requestLocation(subject.id).root;
  selectControllerConversation({ subject, observation: { sessionId: 'native-provider-session', timestamp: Date.now(),
    cwd: ctx.src, prompt: 'Continue this exact ASDF request.' } });
  const registered = command(root, 'tools', { subject, tools: bindings });
  assert.equal(registered.code, 0, JSON.stringify(registered));
  return { ctx, subject, root, sessionId: 'native-provider-session' };
}
function captured(f: ReturnType<typeof fixture>, plan: any, result: unknown, normalized: unknown,
  actualScope = scope, actualConnection = connection) {
  const start = command(f.root, 'tool-start', { subject: f.subject, callId: plan.callId });
  assert.equal(start.code, 0, JSON.stringify(start));
  const payload = { sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.src,
    toolName: plan.toolName, toolArgs: JSON.stringify(plan.arguments),
    toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(result) } };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { input: JSON.stringify(payload), cwd: REPO, env: process.env, encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const capture = command(f.root, 'tool-state', { subject: f.subject, callId: plan.callId });
  assert.equal(capture.code, 0, JSON.stringify(capture));
  assert.deepEqual(JSON.parse(readFileSync(capture.value.capture.path, 'utf8')).payload, payload);
  const submitted = command(f.root, 'tool-submit', { subject: f.subject, callId: plan.callId, capture: capture.value.capture,
    value: { connection: actualConnection, scope: actualScope, result: normalized } });
  assert.equal(submitted.code, 0, JSON.stringify(submitted));
  return capture.value.capture;
}
function captureOnly(f: ReturnType<typeof fixture>, plan: any, result: unknown, failure?: object) {
  const start = command(f.root, 'tool-start', { subject: f.subject, callId: plan.callId });
  assert.equal(start.code, 0, JSON.stringify(start));
  const payload = { sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.src, toolName: plan.toolName,
    toolArgs: plan.arguments, ...(failure ? { error: failure }
      : { toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(result) } }) };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { input: JSON.stringify(payload), cwd: REPO, env: process.env, encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const state = command(f.root, 'tool-state', { subject: f.subject, callId: plan.callId });
  assert.equal(state.code, 0, JSON.stringify(state));
  assert.deepEqual(JSON.parse(readFileSync(state.value.capture.path, 'utf8')).payload, payload);
  return state.value;
}
function captureText(f: { root: string; subject: any; sessionId: string; ctx: { src: string } }, plan: any, text: string) {
  const start = command(f.root, 'tool-start', { subject: f.subject, callId: plan.callId });
  assert.equal(start.code, 0, JSON.stringify(start));
  const payload = { sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.src, toolName: plan.toolName,
    toolArgs: plan.arguments, toolResult: { resultType: 'success', textResultForLlm: text } };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { input: JSON.stringify(payload), cwd: REPO, env: process.env, encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const state = command(f.root, 'tool-state', { subject: f.subject, callId: plan.callId });
  assert.equal(state.code, 0, JSON.stringify(state));
  return state.value;
}
const savedNotice = (path: string, preview: string) => `Output too large to read at once (49.6 KB). Saved to: ${path}\n`
  + 'Consider using tools like rg (for searching), head/tail (for viewing start/end), view with view_range (for specific sections), or jq (for JSON) to examine portions of the output.\n\n'
  + `Preview (first 500 chars):\n${preview}`;
const hostSavedPath = () => join(tmpdir(), `${Date.now()}-copilot-tool-output-${randomBytes(16).toString('hex')}.txt`);
function createPlan(f: ReturnType<typeof fixture>) {
  const preview = completeIntake(f, { operation: 'preview', scope, levelId: 'tasks', draft });
  authorize(f, preview.directive);
  const identity = command(f.root, 'run', { subject: f.subject });
  assert.equal(identity.code, 0, JSON.stringify(identity));
  captured(f, identity.value.call, actualRaw(principal), principal);
  const create = command(f.root, 'run', { subject: f.subject });
  assert.equal(create.code, 0, JSON.stringify(create));
  return create.value.call;
}
const actualRaw = (value: unknown, org = 'contoso') => ({ url: `https://dev.azure.com/${org}/Storage/_apis/wit/workItems`,
  project: 'Storage', data: value });
function completeIntake(f: ReturnType<typeof fixture>, input: object) {
  for (let n = 0; n < 6; n++) {
    const r = command(f.root, 'intake', { requestId: f.subject.id, ...input });
    assert.equal(r.code, 0, JSON.stringify(r));
    if (r.value.status !== 'tool-needed') return r.value;
    const p = r.value.call;
    const value = p.operation === 'process' ? processResult : p.operation === 'current-user' ? principal
      : { complete: true, items: [p.arguments.id === 82 ? { ...parent, id: 82, title: 'Owned existing',
        assignee: principal.assignment.value, assignedToMe: true } : parent] };
    captured(f, p, actualRaw(value), value);
  }
  assert.fail('bounded native intake did not complete');
}
const draft = { levelId: 'tasks', type: 'Task', title: 'Owned repair', parent: { id: 81 },
  assignee: 'owner@example.test', areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: { 'Custom.Cost': 3 } };
function authorize(f: ReturnType<typeof fixture>, d: any) {
  assert.equal(command(f.root, 'prepare', { subject: f.subject }).code, 0);
  const capture = captureUserPrompt({ sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.src,
    prompt: 'Create exactly the previewed repair.' })!.proof;
  const r = command(f.root, 'respond', { subject: f.subject, questionId: d.questionId,
    targetHash: d.target.hash, decision: 'create', answer: 'create', capture });
  assert.equal(r.code, 0, JSON.stringify(r));
}
it('repair B public native browse captures exact discovered arguments without an Adapter or current principal', () => {
  const f = fixture(tools.filter(t => t.operation !== 'current-user'));
  const input = { requestId: f.subject.id, operation: 'browse', scope, levelId: 'requirements' };
  const first = command(f.root, 'intake', input);
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.value.status, 'tool-needed');
  assert.deepEqual(first.value.call.arguments, { action: 'list', team: 'Storage Team', project: 'Storage' });
  captured(f, first.value.call, actualRaw(processResult), processResult);
  const page = command(f.root, 'intake', input);
  assert.equal(page.code, 0, JSON.stringify(page));
  assert.deepEqual(page.value.call.arguments, { action: 'list_work_items', team: 'Storage Team', project: 'Storage', backlogId: 'requirements' });
  captured(f, page.value.call, actualRaw({ items: [parent] }), { items: [parent], end: 'complete', nextCursor: null });
  const done = command(f.root, 'intake', input);
  assert.equal(done.code, 0, JSON.stringify(done));
  assert.equal(done.value.creation.available, false);
  assert.equal(done.value.items[0].assignedToMe, false);
  assert.ok(done.value.actions.some((a: any) => a.kind === 'browse'));
});
it('repair B native create starts exact effect, retains ID immediately and completes supported create/link/adopt', () => {
  const f = fixture(), preview = completeIntake(f, { operation: 'preview', scope, levelId: 'tasks', draft });
  authorize(f, preview.directive);
  let p = command(f.root, 'run', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.equal(p.value.call.operation, 'current-user');
  assert.equal(Object.keys(readSnapshot(requestLocation(f.subject.id))!.effects).length, 0, 'identity preflight before effect start');
  captured(f, p.value.call, actualRaw(principal), principal);
  p = command(f.root, 'run', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.equal(p.value.call.operation, 'create-ado-work');
  assert.deepEqual(p.value.call.arguments.fields.find((x: any) => x.name === 'System.AssignedTo'), { name: 'System.AssignedTo', value: 'owner@example.test' });
  assert.equal(p.value.call.arguments.fields.find((x: any) => x.name === 'Custom.Cost').value, 3);
  const item = { ...parent, id: 96, type: 'Task', title: 'Owned repair', assignee: principal.assignment.value,
    assignedToMe: true, fields: { 'Custom.Cost': 3 } };
  captured(f, p.value.call, { ...actualRaw(item), id: 96,
    assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner' } },
    { item, assignedIdentity: { scheme: principal.scheme, id: principal.id } });
  assert.equal(Object.values(readSnapshot(requestLocation(f.subject.id))!.effects)[0].returnedId, 96);
  const created = command(f.root, 'run', { subject: f.subject });
  assert.equal(created.code, 0, JSON.stringify(created));
  assert.equal(created.value.directive.operation, 'link-ado-parent');
  p = command(f.root, 'run', { subject: f.subject });
  assert.equal(p.code, 0, JSON.stringify(p));
  for (let n = 0; p.value.call.operation !== 'link-ado-parent' && n < 4; n++) {
    const value = p.value.call.operation === 'current-user' ? principal
      : { complete: true, items: [p.value.call.arguments.id === 96 ? item : parent],
        assignedIdentity: { scheme: principal.scheme, id: principal.id } };
    captured(f, p.value.call, actualRaw(value), value);
    p = command(f.root, 'run', { subject: f.subject });
    assert.equal(p.code, 0, JSON.stringify(p));
  }
  assert.deepEqual(p.value.call.arguments, { action: 'link', project: 'Storage', id: 96, linkToId: 81, linkType: 'System.LinkTypes.Hierarchy-Reverse' });
  captured(f, p.value.call, { ...actualRaw({ ...item, parentId: 81 }), id: 96,
    assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner' } },
    { item: { ...item, parentId: 81 }, assignedIdentity: { scheme: principal.scheme, id: principal.id } });
  assert.equal(command(f.root, 'run', { subject: f.subject }).code, 0);
  const adopted = command(f.root, 'run', { subject: f.subject });
  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.equal(adopted.value.workKey, 'ado:contoso:96');
});
it('repair B unavailable native recipes reject before effect start rather than drop fields or guess identity', () => {
  const f = fixture(tools.filter(t => t.operation !== 'current-user'));
  const input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  const p = command(f.root, 'intake', input);
  assert.equal(p.code, 0, JSON.stringify(p));
  captured(f, p.value.call, actualRaw(processResult), processResult);
  const r = command(f.root, 'intake', input);
  assert.equal(r.code, 1, JSON.stringify(r));
  assert.equal(r.value.error, 'ASDF_PROVIDER_CAPABILITY');
  assert.equal(Object.keys(readSnapshot(requestLocation(f.subject.id))!.effects).length, 0);
});
it('repair B discovered schema mismatch is rejected before any native create start', () => {
  const f = fixture(tools.map(t => t.id === 'create' ? { ...t, inputSchema: schema({
    action: str, project: str, workItemType: str, fields: str }, ['action', 'project', 'workItemType', 'fields']) } : t));
  const preview = completeIntake(f, { operation: 'preview', scope, levelId: 'tasks', draft });
  authorize(f, preview.directive);
  const r = command(f.root, 'run', { subject: f.subject });
  assert.equal(r.code, 1, JSON.stringify(r));
  assert.equal(r.value.error, 'ASDF_NATIVE_SCHEMA');
  assert.deepEqual(readSnapshot(requestLocation(f.subject.id))!.effects, {});
});
it('repair B original native normalization failure preserves ID and exact uncertainty before another call', () => {
  const f = fixture(), p = createPlan(f);
  const raw = { ...actualRaw({ malformedFields: 'actual original unexpected response' }), id: 96 };
  const capture = captureOnly(f, p, raw);
  const e = Object.values(readSnapshot(requestLocation(f.subject.id))!.effects)[0];
  assert.equal(e.returnedId, 96);
  assert.equal(e.status, 'uncertain');
  const again = command(f.root, 'run', { subject: f.subject });
  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.value.status, 'normalization-needed');
  assert.equal(again.value.call.callId, p.callId);
  assert.equal(command(f.root, 'tool-start', { subject: f.subject, callId: p.callId }).code, 1);
  assert.equal(capture.capture.path, again.value.call.capture.path);
  const reconcile = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(reconcile.code, 0, JSON.stringify(reconcile));
  assert.equal(reconcile.value.call.operation, 'current-user');
  captured(f, reconcile.value.call, actualRaw(principal), principal);
  const read = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(read.code, 0, JSON.stringify(read));
  assert.deepEqual(read.value.call.arguments, { action: 'get', expand: 'Relations', project: 'Storage', id: 96 });
});
it('repair B returned foreign scope stays foreign despite equal numeric IDs', () => {
  const f = fixture(), p = createPlan(f);
  captureOnly(f, p, { ...actualRaw({ id: 96 }, 'other-org'), id: 96 });
  const e = Object.values(readSnapshot(requestLocation(f.subject.id))!.effects)[0];
  assert.equal(e.returnedId, 96);
  assert.equal(e.status, 'uncertain');
  const r = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(r.code, 1, JSON.stringify(r));
  assert.equal(r.value.error, 'ASDF_PROVIDER_SCOPE');
});
it('a read without its own organization evidence is accepted for the selected scope but not another transport', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  const plan = command(f.root, 'intake', input).value.call;
  const raw = captureOnly(f, plan, { project: 'Storage', data: processResult });
  const otherTransport = command(f.root, 'tool-submit', { subject: f.subject, callId: plan.callId, capture: raw.capture,
    value: { connection: { ...connection, id: 'another-transport' }, scope, result: processResult } });
  assert.equal(otherTransport.code, 1);
  assert.equal(otherTransport.value.error, 'ASDF_PROVIDER_SCOPE_UNVERIFIED');
  const accepted = command(f.root, 'tool-submit', { subject: f.subject, callId: plan.callId, capture: raw.capture,
    value: { connection, scope, result: processResult } });
  assert.equal(accepted.code, 0, JSON.stringify(accepted));
});
it('an unfinished read never blocks a different read, and the invoked one receives its own result', () => {
  const f = fixture();
  const first = command(f.root, 'intake', { requestId: f.subject.id, operation: 'browse', scope, levelId: 'requirements' });
  const kept = captureOnly(f, first.value.call, actualRaw(processResult)), bytes = readFileSync(kept.capture.path);
  const other = command(f.root, 'intake', { requestId: f.subject.id, operation: 'browse', scope, levelId: 'tasks' });
  assert.equal(other.code, 0, JSON.stringify(other));
  assert.equal(other.value.status, 'tool-needed');
  assert.notEqual(other.value.call.callId, first.value.call.callId);
  assert.deepEqual(other.value.call.arguments, first.value.call.arguments, 'same wire arguments, separate jobs');
  const second = captureOnly(f, other.value.call, actualRaw(processResult));
  assert.notEqual(second.capture.path, kept.capture.path);
  assert.deepEqual(readFileSync(kept.capture.path), bytes);
});
it('repair B uncertain native writes cannot be rebound to another discovered tool after normalization', () => {
  const f = fixture(), p = createPlan(f);
  captured(f, p, { ...actualRaw({ id: 96 }), id: 96 }, { outcome: 'uncertain', returnedId: 96, result: null });
  const changed = command(f.root, 'tools', { subject: f.subject,
    tools: tools.map(t => t.id === 'create' ? { ...t, toolName: 'different-prefix.write' } : t) });
  assert.equal(changed.code, 1, JSON.stringify(changed));
  assert.equal(changed.value.error, 'ASDF_NATIVE_PENDING');
});
it('repair B native existing owned selection needs no current-principal capability and preserves v1 route', () => {
  const f = fixture(tools.filter(t => t.operation !== 'current-user'));
  newItem({ id: 82, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Owned existing' });
  const path = join(itemPath(82)!, 'state.json'), historical = JSON.parse(readFileSync(path, 'utf8'));
  historical.schemaVersion = 1; historical.size = 'one'; historical.route = 'full';
  writeFileSync(path, JSON.stringify(historical, null, 2) + '\n');
  const preview = completeIntake(f, { operation: 'preview', scope, levelId: 'requirements', existing: { id: 82 } });
  const d = preview.directive;
  assert.equal(command(f.root, 'prepare', { subject: f.subject }).code, 0);
  const capture = captureUserPrompt({ sessionId: 'native-provider-session', timestamp: Date.now(), cwd: f.ctx.src,
    prompt: 'Select this existing owned work.' })!.proof;
  const selected = command(f.root, 'respond', { subject: f.subject, questionId: d.questionId,
    targetHash: d.target.hash, decision: 'select', answer: 'select', capture });
  assert.equal(selected.code, 0, JSON.stringify(selected));
  const adopted = command(f.root, 'run', { subject: f.subject });
  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.equal(adopted.value.workKey, 'ado:contoso:82');
  assert.equal(getItem(82).schemaVersion, 1);
  assert.equal(getItem(82).route, 'full');
  assert.equal(getItem(82).size, 'one');
});
it('repair B native revision parent link uses original child revision and actual parent URL', () => {
  const revisionTools = tools.map(t => t.id !== 'link' ? t : { ...t, fixed: { action: 'update' },
    relationFormat: 'revision-update', parameters: { project: 'project', id: 'id', updates: 'updates' },
    inputSchema: schema({ action: str, project: str, id: int,
      updates: { type: 'array', items: schema({ op: str, path: str, value: {} }, ['op', 'path', 'value']) } }, ['action', 'id', 'updates']) });
  const f = fixture(revisionTools as any), create = createPlan(f);
  const item = { ...parent, id: 96, type: 'Task', title: 'Owned repair', assignee: principal.assignment.value,
    assignedToMe: true, fields: { 'Custom.Cost': 3 } };
  captured(f, create, { ...actualRaw(item), id: 96,
    assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner' } },
    { item, assignedIdentity: { scheme: principal.scheme, id: principal.id } });
  assert.equal(command(f.root, 'run', { subject: f.subject }).code, 0);
  let p = command(f.root, 'run', { subject: f.subject });
  for (let n = 0; p.value.call.operation !== 'link-ado-parent' && n < 4; n++) {
    const value = p.value.call.operation === 'current-user' ? principal
      : { complete: true, items: [p.value.call.arguments.id === 96 ? item : parent],
        assignedIdentity: { scheme: principal.scheme, id: principal.id },
        url: `https://dev.azure.com/contoso/Storage/_apis/wit/workItems/${p.value.call.arguments.id}` };
    captured(f, p.value.call, actualRaw(value), value);
    p = command(f.root, 'run', { subject: f.subject });
    assert.equal(p.code, 0, JSON.stringify(p));
  }
  assert.deepEqual(p.value.call.arguments, { action: 'update', project: 'Storage', id: 96, updates: [
    { op: 'Test', path: '/rev', value: 4 },
    { op: 'Add', path: '/relations/-', value: { rel: 'System.LinkTypes.Hierarchy-Reverse',
      url: 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/81' } },
  ] });
});
it('repair B native MCP TextContent retains its actual returned ID before typed normalization', () => {
  const f = fixture(), p = createPlan(f);
  const raw = { content: [{ type: 'text', text: JSON.stringify({ ...actualRaw({ id: 96 }), id: 96 }) }], isError: false };
  const state = captureOnly(f, p, raw);
  assert.equal(state.returnedId, 96);
  assert.equal(Object.values(readSnapshot(requestLocation(f.subject.id))!.effects)[0].returnedId, 96);
});
it('repair B wrong normalized provider ID is rejected before freezing its projection', () => {
  const f = fixture(), p = createPlan(f), state = captureOnly(f, p, { ...actualRaw({ id: 96 }), id: 96 });
  const r = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { id: 97 } } });
  assert.equal(r.code, 1, JSON.stringify(r));
  assert.equal(r.value.error, 'ASDF_PROVIDER_NORMALIZATION');
  assert.equal(command(f.root, 'tool-state', { subject: f.subject, callId: p.callId }).value.normalized, undefined);
  const corrected = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } });
  assert.equal(corrected.code, 0, JSON.stringify(corrected));
});
it('repair B invented relation URL is rejected against original parent evidence', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  let p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(processResult), processResult);
  p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(principal), principal);
  p = command(f.root, 'intake', input);
  const value = { complete: true, items: [parent], url: 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/81' };
  const state = captureOnly(f, p.value.call, actualRaw(value));
  const r = command(f.root, 'tool-submit', { subject: f.subject, callId: p.value.call.callId, capture: state.capture,
    value: { connection, scope, result: { ...value, url: 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/82' } } });
  assert.equal(r.code, 1, JSON.stringify(r));
  assert.equal(r.value.error, 'ASDF_PROVIDER_NORMALIZATION');
  assert.equal(command(f.root, 'tool-state', { subject: f.subject, callId: p.value.call.callId }).value.normalized, undefined);
  const corrected = command(f.root, 'tool-submit', { subject: f.subject, callId: p.value.call.callId, capture: state.capture,
    value: { connection, scope, result: value } });
  assert.equal(corrected.code, 0, JSON.stringify(corrected));
});
function handoff(f: ReturnType<typeof fixture>) {
  f.sessionId = 'explicit-provider-session-two';
  selectControllerConversation({ subject: f.subject, observation: { sessionId: f.sessionId, timestamp: Date.now(),
    cwd: f.ctx.src, prompt: 'Continue this exact request here; preserve the original uncertain creation.' } });
  const registered = command(f.root, 'tools', { subject: f.subject, tools });
  assert.equal(registered.code, 0, JSON.stringify(registered));
}
it('repair B1 handoff run cannot dispatch another create against an uncertain original invocation', () => {
  const f = fixture(), p = createPlan(f);
  assert.equal(command(f.root, 'tool-start', { subject: f.subject, callId: p.callId }).code, 0);
  handoff(f);
  let r = command(f.root, 'run', { subject: f.subject });
  // A readonly principal refresh may precede the deterministic mutation fence.
  if (r.value.call?.operation === 'current-user') {
    captured(f, r.value.call, actualRaw(principal), principal);
    r = command(f.root, 'run', { subject: f.subject });
  }
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.status, 'awaiting-tool-result');
  assert.equal(r.value.call.callId, p.callId);
  assert.match(r.value.next, /reconcile/);
  assert.equal(command(f.root, 'tool-start', { subject: f.subject, callId: p.callId }).code, 1);
  assert.equal(Object.keys(readSnapshot(requestLocation(f.subject.id))!.effects).length, 1);
});
it('repair B1 captured earlier create remains source-bound after explicit handoff with readonly reconciliation', () => {
  const f = fixture(), p = createPlan(f), raw = { ...actualRaw({ id: 96 }), id: 96 };
  const state = captureOnly(f, p, raw), bytes = readFileSync(state.capture.path);
  handoff(f);
  const visible = command(f.root, 'tool-state', { subject: f.subject, callId: p.callId });
  assert.equal(visible.code, 0, JSON.stringify(visible));
  assert.equal(visible.value.sessionId, 'native-provider-session');
  assert.equal(visible.value.selectionId, p.selectionId);
  const wrongSource = proofFixture(f.root, 'unrelated-result.json', { ...raw, id: 97 });
  assert.equal(command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: wrongSource,
    value: { connection, scope, result: { id: 97 } } }).code, 1);
  const accepted = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } });
  assert.equal(accepted.code, 0, JSON.stringify(accepted));
  assert.deepEqual(readFileSync(state.capture.path), bytes);
  let r = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(r.code, 0, JSON.stringify(r));
  captured(f, r.value.call, actualRaw(principal), principal);
  r = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.call.operation, 'read-effect');
  assert.equal(r.value.call.arguments.id, 96);
  assert.equal(r.value.call.sessionId, f.sessionId);
  const item = { ...parent, id: 96, type: 'Task', title: 'Owned repair', assignee: 'owner@example.test',
    assignedToMe: true, fields: { 'Custom.Cost': 3 } };
  const observed = { item, assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner' } };
  captured(f, r.value.call, actualRaw(observed), observed);
  const settled = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(settled.code, 0, JSON.stringify(settled));
  assert.equal(readSnapshot(requestLocation(f.subject.id))!.effects[p.effect.effectId].status, 'confirmed');
  assert.equal(command(f.root, 'tool-state', { subject: f.subject, callId: p.callId }).value.selectionId, p.selectionId);
  assert.deepEqual(readFileSync(state.capture.path), bytes);
});
it('repair B1 handoff does not admit an unrelated earlier intake capture or altered effect target', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  const p = command(f.root, 'intake', input).value.call;
  captureOnly(f, p, actualRaw(processResult));
  handoff(f);
  assert.equal(command(f.root, 'tool-state', { subject: f.subject, callId: p.callId }).code, 1);
  const g = fixture(), create = createPlan(g), state = captureOnly(g, create, { ...actualRaw({ id: 96 }), id: 96 });
  const callPath = state.capture.path.replace('.capture.json', '.json');
  const changed = JSON.parse(readFileSync(callPath, 'utf8'));
  changed.effect.target.org = 'other-org';
  writeFileSync(callPath, JSON.stringify(changed));
  handoff(g);
  assert.equal(command(g.root, 'tool-state', { subject: g.subject, callId: create.callId }).code, 1);
});
it('repair B1 MCP structured success and text success retain coherent real identities', () => {
  const f = fixture(), p = createPlan(f);
  const raw = { ...actualRaw({ id: 96 }), id: 96 };
  const state = captureOnly(f, p, { structuredContent: raw, content: [{ type: 'text', text: JSON.stringify(raw) }], isError: false });
  assert.equal(state.returnedId, 96);
  assert.equal(command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } }).code, 0);
});
it('repair B1 MCP error retains a partial identity but cannot become success or not-applied', () => {
  const f = fixture(), p = createPlan(f);
  const state = captureOnly(f, p, { isError: true, content: [{ type: 'text',
    text: JSON.stringify({ ...actualRaw({ id: 96, error: 'response truncated after write' }), id: 96 }) }] });
  assert.equal(state.returnedId, 96);
  for (const result of [{ id: 96 }, { outcome: 'not-applied', returnedId: 96, result: null }]) {
    const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
      value: { connection, scope, result } });
    assert.equal(proposed.code, 1, JSON.stringify(proposed));
    assert.equal(proposed.value.error, 'ASDF_PROVIDER_NORMALIZATION');
  }
  assert.equal(command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } }).code, 0);
  assert.equal(Object.values(readSnapshot(requestLocation(f.subject.id))!.effects)[0].status, 'uncertain');
});
it('repair B1 documented failure input is retained without extracting prose identities or proving not-applied', () => {
  const f = fixture(), p = createPlan(f);
  const state = captureOnly(f, p, null, { message: 'Create 96 may exist at https://dev.azure.com/contoso/Storage/_apis/wit/workItems/96',
    code: 'connection-lost' });
  assert.equal(state.returnedId, null);
  const normalized = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'not-applied', returnedId: null, result: null } } });
  assert.equal(normalized.code, 1, JSON.stringify(normalized));
  assert.equal(command(f.root, 'run', { subject: f.subject }).value.call.callId, p.callId);
  assert.equal(Object.values(readSnapshot(requestLocation(f.subject.id))!.effects)[0].status, 'uncertain');
});
it('repair B1 conflicting envelopes and unrelated nested identities never select an arbitrary returned ID', () => {
  for (const raw of [
    actualRaw({ error: { request: { id: 96 } }, diagnostics: { pullRequestId: 97 } }),
    { structuredContent: { ...actualRaw({ id: 96 }), id: 96 },
      content: [{ type: 'text', text: JSON.stringify({ ...actualRaw({ id: 97 }), id: 97 }) }] },
  ]) {
    const f = fixture(), p = createPlan(f), state = captureOnly(f, p, raw);
    assert.equal(state.returnedId, null);
    const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
      value: { connection, scope, result: { id: 96 } } });
    assert.equal(proposed.code, 1, JSON.stringify(proposed));
    assert.equal(proposed.value.error, 'ASDF_PROVIDER_NORMALIZATION');
  }
});
for (const [label, result] of [
  ['nested ID', { outcome: 'uncertain', returnedId: 96, result: { id: 97 } }],
  ['organization', { id: 96, org: 'other-org' }],
  ['assignee identity', { item: { id: 96 }, assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'invented-principal' } }],
] as const) {
  it(`repair B1 each projected ${label} must agree with the exact original entity`, () => {
    const f = fixture(), p = createPlan(f), state = captureOnly(f, p, { ...actualRaw({ id: 96 }), id: 96 });
    const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
      value: { connection, scope, result } });
    assert.equal(proposed.code, 1, JSON.stringify(proposed));
    assert.equal(proposed.value.error, 'ASDF_PROVIDER_NORMALIZATION');
    assert.equal(command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
      value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } }).code, 0);
  });
}
it('repair B1 TextContent-only successful normalization can be corrected and consumed from original bytes', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  const p = command(f.root, 'intake', input).value.call;
  const state = captureOnly(f, p, { content: [{ type: 'text', text: JSON.stringify(actualRaw(processResult)) }], isError: false });
  const bytes = readFileSync(state.capture.path);
  assert.equal(command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: processResult } }).code, 0);
  const next = command(f.root, 'intake', input);
  assert.equal(next.code, 0, JSON.stringify(next));
  assert.equal(next.value.call.operation, 'current-user');
  assert.deepEqual(readFileSync(state.capture.path), bytes);
});
it('repair B1 actual work-item identity fields and hierarchy relation URLs support source-bound projection', () => {
  const f = fixture(), p = createPlan(f);
  const state = captureOnly(f, p, { id: 96, rev: 4,
    url: 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/96',
    fields: { 'System.TeamProject': 'Storage', 'System.AssignedTo': { id: 'observed-identity-id', descriptor: 'actual-immutable-owner' } },
    relations: [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/81' }] });
  assert.equal(state.returnedId, 96);
  const projected = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { item: { id: 96, parentId: 81 },
      assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner' } } } });
  assert.equal(projected.code, 0, JSON.stringify(projected));
});
it('repair B1 requested project mentioned in diagnostics cannot replace actual project evidence', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  const p = command(f.root, 'intake', input).value.call;
  const state = captureOnly(f, p, { url: 'https://dev.azure.com/contoso/Other/_apis/wit/workItems',
    project: 'Other', data: processResult, diagnostics: { requestedProject: 'Storage' } });
  const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: processResult } });
  assert.equal(proposed.code, 1, JSON.stringify(proposed));
  assert.equal(proposed.value.error, 'ASDF_PROVIDER_SCOPE_UNVERIFIED');
});
it('repair B1 an original parent URL for a different entity cannot authorize the selected relation', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  let p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(processResult), processResult);
  p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(principal), principal);
  p = command(f.root, 'intake', input);
  const value = { complete: true, items: [parent], url: 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/82' };
  const state = captureOnly(f, p.value.call, actualRaw(value));
  const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.value.call.callId, capture: state.capture,
    value: { connection, scope, result: value } });
  assert.equal(proposed.code, 1, JSON.stringify(proposed));
  assert.equal(proposed.value.error, 'ASDF_PROVIDER_NORMALIZATION');
});
function parentReadPlan(f: ReturnType<typeof fixture>) {
  const input = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'tasks', draft };
  let p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(processResult), processResult);
  p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(principal), principal);
  p = command(f.root, 'intake', input);
  assert.equal(p.value.call.operation, 'items');
  return p.value.call;
}
function rawWorkItem(id: number, url: string, relations: object[] = []) {
  return { id, rev: 4, url, _links: { self: { href: url } }, relations,
    fields: { 'System.TeamProject': 'Storage', 'System.Title': 'Owned repair', 'System.WorkItemType': 'Task',
      'System.AssignedTo': { descriptor: 'actual-immutable-owner', uniqueName: 'owner@example.test' },
      'System.AreaPath': 'Storage\\Team', 'System.IterationPath': 'Storage\\Sprint 1', 'Custom.Cost': 3 } };
}
it('repair B1 fix 1 cross-project Hyperlink does not block browsing and owned adoption', () => {
  const f = fixture(tools.filter(t => t.operation !== 'current-user'));
  const owned = { ...parent, id: 82, title: 'Owned existing', assignee: 'owner@example.test', assignedToMe: true };
  const raw = { ...owned, url: 'https://dev.azure.com/contoso/_apis/wit/workItems/82',
    relations: [{ rel: 'Hyperlink', url: 'https://dev.azure.com/contoso/Other/_workitems/edit/999' }] };
  const browse = { requestId: f.subject.id, operation: 'browse', scope, levelId: 'requirements' };
  let p = command(f.root, 'intake', browse);
  captured(f, p.value.call, actualRaw(processResult), processResult);
  p = command(f.root, 'intake', browse);
  captured(f, p.value.call, { items: [raw] }, { items: [owned], end: 'complete', nextCursor: null });
  const done = command(f.root, 'intake', browse);
  assert.equal(done.code, 0, JSON.stringify(done));
  assert.equal(done.value.items[0].id, 82);
  const select = { requestId: f.subject.id, operation: 'preview', scope, levelId: 'requirements', existing: { id: 82 } };
  p = command(f.root, 'intake', select);
  captured(f, p.value.call, actualRaw(processResult), processResult);
  p = command(f.root, 'intake', select);
  captured(f, p.value.call, { complete: true, items: [raw] }, { complete: true, items: [owned] });
  const preview = command(f.root, 'intake', select);
  assert.equal(preview.code, 0, JSON.stringify(preview));
  assert.equal(command(f.root, 'prepare', { subject: f.subject }).code, 0);
  const capture = captureUserPrompt({ sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.src,
    prompt: 'Select the exact owned existing work.' })!.proof;
  const selected = command(f.root, 'respond', { subject: f.subject, questionId: preview.value.directive.questionId,
    targetHash: preview.value.directive.target.hash, decision: 'select', answer: 'select', capture });
  assert.equal(selected.code, 0, JSON.stringify(selected));
  const adopted = command(f.root, 'run', { subject: f.subject });
  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.equal(adopted.value.workKey, 'ado:contoso:82');
});
it('repair B1 fix 1 remote cross-org links cannot poison an actual returned ID or its handoff reconciliation', () => {
  const f = fixture(), p = createPlan(f);
  const source = rawWorkItem(96, 'https://dev.azure.com/contoso/_apis/wit/workItems/96', [
    { rel: 'System.LinkTypes.Remote.Dependency-Forward', url: 'https://dev.azure.com/other-org/Other/_apis/wit/workItems/999' },
    { rel: 'AttachedFile', url: 'https://other-org.visualstudio.com/DefaultCollection/_apis/wit/attachments/fixture' },
  ]);
  const state = captureOnly(f, p, source), bytes = readFileSync(state.capture.path);
  const effect = readSnapshot(requestLocation(f.subject.id))!.effects[p.effect.effectId];
  assert.equal(effect.returnedId, 96);
  assert.equal(JSON.parse(readFileSync(effect.source!.path, 'utf8')).result.scopeMismatch, false);
  handoff(f);
  assert.equal(command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } }).code, 0);
  let read = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(read.code, 0, JSON.stringify(read));
  captured(f, read.value.call, actualRaw(principal), principal);
  read = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(read.code, 0, JSON.stringify(read));
  assert.equal(read.value.call.operation, 'read-effect');
  assert.equal(read.value.call.arguments.id, 96);
  const item = { ...parent, id: 96, type: 'Task', title: 'Owned repair', assignee: 'owner@example.test',
    assignedToMe: true, fields: { 'Custom.Cost': 3 } };
  captured(f, read.value.call, source, { item, assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'actual-immutable-owner' } });
  const settled = command(f.root, 'reconcile', { subject: f.subject });
  assert.equal(settled.code, 0, JSON.stringify(settled));
  assert.equal(readSnapshot(requestLocation(f.subject.id))!.effects[p.effect.effectId].status, 'confirmed');
  assert.deepEqual(readFileSync(state.capture.path), bytes);
});
it('repair B1 fix 1 a foreign own entity stays foreign despite requested-org links and diagnostics', () => {
  const f = fixture(), p = createPlan(f);
  const source = { ...rawWorkItem(96, 'https://other-org.visualstudio.com/DefaultCollection/_apis/wit/workItems/96', [
    { rel: 'Hyperlink', url: 'https://dev.azure.com/contoso/Storage/_workitems/edit/96' },
  ]), diagnostics: { org: 'contoso', project: 'Storage' } };
  const state = captureOnly(f, p, source);
  assert.equal(state.returnedId, 96);
  const effect = readSnapshot(requestLocation(f.subject.id))!.effects[p.effect.effectId];
  assert.equal(JSON.parse(readFileSync(effect.source!.path, 'utf8')).result.scopeMismatch, true);
  const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
    value: { connection, scope, result: { outcome: 'uncertain', returnedId: 96, result: null } } });
  assert.equal(proposed.code, 1, JSON.stringify(proposed));
  assert.equal(command(f.root, 'reconcile', { subject: f.subject }).value.error, 'ASDF_PROVIDER_SCOPE');
});
it('repair B1 fix 1 an actual foreign own project poisons no requested-project lookup', () => {
  const f = fixture(), p = createPlan(f);
  const source = rawWorkItem(96, 'https://dev.azure.com/contoso/Other/_apis/wit/workItems/96', [
    { rel: 'Hyperlink', url: 'https://dev.azure.com/contoso/Storage/_workitems/edit/96' },
  ]);
  source.fields['System.TeamProject'] = 'Other';
  const state = captureOnly(f, p, source);
  assert.equal(state.returnedId, 96);
  const effect = readSnapshot(requestLocation(f.subject.id))!.effects[p.effect.effectId];
  assert.equal(JSON.parse(readFileSync(effect.source!.path, 'utf8')).result.scopeMismatch, true);
  assert.equal(command(f.root, 'reconcile', { subject: f.subject }).value.error, 'ASDF_PROVIDER_SCOPE');
});
const projectId = '11111111-1111-4111-8111-111111111111';
for (const [label, url, metadata, want] of [
  ['organization-level self with TeamProject', 'https://dev.azure.com/contoso/_apis/wit/workItems/81', {}, 0],
  ['named project self', 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/81', {}, 0],
  ['GUID self with actual TeamProject name', `https://dev.azure.com/contoso/${projectId}/_apis/wit/workItems/81`, {}, 0],
  ['observed name and ID mapping', `https://dev.azure.com/contoso/${projectId}/_apis/wit/workItems/81`,
    { project: { name: 'Storage', id: projectId } }, 0],
  ['contradictory explicit project ID', `https://dev.azure.com/contoso/${projectId}/_apis/wit/workItems/81`,
    { project: { name: 'Storage', id: '22222222-2222-4222-8222-222222222222' } }, 1],
  ['GUID alone does not contradict a project name', `https://dev.azure.com/contoso/${projectId}/_apis/wit/workItems/81`,
    { fields: {} }, 0],
  ['legacy collection-level self', 'https://contoso.visualstudio.com/DefaultCollection/_apis/wit/workItems/81', {}, 0],
  ['legacy collection plus named project', 'https://contoso.visualstudio.com/DefaultCollection/Storage/_apis/wit/workItems/81', {}, 0],
  ['legacy named project without collection', 'https://contoso.visualstudio.com/Storage/_apis/wit/workItems/81', {}, 0],
  ['foreign own project name', 'https://dev.azure.com/contoso/Other/_apis/wit/workItems/81', {}, 1],
  ['contradictory explicit project name', 'https://dev.azure.com/contoso/Storage/_apis/wit/workItems/81',
    { project: { name: 'Other' } }, 1],
] as const) {
  it(`repair B1 fix 1 source scope ${label}`, () => {
    const f = fixture(), p = parentReadPlan(f);
    const actual = { ...rawWorkItem(81, url), ...metadata };
    const state = captureOnly(f, p, { complete: true, items: [actual] });
    const submitted = command(f.root, 'tool-submit', { subject: f.subject, callId: p.callId, capture: state.capture,
      value: { connection, scope, result: { complete: true, items: [parent], url } } });
    assert.equal(submitted.code, want, JSON.stringify(submitted));
    if (want) assert.equal(submitted.value.error, 'ASDF_PROVIDER_SCOPE_UNVERIFIED');
    assert.equal(command(f.root, 'tool-state', { subject: f.subject, callId: p.callId }).value.capture.sha256, state.capture.sha256);
  });
}
it('repair B1 fix 1 mixed own-entity scopes cannot be normalized as one requested project', () => {
  const f = fixture(), input = { requestId: f.subject.id, operation: 'browse', scope, levelId: 'requirements' };
  let p = command(f.root, 'intake', input);
  captured(f, p.value.call, actualRaw(processResult), processResult);
  p = command(f.root, 'intake', input);
  const state = captureOnly(f, p.value.call, { items: [parent, {
    ...parent, id: 82, org: 'other-org', url: 'https://dev.azure.com/other-org/Storage/_apis/wit/workItems/82',
    relations: [{ rel: 'Hyperlink', url: 'https://dev.azure.com/contoso/Storage/_workitems/edit/82' }],
  }] });
  const proposed = command(f.root, 'tool-submit', { subject: f.subject, callId: p.value.call.callId, capture: state.capture,
    value: { connection, scope, result: { items: [parent], end: 'unknown', nextCursor: null } } });
  assert.equal(proposed.code, 1, JSON.stringify(proposed));
  assert.equal(proposed.value.error, 'ASDF_PROVIDER_SCOPE_UNVERIFIED');
});

function assignmentReadFixture() {
  const ctx = newContext();
  newItem({ id: 42, org: scope.org, project: scope.project, kind: 'parent', type: 'User Story', title: 'Observed work' });
  const subject = { kind: 'work' as const, key: 'ado:contoso:42' }, root = itemPath(42)!;
  const opened = runEngine(['open', '-File', proofFixture(root, 'open-observation.json',
    { eventId: `observation-${++sequence}`, work: subject.key }).path]);
  assert.equal(opened.exitCode, 0, opened.output);
  const sessionId = 'native-provider-session';
  selectControllerConversation({ subject, observation: { sessionId, timestamp: Date.now(),
    cwd: ctx.src, prompt: 'Continue the selected existing work.' } });
  const binding = { ...tools.find(t => t.id === 'item')!, id: 'selected-observation', operation: 'observation',
    reads: [{ toolName: 'arbitrary-prefix.query',
      inputSchema: schema({ action: str, project: str, wiql: str, top: int }, ['action', 'project', 'wiql', 'top']),
      arguments: { action: 'wiql', project: scope.project, top: 200,
        wiql: "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = 'Storage' AND [System.AssignedTo] = @Me AND [System.Id] IN (42)" } }] };
  assert.equal(command(root, 'tools', { subject, tools: [binding] }).code, 0);
  const first = command(root, 'refresh', { subject });
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.value.call.operation, 'process-source');
  return { ctx, root, subject, sessionId, plan: first.value.call };
}
const wiqlRow = (id = 42, org = 'contoso', project = projectId) => ({
  id, url: `https://dev.azure.com/${org}/${project}/_apis/wit/workItems/${id}`,
});
const wiqlResult = (workItems: object[]) => ({
  queryType: 'Flat', queryResultType: 'WorkItem', asOf: '2026-11-10T12:00:00Z',
  columns: [{ referenceName: 'System.Id', name: 'ID', url: 'https://dev.azure.com/contoso/_apis/wit/fields/System.Id' }],
  sortColumns: [], workItems,
});
for (const envelope of ['direct', 'MCP text'] as const) {
  it(`WIQL ${envelope} supporting read completes without a projection and resumes without another query`, () => {
    const f = assignmentReadFixture(), raw = wiqlResult([wiqlRow()]);
    const actual = envelope === 'direct' ? raw : { content: [{ type: 'text', text: JSON.stringify(raw) }], isError: false };
    const state = captureOnly(f, f.plan, actual), bytes = readFileSync(state.capture.path);
    const submit = { subject: f.subject, callId: f.plan.callId, capture: state.capture };
    const legacy = command(f.root, 'tool-submit', { ...submit, value: { connection, scope, result: raw } });
    assert.equal(legacy.code, 0, `an earlier conductor's projection is still accepted: ${JSON.stringify(legacy)}`);
    assert.equal(command(f.root, 'tool-start', { subject: f.subject, callId: f.plan.callId }).code, 1);
    const next = command(f.root, 'refresh', { subject: f.subject });
    assert.equal(next.code, 0, JSON.stringify(next));
    assert.equal(next.value.call.operation, 'observation', 'consume the captured query instead of invoking it again');
    assert.equal(next.value.call.arguments.id, 42);
    const observation = { revision: 3, complete: true, signals: {
      workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' } } };
    captured(f, next.value.call, rawWorkItem(42, wiqlRow().url), observation);
    const refreshed = command(f.root, 'refresh', { subject: f.subject });
    assert.equal(refreshed.code, 0, JSON.stringify(refreshed));
    assert.equal(refreshed.value.complete, true);
    assert.deepEqual(readFileSync(state.capture.path), bytes);
  });
}
const observedWork = { revision: 3, complete: true, signals: { workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' } } };
for (const [label, rows, want] of [
  ['foreign organization', [wiqlRow(42, 'foreign')], 'rejected'],
  ['mixed organizations', [wiqlRow(), wiqlRow(43, 'foreign')], 'rejected'],
  ['mixed projects', [wiqlRow(), wiqlRow(43, 'contoso', '22222222-2222-4222-8222-222222222222')], 'rejected'],
  ['empty result', [], 'accepted'],
  ['organization-only URLs', [{ id: 42, url: 'https://dev.azure.com/contoso/_apis/wit/workItems/42' }], 'accepted'],
] as const) {
  it(`WIQL ${label} supporting read is ${want} against the selected scope`, () => {
    const f = assignmentReadFixture();
    const raw = { ...wiqlResult([...rows]), diagnostics: { org: scope.org, project: projectId } };
    const state = captureOnly(f, f.plan, raw), bytes = readFileSync(state.capture.path);
    const next = command(f.root, 'refresh', { subject: f.subject });
    assert.equal(next.code, 0, JSON.stringify(next));
    assert.equal(next.value.call.operation, 'observation');
    captured(f, next.value.call, rawWorkItem(42, wiqlRow().url), observedWork);
    const refreshed = command(f.root, 'refresh', { subject: f.subject });
    if (want === 'rejected') {
      assert.equal(refreshed.code, 1, JSON.stringify(refreshed));
      assert.equal(refreshed.value.error, 'ASDF_PROVIDER_SCOPE');
    } else {
      assert.equal(refreshed.code, 0, JSON.stringify(refreshed));
      assert.equal(refreshed.value.complete, true);
    }
    assert.deepEqual(readFileSync(state.capture.path), bytes);
  });
}
it('a large supporting read saved by the host is kept in full and refresh continues without a projection', () => {
  const f = assignmentReadFixture(), compact = JSON.stringify(wiqlResult([wiqlRow()]));
  const full = JSON.stringify(wiqlResult([wiqlRow()]), null, 2), saved = hostSavedPath();
  writeFileSync(saved, full);
  const state = captureText(f, f.plan, savedNotice(saved, compact.slice(0, 40))), bytes = readFileSync(state.capture.path);
  rmSync(saved);
  const next = command(f.root, 'refresh', { subject: f.subject });
  assert.equal(next.code, 0, JSON.stringify(next));
  assert.equal(next.value.call.operation, 'observation', 'the complete saved result was retained when it arrived');
  const kept = command(f.root, 'tool-state', { subject: f.subject, callId: f.plan.callId }).value;
  assert.equal(kept.state, 'normalized');
  assert.equal(kept.outputSource, saved);
  assert.equal(readFileSync(kept.output.path, 'utf8'), full);
  assert.deepEqual(readFileSync(state.capture.path), bytes, 'the original capture is never rewritten');
  captured(f, next.value.call, rawWorkItem(42, wiqlRow().url), observedWork);
  const refreshed = command(f.root, 'refresh', { subject: f.subject });
  assert.equal(refreshed.code, 0, JSON.stringify(refreshed));
  assert.equal(refreshed.value.complete, true);
});
for (const [label, where] of [
  ['that is gone', () => hostSavedPath()],
  ['outside the host temp folder', () => join(REPO, 'package.json')],
] as const) {
  it(`a saved result ${label} is read again, never taken from its preview`, () => {
    const f = assignmentReadFixture(), raw = wiqlResult([wiqlRow()]);
    const state = captureText(f, f.plan, savedNotice(where(), JSON.stringify(raw))), bytes = readFileSync(state.capture.path);
    const again = command(f.root, 'refresh', { subject: f.subject });
    assert.equal(again.code, 0, JSON.stringify(again));
    assert.equal(again.value.status, 'tool-needed');
    assert.equal(again.value.call.operation, 'process-source');
    assert.notEqual(again.value.call.callId, f.plan.callId);
    assert.deepEqual(again.value.call.arguments, f.plan.arguments);
    assert.match(again.value.issue, /saved/i);
    const old = command(f.root, 'tool-state', { subject: f.subject, callId: f.plan.callId }).value;
    assert.equal(old.state, 'captured');
    assert.ok(old.retired?.reason);
    assert.equal(old.output, undefined);
    assert.deepEqual(readFileSync(state.capture.path), bytes);
    captureOnly(f, again.value.call, raw);
    const next = command(f.root, 'refresh', { subject: f.subject });
    assert.equal(next.code, 0, JSON.stringify(next));
    assert.equal(next.value.call.operation, 'observation');
  });
}
it('a failed or uncaptured supporting read is repeated instead of blocking the refresh', () => {
  const f = assignmentReadFixture();
  const failed = captureOnly(f, f.plan, null, { message: 'The server closed the connection.', code: 'network' });
  const projected = command(f.root, 'tool-submit', { subject: f.subject, callId: f.plan.callId, capture: failed.capture,
    value: { connection, scope, result: wiqlResult([wiqlRow()]) } });
  assert.equal(projected.code, 1, 'a failed supporting read cannot be completed by a projection');
  assert.equal(projected.value.error, 'ASDF_NATIVE_READ_REPEAT');
  const again = command(f.root, 'refresh', { subject: f.subject });
  assert.equal(again.code, 0, JSON.stringify(again));
  assert.equal(again.value.status, 'tool-needed');
  assert.notEqual(again.value.call.callId, f.plan.callId);
  assert.ok(again.value.issue);
  assert.equal(command(f.root, 'tool-start', { subject: f.subject, callId: again.value.call.callId }).code, 0);
  const lost = command(f.root, 'refresh', { subject: f.subject });
  assert.equal(lost.code, 0, JSON.stringify(lost));
  assert.equal(lost.value.status, 'tool-needed', 'a read whose result never arrived is safe to repeat');
  assert.ok(![f.plan.callId, again.value.call.callId].includes(lost.value.call.callId));
  captureOnly(f, lost.value.call, wiqlResult([wiqlRow()]));
  const next = command(f.root, 'refresh', { subject: f.subject });
  assert.equal(next.code, 0, JSON.stringify(next));
  assert.equal(next.value.call.operation, 'observation');
});
