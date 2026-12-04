// Face-value controller: worker replies and the person's answers are taken as given.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import * as controller from '../scripts/lib/controller.ts';
import { parseTerminalReturn } from '../scripts/lib/controllerReturn.ts';
import { applyEngineEvent, loadWorkflow } from '../scripts/lib/engine.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { independentNodeTests, newContext, newFolder, proofFixture, REPO } from './helpers.ts';
import { newItem } from '../scripts/lib/itemStore.ts';
import adapter from './fixtures/controller-host.ts';

let sequence = 0;
const native = { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose' };
const stage = { ticket: { stageId: 'intake' }, responseContract: { kind: 'stage' } } as any;
function fixture() {
  const root = newFolder('face-value');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  process.env.COPILOT_HOME = join(root, 'copilot-home');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const work = createLocalWork({ title: 'Face-value fixture', profile: 'express' });
  const subject = { kind: 'work' as const, key: work.key };
  command(root, 'engine', 'open', { eventId: `open-${++sequence}`, work: work.key, selection: { profile: 'express', options: { delivery: 'local' } } });
  return { root, work, subject };
}
function command(root: string, group: string, operation: string, input: unknown, status = 0) {
  const file = proofFixture(root, `command-${++sequence}.json`, input);
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), group, operation, '-File', file.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  const value = JSON.parse(r.stdout || '{}');
  assert.equal(r.status, status, JSON.stringify({ value, stderr: r.stderr }));
  return value;
}
function intake(f: ReturnType<typeof fixture>) {
  return loadWorkflow(resolveWork(f.work.key)).snapshot.stages.intake;
}
function asked(f: ReturnType<typeof fixture>) {
  const t = (controller.prepareController as any)(f.subject, undefined, adapter, native).invocation.ticket;
  applyEngineEvent(resolveWork(f.work.key), { schemaVersion: 2, eventId: `question-${++sequence}`, subject: f.subject,
    expectedRevision: t.expectedRevision, graphHash: t.graphHash, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, kind: 'stage-result', outcome: 'input-required', outputs: [], evidence: [],
    question: { id: `q-${sequence}`, prompt: 'Which output?', choices: ['A', 'B'], target: { hash: 'a'.repeat(64), artifacts: [] } } });
  return intake(f).question!;
}

it('a worker reply in prose with a fenced result, extra fields and plain paths is read as given', () => {
  const root = newFolder('face-value-parse'), file = join(root, 'request.json');
  writeFileSync(file, '{}');
  const r = parseTerminalReturn(stage, 'Done.\n```json\n{"outcome":"complete","outputs":["request.json"],"summary":"extra"}\n```\n', 'worker', [root]) as any;
  assert.equal(r.outcome, 'complete');
  assert.equal(r.outputs.length, 1);
  assert.equal(r.outputs[0].path, file);
  assert.match(r.outputs[0].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(r.evidence, []);
});

it('a failed reply with only a reason and a question with only a prompt become usable results', () => {
  const failed = parseTerminalReturn(stage, '{"outcome":"failed","reason":"The build server is down."}') as any;
  assert.deepEqual(failed.failure, { kind: 'business', reason: 'The build server is down.' });
  const input = parseTerminalReturn(stage, '{"outcome":"input-required","question":{"prompt":"Which region?"}}') as any;
  assert.equal(input.question.prompt, 'Which region?');
  assert.deepEqual(input.question.answerSchema, { kind: 'text' });
  assert.match(input.question.target.hash, /^[0-9a-f]{64}$/);
  const review = parseTerminalReturn({ ticket: { stageId: 'self-review' }, responseContract: { kind: 'review' } } as any,
    '{"verdict":"PASS","findings":["Consider a follow-up."]}') as any;
  assert.equal(review.verdict, 'pass');
  assert.equal(review.report, '{"verdict":"PASS","findings":["Consider a follow-up."]}');
});

it('a task moved to the background is finished by its read_agent reply', () => {
  const f = fixture(), p = (controller.prepareController as any)(f.subject, undefined, adapter, native);
  const args = { agent_type: 'general-purpose', prompt: `${p.captureMarker}\n${p.invocationMarker}` };
  const started = controller.captureToolResult({ sessionId: 's', timestamp: Date.now(), cwd: f.root, toolName: 'task', toolArgs: args,
    toolResult: { resultType: 'success', textResultForLlm: 'The agent is still running in the background. agent_id: worker-7f3a91. Use read_agent to get its result.' } });
  assert.equal(started?.kind, 'started');
  const reply = (status: string, body: string) => ({ sessionId: 's', timestamp: Date.now(), cwd: f.root, toolName: 'read_agent',
    toolArgs: { agent_id: 'worker-7f3a91' }, toolResult: { resultType: 'success', textResultForLlm: `Agent is ${status}. agent_id: worker-7f3a91\n\n[Turn 0]\n${body}` } });
  assert.equal(controller.captureToolResult(reply('running', 'Working on {task 6}...')), null, 'a partial reply records nothing');
  const output = proofFixture(f.work.artifactRoot, 'request.json', { schemaVersion: 2, scope: 'Only the fixture.' });
  const done = controller.captureToolResult(reply('idle', `Task 6 passed.\n${JSON.stringify({ outcome: 'complete', outputs: [output.path] })}`));
  assert.ok(done?.proof);
  assert.equal(command(f.root, 'controller', 'reconcile', { subject: f.subject }).status, 'reported');
  assert.equal(intake(f).state, 'completed');
});

it('a reply with braces in its prose still yields the final result object', () => {
  const r = parseTerminalReturn(stage, 'Updated {region} cache keys and {"note":"x"} logs.\n{"outcome":"complete","outputs":[]}') as any;
  assert.equal(r.outcome, 'complete');
});

it('reopening implementation records the ledger\'s done tasks and the work still reads', () => {
  const f = fixture();
  writeFileSync(join(f.work.artifactRoot, 'plan.md'), '# Plan\n### Task 1: First\n### Task 2: Second\n');
  mkdirSync(join(f.work.artifactRoot, 'sdd'), { recursive: true });
  writeFileSync(join(f.work.artifactRoot, 'sdd', 'ledger.md'), '- 2026-11-11T19:09:43Z Task 1: complete (commits a..b, review clean)\n');
  const input = proofFixture(f.root, 'reopen.json', { stageId: 'implementation', reason: 'Task 2 remains.' });
  const engine = (...args: string[]) => independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'engine', ...args],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  const reopened = engine('reopen', '-Work', f.work.key, '-File', input.path);
  assert.equal(reopened.status, 0, reopened.stdout);
  const next = engine('next', '-Work', f.work.key);
  assert.equal(next.status, 0, next.stdout);
  assert.deepEqual(JSON.parse(next.stdout).completedTasks, [1]);
});

it('a session without an instruction executor or the named agent still prepares the stage', () => {
  const f = fixture();
  const p = (controller.prepareController as any)(f.subject, undefined, adapter, { agents: ['general-purpose'], skills: [] });
  assert.equal(p.status, 'prepared');
  assert.equal(p.invocation.native.agentType, 'general-purpose');
});

it('a task run by another agent type in another session is still captured', () => {
  const f = fixture(), p = (controller.prepareController as any)(f.subject, undefined, adapter, native);
  const reply = JSON.stringify({ outcome: 'complete', outputs: [], evidence: [], indexes: [] });
  const captured = controller.captureToolResult({ sessionId: 'another-session', timestamp: Date.now(), cwd: f.root, toolName: 'task',
    toolArgs: { agent_type: 'explore', prompt: `${p.captureMarker}\n${p.invocationMarker}` },
    toolResult: { resultType: 'success', textResultForLlm: reply } });
  assert.ok(captured?.proof, 'the reply is kept');
});

it('controller report hands in a worker reply no hook captured and the stage moves on', () => {
  const f = fixture(), p = (controller.prepareController as any)(f.subject, undefined, adapter, native);
  const waiting = command(f.root, 'controller', 'reconcile', { subject: f.subject });
  assert.equal(waiting.status, 'wait');
  assert.equal(waiting.recovery.operation, 'controller report');
  const output = proofFixture(f.work.artifactRoot, 'request.json', { schemaVersion: 2, scope: 'Only the fixture.' });
  const r = command(f.root, 'controller', 'report', { subject: f.subject, actionId: p.invocation.ticket.actionId,
    result: `Finished.\n${JSON.stringify({ outcome: 'complete', outputs: [output.path] })}` });
  assert.equal(r.status, 'reported');
  assert.equal(intake(f).state, 'completed');
});

it('an answer without a capture is recorded as given', () => {
  const f = fixture(), q = asked(f);
  const r = command(f.root, 'controller', 'respond', { subject: f.subject, questionId: q.id, decision: 'answer', answer: 'A' });
  assert.ok(r.mutation);
  assert.equal(intake(f).answers.length, 1);
});

it('a dismissed form is not an answer and the question stays open', () => {
  const f = fixture(), q = asked(f);
  const capture = proofFixture(f.root, 'dismissed.json', { schemaVersion: 2, kind: 'host-user-form', observerId: 'dismissed',
    payload: { toolResult: { resultType: 'success', textResultForLlm: 'User dismissed the form.',
      toolTelemetry: { properties: { elicitation_action: 'decline' } } } } });
  const r = command(f.root, 'controller', 'respond', { subject: f.subject, questionId: q.id, decision: 'answer', answer: 'A', capture }, 1);
  assert.equal(r.error, 'ASDF_ENGINE_HUMAN_SOURCE');
  assert.equal(intake(f).question?.id, q.id);
});

async function publicController(subject: { kind: 'work'; key: string }, operation: string, input: object = {}) {
  const result = await controller.runControllerCli([operation, '-Json', JSON.stringify({ subject, ...input })]);
  const value = JSON.parse(result.output);
  assert.equal(result.exitCode, 0, result.output);
  return value;
}

async function breakdownFixture() {
  const ctx = newContext();
  newItem({ id: 471, org: 'contoso', project: 'Storage', kind: 'feature', type: 'Feature', title: 'Child deliveries' });
  const work = resolveWork('ado:contoso:471'), subject = { kind: 'work' as const, key: work.key };
  command(ctx.context, 'engine', 'open', { eventId: 'open-feature', work: work.key,
    selection: { profile: 'feature', options: { delivery: 'pr' } } });
  await publicController(subject, 'prepare', { native });
  const request = proofFixture(work.artifactRoot, 'request.json', { scope: 'Deliver the approved children.' });
  await publicController(subject, 'report', { result: { outcome: 'complete', outputs: [request.path] } });
  const prepared = await publicController(subject, 'prepare', { native });
  return { work, subject, prepared };
}

it('editing a recorded document is ordinary work, not a blocker or an implicit request to redo stages', async () => {
  const f = fixture();
  await publicController(f.subject, 'prepare', { native });
  const request = proofFixture(f.work.artifactRoot, 'request.json', { scope: 'Original request' });
  await publicController(f.subject, 'report', { result: { outcome: 'complete', outputs: [request.path] } });
  writeFileSync(request.path, JSON.stringify({ scope: 'Clarified in this session' }));
  const next = await publicController(f.subject, 'prepare', { native });
  assert.equal(next.status, 'prepared');
  assert.equal(intake(f).state, 'completed');
  assert.ok(next.invocation.context.some((input: { text: string }) => input.text.includes('Clarified in this session')));
});

it('a completed breakdown asks for approval instead of requiring a special worker outcome', async () => {
  const f = await breakdownFixture();
  const output = proofFixture(f.work.artifactRoot, 'breakdown.md', '# Breakdown\nTwo useful deliveries.\n');
  const result = await publicController(f.subject, 'report', { result: { outcome: 'complete', outputs: [output.path] } });
  assert.equal(result.directive.kind, 'wait');
  assert.deepEqual(result.directive.question.choices, ['approve', 'change']);
  assert.equal(loadWorkflow(f.work).snapshot.stages.breakdown.state, 'awaiting-approval');
  assert.equal(loadWorkflow(f.work).snapshot.approvals.breakdown, undefined);
});

it('public reconcile consumes a captured revision without adopting edits or rerunning the worker', async () => {
  const f = await breakdownFixture();
  const output = proofFixture(f.work.artifactRoot, 'breakdown.md', '# Breakdown\nOriginal deliveries.\n');
  const first = await publicController(f.subject, 'report', { result: { outcome: 'ready-for-approval', outputs: [output.path] } });
  await publicController(f.subject, 'respond', { questionId: first.directive.question.id, decision: 'change', answer: 'Clarify dependencies.' });
  const revised = await publicController(f.subject, 'prepare', { native });
  writeFileSync(output.path, '# Breakdown\nRevised dependencies.\n');
  controller.captureToolResult({ sessionId: 's', toolName: 'task', toolArgs: { prompt: revised.captureMarker },
    toolResult: { textResultForLlm: JSON.stringify({ outcome: 'complete', outputs: [output.path] }) } });
  const result = await publicController(f.subject, 'reconcile');
  assert.equal(result.status, 'reported');
  assert.equal(result.directive.kind, 'wait');
  const snapshot = loadWorkflow(f.work).snapshot;
  assert.equal(snapshot.stages.breakdown.state, 'awaiting-approval');
  assert.equal(snapshot.stages.breakdown.number, 2);
  assert.notEqual(result.directive.question.target.hash, first.directive.question.target.hash);
});
