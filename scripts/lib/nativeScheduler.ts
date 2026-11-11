// Host scheduling transport only; generations/cadence belong to existing watches.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import { loadWorkflow, runEngine } from './engine.ts';
import { graphHash } from './engineTransitions.ts';
import { selectedConversation } from './engineNativeChat.ts';
import { atomicJson, withDirectoryGuard } from './localState.ts';
import { fingerprint } from './engineEvidence.ts';
import { canonical, hashContent } from './harness.ts';
import { string, type Subject, type FileProof } from './engineTypes.ts';
import { fail, isObject } from './util.ts';
import { readLiveWatch, type LiveKey } from './liveWatch.ts';
import { prepareLiveWait, bindLiveSchedule, enterLiveCheck, finishLiveCheck, suspendLiveWatch, stopLiveWatch } from './liveContinuation.ts';
import { readLocalPRWatch, prepareLocalPRWait, bindLocalPRSchedule, enterLocalPRCheck, finishLocalPRCheck,
  suspendLocalPRWatch, stopLocalPRWatch, validateLocalPRResume } from './localPRWatch.ts';
import { nativeTools, nativeRuntime, nativeNeeded, NativeToolNeeded, consumeNativeHostCall,
  nativeToolState, saveNative, validateNativeArguments, type NativeTool } from './nativeTools.ts';
import { timerPrompt, watchTimer, type WatchTimer } from './watchTimer.ts';
import { reconcileSchedules } from './watchCadence.ts';
import { getItem } from './itemStore.ts';

interface Transport {
  schemaVersion: 2; kind: 'native-schedule-transport'; workKey: string; sessionId: string | null; selectionId?: string;
  inventoryJob?: string; inventoryCall?: string; registrations: { key: LiveKey; jobId: string; callId: string; prompt: string }[];
  cancellations: { id: number; key: LiveKey; jobId: string; callId: string }[];
  ticks: Record<string, unknown>;
  history?: Omit<Transport, 'history'>[];
  checks?: Record<string, Check>;
  activeCheck?: string;
}
interface Check {
  identity: string; key: LiveKey; manual: boolean; capture: FileProof; entered: boolean;
  result?: unknown;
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
function schedulePrompt(timer: WatchTimer): string {
  return `${timerPrompt(timer).split('\n')[0]}\nThis is a timer check, not an answer or approval. Check only this work’s watch. If reads are unavailable, check manually or continue with the next step.`;
}
function tools(work: WorkContext): NativeTool[] {
  if (!selection(work)) return [];
  try { return nativeTools({ kind: 'work', key: work.key }); }
  catch (e) { if ((e as any).code === 'ASDF_PROVIDER_CAPABILITY') return []; throw e; }
}
function capability(bindings: NativeTool[], op: NativeTool['operation']) {
  const matches = bindings.filter(t => t.operation === op);
  if (matches.length !== 1) fail('ASDF_CONTROLLER_CAPABILITY', `${op} is unavailable; check manually or continue with the next step`);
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
  try {
    const actual = await nativeRuntime(subject, jobId).call(tool as any, arguments_ as Record<string, unknown>, work.artifactRoot);
    return actual.result;
  }
  catch (e) {
    if (!(e instanceof NativeToolNeeded)) throw e;
    if (!e.call.capture) throw e;
    const raw = consumeNativeHostCall(subject, e.call.callId);
    return raw.result?.outcome ? { ...raw.result, original: raw.capture } : raw.result;
  }
}
function invokeOriginal(work: WorkContext, callId: string) {
  const subject: Subject = { kind: 'work', key: work.key }, call = nativeToolState({ subject, callId });
  if (!call.capture) throw new NativeToolNeeded(call);
  return consumeNativeHostCall(subject, callId).result;
}
function manual(work: WorkContext, reason: string) {
  return { continuation: 'manual-only', watch: watch(work), mergeAuthorized: false, reason };
}
function inventoryRows(raw: any, t: Transport) {
  const rows = Array.isArray(raw) ? raw : raw?.schedules;
  if (!Array.isArray(rows)) return { complete: false, schedules: [] };
  let usable = true;
  const schedules = rows.flatMap((s: any) => {
    if (!Number.isSafeInteger(s?.id) || s.id < 1 || typeof s.prompt !== 'string') { usable = false; return []; }
    let marker: WatchTimer | null;
    try { marker = watchTimer(s.prompt); } catch { usable = false; return []; }
    if (!marker || marker.sessionId !== t.sessionId || marker.workKey !== t.workKey) return [];
    return [{ id: s.id, workKey: marker.workKey, key: { watchId: marker.watchId, generation: marker.generation } }];
  });
  const ids = new Map<number, typeof schedules[number]>(), ambiguous = new Set<number>();
  for (const schedule of schedules) {
    const previous = ids.get(schedule.id);
    if (previous && canonical(previous.key) !== canonical(schedule.key)) ambiguous.add(schedule.id);
    ids.set(schedule.id, schedule);
  }
  return { complete: raw?.complete !== false && usable && !ambiguous.size,
    schedules: [...ids.values()].filter(s => !ambiguous.has(s.id)) };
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
  if (!w || !key || w.status === 'stopped' || w.watchId !== key.watchId || w.generation !== key.generation) fail('ASDF_LIVE_STALE', 'this watch has stopped or changed; check the current watch instead');
  return w;
}
function timerIdentity(payload: any) {
  return hashContent(canonical({ prompt: payload?.prompt, sessionId: payload?.sessionId ?? payload?.session_id,
    timestamp: payload?.timestamp, messageId: payload?.messageId }));
}
function observationPath(work: WorkContext, identity: string) {
  return join(work.artifactRoot, 'engine', 'native-tools', 'timer-observations', `${identity}.json`);
}
function ownTimer(work: WorkContext, t: Transport, payload: any) {
  const timer = watchTimer(payload?.prompt), c = selection(work);
  const sessionId = payload?.sessionId ?? payload?.session_id;
  if (!timer || !c || sessionId !== undefined && sessionId !== c.sessionId || timer.sessionId !== c.sessionId
    || timer.workKey !== work.key || t.sessionId !== c.sessionId) {
    fail('ASDF_LIVE_STALE', 'this timer is for another conversation or work item; check the selected watch');
  }
  const key = { watchId: timer.watchId, generation: timer.generation }, w = assertKey(work, key);
  if (w.status === 'working') fail('ASDF_LIVE_STALE', 'this timer is paused; prepare a new watch when the work is waiting');
  return { key, w, c };
}
export function captureNativeTimer(input: unknown): { proof: FileProof } | null {
  const payload = input as any, timer = watchTimer(payload?.prompt);
  if (!timer || payload.agentId || payload.parentAgentId) return null;
  const sessionId = payload.sessionId ?? payload.session_id ?? timer.sessionId, selected = selectedConversation(sessionId);
  if (!selected || selected.location.subject.kind !== 'work' || selected.location.subject.key !== timer.workKey) return null;
  const work = resolveWork(timer.workKey), t = transport(work);
  const identity = timerIdentity(payload), file = observationPath(work, identity), current = watch(work);
  if (!current || ['stopped', 'working'].includes(current.status) || current.watchId !== timer.watchId
    || current.generation !== timer.generation) {
    return existsSync(file) ? { proof: fingerprint(file) } : null;
  }
  const { key, w, c } = ownTimer(work, t, payload);
  return withDirectoryGuard(`${file}.guard`, () => {
    if (!existsSync(file)) atomicJson(file, { schemaVersion: 2, kind: 'native-watch-timer-observation',
      source: 'userPromptSubmitted', identity, workKey: work.key, sessionId: c.sessionId, selectionId: c.selectionId,
      key, scheduleId: w.scheduleId, observedAt: Number.isFinite(Date.parse(payload.timestamp)) ? new Date(payload.timestamp).toISOString() : new Date().toISOString(), payload: input });
    return { proof: fingerprint(file) };
  });
}
function timerObservation(work: WorkContext, t: Transport, input: any) {
  if (!input?.path) {
    const current = ownTimer(work, t, input), identity = timerIdentity(input);
    const file = observationPath(work, identity);
    if (!existsSync(file)) atomicJson(file, { schemaVersion: 2, kind: 'native-watch-timer-observation',
      identity, workKey: work.key, sessionId: t.sessionId, selectionId: t.selectionId, key: current.key,
      scheduleId: current.w.scheduleId, observedAt: new Date().toISOString(), payload: input });
    return { ...current, identity, proof: fingerprint(file) };
  }
  const file = workArtifactPath(work, input.path), proof = fingerprint(file);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (raw.workKey !== undefined && raw.workKey !== work.key || raw.sessionId !== undefined && raw.sessionId !== t.sessionId) {
    fail('ASDF_LIVE_STALE', 'this timer result belongs to another conversation or work item; check the selected watch');
  }
  const current = ownTimer(work, t, raw.payload);
  if (raw.key && canonical(raw.key) !== canonical(current.key)
    || raw.scheduleId != null && current.w.scheduleId != null && raw.scheduleId !== current.w.scheduleId) {
    fail('ASDF_LIVE_STALE', 'this timer belongs to a retired schedule; check the current watch instead');
  }
  const identity = typeof raw.identity === 'string' && /^[0-9a-f]{64}$/.test(raw.identity) ? raw.identity : timerIdentity(raw.payload);
  return { ...current, identity, proof };
}
export function nativeTimerObservations(work: WorkContext) {
  const c = selection(work), w = watch(work), t = transport(work),
    dir = join(work.artifactRoot, 'engine', 'native-tools', 'timer-observations');
  if (!c || !w || !existsSync(dir)) return { observations: [], next: null, more: false, mergeAuthorized: false };
  const rows = readdirSync(dir).filter(n => /^[0-9a-f]{64}\.json$/.test(n)).map(name => {
    const proof = fingerprint(join(dir, name)), raw = JSON.parse(readFileSync(proof.path, 'utf8'));
    const check = t.checks?.[raw.identity];
    return { proof, ...raw, state: check?.result ? 'completed' : check ? 'checking' : 'pending' };
  }).filter(raw => raw.sessionId === c.sessionId && (!raw.selectionId || raw.selectionId === c.selectionId)
    && raw.key?.watchId === w.watchId && raw.key?.generation === w.generation).sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  const pending = rows.filter(row => row.state !== 'completed').reverse(),
    active = pending.find(row => row.identity === t.activeCheck),
    next = active?.proof ?? pending[0]?.proof ?? null;
  return { observations: [...pending, ...rows.filter(row => row.state === 'completed')].slice(0, 64),
    next, more: rows.length > 64, mergeAuthorized: false };
}
export function validateNativeScheduleCall(call: { subject: Subject; callId: string; operation: string; arguments: any }) {
  if (call.subject.kind !== 'work') fail('ASDF_LIVE_INVALID', 'session scheduling belongs to one selected work');
  const work = resolveWork(call.subject.key), t = transport(work), w = watch(work);
  if (call.operation === 'schedule-create') {
    const r = t.registrations.find(r => r.callId === call.callId);
    if (!r || !w || w.status !== 'preparing' || canonical(r.key) !== canonical(keyOf(w))
      || call.arguments.prompt !== r.prompt || call.arguments.interval !== `${w.intervalSeconds / 60}m`) {
      fail('ASDF_LIVE_STALE', 'this watch changed before its timer was registered; prepare its current timer');
    }
  } else if (call.operation === 'schedule-stop') {
    const r = t.cancellations.find(r => r.callId === call.callId && r.id === call.arguments.id);
    if (!r || !w || r.key.watchId !== w.watchId || r.key.generation >= w.generation) fail('ASDF_LIVE_STALE', 'this is not a retired timer of the selected watch; read the schedules before cancelling');
  }
}
export async function nativeSchedule(input: unknown): Promise<any> {
  if (!isObject(input)) fail('ASDF_LIVE_INVALID', 'give the work key and watch operation to continue');
  const v = input;
  if (!['prepare', 'inventory', 'reconcile', 'register', 'bind', 'observations', 'check', 'suspend', 'stop'].includes(v.operation)) {
    fail('ASDF_LIVE_INVALID', 'use one bounded selected-watch operation');
  }
  const work = resolveWork(string(v.workKey, 'selected work key')), bindings = tools(work);
  if (v.operation === 'observations') return nativeTimerObservations(work);
  if (v.operation === 'prepare' && work.ref.kind === 'local' && !['pr-open', 'merging'].includes(work.lifecycle.stage)) {
    return manual(work, 'Local design waits use chat input; there is no remote source to poll.');
  }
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
      prompt: schedulePrompt({ schemaVersion: 2, kind: 'asdf-watch-tick', workKey: work.key,
        sessionId: selection(work)!.sessionId, watchId: w?.watchId ?? randomUUID(), generation: (w?.generation ?? 0) + 1, nonce: randomUUID() }) });
    if (w?.scheduleId) validateNativeArguments(cancel.inputSchema, { ...cancel.fixed, id: w.scheduleId });
  }
  if (v.operation === 'check') {
    const provider = bindings.filter(b => ['observation', 'read-pr'].includes(b.operation));
    if (provider.length === 1) {
      try { validateNativeArguments(provider[0].inputSchema, refreshArguments(work, provider[0])); }
      catch (error) {
        if ((error as any).code === 'ASDF_PROVIDER_CAPABILITY') return manual(work, (error as Error).message);
        throw error;
      }
    }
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
      if (root.ref.kind !== 'ado' || root.ref.org !== work.ref.org) fail('ASDF_LIVE_INVALID', 'this parent belongs to another project; select the matching work or parent');
      w = prepareLiveWait(work.legacyId!, '', v.threadId, root.legacyId!);
    }
  }
  if (!w) return manual(work, 'Prepare a watch when the work is waiting, or check manually.');
  if (v.operation === 'check') {
    try { return await tick(work, t, v.timer ?? { key: v.key ?? keyOf(w) }, bindings, v.timer === undefined); }
    catch (error) {
      const pending = nativeNeeded(error);
      if (!pending) throw error;
      return { continuation: 'reconcile', watch: watch(work), mergeAuthorized: false, ...pending };
    }
  }
  if (v.operation === 'suspend') { w = suspend(work, keyOf(w)); t.inventoryJob = undefined; }
  if (v.operation === 'stop' && w.status !== 'stopped') { w = stop(work, keyOf(w)); t.inventoryJob = undefined; }
  if (!available) {
    save(work, t);
    return manual(work, 'Scheduling is unavailable; check manually or continue with the next step.');
  }
  if (['prepare', 'inventory', 'suspend', 'stop'].includes(v.operation)) {
    if (v.operation === 'inventory' || !t.inventoryJob) t.inventoryJob = `schedule-inventory:${randomUUID()}`;
    save(work, t);
  }
  try {
    if (v.operation === 'bind') {
      const registration = t.registrations.findLast(r => canonical(r.key) === canonical(keyOf(w!)));
      if (!registration) return manual(work, 'No timer registration is recorded; read the schedules or check manually.');
      if (!registration.callId) return manual(work, 'Read the schedules to find this timer before registering another.');
      const raw = invokeOriginal(work, registration.callId);
      if (!Number.isSafeInteger(raw?.id) || raw.id < 1) return manual(work, 'The timer may already exist; read its schedule ID before registering another.');
      const marker = watchTimer(raw.prompt);
      if (marker && (marker.workKey !== work.key || marker.watchId !== registration.key.watchId
        || marker.generation !== registration.key.generation || marker.sessionId !== t.sessionId)) {
        fail('ASDF_LIVE_STALE', 'this schedule belongs to another watch; read the selected timer’s result');
      }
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
    const key = keyOf(w), shared = reconcileSchedules(work.key, key, rows.schedules, true);
    const cancel = shared.retired[0];
    if (cancel) {
      const tool = capability(bindings, 'schedule-stop'), jobId = `schedule-cancel:${cancel.id}:${cancel.key.generation}`;
      const original = t.cancellations.find(r => r.id === cancel.id && canonical(r.key) === canonical(cancel.key));
      try {
        if (original) invokeOriginal(work, original.callId);
        else await invoke(work, t, jobId, tool, { ...tool.fixed, id: cancel.id });
      } catch (e) {
        if (e instanceof NativeToolNeeded) {
          if (!t.cancellations.some(r => r.callId === e.call.callId)) t.cancellations.push({ id: cancel.id, key: cancel.key, jobId, callId: e.call.callId });
          save(work, t);
        }
        throw e;
      }
      t.inventoryJob = undefined; save(work, t);
      return { continuation: 'reconcile', watch: w, mergeAuthorized: false, reason: 'Timer cancellation returned. Read the schedules before another action.' };
    }
    if (w.status === 'stopped' || w.status === 'working') return { continuation: 'manual-only', watch: w, mergeAuthorized: false,
      reason: 'Selected watch stopped/suspended; unrelated schedules were retained. Prepare only when this work is waiting again.' };
    if (shared.exact.length === 1) {
      w = bind(work, key, shared.exact[0].id);
      return { continuation: 'scheduled', watch: w, mergeAuthorized: false };
    }
    if (shared.exact.length > 1) return { continuation: 'reconcile', watch: w, mergeAuthorized: false,
      reason: 'Several timers match this watch; choose one before registering another.' };
    if (!rows.complete) return { ...manual(work, (raw as any)?.issue ?? 'Schedules could not all be read; check manually or continue with the next step.'),
      issue: (raw as any)?.issue ?? null, original: (raw as any)?.original };
    const old = t.registrations.findLast(r => canonical(r.key) === canonical(key));
    if (old) return { continuation: 'manual-only', watch: w, mergeAuthorized: false,
      reason: 'The timer may already exist; read its registration outcome before registering another.' };
    if (!t.sessionId) return manual(work, 'Select the conversation before registering its timer, or check manually.');
    const marker: WatchTimer = { schemaVersion: 2, kind: 'asdf-watch-tick', workKey: work.key,
      sessionId: t.sessionId, watchId: key.watchId, generation: key.generation, nonce: randomUUID() };
    return await register(work, t, bindings, { key, jobId: `schedule-register:${marker.nonce}`, callId: '', prompt: schedulePrompt(marker) }, w);
  } catch (e) {
    const pending = nativeNeeded(e);
    if (!pending) throw e;
    if ((e as NativeToolNeeded).call.operation === 'schedule-list') { t.inventoryCall = (e as NativeToolNeeded).call.callId; save(work, t); }
    return { continuation: 'reconcile', watch: w, mergeAuthorized: false, ...pending };
  }
}
async function register(work: WorkContext, t: Transport, bindings: NativeTool[], r: Transport['registrations'][number], w: NonNullable<ReturnType<typeof watch>>) {
  const tool = capability(bindings, 'schedule-create');
  if (!t.registrations.includes(r)) { t.registrations.push(r); save(work, t); }
  try {
    if (r.callId) invokeOriginal(work, r.callId);
    else await invoke(work, t, r.jobId, tool, { ...tool.fixed, interval: `${w.intervalSeconds / 60}m`, prompt: r.prompt });
    return { continuation: 'reconcile', watch: w, mergeAuthorized: false, next: 'controller schedule bind' };
  } catch (e) {
    if (e instanceof NativeToolNeeded) {
      r.callId = e.call.callId;
      save(work, t);
    }
    throw e;
  }
}
async function tick(work: WorkContext, t: Transport, input: any, bindings: NativeTool[], manualCheck = false) {
  const provider = bindings.filter(b => b.operation === 'observation' || b.operation === 'read-pr');
  const check = withDirectoryGuard(`${path(work)}.check.guard`, () => {
    Object.assign(t, transport(work));
    const observed = manualCheck ? null : timerObservation(work, t, input), key = observed?.key ?? input.key;
    assertKey(work, key); // Never replay a completed observation for a retired generation.
    t.checks ??= {};
    const active = t.activeCheck && t.checks[t.activeCheck];
    const identity = active && canonical(active.key) === canonical(key) ? active.identity : observed?.identity ?? randomUUID();
    const prior = t.checks[identity];
    if (prior?.result) return prior;
    const capture = observed?.proof ?? saveNative({ kind: 'work', key: work.key }, `manual-checks/${identity}.json`, {
      schemaVersion: 2, kind: 'native-manual-watch-check', workKey: work.key, key, sessionId: t.sessionId, input });
    const next = prior ?? { identity, key, manual: manualCheck, capture, entered: false };
    t.checks[identity] = next; t.activeCheck = identity;
    if (!next.entered) {
      if (work.ref.kind === 'local') enterLocalPRCheck(work, key); else enterLiveCheck(work.legacyId!, key, '');
      next.entered = true;
    }
    save(work, t);
    return next;
  });
  if (check.result) return check.result;
  const { key, identity, capture } = check, w = assertKey(work, key);
  const currentGeneration = () => {
    const current = watch(work);
    return !!current && current.status === 'checking' && current.watchId === key.watchId && current.generation === key.generation;
  };
  const isCurrent = () => {
    const selected = selection(work);
    return currentGeneration() && (selected?.sessionId ?? null) === t.sessionId && (!t.selectionId || selected?.selectionId === t.selectionId);
  };
  let succeeded = false, proof: FileProof | null = null;
  if (provider.length === 1) {
    const result = await nativeRefresh(work, provider[0], `timer-read:${identity}`, isCurrent);
    if (result.ignored || !currentGeneration()) return manual(work, 'This watch has stopped or changed; its read was ignored.');
    if (work.ref.kind === 'local' && result.complete === true && result.signals?.pr) {
      const pr = result.signals.pr;
      proof = saveNative({ kind: 'work', key: work.key }, `timer-pr-${identity}.json`, { schemaVersion: 2,
        kind: 'local-pr-watch-observation', workKey: work.key, key, target: (w as any).target,
        observedAt: result.observedAt, complete: result.complete, source: { kind: 'provider-result', id: result.callId, complete: true },
        pr: { provider: 'ado', repository: pr.repository, id: pr.id, sourceHead: pr.head, status: pr.status } });
      validateLocalPRResume(work, key, proof);
    }
    succeeded = result.complete === true && (work.ref.kind !== 'local' || proof !== null);
  }
  if (!currentGeneration()) return manual(work, 'This watch has stopped or changed; check the current watch instead.');
  let next = resolveWork(work.key);
  if (!['awaiting-answers', 'awaiting-approval', 'pr-open', 'merging'].includes(next.lifecycle.stage)) suspend(next, key);
  else if (work.ref.kind === 'local') finishLocalPRCheck(next, key, proof);
  else finishLiveCheck(work.legacyId!, key, '', succeeded);
  const result = { continuation: succeeded ? 'reconcile' : 'manual-only', watch: watch(next), mergeAuthorized: false,
    observationKind: manualCheck ? 'manual' : 'timer', refreshed: succeeded, timer: capture,
    reason: succeeded ? 'Work state refreshed; continue with the next step.' : 'Provider reads are unavailable; check manually or continue with the next step.' };
  withDirectoryGuard(`${path(work)}.check.guard`, () => {
    const fresh = transport(work);
    if (fresh.sessionId !== t.sessionId || fresh.selectionId !== t.selectionId || fresh.activeCheck !== identity) {
      return;
    }
    fresh.checks![identity].result = result; fresh.activeCheck = undefined;
    fresh.inventoryJob = undefined; save(work, fresh);
  });
  return result;
}
export async function nativeRefresh(work: WorkContext, tool: NativeTool, jobId: string, isCurrent?: () => boolean): Promise<any> {
  const subject: Subject = { kind: 'work', key: work.key }, runtime = nativeRuntime(subject, jobId);
  let args: Record<string, unknown>;
  try { args = refreshArguments(work, tool); }
  catch (error) {
    if ((error as any).code === 'ASDF_PROVIDER_CAPABILITY') return { complete: false, signals: {}, reason: (error as Error).message };
    throw error;
  }
  const values = work.ref.kind === 'ado' ? { org: work.ref.org, project: getItem(work.legacyId!).project }
    : work.delivery.mode === 'pr' ? { org: work.delivery.repository.org, project: work.delivery.repository.project } : {};
  const actual = await runtime.call(tool as any, args, work.artifactRoot), raw = actual.result;
  if (isCurrent && !isCurrent()) return { complete: false, signals: {}, ignored: true, reason: 'This watch has stopped or changed; its read was ignored.' };
  if ([actual.connection?.org, actual.scope?.org].some(org => org !== undefined && String(org).toLowerCase() !== String(values.org).toLowerCase())
    || actual.scope?.project !== undefined && actual.scope.project !== values.project) {
    fail('ASDF_PROVIDER_SCOPE', 'this read belongs to another project; read the selected work instead');
  }
  if (!isObject(raw) || !isObject(raw.signals)) return { complete: false, signals: {}, reason: 'The provider result has no work state; check manually or read it again.' };
  const value = { ...raw, complete: raw.complete !== false, signals: raw.signals };
  const item = work.ref.kind === 'ado' ? getItem(work.legacyId!) : null;
  const repository = work.delivery.mode === 'pr' ? work.delivery.repository : null;
  const prId = work.delivery.mode === 'pr' ? work.delivery.prId : item?.ado.prId;
  const pr = value.signals.pr, branch = work.repository?.checkout?.branch ?? item?.repo.branch;
  const mismatchRepository = (r: any) => r !== undefined && repository && (typeof r === 'string'
    ? r.toLowerCase() !== repository.name.toLowerCase()
    : ['org', 'project', 'name'].some(k => r?.[k] !== undefined && String(r[k]).toLowerCase() !== String((repository as any)[k]).toLowerCase()));
  const differentScope = (v: any) => v?.org !== undefined && String(v.org).toLowerCase() !== String(values.org).toLowerCase()
    || v?.project !== undefined && v.project !== values.project;
  if (raw.workKey !== undefined && raw.workKey !== work.key
    || raw.subject?.key !== undefined && raw.subject.key !== work.key
    || differentScope(raw.target) || differentScope(value.signals.workItem)
    || raw.target?.id !== undefined && work.ref.kind === 'ado' && raw.target.id !== work.ref.id
    || value.signals.workItem?.id !== undefined && work.ref.kind === 'ado' && value.signals.workItem.id !== work.ref.id
    || raw.target?.prId !== undefined && raw.target.prId !== prId
    || pr?.id !== undefined && pr.id !== prId
    || mismatchRepository(raw.target?.repository) || mismatchRepository(pr?.repository)
    || branch && [pr?.sourceBranch, pr?.sourceRefName, raw.target?.sourceBranch, raw.sourceBranch]
      .some(b => b !== undefined && String(b).replace(/^refs\/heads\//, '') !== branch.replace(/^refs\/heads\//, ''))) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'this result belongs to another work item, PR, repository or branch; read the selected work');
  }
  const snapshot = loadWorkflow(work).snapshot, original = saveNative(subject, `read-${hashContent(jobId)}.json`, {
    schemaVersion: 2, kind: 'native-provider-read', original: actual.original, connection: actual.connection, scope: actual.scope });
  const target = work.ref.kind === 'ado' ? { org: work.ref.org, id: work.ref.id }
    : work.delivery.mode === 'pr' ? { repository: work.delivery.repository, prId: work.delivery.prId } : null;
  const source = saveNative(subject, `observation-${hashContent(jobId)}.json`, { schemaVersion: 2, kind: 'provider-observation',
    subject, provider: 'ado', target, revision: raw.revision, complete: value.complete, observedAt: actual.observedAt ?? new Date().toISOString(), signals: value.signals });
  saveNative(subject, `normalization-${hashContent(jobId)}.json`, { schemaVersion: 2, kind: 'provider-normalization', original, observation: source });
  const event = saveNative(subject, `read-event-${hashContent(jobId)}.json`, {
    schemaVersion: 2, eventId: `native-read-${source.sha256}-${snapshot.revision}`, subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'observation', source });
  if (isCurrent && !isCurrent()) return { complete: false, signals: {}, ignored: true, reason: 'This watch has stopped or changed; its read was ignored.' };
  const result = runEngine(['observe', '-File', event.path]);
  if (result.exitCode) throw Object.assign(new Error(result.output), JSON.parse(result.output));
  return { ...value, observedAt: actual.observedAt, callId: source.sha256, mutation: JSON.parse(result.output) };
}
function refreshArguments(work: WorkContext, tool: NativeTool) {
  const values: Record<string, unknown> = work.ref.kind === 'ado' ? { org: work.ref.org, project: getItem(work.legacyId!).project, id: work.ref.id }
    : work.delivery.mode === 'pr' ? { org: work.delivery.repository.org, project: work.delivery.repository.project,
      repository: work.delivery.repository.name, id: work.delivery.prId } : {};
  const args = { ...tool.fixed };
  for (const [key, value] of Object.entries(values)) {
    const parameter = tool.parameters[key as keyof typeof tool.parameters];
    if (key === 'org' && !parameter) continue;
    if (!parameter) fail('ASDF_PROVIDER_CAPABILITY', `the reader cannot select ${key}; check manually or choose another reader`);
    args[parameter] = value;
  }
  return args;
}
