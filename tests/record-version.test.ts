import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { sessionFixture } from './session-fixtures.ts';
import { readBinding, readRun, readWorkerRequest, readAcknowledgement, readWorkerError, runPath, sessionPath } from '../scripts/lib/sessions.ts';
import { readWorkerClaim } from '../scripts/lib/workerLease.ts';
import { readRecordVersion, recordVersionForWrite } from '../scripts/lib/recordVersion.ts';
import { getItem, getItems, setItem, setItemStage } from '../scripts/lib/items.ts';
import { atomicJson, artifactPath } from '../scripts/lib/artifacts.ts';
import { newFolder, fixtureStage } from './helpers.ts';

for (const schemaVersion of [1, 2]) it(`version ${schemaVersion} historical run/request/claim/error/result stay readable across current lifecycle changes`, () => {
  const f = sessionFixture(), request = { ...f.request, schemaVersion };
  atomicJson(sessionPath(42, 'binding.json'), { ...f.binding, schemaVersion });
  atomicJson(runPath(42, request.runId, 'request.json'), request);
  atomicJson(runPath(42, request.runId, 'run.json'), { schemaVersion, request, state: 'completed', cliMode: 'resume',
    startedAt: '2026-11-07T12:00:00Z', endedAt: '2026-11-07T12:01:00Z', host: hostname(), runnerPid: process.pid,
    childPid: null, termination: 'closed', cliExitCode: 0, finalStage: 'awaiting-answers', error: null, observationError: null });
  atomicJson(sessionPath(42, 'active-run.json'), { schemaVersion, itemId: 42, runId: request.runId, owner: request.owner,
    sessionId: request.sessionId, host: hostname(), runnerPid: process.pid, childPid: null, phase: 'recovery-needed', heartbeatAt: '2026-11-07T12:00:00Z' });
  atomicJson(runPath(42, request.runId, 'worker-result.json'), { schemaVersion, runId: request.runId, owner: request.owner,
    sessionId: request.sessionId, outcome: 'waiting', summary: 'Original result', finalStage: 'awaiting-answers' });
  atomicJson(runPath(42, request.runId, 'worker-error.json'), { code: 'ASDF_OLD_FAILURE', message: 'Historical error' });
  fixtureStage(42, 'awaiting-approval');
  const before = readFileSync(runPath(42, request.runId, 'run.json'), 'utf8'), run = readRun(42, request.runId)!;
  assert.equal(run.schemaVersion, schemaVersion);
  assert.equal(run.request.schemaVersion, schemaVersion);
  assert.equal(readBinding(42)?.schemaVersion, schemaVersion);
  assert.equal(readWorkerRequest(42, request.runId)?.schemaVersion, schemaVersion);
  assert.equal(readWorkerClaim(42)?.schemaVersion, schemaVersion);
  assert.equal(readAcknowledgement(42, run)?.schemaVersion, schemaVersion);
  assert.equal(readAcknowledgement(42, run)?.finalStage, 'awaiting-answers');
  assert.equal(readWorkerError(42, request.runId)?.code, 'ASDF_OLD_FAILURE');
  assert.equal(readFileSync(runPath(42, request.runId, 'run.json'), 'utf8'), before);
});
it('unknown numeric versions remain rejected without overwriting historical bytes', () => {
  const f = sessionFixture();
  for (const schemaVersion of [undefined, '1', '2', 0, 3, 99]) {
    const file = artifactPath(42, 'state.json'), item = getItem(42);
    atomicJson(file, { ...item, schemaVersion });
    const before = readFileSync(file, 'utf8');
    assert.throws(() => getItems(), { code: 'ASDF_ITEM_STATE_INVALID' });
    assert.throws(() => setItem(42, { title: 'Do not overwrite' }), { code: 'ASDF_ITEM_STATE_INVALID' });
    assert.throws(() => setItemStage(42, 'paused'), { code: 'ASDF_ITEM_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
    atomicJson(file, item);
  }
  const file = runPath(42, f.request.runId, 'request.json');
  atomicJson(file, { ...f.request, schemaVersion: 99 });
  assert.throws(() => readWorkerRequest(42, f.request.runId), { code: 'ASDF_SESSION_STATE_INVALID' });
});
it('record codec selects new/existing versions byte-purely and rejects malformed existing files', () => {
  const file = join(newFolder('versions'), 'record.json');
  assert.equal(recordVersionForWrite(file, 'ASDF_TEST_INVALID'), 2);
  for (const version of [1, 2]) {
    const content = `\uFEFF{"schemaVersion":${version},"payload":"unchanged"}\r\n`;
    writeFileSync(file, content);
    assert.equal(recordVersionForWrite(file, 'ASDF_TEST_INVALID'), version);
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  for (const content of ['{broken', 'null', '[]', '{}', '{"schemaVersion":99}']) {
    writeFileSync(file, content);
    assert.throws(() => recordVersionForWrite(file, 'ASDF_TEST_INVALID'), { code: 'ASDF_TEST_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), content);
  }
  const directory = join(newFolder('versions-dir'), 'record.json');
  mkdirSync(directory);
  assert.throws(() => recordVersionForWrite(directory, 'ASDF_TEST_INVALID'), { code: 'ASDF_TEST_INVALID' });
  for (const value of [null, [], 1, '2', {}, { schemaVersion: '1' }, { schemaVersion: '2' }, { schemaVersion: 3 }]) {
    assert.throws(() => readRecordVersion(value, 'ASDF_TEST_INVALID', 'test record'), { code: 'ASDF_TEST_INVALID' });
  }
});
