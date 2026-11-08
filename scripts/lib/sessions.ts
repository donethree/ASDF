import { hostname } from 'node:os';
import { readdirSync, rmSync } from 'node:fs';
import { artifactPath, atomicJson, check, object, optionalJson, text, time, uuid } from './artifacts.ts';
import { getItem } from './itemStore.ts';
import { readWorkerClaim } from './workerLease.ts';
import { withItemGuard } from './itemGuard.ts';
import { fail, now, same, stamp } from './util.ts';
import { withSettingsGuard } from './settings.ts';
import { readRecordVersion, type RecordVersion } from './recordVersion.ts';

export type ItemIdentity = { org: string; project: string; id: number; kind: 'parent' | 'task' | 'feature' };
export type WorkerOutcome = 'progressed' | 'waiting' | 'blocked' | 'deferred';
export type RunState = 'reserved' | 'starting' | 'running' | 'completed' | 'incomplete' | 'failed' | 'recovery-needed';
export type TerminationEvidence = 'not-started' | 'closed' | 'unknown';
export type ErrorInfo = { code: string; message: string };
export type SessionBinding = {
  schemaVersion: RecordVersion; backend: 'copilot-cli'; item: ItemIdentity; sessionId: string;
  name: string; createdAt: string; provisioning: 'reserved' | 'confirmed';
  previous: { sessionId: string; name: string; replacedAt: string; reason: string }[];
};
export type WorkerRequest = {
  schemaVersion: RecordVersion; backend: 'copilot-cli'; item: ItemIdentity; sessionId: string;
  runId: string; owner: string; passId: string; expectedStage: string;
  artifactRoot: string; mcpServer?: string; cli: { executable: string; script: string }; pluginRoot: string;
};
export type WorkerAcknowledgement = {
  schemaVersion: RecordVersion; runId: string; owner: string; sessionId: string;
  outcome: WorkerOutcome; summary: string; finalStage: string;
};
export type WorkerRun = {
  schemaVersion: RecordVersion; request: WorkerRequest; state: RunState; cliMode: 'create' | 'resume';
  startedAt: string; endedAt: string | null; host: string; runnerPid: number; childPid: number | null;
  termination: TerminationEvidence; cliExitCode: number | null; finalStage: string | null;
  error: ErrorInfo | null; observationError: ErrorInfo | null;
};
export function identity(id: number): ItemIdentity {
  const item = getItem(id);
  check(text(item.org) && text(item.project) && ['parent', 'task', 'feature'].includes(item.kind), 'invalid work-item identity');
  return { id, org: item.org, project: item.project, kind: item.kind };
}
function validateIdentity(id: number, value: unknown): ItemIdentity {
  const v = object(value), expected = identity(id);
  check(v.id === id && same(v.org, expected.org) && same(v.project, expected.project) && v.kind === expected.kind, 'work-item identity mismatch');
  return expected;
}
export function sessionPath(id: number, ...parts: string[]): string { return artifactPath(id, 'session', ...parts); }
export function runPath(id: number, runId: string, file: string): string {
  check(uuid(runId), 'invalid run id');
  return sessionPath(id, 'runs', runId, file);
}
export function readBinding(id: number): SessionBinding | null {
  const value = optionalJson(sessionPath(id, 'binding.json'));
  if (value === null) return null;
  const v = object(value), schemaVersion = readRecordVersion(v, 'ASDF_SESSION_STATE_INVALID', 'session binding');
  const item = validateIdentity(id, v.item);
  check(v.backend === 'copilot-cli' && uuid(v.sessionId) && text(v.name) && time(v.createdAt)
    && ['reserved', 'confirmed'].includes(String(v.provisioning)) && Array.isArray(v.previous), 'invalid session binding');
  const previous = v.previous.map((entry: unknown) => {
    const p = object(entry);
    check(uuid(p.sessionId) && text(p.name) && time(p.replacedAt) && text(p.reason), 'invalid previous session');
    return { sessionId: p.sessionId, name: p.name, replacedAt: p.replacedAt, reason: p.reason };
  });
  return { schemaVersion, backend: 'copilot-cli', item, sessionId: v.sessionId, name: v.name,
    createdAt: v.createdAt, provisioning: v.provisioning as SessionBinding['provisioning'], previous };
}
// Historical request parsing validates structure/identity, not today's checkout,
// business stage or the old launch directory's continuing availability.
export function validateRequest(id: number, value: unknown): WorkerRequest {
  const v = object(value), schemaVersion = readRecordVersion(v, 'ASDF_SESSION_STATE_INVALID', 'worker request');
  const item = validateIdentity(id, v.item), cli = object(v.cli);
  check(v.backend === 'copilot-cli' && uuid(v.sessionId) && uuid(v.runId) && v.owner === v.runId
    && text(v.passId) && text(v.expectedStage) && text(v.artifactRoot) && (v.mcpServer === undefined || text(v.mcpServer))
    && text(v.pluginRoot) && text(cli.executable) && text(cli.script), 'invalid historical worker request');
  return { ...v, schemaVersion, item } as WorkerRequest;
}
export function readWorkerRequest(id: number, runId: string): WorkerRequest | null {
  const value = optionalJson(runPath(id, runId, 'request.json'));
  if (value === null) return null;
  const request = validateRequest(id, value);
  check(request.runId === runId, 'historical request run mismatch');
  return request;
}
function errorInfo(value: unknown): ErrorInfo | null {
  if (value === null) return null;
  const v = object(value);
  check(text(v.code) && typeof v.message === 'string', 'invalid error record');
  return { code: v.code, message: v.message };
}
export function readRun(id: number, runId: string): WorkerRun | null {
  const value = optionalJson(runPath(id, runId, 'run.json'));
  if (value === null) return null;
  const v = object(value), schemaVersion = readRecordVersion(v, 'ASDF_SESSION_STATE_INVALID', 'worker run');
  const request = validateRequest(id, v.request);
  check(request.runId === runId && ['reserved', 'starting', 'running', 'completed', 'incomplete', 'failed', 'recovery-needed'].includes(String(v.state))
    && ['create', 'resume'].includes(String(v.cliMode)) && text(v.host) && time(v.startedAt) && (v.endedAt === null || time(v.endedAt))
    && typeof v.runnerPid === 'number' && Number.isSafeInteger(v.runnerPid) && v.runnerPid > 0
    && (v.childPid === null || typeof v.childPid === 'number' && Number.isSafeInteger(v.childPid) && v.childPid > 0)
    && ['not-started', 'closed', 'unknown'].includes(String(v.termination)) && (v.cliExitCode === null || Number.isInteger(v.cliExitCode))
    && (v.finalStage === null || text(v.finalStage)), 'invalid worker run');
  return { ...v, schemaVersion, request, error: errorInfo(v.error), observationError: errorInfo(v.observationError) } as WorkerRun;
}
export function listRuns(id: number): WorkerRun[] {
  let names: string[];
  try { names = readdirSync(sessionPath(id, 'runs')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  return names.filter(uuid).map(name => {
    const run = readRun(id, name);
    check(run, `missing run record: ${name}`);
    return run;
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.request.runId.localeCompare(a.request.runId));
}
export function readAcknowledgement(id: number, run: WorkerRun): WorkerAcknowledgement | null {
  const value = optionalJson(runPath(id, run.request.runId, 'worker-result.json'));
  if (value === null) return null;
  const v = object(value), schemaVersion = readRecordVersion(v, 'ASDF_SESSION_STATE_INVALID', 'worker acknowledgement');
  check(v.runId === run.request.runId && v.owner === run.request.owner && v.sessionId === run.request.sessionId
    && ['progressed', 'waiting', 'blocked', 'deferred'].includes(String(v.outcome)) && text(v.summary) && text(v.finalStage), 'invalid historical acknowledgement');
  return { ...v, schemaVersion } as WorkerAcknowledgement;
}
export function readWorkerError(id: number, runId: string): ErrorInfo | null {
  return errorInfo(optionalJson(runPath(id, runId, 'worker-error.json')));
}
export function recoverSession(id: number, runId: string, action: 'retry' | 'replace', reason: string, processesStopped = false): SessionBinding {
  if (action !== 'retry') fail('ASDF_SESSION_ALLOCATION_RETIRED', 'conversation replacement/allocation is retired; reconciliation only preserves existing history');
  check(text(reason), 'terminal reconciliation needs a reason');
  return withSettingsGuard(() => withItemGuard(id, () => {
    const run = readRun(id, runId), binding = readBinding(id), latest = listRuns(id)[0], claim = readWorkerClaim(id);
    check(run && binding && latest?.request.runId === runId && run.request.sessionId === binding.sessionId, 'reconcile the latest run of this conversation');
    const uncertain = run.termination === 'unknown' || !run.endedAt;
    if ((claim || uncertain) && !processesStopped) fail('ASDF_SESSION_RECOVERY_REQUIRED', 'verify all worker descendants stopped; supply -ProcessesStopped true and the reason');
    if (claim || uncertain) {
      check(!claim || claim.runId === runId, 'another run is active');
      if (run.host !== hostname() || claim && claim.host !== hostname()) fail('ASDF_SESSION_RECOVERY_REQUIRED', 'reconcile on the recorded host');
      for (const pid of new Set([run.runnerPid, run.childPid, claim?.runnerPid, claim?.childPid])) {
        if (pid === null || pid === undefined) continue;
        try { process.kill(pid, 0); fail('ASDF_SESSION_RECOVERY_REQUIRED', 'a recorded process is still alive'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
    atomicJson(runPath(id, runId, 'recovery.json'), { action: 'reconcile', reason, at: stamp(now()), sessionId: binding.sessionId, processesStopped });
    if (uncertain) atomicJson(runPath(id, runId, 'run.json'), { ...object(optionalJson(runPath(id, runId, 'run.json'))),
      termination: 'closed', endedAt: new Date().toISOString(), state: 'failed',
      error: run.error ?? { code: 'ASDF_WORKER_INTERRUPTED', message: 'Operator confirmed old worker descendants stopped' } });
    if (claim) rmSync(sessionPath(id, 'active-run.json'));
    return binding;
  }));
}
