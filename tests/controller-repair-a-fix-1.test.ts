// Actual controller/engine/hook boundaries for native retry and malformed-final recovery.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { it } from 'node:test';
import * as controller from '../scripts/lib/controller.ts';
import { runEngine, loadWorkflow, applyEngineEvent } from '../scripts/lib/engine.ts';
import { graphHash } from '../scripts/lib/engineTransitions.ts';
import { hashContent } from '../scripts/lib/harness.ts';
import { requestLocation, readSnapshot, readTransition, workLocation } from '../scripts/lib/engineStore.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';
import { fingerprint } from '../scripts/lib/engineEvidence.ts';
import { independentNodeTests, newFolder, proofFixture, newRepoWithTwoCommits, git, REPO } from './helpers.ts';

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
function fixture(request = false, select = true, repository = false) {
  const root = newFolder('repair-a-fix-1');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  process.env.COPILOT_HOME = join(root, 'copilot-home');
  setSettings(join(root, 'context'));
  const code = repository ? newRepoWithTwoCommits() : null;
  if (code) {
    git('-C', code.repo, 'switch', '-qc', 'user/jdoe/fix-1');
    proofFixture(code.repo, 'app.js', 'export const answer = 42;\n');
    proofFixture(code.repo, 'acceptance.test.js', "import {test} from 'node:test'; import assert from 'node:assert/strict'; import {answer} from './app.js'; test('bounded answer',()=>assert.equal(answer,42));\n");
    proofFixture(code.repo, 'package.json', { type: 'module', scripts: { test: 'node --test acceptance.test.js' } });
    proofFixture(code.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
      { id: 'test', command: { executable: process.execPath, args: ['--test', 'acceptance.test.js'] }, timeoutMs: 30000, result: 'exit-code' },
    ] });
    git('-C', code.repo, 'add', '.'); git('-C', code.repo, 'commit', '-qm', 'Actual bounded acceptance fixture');
  }
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: code ? [code.repo] : [] });
  let work = request ? null : createLocalWork({ title: 'Exact bounded failure', profile: code ? 'express' : 'feature',
    ...(code ? { workspacePath: code.repo } : {}) });
  if (code) {
    recordWorkCheckout(work!, code.repo, 'Existing controlled fixture checkout');
    work = resolveWork(work!.key);
    independentNodeTests(() => runBaseline(work!, '', `"${process.execPath}" --check app.js`));
  }
  const facts = work ? Object.fromEntries(Object.entries({
    breakdownRequired: false, contractAffected: false, nfrAffected: false, outcomeClear: true, acceptanceClear: true,
    smallIndependent: true, crossRepository: false, contractDesignRequired: false, migrationRequired: false, newDependency: false,
    nfrDecisionRequired: false, securityDesignRequired: false, repositoryUnderstood: true, verificationUnderstood: true,
    sourceOfTruthUnderstood: true, governingDesignRequired: false, implementationRequested: true,
  }).map(([fact, value]) => [fact, { value, evidence: [proofFixture(work!.artifactRoot, `fact-${fact}.json`, {
    schemaVersion: 2, kind: 'fact', workKey: work!.key, fact, value,
    source: { kind: 'host-message', role: 'user', sessionId: 'legacy-fixture', messageId: fact,
      text: 'Implement only the bounded answer.', observedAt: new Date().toISOString() },
  }).path] }])) : undefined;
  const opened = ok(cli(root, 'engine', 'open', request
    ? { eventId: `open-${++sequence}`, request: { title: 'Retry the exact local creation', tracking: 'local',
      selection: { profile: 'feature', options: { delivery: 'local' } } } }
    : { eventId: `open-${++sequence}`, work: work!.key, selection: { profile: code ? 'express' : 'feature',
      options: { delivery: 'local', ...(facts ? { facts } : {}) } } }));
  const subject = request ? opened.directive.subject : { kind: 'work', key: work!.key };
  if (select) ok(cli(root, 'controller', 'select-session', { subject, observation: {
    sessionId: 'fix-1-session', timestamp: 1, cwd: root, prompt: 'Continue this exact selected ASDF work.',
  } }));
  return { root, work, subject, code };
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

function stageReturn(f: ReturnType<typeof fixture>, i: controller.Invocation) {
  return { outcome: 'complete', evidence: [], indexes: [],
    outputs: i.directive.outputs.map(o => proofFixture(f.work!.artifactRoot, o.relativePath,
      o.id === 'request' ? { scope: 'Return the bounded answer.', acceptance: ['R-answer'] }
        : o.id === 'implementation' ? { schemaVersion: 2, tasks: [1] }
        : `# ${o.id}\n## Scope\nReturn the bounded answer.\n## Acceptance criteria\nR-answer: Answer remains 42.\n## Requirements\nR-answer.\n## Design\nKeep the existing answer.\n## Verification\nRun the actual acceptance test.\n`)),
    ...(i.ticket.stageId === 'implementation' ? { tasks: [1] } : {}) };
}
async function advance(f: ReturnType<typeof fixture>, target: string) {
  for (let n = 0; n < 8; n++) {
    const d = JSON.parse(runEngine(['next', '-Work', f.work!.key]).output);
    if (d.stageId === target) return;
    const r = await controller.runController(f.subject, { executeInstructions: async i => ({ text: JSON.stringify(stageReturn(f, i)) }) },
      f.code?.base);
    assert.equal(r.status, 'reported');
  }
  assert.fail(`Did not reach ${target}`);
}
function assertMalformed(f: ReturnType<typeof fixture>, result: any, text: string, stageId: string) {
  assert.equal(result.status, 'reported');
  assert.equal(result.failure.kind, 'malformed-terminal-return');
  const raw = JSON.parse(readFileSync(result.capture.path, 'utf8'));
  assert.equal(raw.result.text, text, 'the original final text must remain byte-for-byte unchanged');
  const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(state.stages[stageId].state, 'failed');
  assert.ok(state.stages[stageId].evidence.some(p => p.sha256 === result.capture.sha256));
  assert.ok(result.directive.retry);
  assert.equal(Object.keys(state.approvals).length, 0);
  return state;
}

for (const [name, text] of [
  ['prose', 'The task finished; here is a prose reply instead of the declared JSON.'],
  ['fenced JSON', '```json\n{"outcome":"complete","outputs":[],"evidence":[],"indexes":[]}\n```'],
  ['missing fields', '{"outcome":"complete"}'],
] as const) {
  it(`repair A fix 1 malformed final worker ${name} is retained and admits failure/retry without redispatch`, async () => {
    const f = fixture();
    const partial = proofFixture(f.work!.artifactRoot, 'request.json', 'Actual partial output survives malformed final text.\n');
    let calls = 0;
    const result = await controller.runController(f.subject, { executeInstructions: async () => { calls++; return { text }; } });
    const state = assertMalformed(f, result, text, 'intake');
    assert.equal(readFileSync(partial.path, 'utf8'), 'Actual partial output survives malformed final text.\n');
    assert.equal(state.artifacts.request, undefined, 'malformed text cannot publish an invented output proof');
    const reconciled = await controller.reconcileController(f.subject);
    assert.notEqual(reconciled.status, 'wait');
    assert.equal(calls, 1);
    const capture = observed(f.root, `Retry the captured ${name} failure.`);
    assert.equal(ok(cli(f.root, 'controller', 'respond', responseInput(f, state, 'intake', result.capture, capture))).directive.kind, 'run-stage');
  });
}

it('repair A fix 1 malformed final review-only worker does not create passing reviewer authority', async () => {
  const f = fixture();
  await advance(f, 'design-review');
  const text = '{"verdict":"pass","findings":[]}';
  const result = await controller.runController(f.subject, { executeInstructions: async () => ({ text }) });
  const state = assertMalformed(f, result, text, 'design-review');
  assert.equal(state.artifacts['design-review'], undefined);
  assert.equal(state.stages['design-review'].evidence.some(p => JSON.parse(readFileSync(p.path, 'utf8')).kind === 'review'), false);
  const capture = observed(f.root, 'Retry the exact malformed review-only reply.');
  assert.equal(ok(cli(f.root, 'controller', 'respond', responseInput(f, state, 'design-review', result.capture, capture))).directive.kind, 'run-stage');
});

it('repair A fix 1 malformed final separate task-review callback is captured after real tests and never redispatched', async () => {
  const f = fixture(false, true, true);
  await advance(f, 'implementation');
  const text = 'The task reviewer returned prose, not its required verdict/findings/report.';
  let reviews = 0;
  const result = await controller.runController(f.subject, {
    executeInstructions: async i => ({ text: JSON.stringify(stageReturn(f, i)) }),
    review: async (_i, request) => { assert.equal(request.scope, 'task'); reviews++; return { text }; },
  }, f.code!.base);
  const state = assertMalformed(f, result, text, 'implementation');
  assert.ok(Object.keys(state.checkRuns ?? {}).length, 'the actual verification owner ran, not a fabricated test receipt');
  const reconciled = await controller.reconcileController(f.subject);
  assert.notEqual(reconciled.status, 'wait');
  assert.equal(reviews, 1);
  const capture = observed(f.root, 'Retry the exact malformed task-review failure.');
  assert.equal(ok(cli(f.root, 'controller', 'respond', responseInput(f, state, 'implementation', result.capture, capture))).directive.kind, 'run-stage');
});

function nativePayload(f: ReturnType<typeof fixture>, p: any, text: string) {
  return { sessionId: 'fix-1-session', timestamp: Date.now(), cwd: f.root, toolName: 'task',
    toolArgs: { agent_type: 'general-purpose', prompt: `${p.captureMarker}\n${p.invocationMarker}\nRead the actual invocation.` },
    toolResult: { resultType: 'success', textResultForLlm: text } };
}
it('repair A fix 1 native synchronous malformed final hook preserves the actual payload and reports a retryable failure', () => {
  const f = fixture();
  const p = controller.prepareController(f.subject, undefined, undefined, native);
  const text = 'Actual final synchronous prose reply.';
  const payload = nativePayload(f, p, text);
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'tool-result.ts')],
    { cwd: REPO, env: process.env, encoding: 'utf8', input: JSON.stringify(payload) }));
  assert.equal(hook.status, 0, hook.stderr);
  const result = ok(cli(f.root, 'controller', 'reconcile', { subject: f.subject }));
  const state = assertMalformed(f, result, text, 'intake');
  assert.deepEqual(JSON.parse(readFileSync(result.capture.path, 'utf8')).original.payload, payload);
  const capture = observed(f.root, 'Retry the exact captured native final failure.');
  assert.equal(ok(cli(f.root, 'controller', 'respond', responseInput(f, state, 'intake', result.capture, capture))).directive.kind, 'run-stage');
});

it('repair A fix 1 a native start acknowledgement remains nonterminal and cannot authorize a malformed-result failure', () => {
  const f = fixture(), p = controller.prepareController(f.subject, undefined, undefined, native);
  const ack = JSON.stringify({ agent_id: 'controlled-background-start', status: 'running' });
  assert.throws(() => controller.captureToolResult(nativePayload(f, p, ack)), /acknowledgement|terminal/i);
  const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(state.stages.intake.state, 'running');
  const dir = p.invocationFile.replace(/\\invocation\.json$/, '');
  assert.equal(existsSync(join(dir, 'worker.return.json')), false);
});

it('repair A fix 1 shared owner cannot relabel a genuinely valid final capture malformed', async () => {
  const f = fixture(), p = controller.prepareController(f.subject, undefined, undefined, native);
  const text = JSON.stringify(stageReturn(f, p.invocation));
  const capture = controller.captureToolResult(nativePayload(f, p, text))!.proof;
  const t = p.invocation.ticket;
  const rejected = cli(f.root, 'engine', 'report', {
    schemaVersion: 2, eventId: 'controlled-invalid-failure-label', subject: f.subject,
    expectedRevision: loadWorkflow(resolveWork(f.work!.key)).snapshot.revision, graphHash: t.graphHash,
    stageId: t.stageId, attemptId: t.attemptId, actionId: t.actionId,
    kind: 'terminal-return-failure', source: capture, lane: 'worker',
  });
  assert.equal(rejected.value.error, 'ASDF_ENGINE_EVIDENCE');
  assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.stages.intake.state, 'running');
  const completed = await controller.reconcileController(f.subject);
  assert.equal(completed.status, 'reported');
  assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.stages.intake.state, 'completed');
  assert.equal(JSON.parse(readFileSync(capture.path, 'utf8')).result.text, text);
});

it('repair A fix 1 an explicitly nonterminal adapter result stays uncertain without redispatch or retry authority', async () => {
  const f = fixture();
  let calls = 0;
  const host = { executeInstructions: async () => {
    calls++;
    return { text: 'Actual adapter start, not its final result.', completion: 'started' as const };
  } };
  await assert.rejects(controller.runController(f.subject, host), { code: 'ASDF_CONTROLLER_CAPTURE' });
  const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(state.stages.intake.state, 'running');
  assert.equal(state.stages.intake.retryQuestion, undefined);
  const reconciled = await controller.reconcileController(f.subject, host);
  assert.equal(reconciled.status, 'wait');
  assert.equal(calls, 1);
});

it('repair A fix 1 a malformed final cannot silently resume an explicitly paused workflow', async () => {
  const f = fixture(), p = controller.prepareController(f.subject, undefined, undefined, native);
  const prompt = observed(f.root, 'Pause this exact work while its worker finishes.');
  const raw = JSON.parse(readFileSync(prompt.path, 'utf8'));
  const request = proofFixture(f.work!.artifactRoot, 'actual-pause-request.json', {
    schemaVersion: 2, kind: 'human-request', subject: f.subject, request: 'pause',
    source: { kind: 'host-message', role: 'user', sessionId: raw.sessionId, messageId: raw.observerId,
      messageIdSource: 'observer', capture: prompt, text: raw.payload.prompt, observedAt: raw.observedAt },
  });
  const pause = proofFixture(f.work!.artifactRoot, 'pause.json', { schemaVersion: 2, eventId: 'controlled-pause',
    expectedRevision: loadWorkflow(resolveWork(f.work!.key)).snapshot.revision,
    reason: 'Actual captured pause request', source: request });
  const paused = runEngine(['pause', '-Work', f.work!.key, '-File', pause.path]);
  assert.equal(paused.exitCode, 0, paused.output);
  const text = 'A genuinely final malformed reply arriving after the pause.';
  const capture = controller.captureToolResult(nativePayload(f, p, text))!.proof, t = p.invocation.ticket;
  const rejected = cli(f.root, 'engine', 'report', { schemaVersion: 2, eventId: 'controlled-paused-final',
    subject: f.subject, expectedRevision: loadWorkflow(resolveWork(f.work!.key)).snapshot.revision, graphHash: t.graphHash,
    stageId: t.stageId, attemptId: t.attemptId, actionId: t.actionId,
    kind: 'terminal-return-failure', source: capture, lane: 'worker' });
  assert.equal(rejected.value.error, 'ASDF_ENGINE_TRANSITION');
  assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.state, 'paused');
  assert.equal(runEngine(['resume', '-Work', f.work!.key]).exitCode, 0);
  const result = await controller.reconcileController(f.subject);
  assertMalformed(f, result, text, 'intake');
});

it('repair A fix 1 a genuine retained v2 adapter final recovers without new optional dispatch metadata', async () => {
  const f = fixture();
  const recovered = git('-C', REPO, 'show', 'fceba0d79349ef1c57afa21aeb656ef58c480845:scripts/lib/controller.ts');
  const script = recovered.replace(/from '(\.\/[^']+)'/g,
    (_match, relative: string) => `from '${pathToFileURL(join(REPO, 'scripts', 'lib', relative)).href}'`)
    .replace("new URL('../../asdf.js', import.meta.url)", `new URL('${pathToFileURL(join(REPO, 'asdf.js')).href}')`);
  const module = proofFixture(f.root, 'recovered-v2-controller.ts', script);
  const legacy = await import(pathToFileURL(module.path).href);
  const text = 'The actual awaited pre-A adapter final reply is retained, but malformed.';
  let calls = 0;
  await assert.rejects(legacy.runController(f.subject, { executeInstructions: async () => { calls++; return { text }; } }));
  const running = loadWorkflow(resolveWork(f.work!.key)).snapshot.stages.intake;
  const directory = join(f.work!.artifactRoot, 'engine', 'controller', hashContent(running.actionId!));
  const capture = fingerprint(join(directory, 'worker.return.json'));
  const original = JSON.parse(readFileSync(capture.path, 'utf8'));
  assert.equal(original.result.text, text);
  assert.equal(original.terminal, undefined);
  assert.equal(original.original, undefined);
  assert.equal(existsSync(join(directory, 'dispatch.json')), false);
  const result = await controller.reconcileController(f.subject);
  const state = assertMalformed(f, result, text, 'intake');
  assert.equal(calls, 1);
  const response = observed(f.root, 'Retry the exact retained v2 final failure.');
  assert.equal(ok(cli(f.root, 'controller', 'respond', responseInput(f, state, 'intake', capture, response))).directive.kind, 'run-stage');
});

async function controllerFinalDuringPause(malformed: boolean) {
  const f = fixture();
  let entered!: () => void, release!: () => void, invocation: controller.Invocation | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const terminal = new Promise<void>(resolve => { release = resolve; });
  let calls = 0, text = '';
  const host = { executeInstructions: async (i: controller.Invocation) => {
    invocation = i; calls++; entered();
    await terminal;
    text = malformed ? 'Actual final adapter reply without the declared JSON.' : JSON.stringify(stageReturn(f, i));
    return { text };
  } };
  const pending = controller.runController(f.subject, host)
    .then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
  await Promise.race([started, pending]);
  assert.ok(invocation, 'the selected real callback must be awaiting its final result');
  const approvals = loadWorkflow(resolveWork(f.work!.key)).snapshot.approvals;
  const prompt = observed(f.root, 'Pause the selected work while its adapter is still running.');
  const raw = JSON.parse(readFileSync(prompt.path, 'utf8'));
  const source = proofFixture(f.work!.artifactRoot, 'paused-adapter-request.json', {
    schemaVersion: 2, kind: 'human-request', subject: f.subject, request: 'pause',
    source: { kind: 'host-message', role: 'user', sessionId: raw.sessionId, messageId: raw.observerId,
      messageIdSource: 'observer', capture: prompt, text: raw.payload.prompt, observedAt: raw.observedAt },
  });
  const pause = proofFixture(f.work!.artifactRoot, 'paused-adapter.json', { schemaVersion: 2,
    eventId: `adapter-pause-${++sequence}`, expectedRevision: loadWorkflow(resolveWork(f.work!.key)).snapshot.revision,
    reason: 'Actual pause during awaited callback', source });
  try {
    const result = runEngine(['pause', '-Work', f.work!.key, '-File', pause.path]);
    assert.equal(result.exitCode, 0, result.output);
  } finally { release(); }
  const held = await pending;
  assert.ok(held.error, 'the returned result cannot make progress while work is paused');
  const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
  assert.equal(state.state, 'paused');
  assert.equal(state.stages.intake.state, 'running');
  assert.deepEqual(state.approvals, approvals);
  const directory = join(f.work!.artifactRoot, 'engine', 'controller', hashContent(invocation.ticket.actionId));
  const capture = fingerprint(join(directory, 'worker.return.json')), report = fingerprint(join(directory, 'report.json'));
  assert.equal(JSON.parse(readFileSync(capture.path, 'utf8')).result.text, text);
  const original = JSON.parse(readFileSync(report.path, 'utf8'));
  assert.equal(original.kind, malformed ? 'terminal-return-failure' : 'stage-result');
  assert.equal((await controller.reconcileController(f.subject, host)).status, 'paused');
  assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.revision, state.revision);
  return { f, host, capture, report, original, approvals, calls: () => calls };
}

for (const malformed of [false, true]) {
  const name = malformed ? 'malformed' : 'valid';
  it(`repair A fix 2 ${name} controller final survives explicit pause/resume with its immutable original report`, async () => {
    const { f, host, capture, report, original, approvals, calls } = await controllerFinalDuringPause(malformed);
    const resumed = runEngine(['resume', '-Work', f.work!.key]);
    assert.equal(resumed.exitCode, 0, resumed.output);
    const result = await controller.reconcileController(f.subject, host);
    assert.equal(result.status, 'reported');
    const state = loadWorkflow(resolveWork(f.work!.key)).snapshot;
    assert.equal(state.stages.intake.state, malformed ? 'failed' : 'completed');
    assert.deepEqual(state.approvals, approvals, 'recovery cannot supply a human gate decision');
    assert.deepEqual(fingerprint(capture.path), capture);
    assert.deepEqual(fingerprint(report.path), report, 'the saved report must not be rewritten to a newer revision');
    const location = workLocation(resolveWork(f.work!.key));
    const committed = readTransition(location, original.eventId)!;
    assert.equal(committed.status, 'committed');
    assert.deepEqual(committed.event, original, 'rebase must preserve original committed event authority');
    const replay = ok(cli(f.root, 'engine', 'report', original));
    assert.equal(replay.transitionId, result.mutation.transitionId);
    await controller.reconcileController(f.subject, host);
    assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.revision, state.revision);
    assert.equal(calls(), 1);
  });

  it(`repair A fix 2 ${name} paused controller report stays stale after another owner mutation`, async () => {
    const { f, host, capture, report, original, calls } = await controllerFinalDuringPause(malformed);
    const work = resolveWork(f.work!.key), state = loadWorkflow(work).snapshot;
    applyEngineEvent(work, { schemaVersion: 2, eventId: `other-owner-change-${++sequence}`, subject: f.subject,
      expectedRevision: state.revision, graphHash: graphHash(state.plan), stageId: 'workflow',
      attemptId: 'workflow', actionId: 'workflow', kind: 'display-update', display: { title: 'Another actual owner change' } });
    assert.equal(runEngine(['resume', '-Work', f.work!.key]).exitCode, 0);
    const revision = loadWorkflow(resolveWork(f.work!.key)).snapshot.revision;
    await assert.rejects(controller.reconcileController(f.subject, host), { code: 'ASDF_ENGINE_STALE' });
    assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.revision, revision);
    assert.equal(loadWorkflow(resolveWork(f.work!.key)).snapshot.stages.intake.state, 'running');
    assert.equal(readTransition(workLocation(resolveWork(f.work!.key)), original.eventId), null);
    assert.deepEqual(fingerprint(capture.path), capture);
    assert.deepEqual(fingerprint(report.path), report);
    assert.equal(calls(), 1);
  });
}
