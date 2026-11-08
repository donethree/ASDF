// Controlled public host-tool payloads, never actual user schedules.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { localPRFixture } from './task7-helpers.ts';
import { REPO, independentNodeTests, proofFixture, newContext, fixtureStage, fixtureItem, fixtureLiveWatch } from './helpers.ts';
import { newItem, itemPath } from '../scripts/lib/itemStore.ts';
import { selectControllerConversation, captureUserPrompt } from '../scripts/lib/controller.ts';
import { loadWorkflow } from '../scripts/lib/engine.ts';
import { readLocalPRWatch, prepareLocalPRWait } from '../scripts/lib/localPRWatch.ts';
import { readLiveWatch } from '../scripts/lib/liveWatch.ts';
import { bindLiveSchedule } from '../scripts/lib/liveContinuation.ts';
import { prepareLiveWait } from '../scripts/lib/liveContinuation.ts';

let sequence = 0;
const tools = ['list', 'create', 'stop'].map(action => ({
  id: `schedule-${action}`, connectionId: 'controlled-current-host', operation: `schedule-${action}`,
  toolName: 'functions.manage_schedule', parameters: {}, fixed: { action },
  inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'create', 'stop'] },
    interval: { type: 'string' }, prompt: { type: 'string' }, id: { type: 'integer', minimum: 1 } },
    required: ['action'], additionalProperties: false },
}));
function cli(root: string, operation: string, input: unknown) {
  const file = proofFixture(root, `native-scheduler-input-${++sequence}.json`, input);
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'controller', operation, '-File', file.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  return { code: r.status, value: JSON.parse(r.stdout || '{}'), stderr: r.stderr };
}
function fixture(available = true) {
  const f = localPRFixture(), subject = { kind: 'work' as const, key: f.key };
  prepareLocalPRWait(f.work, f.threadId, f.key);
  selectControllerConversation({ subject, observation: { sessionId: 'selected-schedule-session', timestamp: Date.now(),
    cwd: f.ctx.workspace, prompt: 'Continue the selected PR watch.' } });
  const r = cli(f.root, 'tools', { subject, tools: available ? tools : [] });
  assert.equal(r.code, 0, JSON.stringify(r));
  return { ...f, subject };
}
function schedule(f: ReturnType<typeof fixture>, operation: string, extra: object = {}) {
  return cli(f.root, 'schedule', { workKey: f.key, operation, ...extra });
}
function capture(f: { root: string; subject: any; ctx: ReturnType<typeof newContext>; sessionId?: string }, plan: any, result: unknown) {
  const start = cli(f.root, 'tool-start', { subject: f.subject, callId: plan.callId });
  assert.equal(start.code, 0, JSON.stringify(start));
  const payload = { sessionId: f.sessionId ?? 'selected-schedule-session', timestamp: Date.now(), cwd: f.ctx.workspace,
    toolName: plan.toolName, toolArgs: plan.arguments, toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(result) } };
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(payload), encoding: 'utf8' }));
  assert.equal(r.status, 0, r.stderr);
  const call = cli(f.root, 'tool-state', { subject: f.subject, callId: plan.callId });
  assert.equal(call.code, 0, JSON.stringify(call));
  assert.deepEqual(JSON.parse(readFileSync(call.value.capture.path, 'utf8')).payload, payload);
  return call.value;
}
function prepared(f: ReturnType<typeof fixture>) {
  const r = schedule(f, 'prepare', { threadId: f.threadId, rootWorkKey: f.key });
  assert.equal(r.code, 0, JSON.stringify(r));
  return r.value;
}
it('repair B available host scheduling inventories, registers once and binds its actual ID for selected local work', () => {
  const f = fixture(), p = prepared(f);
  assert.equal(p.continuation, 'reconcile');
  assert.equal(p.call.operation, 'schedule-list');
  assert.deepEqual(p.call.arguments, { action: 'list' });
  capture(f, p.call, { complete: true, schedules: [{ id: 999, prompt: 'Unrelated actual schedule', interval: '5m' }] });
  const create = schedule(f, 'reconcile');
  assert.equal(create.code, 0, JSON.stringify(create));
  assert.equal(create.value.call.operation, 'schedule-create');
  assert.equal(create.value.call.arguments.interval, '5m');
  capture(f, create.value.call, { id: 123, interval: '5m', prompt: create.value.call.arguments.prompt });
  const bound = schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.watch.scheduleId, 123);
  assert.equal(bound.value.watch.kind, 'local-pr-watch');
  assert.equal(bound.value.mergeAuthorized, false);
  const duplicate = cli(f.root, 'tool-start', { subject: f.subject, callId: create.value.call.callId });
  assert.equal(duplicate.code, 1);
  assert.equal(duplicate.value.error, 'ASDF_NATIVE_INVOCATION_UNCERTAIN');
});
it('repair B unavailable scheduling is honest manual continuation and local design does not poll', () => {
  const f = fixture(false), p = prepared(f);
  assert.equal(p.continuation, 'manual-only');
  assert.equal(p.mergeAuthorized, false);
  assert.equal(p.call, undefined);
});
it('repair B unknown registration reconciles complete inventory without duplicate or unrelated cancellation', () => {
  const f = fixture(), p = prepared(f);
  capture(f, p.call, { complete: true, schedules: [] });
  const create = schedule(f, 'reconcile').value.call;
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: create.callId }).code, 0);
  const unknown = schedule(f, 'register');
  assert.equal(unknown.code, 0, JSON.stringify(unknown));
  assert.equal(unknown.value.status, 'awaiting-tool-result');
  const inventory = schedule(f, 'inventory');
  assert.equal(inventory.code, 0, JSON.stringify(inventory));
  capture(f, inventory.value.call, { complete: true, schedules: [
    { id: 666, prompt: 'Another work watch', interval: '5m' },
    { id: 222, prompt: create.arguments.prompt, interval: '5m' },
  ] });
  const recovered = schedule(f, 'reconcile');
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.value.watch.scheduleId, 222);
  assert.equal(recovered.value.call, undefined);
  const stopped = schedule(f, 'stop');
  assert.equal(stopped.code, 0, JSON.stringify(stopped));
  capture(f, stopped.value.call, { complete: true, schedules: [
    { id: 666, prompt: 'Another work watch', interval: '5m' },
    { id: 222, prompt: create.arguments.prompt, interval: '5m' },
  ] });
  const cancel = schedule(f, 'reconcile');
  assert.equal(cancel.value.call.operation, 'schedule-stop');
  assert.deepEqual(cancel.value.call.arguments, { action: 'stop', id: 222 });
});
it('repair B timer protocol cannot enter human approval capture and stale ticks cannot advance a watch', () => {
  const f = fixture(), p = prepared(f);
  capture(f, p.call, { complete: true, schedules: [] });
  const create = schedule(f, 'reconcile').value.call;
  capture(f, create, { id: 123, interval: '5m', prompt: create.arguments.prompt });
  schedule(f, 'bind');
  const before = loadWorkflow(f.work).snapshot;
  const prompt = { sessionId: 'selected-schedule-session', timestamp: Date.now(), cwd: f.ctx.workspace, prompt: create.arguments.prompt };
  assert.equal(captureUserPrompt(prompt), null, 'timer is protocol observation, never a fresh human decision');
  const tick = schedule(f, 'check', { timer: prompt });
  assert.equal(tick.code, 0, JSON.stringify(tick));
  assert.equal(tick.value.mergeAuthorized, false);
  const duplicate = schedule(f, 'check', { timer: prompt });
  assert.equal(duplicate.code, 1, JSON.stringify(duplicate));
  assert.equal(duplicate.value.error, 'ASDF_LIVE_STALE', 'a cadence change retires the source before any cached replay');
  assert.equal(loadWorkflow(f.work).snapshot.revision, before.revision + 2, 'one enter and one unavailable-read finish');
  assert.equal(readLocalPRWatch(f.work)!.intervalSeconds, 600);
  const current = readLocalPRWatch(f.work)!;
  const stale = schedule(f, 'check', { timer: { ...prompt, timestamp: Date.now() + 1 } });
  assert.equal(stale.code, 1);
  assert.equal(stale.value.error, 'ASDF_LIVE_STALE');
  assert.deepEqual(readLocalPRWatch(f.work), current);
});
it('repair B numeric scheduling preserves genuine v1 watch records separately from local keys', () => {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Numeric fixture' });
  fixtureStage(42, 'pr-open');
  fixtureItem(42, { ado: { prId: 71 } });
  const threadId = 'b06bb5c8-1024-45b1-b5c8-28e310981a2b';
  const historical = fixtureLiveWatch(42, threadId, 1, new Date());
  bindLiveSchedule(42, '', historical, 7);
  const subject = { kind: 'work', key: 'ado:contoso:42' };
  selectControllerConversation({ subject, observation: { sessionId: 'selected-schedule-session', timestamp: Date.now(),
    cwd: ctx.workspace, prompt: 'Continue this numeric watch.' } });
  assert.equal(cli(ctx.context, 'tools', { subject, tools }).code, 0);
  const p = cli(ctx.context, 'schedule', { workKey: subject.key, operation: 'prepare',
    threadId, rootWorkKey: subject.key });
  assert.equal(p.code, 0, JSON.stringify(p));
  assert.equal(p.value.watch.item.id, 42);
  assert.equal(readLiveWatch(42)!.item.org, 'contoso');
  assert.equal(readLiveWatch(42)!.schemaVersion, 1);
  assert.equal('workKey' in p.value.watch, false);
});
it('repair B existing live entry uses discovered available scheduling rather than hardcoded manual', () => {
  const f = fixture();
  const r = cli(f.root, 'live', { workKey: f.key, operation: 'prepare', threadId: f.threadId, rootWorkKey: f.key });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.call?.operation, 'schedule-list');
  assert.equal(r.value.continuation, 'reconcile');
});
it('repair B framed own timer protocol is never captured as a human response', () => {
  const f = fixture(), p = prepared(f);
  capture(f, p.call, { complete: true, schedules: [] });
  const create = schedule(f, 'reconcile').value.call;
  capture(f, create, { id: 123, interval: '5m', prompt: create.arguments.prompt });
  schedule(f, 'bind');
  const payload = { sessionId: 'selected-schedule-session', timestamp: Date.now(), cwd: f.ctx.workspace,
    prompt: `Host scheduled prompt:\n${create.arguments.prompt}` };
  assert.equal(captureUserPrompt(payload), null);
});
it('repair B late registration result remains captured after suspension without binding a stale generation', () => {
  const f = fixture(), p = prepared(f);
  capture(f, p.call, { complete: true, schedules: [] });
  const create = schedule(f, 'reconcile').value.call;
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: create.callId }).code, 0);
  const suspended = schedule(f, 'suspend');
  assert.equal(suspended.code, 0, JSON.stringify(suspended));
  assert.equal(suspended.value.watch.intervalSeconds, 300);
  const payload = { sessionId: 'selected-schedule-session', timestamp: Date.now(), cwd: f.ctx.workspace,
    toolName: create.toolName, toolArgs: create.arguments,
    toolResult: { resultType: 'success', textResultForLlm: JSON.stringify({ id: 777, prompt: create.arguments.prompt }) } };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(payload), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const original = cli(f.root, 'tool-state', { subject: f.subject, callId: create.callId });
  assert.ok(original.value.capture, 'late exact returned ID/source must survive a new inventory call');
  assert.equal(original.value.returnedId, 777);
  assert.notEqual(readLocalPRWatch(f.work)!.scheduleId, 777);
});
it('repair B public manual live check needs no fabricated timer message', () => {
  const f = fixture(), p = prepared(f);
  capture(f, p.call, { complete: true, schedules: [] });
  const create = schedule(f, 'reconcile').value.call;
  capture(f, create, { id: 123, prompt: create.arguments.prompt });
  const bound = schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  const key = { watchId: bound.value.watch.watchId, generation: bound.value.watch.generation };
  const r = cli(f.root, 'live', { workKey: f.key, operation: 'check', key });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.watch.intervalSeconds, 600);
  assert.equal(r.value.mergeAuthorized, false);
});

function b2Fixture(available = true, selected = true, interval = 300) {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'B2 numeric watch' });
  fixtureStage(42, 'pr-open');
  fixtureItem(42, { ado: { prId: 71 } });
  const key = 'ado:contoso:42', subject = { kind: 'work' as const, key };
  const threadId = 'b06bb5c8-1024-45b1-b5c8-28e310981a2b';
  const historical = prepareLiveWait(42, '', threadId, 42);
  if (interval !== 300) writeFileSync(join(itemPath(42)!, 'live-watch.json'),
    JSON.stringify({ ...historical, intervalSeconds: interval }));
  const f = { ctx, key, subject, root: itemPath(42)!, threadId, sessionId: 'b2-s1' };
  if (selected) b2Select(f, available ? tools : []);
  return f;
}
function b2Select(f: ReturnType<typeof b2Fixture>, bindings: unknown[] = tools) {
  selectControllerConversation({ subject: f.subject, observation: { sessionId: f.sessionId,
    timestamp: Date.now(), cwd: f.ctx.workspace, prompt: 'Continue this selected work.' } });
  const r = cli(f.root, 'tools', { subject: f.subject, tools: bindings });
  assert.equal(r.code, 0, JSON.stringify(r));
}
function b2Schedule(f: ReturnType<typeof b2Fixture>, operation: string, extra: object = {}) {
  return cli(f.root, 'schedule', { workKey: f.key, operation, ...extra });
}
function b2Bound(f: ReturnType<typeof b2Fixture>) {
  const inventory = b2Schedule(f, 'inventory');
  assert.equal(inventory.code, 0, JSON.stringify(inventory));
  capture(f, inventory.value.call, { complete: true, schedules: [] });
  const create = b2Schedule(f, 'reconcile');
  assert.equal(create.code, 0, JSON.stringify(create));
  capture(f, create.value.call, { id: 123, prompt: create.value.call.arguments.prompt });
  const bound = b2Schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  return { ...bound.value, prompt: create.value.call.arguments.prompt, create: create.value.call };
}
it('repair B2 S1 to S2 manual check and stop retire only selected transport lineage', () => {
  const f = b2Fixture(), first = b2Bound(f);
  f.sessionId = 'b2-s2'; b2Select(f, []);
  const r = cli(f.root, 'live', { workKey: f.key, operation: 'check' });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.mergeAuthorized, false);
  assert.notEqual(r.value.watch.scheduleId, 123);
  assert.ok(r.value.watch.generation > first.watch.generation);
  const retired = JSON.parse(readFileSync(join(f.root, 'engine', 'native-tools', 'schedule-transport.json'), 'utf8'));
  assert.ok(retired.history.some((t: any) => t.sessionId === 'b2-s1'
    && t.registrations.some((r: any) => r.callId === first.create.callId)));
  const stopped = b2Schedule(f, 'stop');
  assert.equal(stopped.code, 0, JSON.stringify(stopped));
  assert.equal(readLiveWatch(42)!.status, 'stopped');
  assert.equal(stopped.value.call, undefined, 'S2 cannot inspect/cancel S1 local timers');
});
it('repair B2 no selection remains honest manual continuation rather than binding failure', () => {
  const f = b2Fixture(false, false);
  const r = b2Schedule(f, 'prepare', { threadId: f.threadId, rootWorkKey: f.key });
  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.value.continuation, 'manual-only');
  assert.equal(r.value.call, undefined);
  const checked = b2Schedule(f, 'check');
  assert.equal(checked.code, 0, JSON.stringify(checked));
  assert.equal(checked.value.mergeAuthorized, false);
  assert.equal(checked.value.continuation, 'manual-only');
  assert.equal(checked.value.refreshed, false);
  assert.equal(checked.value.observationKind, 'manual');
});
it('repair B2 known scheduler schema failure preflights before watch preparation or handoff mutation', () => {
  const f = b2Fixture(), first = b2Bound(f);
  f.sessionId = 'b2-s2';
  b2Select(f, tools.map(t => t.operation !== 'schedule-list' ? t : { ...t,
    inputSchema: { ...t.inputSchema, required: ['action', 'unsupportedArgument'] } }));
  const before = readLiveWatch(42), revision = loadWorkflow((awaitWork(f))).snapshot.revision;
  const r = b2Schedule(f, 'prepare', { threadId: '0150debf-3a8c-4924-bd20-d0e2ac7b8a64', rootWorkKey: f.key });
  assert.equal(r.code, 1);
  assert.equal(r.value.error, 'ASDF_NATIVE_SCHEMA');
  assert.deepEqual(readLiveWatch(42), before);
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
  assert.equal(first.watch.scheduleId, 123);
});

import { resolveWork } from '../scripts/lib/work.ts';
function awaitWork(f: ReturnType<typeof b2Fixture>) { return resolveWork(f.key); }
it('repair B2 genuine hook timer observations are readable and stable-cadence fires do not replay old reads', () => {
  const f = b2Fixture(true, true, 3600), bound = b2Bound(f);
  const read = { id: 'selected-read', connectionId: 'controlled-current-provider', operation: 'observation',
    toolName: 'controlled-provider.workitem', parameters: { project: 'project', id: 'id' }, fixed: { action: 'get' },
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, id: { type: 'integer' },
      action: { type: 'string' } }, required: ['project', 'id', 'action'], additionalProperties: false } };
  assert.equal(cli(f.root, 'tools', { subject: f.subject, tools: [...tools, read] }).code, 0);
  const fire = (timestamp: number) => {
    const payload = { sessionId: f.sessionId, timestamp, cwd: f.ctx.workspace, prompt: bound.prompt };
    const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'user-prompt.ts')],
      { cwd: REPO, env: process.env, input: JSON.stringify(payload), encoding: 'utf8' }));
    assert.equal(hook.status, 0, hook.stderr);
    assert.deepEqual(JSON.parse(hook.stdout), {}, 'command-hook output is dropped; read durable source instead');
    const sources = b2Schedule(f, 'observations');
    assert.equal(sources.code, 0, JSON.stringify(sources));
    const row = sources.value.observations.find((r: any) => r.payload.timestamp === timestamp);
    assert.ok(row, 'real scoped read route retains the original hook payload');
    assert.deepEqual(sources.value.next, row.proof, 'the conductor can select the genuine unchecked fire without guessing from a constant prompt');
    assert.deepEqual(JSON.parse(readFileSync(row.proof.path, 'utf8')).payload, payload);
    return row.proof;
  };
  const firstSource = fire(Date.now()), revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  const first = b2Schedule(f, 'check', { timer: firstSource });
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.value.call.operation, 'observation');
  const normalized = { revision: 101, complete: true, signals: {
    workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' } } };
  const original = capture(f, first.value.call, { org: 'contoso', project: 'Storage', ...normalized });
  const submitted = cli(f.root, 'tool-submit', { subject: f.subject, callId: first.value.call.callId,
    capture: original.capture, value: { connection: { id: read.connectionId, org: 'contoso' },
      scope: { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } }, result: normalized } });
  assert.equal(submitted.code, 0, JSON.stringify(submitted));
  assert.equal(b2Schedule(f, 'check', { timer: firstSource }).code, 0);
  assert.equal(readLiveWatch(42)!.generation, bound.watch.generation);
  const finishedRevision = loadWorkflow(awaitWork(f)).snapshot.revision;
  assert.ok(finishedRevision > revision);
  const replay = b2Schedule(f, 'check', { timer: firstSource });
  assert.equal(replay.code, 0, JSON.stringify(replay));
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, finishedRevision);
  const secondSource = fire(Date.now());
  const second = b2Schedule(f, 'check', { timer: secondSource });
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(second.value.call.operation, 'observation');
  assert.notEqual(second.value.call.callId, first.value.call.callId, 'a distinct actual fire needs a fresh provider call');
  const secondNormalized = { ...normalized, revision: 102 };
  const secondOriginal = capture(f, second.value.call, { org: 'contoso', project: 'Storage', ...secondNormalized });
  assert.equal(cli(f.root, 'tool-submit', { subject: f.subject, callId: second.value.call.callId,
    capture: secondOriginal.capture, value: { connection: { id: read.connectionId, org: 'contoso' },
      scope: { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } }, result: secondNormalized } }).code, 0);
  const secondFinished = b2Schedule(f, 'check', { timer: secondSource });
  assert.equal(secondFinished.code, 0, JSON.stringify(secondFinished));
  assert.equal(secondFinished.value.refreshed, true);
  assert.equal(readLiveWatch(42)!.generation, bound.watch.generation);
  assert.ok(loadWorkflow(awaitWork(f)).snapshot.revision > finishedRevision);
  assert.equal(b2Schedule(f, 'observations').value.next, null, 'completed observations are not another fire');
  assert.equal(captureUserPrompt({ sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.workspace,
    prompt: `Host scheduled prompt:\n${bound.prompt}` }), null, 'no timer-derived human decision');
});
it('repair B2 scheduler projection is source bound and corrected submission remains possible', () => {
  const f = b2Fixture(), inventory = b2Schedule(f, 'inventory').value.call;
  const source = capture(f, inventory, { tasks: [{ schedule_id: 999, message: 'Unrelated exact prompt' }],
    inventory: { scope: 'session', complete: true }, truncated: false });
  const submit = (result: unknown) => cli(f.root, 'tool-submit', { subject: f.subject, callId: inventory.callId,
    capture: source.capture, value: { result,
      connection: undefined, scope: undefined } });
  const value = { complete: true, schedules: [{ id: 999, prompt: 'Unrelated exact prompt' }],
    evidence: { rows: ['tasks'], id: ['schedule_id'], prompt: ['message'],
      completeness: ['inventory', 'complete'], sessionScope: ['inventory', 'scope'] } };
  const bad = submit({ ...value, schedules: [{ id: 12345, prompt: 'Unrelated exact prompt' }] });
  assert.equal(bad.code, 1);
  const good = submit(value);
  assert.equal(good.code, 0, JSON.stringify(good));
  const create = b2Schedule(f, 'reconcile');
  assert.equal(create.code, 0, JSON.stringify(create));
  assert.equal(create.value.call.operation, 'schedule-create');
});
it('repair B2 stale generation is refused before a cached timer result can replay', () => {
  const f = b2Fixture(true, true, 3600), bound = b2Bound(f);
  const timer = { sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.workspace, prompt: bound.prompt };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'user-prompt.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(timer), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const checked = b2Schedule(f, 'check', { timer });
  assert.equal(checked.code, 0, JSON.stringify(checked));
  const stopped = b2Schedule(f, 'stop');
  assert.equal(stopped.code, 0, JSON.stringify(stopped));
  const revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  const replay = b2Schedule(f, 'check', { timer });
  assert.equal(replay.code, 1);
  assert.equal(replay.value.error, 'ASDF_LIVE_STALE');
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
});

it('repair B2 S2 scheduled continuation inventories its own session without borrowing S1 IDs', () => {
  const f = b2Fixture(), first = b2Bound(f);
  f.sessionId = 'b2-s2'; b2Select(f);
  const next = b2Schedule(f, 'prepare', { threadId: f.threadId, rootWorkKey: f.key });
  assert.equal(next.code, 0, JSON.stringify(next));
  assert.equal(next.value.call.operation, 'schedule-list');
  capture(f, next.value.call, { complete: true, schedules: [
    { id: 123, prompt: first.prompt }, { id: 999, prompt: 'Unrelated current-session timer' },
  ] });
  const create = b2Schedule(f, 'reconcile');
  assert.equal(create.code, 0, JSON.stringify(create));
  assert.equal(create.value.call.operation, 'schedule-create');
  assert.notEqual(create.value.call.arguments.prompt, first.prompt);
  capture(f, create.value.call, { id: 124, prompt: create.value.call.arguments.prompt });
  const bound = b2Schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.watch.scheduleId, 124);
  assert.ok(bound.value.watch.generation > first.watch.generation);
  const late = b2Schedule(f, 'check', { timer: { sessionId: 'b2-s1', timestamp: Date.now(),
    cwd: f.ctx.workspace, prompt: first.prompt } });
  assert.equal(late.code, 1);
  assert.equal(late.value.error, 'ASDF_LIVE_STALE');
});

const b2Evidence = { rows: ['tasks'], id: ['schedule_id'], prompt: ['message'],
  completeness: ['inventory', 'complete'], sessionScope: ['inventory', 'scope'] };
function b2Submit(f: ReturnType<typeof b2Fixture>, call: any, original: any, result: unknown) {
  return cli(f.root, 'tool-submit', { subject: f.subject, callId: call.callId, capture: original.capture, value: { result } });
}
it('repair B2 inventory diagnostics are not session completeness and reject without freezing normalization', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  const original = capture(f, list, { tasks: [], diagnostics: { complete: true, scope: 'session' },
    inventory: { complete: true, scope: 'session' } });
  const incorrect = b2Submit(f, list, original, { complete: true, schedules: [], evidence: { ...b2Evidence,
    completeness: ['diagnostics', 'complete'], sessionScope: ['diagnostics', 'scope'] } });
  assert.equal(incorrect.code, 1, 'arbitrary metadata cannot assert complete actual inventory');
  const corrected = b2Submit(f, list, original, { complete: true, schedules: [], evidence: b2Evidence });
  assert.equal(corrected.code, 0, JSON.stringify(corrected));
});
it('repair B2 scheduler failed or ambiguous originals cannot freeze a successful empty inventory', () => {
  for (const raw of [
    { isError: true, structuredContent: { complete: true, schedules: [] } },
    { structuredContent: { complete: true, schedules: [] }, content: [{ type: 'text',
      text: '{"complete":true,"schedules":[{"id":9,"prompt":"other"}]}' }] },
    { tasks: [], inventory: { complete: true, scope: 'session' }, truncated: true },
    { tasks: [], inventory: { complete: true, scope: 'session' }, pagination: { nextToken: 'another-page' } },
    { tasks: [{ schedule_id: 9, message: 'other' }, { schedule_id: 9, message: 'different' }],
      inventory: { complete: true, scope: 'session' } },
  ]) {
    const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call, original = capture(f, list, raw);
    const proposed = b2Submit(f, list, original, { complete: true, schedules: [], evidence: b2Evidence });
    assert.equal(proposed.code, 1, JSON.stringify(raw));
    assert.equal(cli(f.root, 'tool-state', { subject: f.subject, callId: list.callId }).value.normalized, undefined);
    const reconcile = b2Schedule(f, 'reconcile');
    assert.equal(reconcile.code, 0, JSON.stringify(reconcile));
    if (raw.tasks?.length) assert.equal(reconcile.value.call.operation, 'schedule-list');
    else assert.equal(reconcile.value.continuation, 'manual-only');
    assert.ok(reconcile.value.issue);
  }
});
it('repair B2 source-bound MCP scheduler create preserves IDs and prompts with corrected original submission', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  capture(f, list, { content: [{ type: 'text', text: JSON.stringify({ complete: true, schedules: [] }) }] });
  const create = b2Schedule(f, 'reconcile').value.call;
  const raw = { task: { scheduleId: 432, message: create.arguments.prompt } };
  const original = capture(f, create, { structuredContent: raw, content: [{ type: 'text', text: JSON.stringify(raw) }] });
  const evidence = { entity: ['task'], id: ['scheduleId'], prompt: ['message'] };
  assert.equal(b2Submit(f, create, original, { id: 433, prompt: create.arguments.prompt, evidence }).code, 1);
  assert.equal(b2Submit(f, create, original, { id: 432, prompt: 'invented prompt', evidence }).code, 1);
  const good = b2Submit(f, create, original, { id: 432, prompt: create.arguments.prompt, evidence });
  assert.equal(good.code, 0, JSON.stringify(good));
  const bound = b2Schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.watch.scheduleId, 432);
  assert.equal(bound.value.mergeAuthorized, false);
});
it('repair B2 unknown registration with complete no-match never duplicates or cancels unrelated schedules', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  capture(f, list, { complete: true, schedules: [] });
  const create = b2Schedule(f, 'reconcile').value.call;
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: create.callId }).code, 0);
  const inventory = b2Schedule(f, 'inventory').value.call;
  capture(f, inventory, { complete: true, schedules: [{ id: 88, prompt: 'Unrelated watch' }] });
  const result = b2Schedule(f, 'reconcile');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.continuation, 'manual-only');
  assert.equal(result.value.call, undefined);
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: create.callId }).code, 1);
});
it('repair B2 a known read schema failure leaves the watch unchanged before a manual check', () => {
  const f = b2Fixture(false), before = readLiveWatch(42);
  assert.equal(cli(f.root, 'tools', { subject: f.subject, tools: [{ id: 'bad-read', connectionId: 'provider',
    operation: 'observation', toolName: 'provider.read', parameters: {}, fixed: {},
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] }).code, 0);
  const revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  const result = b2Schedule(f, 'check');
  assert.equal(result.code, 1);
  assert.equal(result.value.error, 'ASDF_PROVIDER_CAPABILITY');
  assert.deepEqual(readLiveWatch(42), before);
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
});
it('repair B2 reselecting the same native session retires an unresolved old inventory without a binding lock', () => {
  const f = b2Fixture(), first = b2Schedule(f, 'inventory').value.call;
  const original = capture(f, first, { tasks: [], inventory: { complete: true, scope: 'session' } });
  b2Select(f);
  const next = b2Schedule(f, 'prepare', { threadId: f.threadId, rootWorkKey: f.key });
  assert.equal(next.code, 0, JSON.stringify(next));
  assert.equal(next.value.status, 'tool-needed');
  assert.notEqual(next.value.call.callId, first.callId);
  capture(f, next.value.call, { complete: true, schedules: [] });
  assert.deepEqual(JSON.parse(readFileSync(original.capture.path, 'utf8')).payload.toolArgs, first.arguments);
});
it('repair B2 original timer timestamp/path aliases do not create a second observation or rearm', () => {
  const f = b2Fixture(true, true, 3600), bound = b2Bound(f);
  const timestamp = Date.now(), payload = { sessionId: f.sessionId, timestamp, cwd: f.ctx.workspace, prompt: bound.prompt };
  const first = cli(f.root, 'capture-timer', payload);
  assert.equal(first.code, 0, JSON.stringify(first));
  const alias = { ...payload, timestamp: new Date(timestamp).toISOString(), cwd: payload.cwd.replaceAll('\\', '/') };
  const second = cli(f.root, 'capture-timer', alias);
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.deepEqual(second.value.proof, first.value.proof);
  assert.deepEqual(JSON.parse(readFileSync(first.value.proof.path, 'utf8')).payload, payload);
  assert.equal(b2Schedule(f, 'check', { timer: first.value.proof }).code, 0);
  const revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  assert.equal(b2Schedule(f, 'check', { timer: second.value.proof }).code, 0);
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
});
it('repair B2 invalid schedule operations cannot silently prepare a native call', () => {
  const f = b2Fixture(), before = readLiveWatch(42), revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  const result = b2Schedule(f, 'invented-operation');
  assert.equal(result.code, 1);
  assert.equal(result.value.error, 'ASDF_LIVE_INVALID');
  assert.equal(result.value.call, undefined);
  assert.deepEqual(readLiveWatch(42), before);
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
});
it('repair B2 handoff checks preflight available provider arguments before retiring the old watch', () => {
  const f = b2Fixture(), bound = b2Bound(f);
  f.sessionId = 'b2-s2';
  b2Select(f, [{ id: 'invalid-read', connectionId: 'provider', operation: 'observation',
    toolName: 'provider.read', parameters: {}, fixed: {}, inputSchema: { type: 'object', properties: {} } }]);
  const before = readLiveWatch(42), revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  const result = b2Schedule(f, 'check');
  assert.equal(result.code, 1);
  assert.equal(result.value.error, 'ASDF_PROVIDER_CAPABILITY');
  assert.deepEqual(readLiveWatch(42), before);
  assert.equal(before!.scheduleId, bound.watch.scheduleId);
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
});
it('repair B2 same-session retirement cancels only genuine own IDs and ignores malformed unrelated timer text', () => {
  const f = b2Fixture(), first = b2Bound(f);
  b2Select(f);
  const inventory = b2Schedule(f, 'prepare', { threadId: f.threadId, rootWorkKey: f.key });
  assert.equal(inventory.code, 0, JSON.stringify(inventory));
  capture(f, inventory.value.call, { complete: true, schedules: [
    { id: 999, prompt: 'ASDF_WATCH_TICK={not valid json}' },
    { id: 888, prompt: first.prompt.replace('ado:contoso:42', 'ado:contoso:99') },
    { id: 123, prompt: first.prompt },
  ] });
  const cancel = b2Schedule(f, 'reconcile');
  assert.equal(cancel.code, 0, JSON.stringify(cancel));
  assert.equal(cancel.value.call.operation, 'schedule-stop');
  assert.deepEqual(cancel.value.call.arguments, { action: 'stop', id: 123 });
  capture(f, cancel.value.call, { task: { scheduleId: 123, cancelled: true } });
  const source = cli(f.root, 'tool-state', { subject: f.subject, callId: cancel.value.call.callId });
  const normalized = b2Submit(f, cancel.value.call, source.value, { id: 123, success: true,
    evidence: { entity: ['task'], id: ['scheduleId'], success: ['cancelled'] } });
  assert.equal(normalized.code, 0, JSON.stringify(normalized));
  const result = b2Schedule(f, 'reconcile');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.continuation, 'reconcile');
});
it('repair B2 incomplete original provider read cannot be promoted into completed manual refresh', () => {
  const f = b2Fixture(false), read = { id: 'read', connectionId: 'provider', operation: 'observation',
    toolName: 'provider.read', parameters: { project: 'project', id: 'id' }, fixed: {},
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, id: { type: 'integer' } },
      required: ['project', 'id'], additionalProperties: false } };
  assert.equal(cli(f.root, 'tools', { subject: f.subject, tools: [read] }).code, 0);
  const check = b2Schedule(f, 'check'), before = readLiveWatch(42)!;
  assert.equal(check.code, 0, JSON.stringify(check));
  const data = { revision: 15, complete: false, signals: {} };
  const original = capture(f, check.value.call, { org: 'contoso', project: 'Storage', data });
  const submit = (complete: boolean) => cli(f.root, 'tool-submit', { subject: f.subject,
    callId: check.value.call.callId, capture: original.capture, value: {
      connection: { id: 'provider', org: 'contoso' },
      scope: { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } },
      result: { ...data, complete } } });
  assert.equal(submit(true).code, 1);
  const corrected = submit(false);
  assert.equal(corrected.code, 0, JSON.stringify(corrected));
  const result = b2Schedule(f, 'check');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.refreshed, false);
  assert.equal(result.value.observationKind, 'manual');
  assert.equal(result.value.continuation, 'manual-only');
  assert.equal(readLiveWatch(42)!.expiresAt, before.expiresAt);
  assert.equal(readLiveWatch(42)!.lastSuccessfulCheckAt, null);
});
it('repair B2 retired timer hook delivery is harmless and cannot become a human message', () => {
  const f = b2Fixture(), bound = b2Bound(f);
  assert.equal(b2Schedule(f, 'stop').code, 0);
  const revision = loadWorkflow(awaitWork(f)).snapshot.revision;
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'user-prompt.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify({ sessionId: f.sessionId, timestamp: Date.now(),
      cwd: f.ctx.workspace, prompt: `Host scheduled prompt:\n${bound.prompt}` }), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  assert.deepEqual(JSON.parse(hook.stdout), {});
  assert.equal(cli(f.root, 'user-captures', { sessionId: f.sessionId }).value
    .some((row: any) => row.text.includes('ASDF_WATCH_TICK')), false);
  assert.equal(loadWorkflow(awaitWork(f)).snapshot.revision, revision);
});
it('repair B2 a captured failed inventory permits a fresh readonly inventory without a session lock', () => {
  const f = b2Fixture(), first = b2Schedule(f, 'inventory').value.call;
  const original = capture(f, first, { isError: true, content: [{ type: 'text', text: 'Inventory unavailable' }] });
  const unknown = b2Schedule(f, 'reconcile');
  assert.equal(unknown.code, 0, JSON.stringify(unknown));
  const fresh = b2Schedule(f, 'inventory');
  assert.equal(fresh.code, 0, JSON.stringify(fresh));
  assert.equal(fresh.value.call.operation, 'schedule-list');
  assert.notEqual(fresh.value.call.callId, first.callId);
  assert.equal(unknown.value.continuation, 'manual-only');
  assert.ok(unknown.value.issue);
  assert.deepEqual(JSON.parse(readFileSync(original.capture.path, 'utf8')).payload.toolResult.textResultForLlm,
    JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Inventory unavailable' }] }));
  capture(f, fresh.value.call, { complete: true, schedules: [] });
  const create = b2Schedule(f, 'reconcile');
  assert.equal(create.code, 0, JSON.stringify(create));
  assert.equal(create.value.call.operation, 'schedule-create');
});
it('repair B2 unsupported captured inventory stays unresolved but does not prohibit a fresh original read', () => {
  const f = b2Fixture(), first = b2Schedule(f, 'inventory').value.call;
  const original = capture(f, first, { schedules: [{ id: 99, prompt: 'Unrelated' }] });
  const unknown = b2Schedule(f, 'reconcile');
  assert.equal(unknown.code, 0, JSON.stringify(unknown));
  assert.equal(unknown.value.status, 'normalization-needed');
  const fresh = b2Schedule(f, 'inventory');
  assert.equal(fresh.code, 0, JSON.stringify(fresh));
  assert.notEqual(fresh.value.call.callId, first.callId);
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: first.callId }).code, 1);
  assert.deepEqual(JSON.parse(readFileSync(original.capture.path, 'utf8')).payload.toolArgs, first.arguments);
});
it('repair B2 automatic task inventory cannot mix unpaired completeness and scope fields', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  capture(f, list, { tasks: [], complete: true, inventory: { scope: 'session' } });
  const result = b2Schedule(f, 'reconcile');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.status, 'normalization-needed');
  assert.notEqual(result.value.call.operation, 'schedule-create');
});
it('repair B2 genuine version-2 raw scheduler normalization retains optional original row fields', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  const raw = { complete: true, schedules: [{ id: 99, prompt: 'Unrelated', interval: '5m', label: 'original optional field' }] };
  const original = capture(f, list, raw);
  const proof = proofFixture(f.root, join('engine', 'native-tools', 'calls', `${list.callId}.normalized.json`),
    { schemaVersion: 2, kind: 'native-tool-normalization', subject: f.subject, callId: list.callId,
      capture: original.capture, value: { result: raw } });
  writeFileSync(join(f.root, 'engine', 'native-tools', 'calls', `${list.callId}.json`),
    JSON.stringify({ ...original, state: 'normalized', normalized: proof }));
  const result = b2Schedule(f, 'reconcile');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.call.operation, 'schedule-create');
  assert.deepEqual(JSON.parse(readFileSync(proof.path, 'utf8')).value.result, raw);
});
it('repair B2 discovery refresh cannot replace an unknown original scheduler registration call', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  capture(f, list, { complete: true, schedules: [] });
  const create = b2Schedule(f, 'reconcile').value.call;
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: create.callId }).code, 0);
  const inventory = b2Schedule(f, 'inventory').value.call;
  capture(f, inventory, { complete: true, schedules: [] });
  assert.equal(b2Schedule(f, 'reconcile').value.continuation, 'manual-only');
  assert.equal(cli(f.root, 'tools', { subject: f.subject, tools: tools.map(t =>
    t.operation === 'schedule-create' ? { ...t, id: 'rediscovered-create-capability' } : t) }).code, 0);
  const result = b2Schedule(f, 'register');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.call.callId, create.callId);
  assert.equal(result.value.status, 'awaiting-tool-result');
  const stored = JSON.parse(readFileSync(join(f.root, 'engine', 'native-tools', 'schedule-transport.json'), 'utf8'));
  assert.equal(stored.registrations[0].callId, create.callId);
  const payload = { sessionId: f.sessionId, timestamp: Date.now(), cwd: f.ctx.workspace,
    toolName: create.toolName, toolArgs: create.arguments,
    toolResult: { resultType: 'success', textResultForLlm: JSON.stringify({ id: 321, prompt: create.arguments.prompt }) } };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(payload), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const bound = b2Schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.watch.scheduleId, 321);
  const actual = cli(f.root, 'tool-state', { subject: f.subject, callId: create.callId });
  assert.equal(actual.value.tool.id, 'schedule-create', 'preserve original invoked binding, not rediscovered metadata');
});
it('repair B2 transport success cannot erase a scheduler partial operation outcome', () => {
  const f = b2Fixture(), list = b2Schedule(f, 'inventory').value.call;
  capture(f, list, { outcome: 'unknown', complete: true, schedules: [] });
  const unknown = b2Schedule(f, 'reconcile');
  assert.equal(unknown.code, 0, JSON.stringify(unknown));
  assert.equal(unknown.value.continuation, 'manual-only');
  const fresh = b2Schedule(f, 'inventory').value.call;
  capture(f, fresh, { complete: true, schedules: [] });
  const create = b2Schedule(f, 'reconcile').value.call;
  const original = capture(f, create, { outcome: 'uncertain', id: 321, prompt: create.arguments.prompt });
  assert.equal(original.returnedId, 321);
  const bound = b2Schedule(f, 'bind');
  assert.equal(bound.code, 0, JSON.stringify(bound));
  assert.equal(bound.value.status, 'normalization-needed');
  assert.equal(readLiveWatch(42)!.scheduleId, null);
});
it('repair B2 discovery refresh cannot duplicate an unknown original cancellation', () => {
  const f = b2Fixture(), bound = b2Bound(f);
  const stopped = b2Schedule(f, 'stop');
  capture(f, stopped.value.call, { complete: true, schedules: [{ id: 123, prompt: bound.prompt }] });
  const cancel = b2Schedule(f, 'reconcile').value.call;
  assert.equal(cli(f.root, 'tool-start', { subject: f.subject, callId: cancel.callId }).code, 0);
  const inventory = b2Schedule(f, 'inventory').value.call;
  capture(f, inventory, { complete: true, schedules: [{ id: 123, prompt: bound.prompt }] });
  assert.equal(cli(f.root, 'tools', { subject: f.subject, tools: tools.map(t =>
    t.operation === 'schedule-stop' ? { ...t, id: 'rediscovered-stop-capability' } : t) }).code, 0);
  const result = b2Schedule(f, 'reconcile');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.value.call.callId, cancel.callId);
  assert.equal(result.value.status, 'awaiting-tool-result');
  const stored = JSON.parse(readFileSync(join(f.root, 'engine', 'native-tools', 'schedule-transport.json'), 'utf8'));
  assert.equal(stored.cancellations.length, 1);
});
