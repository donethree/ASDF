import { randomUUID } from 'node:crypto';
import { workArtifactPath, refreshWork, resolveWork, internalWorkStore, type WorkContext } from './work.ts';
import { optionalJson, uuid } from './artifacts.ts';
import { applyEngineEvent } from './engine.ts';
import { adapterEvent } from './engineAdapters.ts';
import { fingerprint } from './engineEvidence.ts';
import { readBytes, type EngineLocation } from './engineStore.ts';
import { workExecutionContext } from './execution.ts';
import { LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS, LIVE_RESERVATION_GRACE_SECONDS, type LiveKey } from './liveWatch.ts';
import { admitCadence, currentWatch, finishCadence, resetCadence, reconcileSchedules, type ObservedSchedule, type WatchCadence } from './watchCadence.ts';
import { hashContent } from './harness.ts';
import { sameValue, type AdmittedEvent } from './engineTransitions.ts';
import type { EngineEvent, FileProof } from './engineTypes.ts';
import { fail, isObject, now, parseJson } from './util.ts';

export interface LocalPRTarget {
  provider: 'ado'; repository: { org: string; project: string; name: string };
  prId: number; sourceHead: string; sourceBranch: string;
}
export interface LocalPRWatch extends WatchCadence {
  schemaVersion: 2; kind: 'local-pr-watch'; workKey: string; rootWorkKey: string;
  threadId: string; waitStage: 'pr-open' | 'merging'; target: LocalPRTarget;
}
export type LocalPRHostAction =
  | { kind: 'read-pr'; workKey: string; key: LiveKey; target: LocalPRTarget; responseKind: 'local-pr-watch-observation' }
  | { kind: 'list-schedules'; workKey: string; key: LiveKey; scheduleId: number | null }
  | { kind: 'register-schedule'; workKey: string; key: LiveKey; intervalSeconds: number; threadId: string }
  | { kind: 'cancel-schedule'; scheduleId: number; key: LiveKey };
export interface LocalPRHostPlan {
  continuation: 'scheduled' | 'reconcile' | 'manual-only';
  actions: LocalPRHostAction[]; reason: string; mergeAuthorized: false;
}
const validTime = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v));
export function localPRWatchPath(work: WorkContext): string {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'local PR watches require a genuine local work key');
  return workArtifactPath(work, 'session', 'live-watch.local.json');
}
export function parseLocalPRWatch(value: unknown, work: WorkContext): LocalPRWatch {
  const v = value as LocalPRWatch;
  if (!isObject(v) || v.schemaVersion !== 2 || v.kind !== 'local-pr-watch' || v.workKey !== work.key
    || resolveWork(v.rootWorkKey).ref.kind !== 'local' || !uuid(v.threadId) || !uuid(v.watchId)
    || !Number.isSafeInteger(v.generation) || v.generation < 1
    || !['preparing', 'armed', 'checking', 'working', 'stopped'].includes(v.status) || !['pr-open', 'merging'].includes(v.waitStage)
    || !(v.scheduleId === null || Number.isSafeInteger(v.scheduleId) && v.scheduleId > 0)
    || !Number.isSafeInteger(v.intervalSeconds) || v.intervalSeconds < LIVE_INTERVAL_SECONDS || v.intervalSeconds > LIVE_MAX_INTERVAL_SECONDS
    || v.intervalSeconds % LIVE_INTERVAL_SECONDS !== 0 || !(v.lastSuccessfulCheckAt === null || validTime(v.lastSuccessfulCheckAt))
    || !validTime(v.expiresAt) || !isObject(v.target) || v.target.provider !== 'ado'
    || !Number.isSafeInteger(v.target.prId) || v.target.prId <= 0 || !isObject(v.target.repository)
    || !['org', 'project', 'name'].every(k => typeof (v.target.repository as any)[k] === 'string' && (v.target.repository as any)[k])
    || !/^[0-9a-f]{40,64}$/.test(v.target.sourceHead) || !v.target.sourceBranch) {
    fail('ASDF_LIVE_INVALID', 'invalid version-2 local PR watch identity, target or cadence');
  }
  return structuredClone(v);
}
export function readLocalPRWatch(work: WorkContext): LocalPRWatch | null {
  const current = refreshWork(work), value = optionalJson(localPRWatchPath(current));
  return value === null ? null : parseLocalPRWatch(value, current);
}
function actualTarget(work: WorkContext): LocalPRTarget {
  const current = refreshWork(work), delivery = current.delivery;
  if (delivery.mode !== 'pr' || delivery.provider !== 'ado' || !Number.isSafeInteger(delivery.prId) || !delivery.prId) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'local PR wait needs the actually selected ADO delivery repository and genuine PR ID');
  }
  const context = workExecutionContext(current);
  if (context.repository.provider !== 'ado' || !sameValue(delivery.repository,
    { org: context.repository.org, project: context.repository.project, name: context.repository.name })) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'delivery PR repository no longer matches the verified checkout');
  }
  return { provider: 'ado', repository: delivery.repository, prId: delivery.prId, sourceHead: context.head, sourceBranch: context.branch };
}
function validateRoot(work: WorkContext, rootKey: string): void {
  let candidate = work;
  for (let i = 0; i < 20; i++) {
    if (candidate.key === rootKey) return;
    const record = internalWorkStore.readLocal(candidate.key);
    const parent = record.relations?.parent;
    if (!parent || parent.kind !== 'local') break;
    candidate = resolveWork(`local:${parent.uuid}`);
  }
  fail('ASDF_LIVE_INVALID', 'local live root must be this work or its genuine recorded local parent relation');
}
function update(work: WorkContext, watch: LocalPRWatch, operation: Extract<EngineEvent, { kind: 'watch-update' }>['operation'], source?: FileProof): LocalPRWatch {
  const file = localPRWatchPath(work), previous = readLocalPRWatch(work) ? fingerprint(file) : null;
  applyEngineEvent(work, adapterEvent(work, 'watch-update', { operation, watch, previous, ...(source ? { source } : {}) }));
  return readLocalPRWatch(work)!;
}
export function prepareLocalPRWait(work: WorkContext, threadId: string, rootWorkKey: string, at?: Date): LocalPRWatch {
  const current = refreshWork(work), previous = readLocalPRWatch(current);
  if (!uuid(threadId)) fail('ASDF_LIVE_INVALID', 'local continuation needs the observed ASDF thread UUID, not a numeric item ID');
  validateRoot(current, rootWorkKey);
  if (!['pr-open', 'merging'].includes(current.lifecycle.stage)) fail('ASDF_LIVE_NOT_WAITING', 'local design waits use chat input; only an actual ADO PR can be polled');
  const target = actualTarget(current);
  const continuing = previous && previous.threadId === threadId && previous.rootWorkKey === rootWorkKey
    && !['working', 'stopped'].includes(previous.status) && previous.waitStage === current.lifecycle.stage && sameValue(previous.target, target) ? previous : null;
  if (continuing?.status === 'preparing' || continuing?.status === 'armed' && Date.parse(continuing.expiresAt) > now(at).getTime()) return continuing;
  return update(current, { schemaVersion: 2, kind: 'local-pr-watch', workKey: current.key, rootWorkKey, threadId,
    watchId: previous?.threadId === threadId ? previous.watchId : randomUUID(), generation: (previous?.generation ?? 0) + 1,
    status: 'preparing', scheduleId: null, intervalSeconds: continuing?.intervalSeconds ?? LIVE_INTERVAL_SECONDS,
    waitStage: current.lifecycle.stage as LocalPRWatch['waitStage'], target, lastSuccessfulCheckAt: continuing?.lastSuccessfulCheckAt ?? null,
    expiresAt: continuing?.expiresAt ?? new Date(now(at).getTime() + (LIVE_INTERVAL_SECONDS + LIVE_RESERVATION_GRACE_SECONDS) * 1000).toISOString() }, 'prepare');
}
export function bindLocalPRSchedule(work: WorkContext, key: LiveKey, scheduleId: number): LocalPRWatch {
  const watch = currentWatch(readLocalPRWatch(work), key);
  if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0) fail('ASDF_LIVE_INVALID', 'use the actual host schedule ID');
  if (watch.status === 'armed' && watch.scheduleId === scheduleId) return watch;
  return update(work, { ...watch, scheduleId, status: 'armed' }, 'bind');
}
export function enterLocalPRCheck(work: WorkContext, key: LiveKey): LocalPRWatch {
  const watch = currentWatch(readLocalPRWatch(work), key);
  if (watch.status === 'checking') return watch;
  return update(work, { ...watch, status: 'checking', scheduleId: watch.status === 'armed' ? watch.scheduleId : null }, 'enter');
}
function observation(work: WorkContext, watch: LocalPRWatch, proof: FileProof, read: (proof: FileProof) => string, at: Date) {
  const v = parseJson(read(proof));
  const target = actualTarget(work);
  if (!isObject(v) || v.schemaVersion !== 2 || v.kind !== 'local-pr-watch-observation' || v.workKey !== work.key
    || !sameValue(v.key, { watchId: watch.watchId, generation: watch.generation }) || !sameValue(v.target, watch.target)
    || !sameValue(target, watch.target) || !validTime(v.observedAt) || Date.parse(v.observedAt) > at.getTime()
    || at.getTime() - Date.parse(v.observedAt) > (watch.intervalSeconds + LIVE_RESERVATION_GRACE_SECONDS) * 1000
    || v.complete !== true || !isObject(v.source) || v.source.kind !== 'provider-result' || !v.source.id || v.source.complete !== true
    || !isObject(v.pr) || v.pr.provider !== 'ado' || v.pr.id !== target.prId || !sameValue(v.pr.repository, target.repository)
    || v.pr.sourceHead !== target.sourceHead || !['active', 'completed'].includes(v.pr.status)) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'refresh the complete actual PR, current source HEAD and exact watch generation before continuing');
  }
  return v;
}
export function validateLocalPRResume(work: WorkContext, key: LiveKey, source: FileProof, at?: Date) {
  const watch = currentWatch(readLocalPRWatch(work), key);
  const v = observation(work, watch, source, proof => {
    const path = workArtifactPath(work, proof.path), bytes = readBytes(path);
    if (bytes === null || hashContent(bytes) !== proof.sha256) fail('ASDF_LIVE_TARGET_CHANGED', 'PR observation source is missing or changed');
    return bytes;
  }, now(at));
  return { status: 'validated' as const, workKey: work.key, key: { watchId: watch.watchId, generation: watch.generation },
    target: watch.target, observedAt: v.observedAt, mergeAuthorized: false as const,
    reason: 'PR identity refreshed. Current votes/policies and engine delivery admission are still required; this watch grants no merge authority.' };
}
export function finishLocalPRCheck(work: WorkContext, key: LiveKey, source: FileProof | null, at?: Date, scheduleMissing = false): LocalPRWatch {
  const watch = currentWatch(readLocalPRWatch(work), key), instant = now(at);
  if (source) validateLocalPRResume(work, key, source, instant);
  return update(work, finishCadence(watch, source !== null, instant, scheduleMissing), 'finish', source ?? undefined);
}
export function suspendLocalPRWatch(work: WorkContext, key: LiveKey): LocalPRWatch {
  return update(work, resetCadence(currentWatch(readLocalPRWatch(work), key)), 'suspend');
}
export function stopLocalPRWatch(work: WorkContext, key: LiveKey): LocalPRWatch {
  const watch = readLocalPRWatch(work);
  if (watch?.status === 'stopped' && watch.watchId === key.watchId && watch.generation === key.generation + 1) return watch;
  const current = currentWatch(watch, key);
  return update(work, { ...current, generation: current.generation + 1, status: 'stopped' }, 'stop');
}
export function localPRWatchActions(work: WorkContext, key: LiveKey, host: { scheduling: 'available' | 'unavailable' }): LocalPRHostPlan {
  const watch = currentWatch(readLocalPRWatch(work), key);
  const actions: LocalPRHostAction[] = [{ kind: 'read-pr', workKey: work.key, key: { watchId: watch.watchId, generation: watch.generation },
    target: watch.target, responseKind: 'local-pr-watch-observation' }];
  if (host.scheduling === 'unavailable') return { continuation: 'manual-only', actions, reason: 'Host scheduling is unavailable; resume and refresh manually. No daemon or background worker was started.', mergeAuthorized: false };
  actions.push({ kind: 'list-schedules', workKey: work.key, key: { watchId: watch.watchId, generation: watch.generation }, scheduleId: watch.scheduleId });
  return { continuation: watch.scheduleId === null ? 'reconcile' : 'scheduled', actions,
    reason: 'Reconcile the exact host schedule key before registering or cancelling; never assume a lost result means no schedule exists.', mergeAuthorized: false };
}
export function reconcileLocalPRSchedules(work: WorkContext, key: LiveKey, schedules: ObservedSchedule[], complete: boolean): LocalPRHostPlan {
  const watch = currentWatch(readLocalPRWatch(work), key);
  const reconciled = reconcileSchedules(work.key, watch, schedules, complete);
  if (reconciled.status === 'unavailable') return { continuation: 'manual-only', actions: [],
    reason: 'Host schedule inventory is incomplete/unavailable. Do not register or cancel; refresh manually or obtain complete host evidence.', mergeAuthorized: false };
  const { exact, retired } = reconciled;
  const actions: LocalPRHostAction[] = retired.map(s => ({ kind: 'cancel-schedule', scheduleId: s.id, key: s.key }));
  if (exact.length > 1) return { continuation: 'reconcile', actions, reason: 'Several schedules match this exact generation; inspect them before binding. No new registration was requested.', mergeAuthorized: false };
  if (!exact.length) actions.push({ kind: 'register-schedule', workKey: work.key, key: { watchId: watch.watchId, generation: watch.generation }, intervalSeconds: watch.intervalSeconds, threadId: watch.threadId });
  return { continuation: exact.length ? 'scheduled' : 'reconcile', actions,
    reason: exact.length ? `Bind actual schedule ${exact[0].id} to this generation.` : 'Complete inventory confirms no matching schedule; register once and bind its actual returned ID.', mergeAuthorized: false };
}
export function admitLocalWatchUpdate(location: EngineLocation, event: Extract<EngineEvent, { kind: 'watch-update' }>, at: string,
  verify: (location: EngineLocation, proof: FileProof) => string): Partial<AdmittedEvent> {
  const work = location.work!;
  const previous = readLocalPRWatch(work), path = localPRWatchPath(work), bytes = readBytes(path);
  if (event.previous === null ? bytes !== null : bytes === null || event.previous.path !== path || event.previous.sha256 !== hashContent(bytes)) fail('ASDF_LIVE_STALE', 'local watch changed before its typed operation');
  if (event.previous) verify(location, event.previous);
  const watch = parseLocalPRWatch(event.watch, work);
  if (event.operation === 'prepare') {
    validateRoot(work, watch.rootWorkKey);
    if (!sameValue(watch.target, actualTarget(work)) || watch.waitStage !== work.lifecycle.stage
      || watch.generation !== (previous?.generation ?? 0) + 1 || watch.status !== 'preparing' || watch.scheduleId !== null) fail('ASDF_LIVE_TARGET_CHANGED', 'prepare the current actual local delivery PR and next generation');
    const continuing = previous && !['working', 'stopped'].includes(previous.status) && previous.threadId === watch.threadId
      && previous.rootWorkKey === watch.rootWorkKey && previous.waitStage === watch.waitStage && sameValue(previous.target, watch.target);
    if (watch.intervalSeconds !== (continuing ? previous.intervalSeconds : LIVE_INTERVAL_SECONDS)) fail('ASDF_LIVE_INVALID', 'retain cadence for this actual target');
  } else {
    if (!previous) fail('ASDF_LIVE_STALE', 'local watch is missing');
    const fields: Record<string, string[]> = { bind: ['scheduleId', 'status'], enter: ['scheduleId', 'status'],
      finish: ['generation', 'scheduleId', 'status', 'intervalSeconds', 'lastSuccessfulCheckAt', 'expiresAt'],
      suspend: ['generation', 'status', 'intervalSeconds', 'lastSuccessfulCheckAt'], stop: ['generation', 'status'] };
    for (const field of Object.keys(previous)) if (!fields[event.operation].includes(field)
      && !sameValue((previous as any)[field], (watch as any)[field])) fail('ASDF_LIVE_INVALID', `typed ${event.operation} cannot change local watch ${field}`);
    admitCadence(previous, watch, event.operation);
    if (event.operation === 'finish') {
      if (event.source) {
        observation(work, previous, event.source, p => readBytes(verify(location, p))!, new Date(at));
        const prior = workExecutionContext(work);
        // The engine's existing execution participant rechecks HEAD/branch/root
        // inside commit, after this source/PR observation has been admitted.
        return { records: [{ path, value: { ...(bytes ? parseJson(bytes) : {}), ...watch } }],
          execution: prior, legacyProjection: { stage: work.lifecycle.stage } };
      }
      if (watch.lastSuccessfulCheckAt !== previous.lastSuccessfulCheckAt || watch.expiresAt !== previous.expiresAt) fail('ASDF_LIVE_INVALID', 'failed/unavailable reads cannot refresh local watch freshness');
    } else if (event.source) fail('ASDF_LIVE_INVALID', 'PR read source belongs only to a completed check');
  }
  return { records: [{ path, value: { ...(bytes ? parseJson(bytes) : {}), ...watch } }],
    ...(event.operation === 'prepare' ? { execution: workExecutionContext(work) } : {}),
    legacyProjection: { stage: work.lifecycle.stage } };
}
