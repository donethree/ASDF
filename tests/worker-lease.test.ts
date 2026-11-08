import assert from 'node:assert/strict';
import { it } from 'node:test';
import { sessionFixture, fixtureClaim } from './session-fixtures.ts';
import { readWorkerClaim } from '../scripts/lib/workerLease.ts';
import { withItemGuard } from '../scripts/lib/itemGuard.ts';
import { atomicJson } from '../scripts/lib/artifacts.ts';
import { sessionPath } from '../scripts/lib/sessions.ts';

it('short item guard is reentrant while historical claims remain read-only', () => {
  const { request } = sessionFixture();
  fixtureClaim(42, { schemaVersion: 1, itemId: 42, runId: request.runId, owner: request.owner, sessionId: request.sessionId,
    host: 'historical', runnerPid: 12345, childPid: null, phase: 'recovery-needed', heartbeatAt: '2026-11-07T12:00:00Z' });
  assert.equal(withItemGuard(42, () => withItemGuard(42, () => readWorkerClaim(42)?.schemaVersion)), 2);
  atomicJson(sessionPath(42, 'active-run.json'), { schemaVersion: 99 });
  assert.throws(() => readWorkerClaim(42), { code: 'ASDF_SESSION_STATE_INVALID' });
});
