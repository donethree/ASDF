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
function sameRepository(a: any, b: any): boolean {
  return !!a && !!b && ['org', 'project', 'name'].every(k => typeof a[k] === 'string'
    && typeof b[k] === 'string' && a[k].toLowerCase() === b[k].toLowerCase());
}
function anotherRepository(a: any, b: LocalPRTarget['repository']): boolean {
  return a !== undefined && (typeof a === 'string' ? a.toLowerCase() !== b.name.toLowerCase()
    : ['org', 'project', 'name'].some(k => a?.[k] !== undefined
      && String(a[k]).toLowerCase() !== String(b[k as keyof typeof b]).toLowerCase()));
}
function sameBranch(a: unknown, b: string): boolean {
  return typeof a === 'string' && a.replace(/^refs\/heads\//, '') === b.replace(/^refs\/heads\//, '');
}
function sameTarget(a: LocalPRTarget, b: LocalPRTarget): boolean {
  return a.provider === b.provider && a.prId === b.prId && sameRepository(a.repository, b.repository)
    && sameBranch(a.sourceBranch, b.sourceBranch);
}
export function localPRWatchPath(work: WorkContext): string {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'select local work before starting its PR watch');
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
    || !v.target.sourceBranch) {
    fail('ASDF_LIVE_INVALID', 'choose the work, PR, branch and interval before starting its watch');
  }
  return structuredClone({ ...v, target: { ...v.target, sourceHead: v.target.sourceHead ?? '' } });
}
export function readLocalPRWatch(work: WorkContext): LocalPRWatch | null {
  const current = refreshWork(work), value = optionalJson(localPRWatchPath(current));
  return value === null ? null : parseLocalPRWatch(value, current);
}
function actualTarget(work: WorkContext): LocalPRTarget {
  const current = refreshWork(work), delivery = current.delivery;
  if (delivery.mode !== 'pr' || delivery.provider !== 'ado' || !Number.isSafeInteger(delivery.prId) || !delivery.prId) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'record the selected Azure DevOps PR before starting its watch');
  }
  const context = workExecutionContext(current);
  if (context.repository.provider !== 'ado' || !sameRepository(delivery.repository,
    { org: context.repository.org, project: context.repository.project, name: context.repository.name })) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'the PR belongs to another repository; select its matching checkout');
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
  fail('ASDF_LIVE_INVALID', 'choose this work or its recorded local parent as the watch’s root');
}
function update(work: WorkContext, watch: LocalPRWatch, operation: Extract<EngineEvent, { kind: 'watch-update' }>['operation'], source?: FileProof): LocalPRWatch {
  const file = localPRWatchPath(work), previous = readLocalPRWatch(work) ? fingerprint(file) : null;
  applyEngineEvent(work, adapterEvent(work, 'watch-update', { operation, watch, previous, ...(source ? { source } : {}) }));
  return readLocalPRWatch(work)!;
}
export function prepareLocalPRWait(work: WorkContext, threadId: string, rootWorkKey: string, at?: Date): LocalPRWatch {
  const current = refreshWork(work), previous = readLocalPRWatch(current);
  if (!uuid(threadId)) fail('ASDF_LIVE_INVALID', 'give the conversation’s thread UUID to start monitoring this PR');
  validateRoot(current, rootWorkKey);
  if (!['pr-open', 'merging'].includes(current.lifecycle.stage)) fail('ASDF_LIVE_NOT_WAITING', 'this work has no PR to monitor; continue in chat or select its PR');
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
  if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0) fail('ASDF_LIVE_INVALID', 'use the returned schedule ID to bind this timer');
  if (watch.status === 'armed' && watch.scheduleId === scheduleId) return watch;
  return update(work, { ...watch, scheduleId, status: 'armed' }, 'bind');
}
export function enterLocalPRCheck(work: WorkContext, key: LiveKey): LocalPRWatch {
  const watch = currentWatch(readLocalPRWatch(work), key);
  if (watch.status === 'checking') return watch;
  return update(work, { ...watch, status: 'checking', scheduleId: watch.status === 'armed' ? watch.scheduleId : null }, 'enter');
}
function observation(work: WorkContext, watch: LocalPRWatch, proof: FileProof, read: (proof: FileProof) => string) {
  const v = parseJson(read(proof));
  const target = actualTarget(work);
  if (!isObject(v) || !isObject(v.pr)) fail('ASDF_LIVE_INVALID', 'read the PR and report its result before continuing');
  if (v.key && (v.key.watchId !== watch.watchId || v.key.generation !== watch.generation)) {
    fail('ASDF_LIVE_STALE', 'this read belongs to a retired watch; check the current watch instead');
  }
  if (v.workKey !== undefined && v.workKey !== work.key || !sameTarget(target, watch.target)
    || v.target?.prId !== undefined && v.target.prId !== target.prId
    || anotherRepository(v.target?.repository, target.repository)
    || v.target?.sourceBranch !== undefined && !sameBranch(v.target.sourceBranch, target.sourceBranch)
    || v.pr.provider !== undefined && v.pr.provider !== 'ado' || v.pr.id !== undefined && v.pr.id !== target.prId
    || anotherRepository(v.pr.repository, target.repository)
    || v.pr.sourceBranch !== undefined && !sameBranch(v.pr.sourceBranch, target.sourceBranch)) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'this result belongs to another PR, repository or branch; read the selected PR');
  }
  return v;
}
export function validateLocalPRResume(work: WorkContext, key: LiveKey, source: FileProof, at?: Date) {
  const watch = currentWatch(readLocalPRWatch(work), key);
  const v = observation(work, watch, source, proof => {
    const path = workArtifactPath(work, proof.path), bytes = readBytes(path);
    if (bytes === null) fail('ASDF_LIVE_INVALID', 'the PR result file is missing; read the PR again');
    return bytes;
  });
  return { status: 'validated' as const, workKey: work.key, key: { watchId: watch.watchId, generation: watch.generation },
    target: watch.target, observedAt: validTime(v.observedAt) ? v.observedAt : now(at).toISOString(), mergeAuthorized: false as const,
    reason: 'PR state refreshed. Continue with the next step; this watch does not authorize a merge.' };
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
    reason: 'Read an uncertain schedule’s outcome before registering another timer.', mergeAuthorized: false };
}
export function reconcileLocalPRSchedules(work: WorkContext, key: LiveKey, schedules: ObservedSchedule[], complete: boolean): LocalPRHostPlan {
  const watch = currentWatch(readLocalPRWatch(work), key);
  const rows = schedules.filter(s => Number.isSafeInteger(s?.id) && s.id > 0 && typeof s.workKey === 'string'
    && typeof s.key?.watchId === 'string' && Number.isSafeInteger(s.key.generation) && s.key.generation > 0);
  const inventoryComplete = complete && rows.length === schedules.length;
  const reconciled = reconcileSchedules(work.key, watch, rows, inventoryComplete || rows.length > 0);
  if (reconciled.status === 'unavailable') return { continuation: 'manual-only', actions: [],
    reason: 'Schedules could not be read; check manually or continue with the next step.', mergeAuthorized: false };
  const { exact, retired } = reconciled;
  const actions: LocalPRHostAction[] = retired.map(s => ({ kind: 'cancel-schedule', scheduleId: s.id, key: s.key }));
  if (exact.length > 1) return { continuation: 'reconcile', actions, reason: 'Several timers match this watch; choose one before registering another.', mergeAuthorized: false };
  if (!exact.length && !inventoryComplete) return { continuation: 'manual-only', actions,
    reason: 'No matching timer was returned; read the schedule’s outcome before registering another.', mergeAuthorized: false };
  if (!exact.length) actions.push({ kind: 'register-schedule', workKey: work.key, key: { watchId: watch.watchId, generation: watch.generation }, intervalSeconds: watch.intervalSeconds, threadId: watch.threadId });
  return { continuation: exact.length ? 'scheduled' : 'reconcile', actions,
    reason: exact.length ? `Bind schedule ${exact[0].id} to this watch.` : 'No timer was found; register once and use its returned schedule ID.', mergeAuthorized: false };
}
export function admitLocalWatchUpdate(location: EngineLocation, event: Extract<EngineEvent, { kind: 'watch-update' }>, at: string,
  _verify: (location: EngineLocation, proof: FileProof) => string): Partial<AdmittedEvent> {
  const work = location.work!;
  const previous = readLocalPRWatch(work), path = localPRWatchPath(work), bytes = readBytes(path);
  const watch = parseLocalPRWatch(event.watch, work);
  if (event.operation === 'prepare') {
    validateRoot(work, watch.rootWorkKey);
    if (!sameTarget(watch.target, actualTarget(work)) || watch.waitStage !== work.lifecycle.stage
      || watch.generation !== (previous?.generation ?? 0) + 1 || watch.status !== 'preparing' || watch.scheduleId !== null) fail('ASDF_LIVE_TARGET_CHANGED', 'the PR or watch has changed; prepare a watch for the selected PR');
    const continuing = previous && !['working', 'stopped'].includes(previous.status) && previous.threadId === watch.threadId
      && previous.rootWorkKey === watch.rootWorkKey && previous.waitStage === watch.waitStage && sameValue(previous.target, watch.target);
    if (watch.intervalSeconds !== (continuing ? previous.intervalSeconds : LIVE_INTERVAL_SECONDS)) fail('ASDF_LIVE_INVALID', 'keep the interval for this wait, or prepare a new watch');
  } else {
    if (!previous) fail('ASDF_LIVE_STALE', 'prepare a PR watch before updating it');
    const fields: Record<string, string[]> = { bind: ['scheduleId', 'status'], enter: ['scheduleId', 'status'],
      finish: ['generation', 'scheduleId', 'status', 'intervalSeconds', 'lastSuccessfulCheckAt', 'expiresAt'],
      suspend: ['generation', 'status', 'intervalSeconds', 'lastSuccessfulCheckAt'], stop: ['generation', 'status'] };
    for (const field of ['schemaVersion', 'kind', 'workKey', 'rootWorkKey', 'threadId', 'waitStage',
      'watchId', 'generation', 'scheduleId', 'status', 'intervalSeconds', 'lastSuccessfulCheckAt', 'expiresAt']) if (!fields[event.operation].includes(field)
      && !sameValue((previous as any)[field], (watch as any)[field])) fail('ASDF_LIVE_INVALID', `prepare a new watch to change ${field}`);
    if (!sameTarget(previous.target, watch.target)) fail('ASDF_LIVE_TARGET_CHANGED', 'the watch names another PR or branch; prepare a watch for that PR');
    admitCadence(previous, watch, event.operation);
    if (event.operation === 'finish') {
      if (event.source) {
        observation(work, previous, event.source, p => {
          const bytes = readBytes(workArtifactPath(work, p.path));
          if (bytes === null) fail('ASDF_LIVE_INVALID', 'the PR result file is missing; read the PR again');
          return bytes;
        });
        return { records: [{ path, value: { ...(bytes ? parseJson(bytes) : {}), ...watch } }],
          legacyProjection: { stage: work.lifecycle.stage } };
      }
    }
  }
  return { records: [{ path, value: { ...(bytes ? parseJson(bytes) : {}), ...watch } }],
    legacyProjection: { stage: work.lifecycle.stage } };
}
