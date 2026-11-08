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
  assert.equal(duplicate.code, 0, JSON.stringify(duplicate));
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
