import { getItem } from './itemStore.ts';
import { designTarget, sameDesignTarget } from './approval.ts';
import { LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS, LIVE_RESERVATION_GRACE_SECONDS, parseLiveWatch, readLiveWatch } from './liveWatch.ts';
import { enginePath, readBytes, type EngineLocation } from './engineStore.ts';
import { hashContent } from './harness.ts';
import { sameValue, type AdmittedEvent } from './engineTransitions.ts';
import type { EngineEvent, FileProof } from './engineTypes.ts';
import { fail, parseJson } from './util.ts';

export function admitWatchUpdate(location: EngineLocation, event: Extract<EngineEvent, { kind: 'watch-update' }>,
  at: string, verify: (location: EngineLocation, proof: FileProof) => string): Partial<AdmittedEvent> {
  if (process.env.ASDF_WORKER_REQUEST) fail('ASDF_LIVE_INTERACTIVE_ONLY', 'unattended workers cannot control live watches');
  const work = location.work;
  if (work?.ref.kind !== 'ado') fail('ASDF_WORK_REFERENCE', 'numeric live watches cannot impersonate local work');
  const item = getItem(work.legacyId!), previous = readLiveWatch(work.legacyId!);
  const path = enginePath(location, 'live-watch.json'), bytes = readBytes(path);
  if (event.previous === null ? bytes !== null : bytes === null || event.previous.path !== path || event.previous.sha256 !== hashContent(bytes)) fail('ASDF_LIVE_STALE', 'live watch changed before its typed operation');
  if (event.previous) verify(location, event.previous);
  const watch = parseLiveWatch(event.watch, item);
  if (watch.schemaVersion !== (previous?.schemaVersion ?? 2) || watch.operationOwner !== null) fail('ASDF_LIVE_INVALID', 'retain the watch version; operation-owner tokens are retired');
  const changing: Record<string, string[]> = {
    bind: ['scheduleId', 'status', 'operationOwner'], enter: ['scheduleId', 'status', 'operationOwner'],
    finish: ['generation', 'status', 'scheduleId', 'operationOwner', 'intervalSeconds', 'lastSuccessfulCheckAt', 'expiresAt'],
    suspend: ['generation', 'status', 'intervalSeconds', 'lastSuccessfulCheckAt', 'operationOwner'],
    stop: ['generation', 'status', 'operationOwner'],
  };
  if (event.operation === 'prepare') {
    const target = designTarget(item);
    if (watch.waitStage !== item.stage || watch.prId !== (item.ado?.prId ?? null)
      || (target && watch.target ? !sameDesignTarget(target, watch.target) : target !== watch.target)
      || watch.generation !== (previous?.generation ?? 0) + 1 || watch.status !== 'preparing' || watch.scheduleId !== null) fail('ASDF_LIVE_TARGET_CHANGED', 'prepare only the current design/PR target and next generation');
    if (watch.rootItemId !== item.id) {
      const root = getItem(watch.rootItemId);
      if (root.kind !== 'feature' || root.org !== item.org || item.ado.parentId !== root.id
        || !root.ado.pbis.some((p: any) => p.id === item.id)) fail('ASDF_LIVE_INVALID', 'the live root must be this actual Feature relation');
    }
    const continuing = previous && previous.threadId === watch.threadId && previous.rootItemId === watch.rootItemId
      && !['working', 'stopped'].includes(previous.status) && previous.waitStage === watch.waitStage
      && previous.prId === watch.prId && sameValue(previous.target, watch.target);
    if (watch.intervalSeconds !== (continuing ? previous.intervalSeconds : LIVE_INTERVAL_SECONDS)) fail('ASDF_LIVE_INVALID', 'preserve the live backoff for this target; new waits start at five minutes');
  } else {
    if (!previous || previous.status === 'stopped') fail('ASDF_LIVE_STALE', 'this watch has changed or stopped');
    const allowed = changing[event.operation];
    for (const field of Object.keys(previous)) if (!allowed.includes(field)
      && !sameValue((previous as any)[field], (watch as any)[field])) fail('ASDF_LIVE_INVALID', `typed ${event.operation} cannot change watch ${field}`);
    const nextGeneration = ['suspend', 'stop'].includes(event.operation) || event.operation === 'finish' && watch.status === 'preparing';
    if (watch.generation !== previous.generation + Number(nextGeneration)) fail('ASDF_LIVE_STALE', 'use the exact current generation');
    if (event.operation === 'bind' && (previous.status !== 'preparing' || watch.status !== 'armed' || watch.scheduleId === null)) fail('ASDF_LIVE_STALE', 'bind only the actual host schedule for the preparing generation');
    if (event.operation === 'enter' && watch.status !== 'checking') fail('ASDF_LIVE_INVALID', 'enter must record checking');
    if (event.operation === 'suspend' && (watch.status !== 'working' || watch.intervalSeconds !== LIVE_INTERVAL_SECONDS || watch.lastSuccessfulCheckAt !== null)) fail('ASDF_LIVE_INVALID', 'suspension resets the next wait, not the design');
    if (event.operation === 'stop' && watch.status !== 'stopped') fail('ASDF_LIVE_INVALID', 'stop must retire this generation');
    if (event.operation === 'finish') {
      if (previous.status !== 'checking' || !['preparing', 'armed'].includes(watch.status)
        || ![previous.intervalSeconds, Math.min(previous.intervalSeconds + LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS)].includes(watch.intervalSeconds)) fail('ASDF_LIVE_INVALID', 'finish preserves the five-to-sixty-minute live cadence');
      if (watch.lastSuccessfulCheckAt !== previous.lastSuccessfulCheckAt) {
        const target = designTarget(item);
        if (watch.waitStage !== item.stage || watch.prId !== (item.ado?.prId ?? null)
          || !sameValue(watch.target, target)) fail('ASDF_LIVE_TARGET_CHANGED', 'successful live reads must still refer to the current work target');
      }
    }
  }
  const original = bytes === null ? null : parseJson(bytes);
  const value = { ...original, ...watch };
  if (watch.target && original?.target) value.target = { ...original.target, ...watch.target };
  return { records: [{ path, value }], legacyProjection: { stage: item.stage } };
}
