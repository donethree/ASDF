// Host scheduling transport only; generations/cadence belong to existing watches.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveWork, type WorkContext } from './work.ts';
import { loadWorkflow, runEngine } from './engine.ts';
import { graphHash } from './engineTransitions.ts';
import { selectedConversation } from './engineNativeChat.ts';
import { atomicJson } from './localState.ts';
import { fingerprint, verifyProof } from './engineEvidence.ts';
import { canonical, hashContent } from './harness.ts';
import { record, string, type Subject, type FileProof } from './engineTypes.ts';
import { fail } from './util.ts';
import { readLiveWatch, type LiveKey } from './liveWatch.ts';
import { prepareLiveWait, bindLiveSchedule, enterLiveCheck, finishLiveCheck, suspendLiveWatch, stopLiveWatch,
  reconcileLiveSchedules } from './liveContinuation.ts';
import { readLocalPRWatch, prepareLocalPRWait, bindLocalPRSchedule, enterLocalPRCheck, finishLocalPRCheck,
  suspendLocalPRWatch, stopLocalPRWatch, validateLocalPRResume, reconcileLocalPRSchedules } from './localPRWatch.ts';
import { nativeTools, nativeRuntime, nativeNeeded, NativeToolNeeded, consumeNativeHostCall,
  saveNative, validateNativeArguments, type NativeTool } from './nativeTools.ts';
import { timerPrompt, watchTimer, type WatchTimer } from './watchTimer.ts';
import { reconcileSchedules } from './watchCadence.ts';
import { getItem } from './itemStore.ts';

interface Transport {
  schemaVersion: 2; kind: 'native-schedule-transport'; workKey: string; sessionId: string | null; selectionId?: string;
  inventoryJob?: string; inventoryCall?: string; registrations: { key: LiveKey; jobId: string; callId: string; prompt: string }[];
  cancellations: { id: number; key: LiveKey; jobId: string; callId: string }[];
  ticks: Record<string, unknown>;
  history?: Omit<Transport, 'history'>[];
}
function path(work: WorkContext) { return join(work.artifactRoot, 'engine', 'native-tools', 'schedule-transport.json'); }
function selection(work: WorkContext) {
  const c = loadWorkflow(work).snapshot.nativeConversation, current = c && selectedConversation(c.sessionId);
  return c && current?.selected.selectionId === c.selectionId
    && canonical(current.location.subject) === canonical({ kind: 'work', key: work.key }) ? c : null;
}
function transport(work: WorkContext): Transport {
  const c = selection(work);
  if (existsSync(path(work))) {
    const prior = JSON.parse(readFileSync(path(work), 'utf8'));
    if (prior.sessionId === (c?.sessionId ?? null) && (!prior.selectionId || prior.selectionId === c?.selectionId)) return prior;
    const { history = [], ...old } = prior;
    return { schemaVersion: 2, kind: 'native-schedule-transport', workKey: work.key,
      sessionId: c?.sessionId ?? null, ...(c ? { selectionId: c.selectionId } : {}),
      registrations: [], cancellations: [], ticks: {}, history: [...history, old] };
  }
  return { schemaVersion: 2, kind: 'native-schedule-transport', workKey: work.key, sessionId: c?.sessionId ?? null,
    ...(c ? { selectionId: c.selectionId } : {}),
    registrations: [], cancellations: [], ticks: {} };
}
function watch(work: WorkContext) { return work.ref.kind === 'local' ? readLocalPRWatch(work) : readLiveWatch(work.legacyId!); }
function keyOf(w: NonNullable<ReturnType<typeof watch>>): LiveKey { return { watchId: w.watchId, generation: w.generation }; }
function tools(work: WorkContext): NativeTool[] {
  if (!selection(work)) return [];
  try { return nativeTools({ kind: 'work', key: work.key }); }
  catch (e) { if ((e as any).code === 'ASDF_PROVIDER_CAPABILITY') return []; throw e; }
}
function capability(bindings: NativeTool[], op: NativeTool['operation']) {
  const matches = bindings.filter(t => t.operation === op);
  if (matches.length !== 1) fail('ASDF_CONTROLLER_CAPABILITY', `one actual ${op} host capability is required`);
  return matches[0];
}
function save(work: WorkContext, t: Transport) { atomicJson(path(work), t); }
function retireTransport(work: WorkContext, t: Transport) {
  if (!existsSync(path(work))) return;
  const old = JSON.parse(readFileSync(path(work), 'utf8'));
  if (old.sessionId === t.sessionId && (!old.selectionId || old.selectionId === t.selectionId)) return;
  const w = watch(work);
  if (w && !['working', 'stopped'].includes(w.status)) {
    const key = keyOf(w);
    if (work.ref.kind === 'local') {
      enterLocalPRCheck(work, key); finishLocalPRCheck(work, key, null, undefined, true);
    } else {
      enterLiveCheck(work.legacyId!, key, ''); finishLiveCheck(work.legacyId!, key, '', false, undefined, true);
    }
  }
  save(work, t);
}
async function invoke(work: WorkContext, t: Transport, jobId: string, tool: NativeTool, arguments_: object) {
  const subject: Subject = { kind: 'work', key: work.key };
  try { return (await nativeRuntime(subject, jobId).call(tool as any, arguments_ as Record<string, unknown>, work.artifactRoot)).result; }
  catch (e) {
    if (!(e instanceof NativeToolNeeded)) throw e;
    if (!e.call.capture) throw e;
    const raw = consumeNativeHostCall(subject, e.call.callId);
    return raw.result;
  }
}
function manual(work: WorkContext, reason: string) {
  return { continuation: 'manual-only', watch: watch(work), mergeAuthorized: false, reason };
}
function inventoryRows(raw: any, t: Transport) {
  if (!raw || raw.complete !== true || !Array.isArray(raw.schedules)) return { complete: false, schedules: [] };
  const schedules = raw.schedules.flatMap((s: any) => {
    if (!Number.isSafeInteger(s.id) || s.id < 1 || typeof s.prompt !== 'string') fail('ASDF_LIVE_INVALID', 'actual complete host inventory needs exact IDs/prompts');
    const marker = watchTimer(s.prompt);
    if (!marker || marker.sessionId !== t.sessionId || marker.workKey !== t.workKey
      || !t.registrations.some(r => r.prompt === s.prompt)) return [];
    return [{ id: s.id, workKey: marker.workKey, key: { watchId: marker.watchId, generation: marker.generation } }];
  });
  return { complete: true, schedules };
}
function bind(work: WorkContext, key: LiveKey, id: number) {
  return work.ref.kind === 'local' ? bindLocalPRSchedule(work, key, id) : bindLiveSchedule(work.legacyId!, '', key, id);
}
function suspend(work: WorkContext, key: LiveKey) {
  return work.ref.kind === 'local' ? suspendLocalPRWatch(work, key) : suspendLiveWatch(work.legacyId!, key, '');
}
function stop(work: WorkContext, key: LiveKey) {
  return work.ref.kind === 'local' ? stopLocalPRWatch(work, key) : stopLiveWatch(work.legacyId!, key, '');
}
function assertKey(work: WorkContext, key: LiveKey) {
  const w = watch(work);
  if (!w || w.status === 'stopped' || w.watchId !== key.watchId || w.generation !== key.generation) fail('ASDF_LIVE_STALE', 'this timer/watch generation is no longer current');
  return w;
}
export function validateNativeScheduleCall(call: { subject: Subject; callId: string; operation: string; arguments: any }) {
  if (call.subject.kind !== 'work') fail('ASDF_LIVE_INVALID', 'session scheduling belongs to one selected work');
  const work = resolveWork(call.subject.key), t = transport(work), w = watch(work);
  if (call.operation === 'schedule-create') {
    const r = t.registrations.find(r => r.callId === call.callId);
    if (!r || !w || w.status !== 'preparing' || canonical(r.key) !== canonical(keyOf(w))
      || call.arguments.prompt !== r.prompt || call.arguments.interval !== `${w.intervalSeconds / 60}m`) {
      fail('ASDF_LIVE_STALE', 'register only the exact current preparing watch and cadence');
    }
  } else if (call.operation === 'schedule-stop') {
    const r = t.cancellations.find(r => r.callId === call.callId && r.id === call.arguments.id);
    if (!r || !w || r.key.watchId !== w.watchId || r.key.generation > w.generation) fail('ASDF_LIVE_STALE', 'cancel only an inventoried schedule of this selected watch');
  }
}
export async function nativeSchedule(input: unknown): Promise<any> {
  const v = record(input, ['workKey', 'operation', 'threadId', 'rootWorkKey', 'key', 'timer'], 'selected session scheduling');
  const work = resolveWork(string(v.workKey, 'selected work key')), bindings = tools(work);
  let w = watch(work);
  const available = ['schedule-list', 'schedule-create', 'schedule-stop']
    .every(op => bindings.filter(t => t.operation === op).length === 1);
  // Known transport errors are settled before a preparation/retirement writes
  // the watch. Missing capabilities instead leave a usable manual route.
  if (available && v.operation !== 'check') {
    const list = capability(bindings, 'schedule-list'), create = capability(bindings, 'schedule-create'),
      cancel = capability(bindings, 'schedule-stop');
    validateNativeArguments(list.inputSchema, list.fixed);
    validateNativeArguments(create.inputSchema, { ...create.fixed, interval: `${(w?.intervalSeconds ?? 300) / 60}m`,
      prompt: timerPrompt({ schemaVersion: 2, kind: 'asdf-watch-tick', workKey: work.key,
        sessionId: selection(work)!.sessionId, watchId: w?.watchId ?? randomUUID(), generation: (w?.generation ?? 0) + 1, nonce: randomUUID() }) });
    validateNativeArguments(cancel.inputSchema, { ...cancel.fixed, id: w?.scheduleId ?? 1 });
  }
  const t = transport(work);
  if (v.key) assertKey(work, v.key);
  retireTransport(work, t);
  w = watch(work);
  if (v.operation === 'prepare') {
    if (work.ref.kind === 'local') {
      if (!['pr-open', 'merging'].includes(work.lifecycle.stage)) return manual(work, 'Local design waits use chat input; there is no remote source to poll.');
      w = prepareLocalPRWait(work, v.threadId, v.rootWorkKey ?? work.key);
    } else {
      const root = resolveWork(v.rootWorkKey ?? work.key);
      if (root.ref.kind !== 'ado' || root.ref.org !== work.ref.org) fail('ASDF_LIVE_INVALID', 'use this actual numeric work/root scope');
      w = prepareLiveWait(work.legacyId!, '', v.threadId, root.legacyId!);
    }
  }
  if (!w) fail('ASDF_LIVE_NOT_WAITING', 'prepare the selected watch first');
  if (v.operation === 'check') {
    const manual = v.timer === undefined;
    const input = manual ? { kind: 'manual-watch-check', workKey: work.key, sessionId: t.sessionId,
      key: v.key ?? keyOf(w), revision: loadWorkflow(work).snapshot.revision } : v.timer;
    return tick(work, t, input, bindings, manual);
  }
  if (v.operation === 'suspend') { w = suspend(work, keyOf(w)); t.inventoryJob = undefined; }
  if (v.operation === 'stop' && w.status !== 'stopped') { w = stop(work, keyOf(w)); t.inventoryJob = undefined; }
  if (!available) {
    save(work, t);
    return manual(work, 'Actual selected session-local list/create/stop scheduling capability is unavailable. Continue and refresh manually; no daemon was started.');
  }
  if (['prepare', 'inventory', 'suspend', 'stop'].includes(v.operation)) {
    if (v.operation === 'inventory' || !t.inventoryJob) t.inventoryJob = `schedule-inventory:${randomUUID()}`;
    save(work, t);
  }
  try {
    if (v.operation === 'bind') {
      const registration = t.registrations.findLast(r => canonical(r.key) === canonical(keyOf(w!)));
      if (!registration) fail('ASDF_LIVE_STALE', 'no actual registration for this generation');
      const raw = await invoke(work, t, registration.jobId, capability(bindings, 'schedule-create'),
        { ...capability(bindings, 'schedule-create').fixed, interval: `${w.intervalSeconds / 60}m`, prompt: registration.prompt }) as any;
      if (!Number.isSafeInteger(raw?.id) || raw.id < 1 || raw.prompt !== registration.prompt) fail('ASDF_LIVE_INVALID', 'retain the actual returned ID and exact schedule prompt; no schedule was inferred');
      w = bind(work, registration.key, raw.id);
      return { continuation: 'scheduled', watch: w, mergeAuthorized: false };
    }
    if (v.operation === 'register') {
      const r = t.registrations.findLast(r => canonical(r.key) === canonical(keyOf(w!)));
      if (r) return await register(work, t, bindings, r, w);
    }
    if (!t.inventoryJob) t.inventoryJob = `schedule-inventory:${randomUUID()}`;
    save(work, t);
    const inventoryTool = capability(bindings, 'schedule-list');
    const raw = await invoke(work, t, t.inventoryJob, inventoryTool, inventoryTool.fixed);
    const rows = inventoryRows(raw, t);
    if (!rows.complete) return manual(work, 'Host inventory is incomplete. Do not register or cancel; continue manually or obtain complete evidence.');
    const key = keyOf(w), shared = reconcileSchedules(work.key, key, rows.schedules, true);
    const cancel = shared.retired[0];
    if (cancel) {
      const tool = capability(bindings, 'schedule-stop'), jobId = `schedule-cancel:${cancel.id}:${cancel.key.generation}`;
      try {
        await invoke(work, t, jobId, tool, { ...tool.fixed, id: cancel.id });
      } catch (e) {
        if (e instanceof NativeToolNeeded) {
          if (!t.cancellations.some(r => r.callId === e.call.callId)) t.cancellations.push({ id: cancel.id, key: cancel.key, jobId, callId: e.call.callId });
          save(work, t);
        }
        throw e;
      }
      t.inventoryJob = undefined; save(work, t);
      return { continuation: 'reconcile', watch: w, mergeAuthorized: false, reason: 'Exact selected schedule cancellation captured. Refresh the complete host inventory before another action.' };
    }
    if (w.status === 'stopped' || w.status === 'working') return { continuation: 'manual-only', watch: w, mergeAuthorized: false,
      reason: 'Selected watch stopped/suspended; unrelated schedules were retained. Prepare only when this work is waiting again.' };
    if (shared.exact.length === 1) {
      w = bind(work, key, shared.exact[0].id);
      return { continuation: 'scheduled', watch: w, mergeAuthorized: false };
    }
    if (shared.exact.length > 1) return { continuation: 'reconcile', watch: w, mergeAuthorized: false,
      reason: 'Several actual schedules match this exact generation; no duplicate registration or automatic cancellation.' };
    const old = t.registrations.findLast(r => canonical(r.key) === canonical(key));
    if (old) return { continuation: 'manual-only', watch: w, mergeAuthorized: false,
      reason: 'Registration outcome remains unknown and inventory has no exact match. Resolve the original host call; no duplicate registration.' };
    if (!t.sessionId) return manual(work, 'Select the actual conversation before registering its session-local timer.');
    const marker: WatchTimer = { schemaVersion: 2, kind: 'asdf-watch-tick', workKey: work.key,
      sessionId: t.sessionId, watchId: key.watchId, generation: key.generation, nonce: randomUUID() };
    return await register(work, t, bindings, { key, jobId: `schedule-register:${marker.nonce}`, callId: '', prompt: timerPrompt(marker) }, w);
  } catch (e) {
    const pending = nativeNeeded(e);
    if (!pending) throw e;
    if ((e as NativeToolNeeded).call.operation === 'schedule-list') { t.inventoryCall = (e as NativeToolNeeded).call.callId; save(work, t); }
    return { continuation: 'reconcile', watch: w, mergeAuthorized: false, ...pending };
  }
}
async function register(work: WorkContext, t: Transport, bindings: NativeTool[], r: Transport['registrations'][number], w: NonNullable<ReturnType<typeof watch>>) {
  const tool = capability(bindings, 'schedule-create');
  try {
    await invoke(work, t, r.jobId, tool, { ...tool.fixed, interval: `${w.intervalSeconds / 60}m`, prompt: r.prompt });
    return { continuation: 'reconcile', watch: w, mergeAuthorized: false, next: 'controller schedule bind' };
  } catch (e) {
    if (e instanceof NativeToolNeeded) {
      r.callId = e.call.callId;
      if (!t.registrations.some(prior => prior.callId === r.callId)) t.registrations.push(r);
      save(work, t);
    }
    throw e;
  }
}
async function tick(work: WorkContext, t: Transport, input: any, bindings: NativeTool[], manual = false) {
  const timer = manual ? { workKey: work.key, sessionId: t.sessionId, ...input.key } : watchTimer(input?.prompt),
    identity = hashContent(canonical(input));
  if (t.ticks[identity]) return t.ticks[identity];
  if (!timer || timer.workKey !== work.key || timer.sessionId !== t.sessionId || input.sessionId !== t.sessionId
    || !manual && !t.registrations.some(r => canonical(watchTimer(r.prompt)) === canonical(timer))) fail('ASDF_LIVE_STALE', 'only the original selected schedule protocol can trigger this watch');
  const key = { watchId: timer.watchId, generation: timer.generation }, w = assertKey(work, key);
  if (!manual && w.scheduleId === null) fail('ASDF_LIVE_STALE', 'bind/reconcile the actual host schedule before checking');
  if (work.ref.kind === 'local') enterLocalPRCheck(work, key); else enterLiveCheck(work.legacyId!, key, '');
  const capture = saveNative({ kind: 'work', key: work.key }, `timer-${identity}.json`, {
    schemaVersion: 2, kind: manual ? 'native-manual-watch-check' : 'native-watch-timer',
    workKey: work.key, key, scheduleId: w.scheduleId, payload: input });
  const provider = bindings.filter(b => b.operation === 'observation' || b.operation === 'read-pr');
  let succeeded = false, proof: FileProof | null = null;
  if (provider.length === 1) {
    const result = await nativeRefresh(work, provider[0], `timer-read:${identity}`);
    if (work.ref.kind === 'local' && result.complete === true) {
      const pr = result.signals.pr;
      proof = saveNative({ kind: 'work', key: work.key }, `timer-pr-${identity}.json`, { schemaVersion: 2,
        kind: 'local-pr-watch-observation', workKey: work.key, key, target: (w as any).target,
        observedAt: result.observedAt, complete: result.complete, source: { kind: 'provider-result', id: result.callId, complete: true },
        pr: { provider: 'ado', repository: pr.repository, id: pr.id, sourceHead: pr.head, status: pr.status } });
      validateLocalPRResume(work, key, proof);
    }
    succeeded = result.complete === true;
  }
  let next = resolveWork(work.key);
  if (!['awaiting-answers', 'awaiting-approval', 'pr-open', 'merging'].includes(next.lifecycle.stage)) suspend(next, key);
  else if (work.ref.kind === 'local') finishLocalPRCheck(next, key, proof);
  else finishLiveCheck(work.legacyId!, key, '', succeeded);
  const result = { continuation: 'reconcile', watch: watch(next), mergeAuthorized: false, timer: capture,
    reason: succeeded ? 'Actual selected provider state refreshed; engine delivery admission remains required.' : 'Provider reads unavailable; no approval or merge was inferred.' };
  t.ticks[identity] = result; t.inventoryJob = undefined; save(work, t);
  return result;
}
export async function nativeRefresh(work: WorkContext, tool: NativeTool, jobId: string) {
  const subject: Subject = { kind: 'work', key: work.key }, runtime = nativeRuntime(subject, jobId);
  const values: Record<string, unknown> = work.ref.kind === 'ado' ? { org: work.ref.org, project: getItem(work.legacyId!).project, id: work.ref.id }
    : work.delivery.mode === 'pr' ? { org: work.delivery.repository.org, project: work.delivery.repository.project,
      repository: work.delivery.repository.name, id: work.delivery.prId } : {};
  const args = { ...tool.fixed };
  for (const [key, value] of Object.entries(values)) {
    const parameter = tool.parameters[key as keyof typeof tool.parameters];
    if (key === 'org' && !parameter) continue;
    if (!parameter) fail('ASDF_PROVIDER_CAPABILITY', `selected observation has no actual ${key} argument`);
    args[parameter] = value;
  }
  const actual = await runtime.call(tool as any, args, work.artifactRoot), value = actual.result as any;
  if (actual.connection.org !== values.org || actual.scope.org !== values.org || actual.scope.project !== values.project) {
    fail('ASDF_PROVIDER_SCOPE', 'actual selected-work read belongs to another organization/project; no business state was inferred');
  }
  record(value, ['revision', 'complete', 'signals'], 'selected provider normalization');
  const snapshot = loadWorkflow(work).snapshot, original = saveNative(subject, `read-${hashContent(jobId)}.json`, {
    schemaVersion: 2, kind: 'native-provider-read', original: actual.original, connection: actual.connection, scope: actual.scope });
  const target = work.ref.kind === 'ado' ? { org: work.ref.org, id: work.ref.id }
    : work.delivery.mode === 'pr' ? { repository: work.delivery.repository, prId: work.delivery.prId } : null;
  const source = saveNative(subject, `observation-${hashContent(jobId)}.json`, { schemaVersion: 2, kind: 'provider-observation',
    subject, provider: 'ado', target, revision: value.revision, complete: value.complete, observedAt: actual.observedAt, signals: value.signals });
  saveNative(subject, `normalization-${hashContent(jobId)}.json`, { schemaVersion: 2, kind: 'provider-normalization', original, observation: source });
  const event = saveNative(subject, `read-event-${hashContent(jobId)}.json`, { schemaVersion: 2, eventId: `native-read-${source.sha256}`,
    subject, expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan), stageId: 'workflow',
    attemptId: 'workflow', actionId: 'workflow', kind: 'observation', source });
  const result = runEngine(['observe', '-File', event.path]);
  if (result.exitCode) throw Object.assign(new Error(result.output), JSON.parse(result.output));
  return { ...value, observedAt: actual.observedAt, callId: source.sha256, mutation: JSON.parse(result.output) };
}
