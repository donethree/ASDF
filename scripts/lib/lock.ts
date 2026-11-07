// Compatibility for older skill invocations. Session work no longer acquires operation locks.
import { getItem } from './itemStore.ts';
import { now, stamp, type Json } from './util.ts';
import { readWorkerClaim, withItemGuard, writeWorkerClaim } from './workerLease.ts';
import { isLiveReserved, readLiveWatch, validateLiveKey, type LiveKey } from './liveWatch.ts';

export function lockItem(id: number, owner = '', _at?: string | Date, liveKey?: LiveKey): Json {
  getItem(id);
  if (liveKey) validateLiveKey(id, liveKey);
  return { acquired: true, owner, tookOver: false, locking: 'disabled' };
}

export function heartbeat(id: number, owner = '', at?: string | Date): true {
  return withItemGuard(id, () => {
    getItem(id);
    const claim = readWorkerClaim(id);
    if (claim?.owner === owner) writeWorkerClaim(id, { ...claim, heartbeatAt: stamp(now(at)) });
    return true;
  });
}

export function unlockItem(id: number, _owner = ''): Json {
  getItem(id);
  return { removed: false, locking: 'disabled' };
}

// Background dispatch coordination only; neither a claim nor a watch gates session mutations.
export function isLocked(id: number, at?: string | Date): boolean {
  if (readWorkerClaim(id)) return true;
  return isLiveReserved(readLiveWatch(id), now(at));
}
