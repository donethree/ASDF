import { rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { artifactPath, atomicJson, check, object, optionalJson, text, time, uuid } from './artifacts.ts';
import { withDirectoryGuard } from './localState.ts';
import { readRecordVersion, type RecordVersion } from './recordVersion.ts';

export type WorkerClaim = {
  schemaVersion: RecordVersion; itemId: number; runId: string; owner: string; sessionId: string;
  host: string; runnerPid: number; childPid: number | null;
  phase: 'reserved' | 'running' | 'stopping' | 'recovery-needed'; heartbeatAt: string;
};

// Synchronous, reentrant within this process; never hold across a child or model call.
export function withItemGuard<T>(id: number, action: () => T): T {
  return withDirectoryGuard(artifactPath(id, '.operation-guard'), action);
}

export function readWorkerClaim(id: number): WorkerClaim | null {
  const value = optionalJson(artifactPath(id, 'session', 'active-run.json'));
  if (value === null) return null;
  return parseWorkerClaim(id, value);
}

function parseWorkerClaim(id: number, value: unknown): WorkerClaim {
  const v = object(value);
  const schemaVersion = readRecordVersion(v, 'ASDF_SESSION_STATE_INVALID', 'active worker claim');
  check(v.itemId === id && uuid(v.runId) && v.owner === v.runId && uuid(v.sessionId)
    && text(v.host) && typeof v.runnerPid === 'number' && Number.isSafeInteger(v.runnerPid) && v.runnerPid > 0
    && (v.childPid === null || (typeof v.childPid === 'number' && Number.isSafeInteger(v.childPid) && v.childPid > 0))
    && ['reserved', 'running', 'stopping', 'recovery-needed'].includes(String(v.phase)) && time(v.heartbeatAt), 'invalid active worker claim');
  return { schemaVersion, itemId: id, runId: v.runId, owner: v.owner, sessionId: v.sessionId,
    host: v.host, runnerPid: v.runnerPid, childPid: v.childPid as number | null,
    phase: v.phase as WorkerClaim['phase'], heartbeatAt: v.heartbeatAt };
}

export function workerNeedsRecovery(claim: WorkerClaim): boolean {
  if (claim.phase === 'recovery-needed' || claim.host !== hostname()) return true;
  try { process.kill(claim.runnerPid, 0); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

export function writeWorkerClaim(id: number, claim: WorkerClaim): void {
  withItemGuard(id, () => {
    const existing = readWorkerClaim(id);
    check(!existing || (existing.runId === claim.runId && existing.owner === claim.owner), `item ${id} already has a worker`);
    parseWorkerClaim(id, claim);
    atomicJson(artifactPath(id, 'session', 'active-run.json'), { ...claim, schemaVersion: existing?.schemaVersion ?? 2 });
  });
}

export function removeWorkerClaim(id: number, runId: string, owner: string): void {
  withItemGuard(id, () => {
    const claim = readWorkerClaim(id);
    check(claim && claim.runId === runId && claim.owner === owner, 'worker claim changed');
    rmSync(artifactPath(id, 'session', 'active-run.json'));
  });
}
