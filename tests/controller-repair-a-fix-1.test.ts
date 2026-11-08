// Actual controller/engine/hook boundaries for native retry and malformed-final recovery.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import * as controller from '../scripts/lib/controller.ts';
import { runEngine, loadWorkflow } from '../scripts/lib/engine.ts';
import { graphHash } from '../scripts/lib/engineTransitions.ts';
import { requestLocation, readSnapshot } from '../scripts/lib/engineStore.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { independentNodeTests, newFolder, proofFixture, REPO } from './helpers.ts';

let sequence = 0;
const native = { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose', terminal: 'synchronous' as const };
function cli(root: string, group: string, operation: string, input: unknown) {
  const file = proofFixture(root, `command-${++sequence}.json`, input);
  const result = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), group, operation, '-File', file.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  return { code: result.status, value: JSON.parse(result.stdout || '{}'), stderr: result.stderr };
}
function ok(result: ReturnType<typeof cli>) {
  assert.equal(result.code, 0, JSON.stringify(result));
  return result.value;
}
function fixture(request = false, select = true) {
  const root = newFolder('repair-a-fix-1');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  process.env.COPILOT_HOME = join(root, 'copilot-home');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const work = request ? null : createLocalWork({ title: 'Exact bounded failure', profile: 'feature' });
  const opened = ok(cli(root, 'engine', 'open', request
    ? { eventId: `open-${++sequence}`, request: { title: 'Retry the exact local creation', tracking: 'local',
      selection: { profile: 'feature', options: { delivery: 'local' } } } }
    : { eventId: `open-${++sequence}`, work: work!.key, selection: { profile: 'feature', options: { delivery: 'local' } } }));
  const subject = request ? opened.directive.subject : { kind: 'work', key: work!.key };
  if (select) ok(cli(root, 'controller', 'select-session', { subject, observation: {
    sessionId: 'fix-1-session', timestamp: 1, cwd: root, prompt: 'Continue this exact selected ASDF work.',
  } }));
  return { root, work, subject };
}
function observed(root: string, text: string, sessionId = 'fix-1-session', timestamp = Date.now()) {
  const result = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'user-prompt.ts')],
    { cwd: REPO, env: process.env, encoding: 'utf8',
      input: JSON.stringify({ sessionId, timestamp, cwd: root, prompt: text }) }));
  assert.equal(result.status, 0, result.stderr);
  const capture = controller.userCaptures(sessionId).find(c => c.text === text);
  assert.ok(capture, 'the real scoped hook must retain this observation');
  return capture.proof;
}
async function failedWorker(f: ReturnType<typeof fixture>) {
  const partial = proofFixture(f.work!.artifactRoot, 'request.json', { scope: 'Actual partial output remains.' });
  const failure = proofFixture(f.work!.artifactRoot, 'failure.log', 'The selected worker reported an infrastructure failure.\n');
  const result = await controller.runController(f.subject, { executeInstructions: async () => ({
    text: JSON.stringify({ outcome: 'failed', outputs: [partial], evidence: [], indexes: [],
      failure: { kind: 'infrastructure', reason: 'Actual bounded worker failure', source: failure } }),
  }) });
  const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(state.stages.intake.state, 'failed');
  return { result, state, failure, partial, stageId: 'intake' };
}
function responseInput(f: ReturnType<typeof fixture>, state: any, stageId: string, source: any, capture: any) {
  const attempt = state.stages[stageId];
  // Pre-fix legacy retry has no question target; the repaired public route supplies one.
  const retry = attempt.retryQuestion ?? { id: attempt.actionId, target: { hash: source.sha256 } };
  return { subject: f.subject, questionId: retry.id, targetHash: retry.target.hash, decision: 'retry', answer: 'Retry this exact failed attempt.',
    capture };
}

it('repair A fix 1 worker failure accepts a genuine native retry and preserves partial output and replay', async () => {
  const f = fixture(), failed = await failedWorker(f);
  const capture = observed(f.root, 'Retry this exact worker failure.', 'fix-1-session', 0);
  const input = responseInput(f, failed.state, failed.stageId, failed.failure, capture);
  const resumed = ok(cli(f.root, 'controller', 'respond', input));
  assert.equal(resumed.directive.kind, 'run-stage');
  assert.equal(resumed.directive.stageId, 'intake');
  assert.equal(failed.result.directive.retry.questionId, input.questionId);
  assert.equal(readFileSync(failed.partial.path, 'utf8').includes('Actual partial output remains.'), true);
  const replay = ok(cli(f.root, 'controller', 'respond', input));
  assert.equal(replay.mutation.transitionId, resumed.mutation.transitionId);
  const run = await controller.runController(f.subject, { executeInstructions: async () => ({
    text: JSON.stringify({ outcome: 'complete', outputs: [failed.partial], evidence: [], indexes: [] }),
  }) });
  assert.equal(run.status, 'reported');
  const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(state.stages.intake.number, 2);
  assert.equal(state.stages.intake.history[0].state, 'revising');
});

it('repair A fix 1 confirmed effect-not-applied accepts native engine retry without repeating an uncertain effect', async () => {
  const f = fixture(true);
  const prepared = controller.prepareController(f.subject), t = prepared.invocation.ticket;
  const owner = requestLocation(f.subject.id);
  const actual = proofFixture(owner.root, 'effect-not-applied.json', {
    schemaVersion: 2, kind: 'effect-observation', subject: f.subject, effectId: t.effect.effectId,
    operation: t.effect.operation, outcome: 'not-applied', returnedId: null, result: null,
    source: { kind: 'local-result', id: 'controlled-creation-not-applied', observedAt: new Date().toISOString(), complete: true },
  });
  const reported = ok(cli(f.root, 'engine', 'report', { schemaVersion: 2, eventId: `not-applied-${++sequence}`, subject: f.subject,
    expectedRevision: t.expectedRevision, graphHash: t.graphHash, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, kind: 'effect-result', effectId: t.effect.effectId, outcome: 'not-applied', returnedId: null, source: actual }));
  assert.equal(reported.operationApplied, true);
  const state = readSnapshot(owner)!;
  const capture = observed(f.root, 'Retry the confirmed not-applied creation.');
  const input = responseInput(f, state, t.stageId, actual, capture);
  const receipt = proofFixture(owner.root, 'retry-receipt.json', {
    schemaVersion: 2, kind: 'human-decision', subject: f.subject, questionId: input.questionId,
    targetHash: input.targetHash, decision: 'retry', answer: input.answer,
    source: { kind: 'host-message', role: 'user', sessionId: 'fix-1-session',
      messageId: JSON.parse(readFileSync(capture.path, 'utf8')).observerId, messageIdSource: 'observer',
      text: 'Retry the confirmed not-applied creation.', observedAt: JSON.parse(readFileSync(capture.path, 'utf8')).observedAt, capture },
  });
  const resumed = ok(cli(f.root, 'engine', 'decide', { schemaVersion: 2, eventId: `retry-${++sequence}`, subject: f.subject,
    expectedRevision: state.revision, graphHash: graphHash(state.plan), stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, kind: 'decision', decision: 'retry', source: receipt }));
  assert.equal(resumed.operationApplied, true);
  const next = JSON.parse(runEngine(['next', '-Request', f.subject.id]).output);
  assert.equal(next.kind, 'run-stage');
  assert.equal(next.operation, 'create-local-work');
  const created = await controller.runController(f.subject);
  assert.ok(created.workKey.startsWith('local:'));
});

it('repair A fix 1 native retry rejects pre-failure and foreign observations and supports explicit handoff', async () => {
  const f = fixture();
  const early = observed(f.root, 'An earlier message is not retry authority.', 'fix-1-session', Date.now() + 86400000);
  const failed = await failedWorker(f);
  assert.equal(cli(f.root, 'controller', 'respond', responseInput(f, failed.state, 'intake', failed.failure, early)).value.error,
    'ASDF_ENGINE_HUMAN_SOURCE');
  const other = createLocalWork({ title: 'Other selected work', profile: 'feature' });
  ok(cli(f.root, 'engine', 'open', { eventId: `other-${++sequence}`, work: other.key,
    selection: { profile: 'feature', options: { delivery: 'local' } } }));
  ok(cli(f.root, 'controller', 'select-session', { subject: { kind: 'work', key: other.key }, observation: {
    sessionId: 'foreign-session', timestamp: 2, cwd: f.root, prompt: 'Work on the other subject.',
  } }));
  const foreign = observed(f.root, 'Retry another conversation.', 'foreign-session');
  assert.equal(cli(f.root, 'controller', 'respond', responseInput(f, failed.state, 'intake', failed.failure, foreign)).value.error,
    'ASDF_ENGINE_HUMAN_SOURCE');
  const old = observed(f.root, 'A real response in the previous conversation.');
  ok(cli(f.root, 'controller', 'select-session', { subject: f.subject, observation: {
    sessionId: 'handoff-session', timestamp: 3, cwd: f.root, prompt: 'Continue the same failed work here.',
  } }));
  const current = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(cli(f.root, 'controller', 'respond', responseInput(f, current, 'intake', failed.failure, old)).value.error,
    'ASDF_ENGINE_HUMAN_SOURCE');
  const fresh = observed(f.root, 'Retry the same failed attempt here.', 'handoff-session');
  assert.equal(ok(cli(f.root, 'controller', 'respond', responseInput(f, current, 'intake', failed.failure, fresh))).directive.kind, 'run-stage');
});

it('repair A fix 1 a response to an earlier failed attempt cannot authorize a later retry', async () => {
  const f = fixture(), first = await failedWorker(f);
  const old = observed(f.root, 'An unused response to the first failure.');
  const firstReply = observed(f.root, 'Retry the first failed attempt.');
  ok(cli(f.root, 'controller', 'respond', responseInput(f, first.state, 'intake', first.failure, firstReply)));
  const second = await failedWorker(f);
  assert.notEqual(second.state.stages.intake.attemptId, first.state.stages.intake.attemptId);
  const refused = cli(f.root, 'controller', 'respond', responseInput(f, second.state, 'intake', second.failure, old));
  assert.equal(refused.value.error, 'ASDF_ENGINE_HUMAN_SOURCE');
  assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.stages.intake.state, 'failed');
});

it('repair A fix 1 retained legacy retry source remains admissible without a native selection', async () => {
  const f = fixture(false, false), failed = await failedWorker(f), a = failed.state.stages.intake;
  const receipt = proofFixture(f.work!.artifactRoot, 'legacy-retry.json', { schemaVersion: 2, kind: 'human-decision',
    subject: f.subject, questionId: 'retained-legacy-retry', targetHash: failed.failure.sha256, decision: 'retry', answer: 'Retry the failure.',
    source: { kind: 'host-message', role: 'user', sessionId: 'legacy-fixture', messageId: 'retained-legacy-message',
      text: 'Retry the failure.', observedAt: new Date().toISOString() } });
  const resumed = ok(cli(f.root, 'engine', 'decide', { schemaVersion: 2, eventId: `legacy-retry-${++sequence}`, subject: f.subject,
    expectedRevision: failed.state.revision, graphHash: graphHash(failed.state.plan), stageId: 'intake', attemptId: a.attemptId!,
    actionId: a.actionId!, kind: 'decision', decision: 'retry', source: receipt }));
  assert.equal(resumed.operationApplied, true);
  assert.equal(JSON.parse(runEngine(['next', '-Work', f.work!.key]).output).kind, 'run-stage');
});
