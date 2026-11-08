import { LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS, LIVE_RESERVATION_GRACE_SECONDS, type LiveKey } from './liveWatch.ts';
import { fail } from './util.ts';

export interface WatchCadence extends LiveKey {
  status: 'preparing' | 'armed' | 'checking' | 'working' | 'stopped';
  scheduleId: number | null; intervalSeconds: number; lastSuccessfulCheckAt: string | null; expiresAt: string;
}
export interface ObservedSchedule { id: number; workKey: string; key: LiveKey }
export function reconcileSchedules(workKey: string, key: LiveKey, schedules: ObservedSchedule[], complete: boolean) {
  if (complete !== true) return { status: 'unavailable' as const, exact: [], retired: [] };
  if (!Array.isArray(schedules) || schedules.some(s => !Number.isSafeInteger(s.id) || s.id <= 0
    || typeof s.workKey !== 'string' || typeof s.key?.watchId !== 'string'
    || !Number.isSafeInteger(s.key.generation) || s.key.generation < 1)) fail('ASDF_LIVE_INVALID', 'host schedule inventory is invalid');
  const exact = schedules.filter(s => s.workKey === workKey && s.key.watchId === key.watchId && s.key.generation === key.generation);
  const retired = schedules.filter(s => s.workKey === workKey && s.key.watchId === key.watchId && s.key.generation < key.generation);
  return { status: 'complete' as const, exact, retired };
}
export function currentWatch<T extends WatchCadence>(watch: T | null, key: LiveKey): T {
  if (!watch || watch.watchId !== key.watchId || watch.generation !== key.generation || watch.status === 'stopped') {
    fail('ASDF_LIVE_STALE', 'watch changed or stopped; use its current ID and generation');
  }
  return watch;
}
export function finishCadence<T extends WatchCadence>(watch: T, readsSucceeded: boolean, at: Date, scheduleMissing = false): T {
  if (watch.status !== 'checking') fail('ASDF_LIVE_STALE', 'no live check is in progress');
  const intervalSeconds = watch.scheduleId === null || scheduleMissing ? watch.intervalSeconds
    : Math.min(watch.intervalSeconds + LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS);
  const rearm = intervalSeconds !== watch.intervalSeconds || watch.scheduleId === null || scheduleMissing;
  return { ...watch, intervalSeconds, generation: watch.generation + Number(rearm), status: rearm ? 'preparing' : 'armed',
    scheduleId: rearm ? null : watch.scheduleId,
    lastSuccessfulCheckAt: readsSucceeded ? at.toISOString() : watch.lastSuccessfulCheckAt,
    expiresAt: readsSucceeded ? new Date(at.getTime() + (intervalSeconds + LIVE_RESERVATION_GRACE_SECONDS) * 1000).toISOString() : watch.expiresAt };
}
export function resetCadence<T extends WatchCadence>(watch: T): T {
  return { ...watch, generation: watch.generation + 1, status: 'working',
    intervalSeconds: LIVE_INTERVAL_SECONDS, lastSuccessfulCheckAt: null };
}
export function admitCadence(previous: WatchCadence, watch: WatchCadence, operation: string): void {
  currentWatch(previous, previous);
  const increments = operation === 'stop' || operation === 'suspend' || operation === 'finish' && watch.status === 'preparing';
  if (watch.generation !== previous.generation + Number(increments)) fail('ASDF_LIVE_STALE', 'use the exact current watch generation');
  if (operation === 'bind' && (previous.status !== 'preparing' || watch.status !== 'armed' || watch.scheduleId === null)) fail('ASDF_LIVE_STALE', 'bind only a preparing generation to its actual host schedule');
  if (operation === 'enter' && watch.status !== 'checking') fail('ASDF_LIVE_INVALID', 'enter must record checking');
  if (operation === 'suspend' && (watch.status !== 'working' || watch.intervalSeconds !== LIVE_INTERVAL_SECONDS || watch.lastSuccessfulCheckAt !== null)) fail('ASDF_LIVE_INVALID', 'actionable input resets the next wait to five minutes');
  if (operation === 'stop' && watch.status !== 'stopped') fail('ASDF_LIVE_INVALID', 'stop must retire the generation');
  if (operation === 'finish' && (previous.status !== 'checking' || !['preparing', 'armed'].includes(watch.status)
    || ![previous.intervalSeconds, Math.min(previous.intervalSeconds + LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS)].includes(watch.intervalSeconds))) {
    fail('ASDF_LIVE_INVALID', 'finish preserves the five-to-sixty-minute live cadence');
  }
}
