import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { artifactPath, atomicJson } from '../scripts/lib/artifacts.ts';
import { getItem, getItems, setItem, setItemStage } from '../scripts/lib/items.ts';
import { fixtureStage } from './helpers.ts';
import { completeWorker, readAcknowledgement, readBinding, readRun, recoverSession, runPath, sessionPath,
  validateRequest, writeRun, type WorkerRun } from '../scripts/lib/sessions.ts';
import { readWorkerClaim, writeWorkerClaim, type WorkerClaim } from '../scripts/lib/workerLease.ts';
import { readRecordVersion, recordVersionForWrite } from '../scripts/lib/recordVersion.ts';
import { newFolder } from './helpers.ts';
import { sessionFixture } from './session-fixtures.ts';

describe('mixed-version context records', () => {
  let fixture: ReturnType<typeof sessionFixture>;
  beforeEach(() => { fixture = sessionFixture(); });

  const stored = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  const runFixture = (): WorkerRun => ({
    schemaVersion: 1, request: fixture.request, state: 'running', cliMode: 'create',
    startedAt: '2026-10-22T06:00:00Z', endedAt: null, host: hostname(), runnerPid: process.pid,
    childPid: null, termination: 'unknown', cliExitCode: null, finalStage: null, error: null, observationError: null,
  });
  const claimFixture = (): WorkerClaim => ({
    schemaVersion: 1, itemId: 42, runId: fixture.request.runId, owner: fixture.request.owner,
    sessionId: fixture.request.sessionId, host: hostname(), runnerPid: process.pid, childPid: null,
    phase: 'running', heartbeatAt: '2026-10-22T06:00:00Z',
  });

  it('creates version 2 context records without changing personal settings or ADO config', () => {
    assert.equal(getItem(42).schemaVersion, 2);
    assert.equal(readBinding(42)?.schemaVersion, 2);
    assert.equal(stored(fixture.ctx.settings).schemaVersion, 1);
    assert.equal(stored(join(fixture.ctx.context, 'asdf.config.json')).schemaVersion, 2);
    writeRun(42, runFixture());
    writeWorkerClaim(42, claimFixture());
    assert.equal(stored(runPath(42, fixture.request.runId, 'run.json')).schemaVersion, 2);
    assert.equal(stored(artifactPath(42, 'session', 'active-run.json')).schemaVersion, 2);
    fixtureStage(42, 'awaiting-answers');
    const result = completeWorker(42, fixture.request.runId, fixture.request.owner,
      { sessionId: fixture.request.sessionId, outcome: 'waiting', summary: 'Answers needed' });
    assert.equal(result.schemaVersion, 2);
    assert.equal(stored(runPath(42, fixture.request.runId, 'worker-result.json')).schemaVersion, 2);
  });

  for (const version of [1, 2] as const) {
    it(`retains version ${version} run, request, claim and acknowledgement on normal updates`, () => {
      const run = { ...runFixture(), schemaVersion: version, request: { ...fixture.request, schemaVersion: version } };
      atomicJson(runPath(42, fixture.request.runId, 'run.json'), run);
      atomicJson(runPath(42, fixture.request.runId, 'request.json'), run.request);
      atomicJson(artifactPath(42, 'session', 'active-run.json'), { ...claimFixture(), schemaVersion: version });
      const read = readRun(42, fixture.request.runId)!;
      assert.equal(read.schemaVersion, version);
      assert.equal(read.request.schemaVersion, version);
      assert.equal(validateRequest(42, run.request).schemaVersion, version);
      writeRun(42, { ...read, schemaVersion: version === 1 ? 2 : 1,
        request: { ...read.request, schemaVersion: version === 1 ? 2 : 1 }, finalStage: 'new' });
      const updated = stored(runPath(42, fixture.request.runId, 'run.json'));
      assert.equal(updated.schemaVersion, version);
      assert.equal(updated.request.schemaVersion, version);
      assert.equal(updated.finalStage, 'new');
      writeWorkerClaim(42, { ...claimFixture(), schemaVersion: version === 1 ? 2 : 1, phase: 'stopping' });
      assert.equal(readWorkerClaim(42)?.schemaVersion, version);
      writeWorkerClaim(42, { ...claimFixture(), phase: 'running' });
      fixtureStage(42, 'awaiting-answers');
      const ack = { schemaVersion: version, runId: run.request.runId, owner: run.request.owner,
        sessionId: run.request.sessionId, outcome: 'waiting', summary: 'Legacy answers needed', finalStage: 'awaiting-answers' };
      atomicJson(runPath(42, run.request.runId, 'worker-result.json'), ack);
      assert.equal(readAcknowledgement(42, read)?.schemaVersion, version);
      completeWorker(42, run.request.runId, run.request.owner,
        { sessionId: run.request.sessionId, outcome: 'waiting', summary: 'Updated answers needed' });
      assert.equal(stored(runPath(42, run.request.runId, 'worker-result.json')).schemaVersion, version);
    });

    it(`preserves version ${version} binding and nested history during session replacement`, () => {
      const binding = { ...fixture.binding, schemaVersion: version };
      const run = { ...runFixture(), schemaVersion: version, request: { ...fixture.request, schemaVersion: 1 as const },
        state: 'failed' as const, endedAt: '2026-10-22T06:01:00Z', termination: 'closed' as const };
      atomicJson(sessionPath(42, 'binding.json'), binding);
      atomicJson(runPath(42, run.request.runId, 'run.json'), run);
      const replaced = recoverSession(42, run.request.runId, 'replace', 'Conversation retired');
      assert.equal(replaced.schemaVersion, version);
      assert.equal(replaced.previous[0].sessionId, binding.sessionId);
      assert.equal(stored(sessionPath(42, 'binding.json')).schemaVersion, version);
      assert.equal(readRun(42, run.request.runId)?.request.schemaVersion, 1);
    });

    it(`does not weaken numeric identity or request containment for version ${version}`, () => {
      atomicJson(sessionPath(42, 'binding.json'), { ...fixture.binding, schemaVersion: version,
        item: { ...fixture.binding.item, id: '42' } });
      assert.throws(() => readBinding(42), { code: 'ASDF_SESSION_STATE_INVALID' });
      const request = { ...fixture.request, schemaVersion: version };
      assert.throws(() => validateRequest(42, { ...request, artifactRoot: fixture.ctx.context }), { code: 'ASDF_SESSION_STATE_INVALID' });
      assert.throws(() => validateRequest(42, { ...request, item: { ...request.item, id: '42' } }), { code: 'ASDF_SESSION_STATE_INVALID' });
    });
  }

  it('leaves unknown-version item and run files byte-identical after attempted writes', () => {
    const file = artifactPath(42, 'state.json');
    atomicJson(file, { ...getItem(42), schemaVersion: 99 });
    const before = readFileSync(file, 'utf8');
    assert.throws(() => setItem(42, { title: 'Do not overwrite' }), { code: 'ASDF_ITEM_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
    const runFile = runPath(42, fixture.request.runId, 'run.json');
    atomicJson(runFile, { ...runFixture(), schemaVersion: 99 });
    const runBefore = readFileSync(runFile, 'utf8');
    // Restore only the fixture's item so the failure names the run, not its parent.
    atomicJson(file, { ...JSON.parse(before), schemaVersion: 1 });
    assert.throws(() => writeRun(42, runFixture()), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(runFile, 'utf8'), runBefore);
  });

  it('rejects unknown nested request versions without overwriting the run', () => {
    const file = runPath(42, fixture.request.runId, 'run.json');
    atomicJson(file, { ...runFixture(), request: { ...fixture.request, schemaVersion: 99 } });
    const before = readFileSync(file, 'utf8');
    assert.throws(() => writeRun(42, runFixture()), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  });

  it('rejects malformed existing identities rather than using their version to overwrite history', () => {
    const file = runPath(42, fixture.request.runId, 'run.json');
    atomicJson(file, { ...runFixture(), request: { ...fixture.request, item: { ...fixture.request.item, org: 'other' } } });
    const before = readFileSync(file, 'utf8');
    assert.throws(() => writeRun(42, runFixture()), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  });

  it('repeats legacy completion after stage progress without converting the acknowledgement', () => {
    const run = runFixture();
    writeRun(42, run);
    writeWorkerClaim(42, claimFixture());
    fixtureStage(42, 'awaiting-answers');
    const result = { sessionId: run.request.sessionId, outcome: 'waiting', summary: 'Answers needed' };
    const file = runPath(42, run.request.runId, 'worker-result.json');
    atomicJson(file, { schemaVersion: 1, runId: run.request.runId, owner: run.request.owner,
      ...result, finalStage: 'awaiting-answers' });
    assert.equal(completeWorker(42, run.request.runId, run.request.owner, result).schemaVersion, 1);
    fixtureStage(42, 'awaiting-approval');
    assert.throws(() => readAcknowledgement(42, run), { code: 'ASDF_SESSION_STATE_INVALID' });
    const repeated = completeWorker(42, run.request.runId, run.request.owner,
      { ...result, summary: 'Approval needed' });
    assert.equal(repeated.schemaVersion, 1);
    assert.equal(repeated.finalStage, 'awaiting-approval');
    assert.equal(stored(file).schemaVersion, 1);
    assert.equal(stored(file).summary, 'Approval needed');
    assert.equal(readAcknowledgement(42, run)?.finalStage, 'awaiting-approval');
    assert.equal(getItem(42).stage, 'awaiting-approval');
  });

  it('does not overwrite malformed acknowledgement JSON during repeated completion', () => {
    const run = runFixture();
    writeRun(42, run);
    writeWorkerClaim(42, claimFixture());
    fixtureStage(42, 'awaiting-answers');
    const file = runPath(42, run.request.runId, 'worker-result.json');
    for (const content of ['{broken', 'null', '[]', '{}']) {
      writeFileSync(file, content);
      assert.throws(() => completeWorker(42, run.request.runId, run.request.owner,
        { sessionId: run.request.sessionId, outcome: 'waiting', summary: 'Do not overwrite' }), { code: 'ASDF_SESSION_STATE_INVALID' });
      assert.equal(readFileSync(file, 'utf8'), content);
    }
  });

  it('rejects unknown acknowledgement versions without replacing the file', () => {
    const run = runFixture();
    writeRun(42, run);
    writeWorkerClaim(42, claimFixture());
    fixtureStage(42, 'awaiting-answers');
    const file = runPath(42, run.request.runId, 'worker-result.json');
    atomicJson(file, { schemaVersion: 99, runId: run.request.runId, owner: run.request.owner,
      sessionId: run.request.sessionId, outcome: 'waiting', summary: 'Old result', finalStage: 'awaiting-answers' });
    const before = readFileSync(file, 'utf8');
    assert.throws(() => completeWorker(42, run.request.runId, run.request.owner,
      { sessionId: run.request.sessionId, outcome: 'waiting', summary: 'Do not overwrite' }), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  });

  it('rejects unknown claim versions without replacing the file', () => {
    const file = artifactPath(42, 'session', 'active-run.json');
    atomicJson(file, { ...claimFixture(), schemaVersion: 99 });
    const before = readFileSync(file, 'utf8');
    assert.throws(() => writeWorkerClaim(42, claimFixture()), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  });

  for (const schemaVersion of [undefined, '1', '2', 0, 3]) {
    it(`rejects item version ${String(schemaVersion)} on reads and updates`, () => {
      const file = artifactPath(42, 'state.json');
      atomicJson(file, { ...getItem(42), schemaVersion });
      const before = readFileSync(file, 'utf8');
      assert.throws(() => getItems(), { code: 'ASDF_ITEM_STATE_INVALID' });
      assert.throws(() => setItemStage(42, 'paused'), { code: 'ASDF_ITEM_STATE_INVALID' });
      assert.equal(readFileSync(file, 'utf8'), before);
    });

  }
});

describe('record version codec', () => {
  it('selects new or existing versions without changing the file', () => {
    const file = join(newFolder('versions'), 'record.json');
    assert.equal(recordVersionForWrite(file, 'ASDF_TEST_INVALID'), 2);
    for (const version of [1, 2]) {
      const content = `\uFEFF{"schemaVersion":${version},"payload":"unchanged"}\r\n`;
      writeFileSync(file, content);
      assert.equal(recordVersionForWrite(file, 'ASDF_TEST_INVALID'), version);
      assert.equal(readFileSync(file, 'utf8'), content);
    }
  });

  it('rejects non-records and unsupported versions using the caller error code', () => {
    for (const value of [null, [], 1, '2', {}, { schemaVersion: '1' }, { schemaVersion: '2' }, { schemaVersion: 3 }]) {
      assert.throws(() => readRecordVersion(value, 'ASDF_TEST_INVALID', 'test record'), { code: 'ASDF_TEST_INVALID' });
    }
  });

  it('does not treat unreadable or malformed existing files as new records', () => {
    const root = newFolder('invalid-versions');
    const file = join(root, 'record.json');
    for (const content of ['{broken', 'null', '[]', '{}', '{"schemaVersion":99}']) {
      writeFileSync(file, content);
      assert.throws(() => recordVersionForWrite(file, 'ASDF_TEST_INVALID'), { code: 'ASDF_TEST_INVALID' });
      assert.equal(readFileSync(file, 'utf8'), content);
    }
    const directory = join(root, 'directory.json');
    mkdirSync(directory);
    assert.throws(() => recordVersionForWrite(directory, 'ASDF_TEST_INVALID'), { code: 'ASDF_TEST_INVALID' });
  });
});
