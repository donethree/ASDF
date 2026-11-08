import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { it } from 'node:test';
import { sessionFixture, fixtureRun, fixtureClaim } from './session-fixtures.ts';
import { listRuns, readAcknowledgement, recoverSession, runPath, sessionPath } from '../scripts/lib/sessions.ts';
import { atomicJson } from '../scripts/lib/artifacts.ts';
import { readWorkerClaim } from '../scripts/lib/workerLease.ts';
import { fixtureStage } from './helpers.ts';

it('terminal-only recovery preserves historical binding/results and never allocates a replacement', () => {
  const f = sessionFixture(), { request } = f;
  fixtureRun(42, { schemaVersion: 1, request, state: 'failed', cliMode: 'resume',
    startedAt: '2026-11-07T12:00:00Z', endedAt: '2026-11-07T12:01:00Z', host: hostname(), runnerPid: process.pid,
    childPid: null, termination: 'closed', cliExitCode: 1, finalStage: 'new', error: null, observationError: null });
  atomicJson(runPath(42, request.runId, 'worker-result.json'), { schemaVersion: 1, runId: request.runId,
    owner: request.owner, sessionId: request.sessionId, outcome: 'waiting', summary: 'Old answers', finalStage: 'awaiting-answers' });
  fixtureStage(42, 'awaiting-approval');
  const before = readFileSync(sessionPath(42, 'binding.json'), 'utf8'), runs = listRuns(42);
  assert.equal(readAcknowledgement(42, runs[0])?.finalStage, 'awaiting-answers');
  assert.throws(() => recoverSession(42, request.runId, 'replace', 'new client'), { code: 'ASDF_SESSION_ALLOCATION_RETIRED' });
  assert.equal(recoverSession(42, request.runId, 'retry', 'Read historical result').sessionId, request.sessionId);
  assert.equal(readFileSync(sessionPath(42, 'binding.json'), 'utf8'), before);
  assert.equal(listRuns(42).length, 1);
});
it('historical uncertain/active descendants cannot be reconciled from elapsed heartbeat alone', () => {
  const f = sessionFixture(), { request } = f;
  fixtureRun(42, { schemaVersion: 1, request, state: 'running', cliMode: 'resume',
    startedAt: '2020-01-01T12:00:00Z', endedAt: null, host: hostname(), runnerPid: process.pid,
    childPid: null, termination: 'unknown', cliExitCode: null, finalStage: null, error: null, observationError: null });
  fixtureClaim(42, { schemaVersion: 1, itemId: 42, runId: request.runId, owner: request.owner, sessionId: request.sessionId,
    host: hostname(), runnerPid: process.pid, childPid: null, phase: 'running', heartbeatAt: '2020-01-01T12:00:00Z' });
  assert.throws(() => recoverSession(42, request.runId, 'retry', 'old heartbeat'), { code: 'ASDF_SESSION_RECOVERY_REQUIRED' });
  assert.throws(() => recoverSession(42, request.runId, 'retry', 'still alive', true), { code: 'ASDF_SESSION_RECOVERY_REQUIRED' });
  assert.equal(readWorkerClaim(42)?.runId, request.runId);
});
for (const schemaVersion of [1, 2]) it(`terminal reconciliation preserves version ${schemaVersion} and extensions after an owned child actually exits`, () => {
  const f = sessionFixture(), request = { ...f.request, schemaVersion };
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  atomicJson(runPath(42, request.runId, 'run.json'), { schemaVersion, request: { ...request, retainedRequest: 'keep' },
    retainedRun: 'keep', state: 'running', cliMode: 'resume', startedAt: '2026-11-07T12:00:00Z', endedAt: null,
    host: hostname(), runnerPid: child.pid, childPid: null, termination: 'unknown', cliExitCode: null,
    finalStage: null, error: null, observationError: null });
  atomicJson(sessionPath(42, 'active-run.json'), { schemaVersion, itemId: 42, runId: request.runId, owner: request.owner,
    sessionId: request.sessionId, host: hostname(), runnerPid: child.pid, childPid: null, phase: 'recovery-needed',
    heartbeatAt: '2026-11-07T12:00:00Z' });
  const binding = readFileSync(sessionPath(42, 'binding.json'), 'utf8');
  recoverSession(42, request.runId, 'retry', 'Owned fixture child exited with observed status zero', true);
  const retained = JSON.parse(readFileSync(runPath(42, request.runId, 'run.json'), 'utf8'));
  assert.equal(retained.schemaVersion, schemaVersion);
  assert.equal(retained.request.schemaVersion, schemaVersion);
  assert.equal(retained.retainedRun, 'keep');
  assert.equal(retained.request.retainedRequest, 'keep');
  assert.equal(retained.termination, 'closed');
  assert.ok(retained.endedAt);
  assert.equal(readWorkerClaim(42), null);
  assert.equal(readFileSync(sessionPath(42, 'binding.json'), 'utf8'), binding);
});
