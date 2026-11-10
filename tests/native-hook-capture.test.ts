import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import * as controller from '../scripts/lib/controller.ts';
import { runEngine } from '../scripts/lib/engine.ts';
import { readSnapshot, requestLocation } from '../scripts/lib/engineStore.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { independentNodeTests, newFolder, proofFixture, REPO } from './helpers.ts';

let sequence = 0;
const sessionId = 'capture-fixture-session';
function fixture() {
  const root = newFolder('native-hook');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  process.env.ASDF_HOOK_LOG = join(root, 'capture.log');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const input = proofFixture(root, 'open.json', { eventId: `capture-${++sequence}`,
    request: { title: 'Bounded fixture change', selection: { profile: 'feature', options: { delivery: 'local' } } } });
  const opened = runEngine(['open', '-File', input.path]);
  assert.equal(opened.exitCode, 0, opened.output);
  const subject = JSON.parse(opened.output).directive.subject;
  controller.selectControllerConversation({ subject, observation: {
    sessionId, cwd: root, timestamp: Date.now(), prompt: 'Implement the bounded fixture change.',
  } });
  const prepared = controller.prepareController(subject);
  assert.equal(prepared.status, 'question');
  const d = prepared.directive;
  return { root, subject, questionId: d.questionId, targetHash: d.target.hash };
}
function hook(name: string, input: unknown) {
  const result = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', name)], {
    env: { ...process.env, ASDF_PLUGIN_ROOT: REPO }, cwd: REPO, input: JSON.stringify(input), encoding: 'utf8',
  }));
  return { code: result.status, output: JSON.parse(result.stdout || '{}'), error: result.stderr };
}
// The host's postToolUse payload carries only this text; elicitation telemetry
// stays in the host's own session log.
const HOST_FORM_TEXT: Record<string, (answer: string) => string> = {
  accept: answer => `User responded: ${answer}`,
  cancel: () => 'User cancelled the request.',
  decline: () => 'The user is not available to respond and will review your work later. Work autonomously and make good decisions.',
};
function form(f: ReturnType<typeof fixture>, answer = 'local', action = 'accept', shape: 'single' | 'batch' = 'batch') {
  const callId = `form-${++sequence}`;
  const args = { message: 'Choose tracking for this request.', requestedSchema: { properties: {
    tracking: { type: 'string', title: 'Tracking', enum: ['local', 'ado', 'cancel'] },
  } } };
  return {
    before: shape === 'single'
      ? { sessionId, timestamp: Date.now(), cwd: f.root, toolCallId: callId, toolName: 'ask_user', toolArgs: args, traceparent: 'host-trace' }
      : { sessionId, cwd: f.root, toolCalls: [{ id: callId, name: 'ask_user', args }] },
    after: { sessionId, timestamp: Date.now(), cwd: f.root, toolCallId: callId, toolName: 'ask_user', toolArgs: args,
      toolResult: { resultType: 'success', textResultForLlm: HOST_FORM_TEXT[action](answer) }, traceparent: 'host-trace' },
  };
}
function capture(f: ReturnType<typeof fixture>, value: ReturnType<typeof form>) {
  assert.equal(hook('guard.ts', value.before).code, 0);
  const result = hook('tool-result.ts', value.after);
  assert.equal(result.code, 0, result.error);
  const captured = controller.userCaptures(sessionId).find(c => c.kind === 'host-user-form');
  assert.ok(captured, JSON.stringify(result));
  assert.deepEqual(JSON.parse(readFileSync(captured.proof.path, 'utf8')).payload, value.after);
  return captured;
}

it('capture hooks preserve host tracing metadata without rejecting a selected user message', () => {
  const f = fixture();
  const payload = { sessionId, cwd: f.root, timestamp: Date.now(), prompt: 'local',
    traceparent: '00-11111111111111111111111111111111-2222222222222222-01', decision: 'approve', futureMetadata: { source: 'host' } };
  const result = hook('user-prompt.ts', payload);
  assert.equal(result.code, 0, result.error);
  assert.deepEqual(result.output, {});
  const captured = controller.userCaptures(sessionId).find(c => c.text === 'local');
  assert.ok(captured);
  assert.deepEqual(JSON.parse(readFileSync(captured.proof.path, 'utf8')).payload, payload);
  const pending = readSnapshot(requestLocation(f.subject.id))!;
  assert.equal(pending.plan.mode === 'request' && pending.plan.tracking, null);
  controller.respondController({ subject: f.subject, questionId: f.questionId, targetHash: f.targetHash,
    decision: 'local', answer: 'local', capture: captured.proof });
  const decided = readSnapshot(requestLocation(f.subject.id))!;
  assert.equal(decided.plan.mode === 'request' && decided.plan.tracking, 'local');
});

it('unrelated tool results with native call IDs are quiet no-ops, not reconciliation instructions', () => {
  const f = fixture();
  const result = hook('tool-result.ts', { sessionId, cwd: f.root, timestamp: Date.now(), toolCallId: 'native-view',
    toolName: 'view', toolArgs: { path: 'example.txt' }, traceparent: 'host-trace',
    toolResult: { resultType: 'success', textResultForLlm: 'Original file contents.' } });
  assert.equal(result.code, 0, result.error);
  assert.deepEqual(result.output, {});
});

for (const choice of ['local', 'ado']) {
  it(`the actual ${choice} form result is retained and admitted once without a second chat answer`, () => {
    const f = fixture(), value = form(f, choice, 'accept', choice === 'local' ? 'single' : 'batch');
    const manifest = JSON.parse(readFileSync(join(REPO, 'hooks', 'hooks.json'), 'utf8'));
    assert.ok(manifest.hooks.preToolUse.some((h: { matcher?: string }) => new RegExp(`^(?:${h.matcher ?? '.*'})$`).test('ask_user')),
      'the existing pre-tool hook must observe form invocation identity');
    const captured = capture(f, value);
    const raw = JSON.parse(readFileSync(captured.proof.path, 'utf8'));
    assert.equal(raw.schemaVersion, 2);
    assert.equal(raw.payload.prompt, undefined, 'a form is not a fabricated userPromptSubmitted payload');
    assert.equal(raw.action, 'accept');
    const decision = { subject: f.subject, questionId: f.questionId, targetHash: f.targetHash,
      decision: choice, answer: choice, capture: captured.proof };
    const first = controller.respondController(decision);
    const s = readSnapshot(requestLocation(f.subject.id))!;
    assert.equal(s.plan.mode === 'request' && s.plan.tracking, choice);
    const repeated = hook('tool-result.ts', value.after);
    assert.equal(repeated.code, 0, repeated.error);
    assert.equal(controller.userCaptures(sessionId).filter(c => c.kind === 'host-user-form').length, 1);
    assert.equal(controller.respondController(decision).mutation.transitionId, first.mutation.transitionId);
    assert.equal(readSnapshot(requestLocation(f.subject.id))!.revision, s.revision);
  });
}

it('a form already open before a new question boundary cannot approve the rebound question', () => {
  const f = fixture(), value = form(f);
  assert.equal(hook('guard.ts', value.before).code, 0);
  controller.selectControllerConversation({ subject: f.subject, observation: {
    sessionId, cwd: f.root, timestamp: Date.now(), prompt: 'Continue this selected request here.',
  } });
  // A repeated pre-tool notification must not rebind the old form call.
  const captured = capture(f, value);
  const before = readSnapshot(requestLocation(f.subject.id))!;
  assert.throws(() => controller.respondController({ subject: f.subject, questionId: f.questionId, targetHash: f.targetHash,
    decision: 'local', answer: 'local', capture: captured.proof }), { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
  assert.equal(readSnapshot(requestLocation(f.subject.id))!.revision, before.revision);
});

for (const action of ['cancel', 'decline']) {
  it(`a ${action} form result is captured without cancelling or approving the workflow`, () => {
    const f = fixture(), before = readSnapshot(requestLocation(f.subject.id))!;
    const captured = capture(f, form(f, 'local', action));
    assert.equal(readSnapshot(requestLocation(f.subject.id))!.revision, before.revision);
    assert.throws(() => controller.respondController({ subject: f.subject, questionId: f.questionId, targetHash: f.targetHash,
      decision: 'local', answer: 'local', capture: captured.proof }), { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
  });
}

it('capture failures are explicit nonblocking diagnostics, never stop or retry instructions', () => {
  const f = fixture(), before = readSnapshot(requestLocation(f.subject.id))!;
  const prompt = hook('user-prompt.ts', { sessionId, cwd: f.root, timestamp: Date.now(), prompt: 17 });
  assert.equal(prompt.code, 0);
  assert.deepEqual(prompt.output, {});
  assert.match(prompt.error, /capture warning/i);
  const result = hook('tool-result.ts', null);
  assert.equal(result.code, 0);
  assert.match(result.error, /capture warning/i);
  assert.doesNotMatch(JSON.stringify(result.output), /reconcile|dispatch|repeat|stop/i);
  assert.match(readFileSync(process.env.ASDF_HOOK_LOG!, 'utf8'), /capture warning/i);
  assert.equal(readSnapshot(requestLocation(f.subject.id))!.revision, before.revision);
});

it('foreign, nested and unobserved form results cannot become this selected question response', () => {
  for (const scope of ['foreign', 'nested', 'unobserved']) {
    const f = fixture(), value = form(f), before = readSnapshot(requestLocation(f.subject.id))!;
    const identity = scope === 'foreign' ? { sessionId: 'other-session' } : scope === 'nested' ? { agentId: 'nested-worker' } : {};
    if (scope !== 'unobserved') assert.equal(hook('guard.ts', { ...value.before, ...identity }).code, 0);
    const result = hook('tool-result.ts', { ...value.after, ...identity });
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(result.output, {});
    assert.equal(controller.userCaptures(sessionId).filter(c => c.kind === 'host-user-form').length, 0);
    assert.equal(readSnapshot(requestLocation(f.subject.id))!.revision, before.revision);
  }
});
