// Repair A exercises actual admission, selected native captures and hook processes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { it } from 'node:test';
import * as controller from '../scripts/lib/controller.ts';
import { applyEngineEvent, loadWorkflow, runEngine } from '../scripts/lib/engine.ts';
import { graphHash } from '../scripts/lib/engineTransitions.ts';
import { fingerprint } from '../scripts/lib/engineEvidence.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { independentNodeTests, newFolder, proofFixture, REPO } from './helpers.ts';
import adapter from './fixtures/controller-host.ts';

let sequence = 0;
const native = { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose', terminal: 'synchronous' };
function fixture(profile: 'express' | 'feature' = 'express') {
  const root = newFolder('repair-a');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  process.env.COPILOT_HOME = join(root, 'copilot-home');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const work = createLocalWork({ title: 'Bounded repair fixture', profile });
  const subject = { kind: 'work' as const, key: work.key };
  const facts = Object.fromEntries(Object.entries({
    breakdownRequired: false, contractAffected: false, nfrAffected: false,
    outcomeClear: true, acceptanceClear: true, smallIndependent: true, crossRepository: false,
    contractDesignRequired: false, migrationRequired: false, newDependency: false,
    nfrDecisionRequired: false, securityDesignRequired: false, repositoryUnderstood: true,
    verificationUnderstood: true, sourceOfTruthUnderstood: true, governingDesignRequired: false, implementationRequested: true,
  }).map(([fact, value]) => [fact, { value, evidence: [proofFixture(work.artifactRoot, `fact-${fact}.json`, {
    schemaVersion: 2, kind: 'fact', workKey: work.key, fact, value,
    source: { kind: 'host-message', role: 'user', sessionId: 'legacy-fixture', messageId: fact,
      text: 'Implement the bounded fixture.', observedAt: new Date().toISOString() },
  }).path] }]));
  command(root, 'engine', 'open', { eventId: `open-${++sequence}`, work: work.key,
    selection: { profile, options: { delivery: 'local', facts } } });
  return { root, work, subject };
}
function command(root: string, group: string, operation: string, input: unknown) {
  const file = proofFixture(root, `command-${++sequence}.json`, input);
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), group, operation, '-File', file.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  const value = JSON.parse(r.stdout || '{}');
  assert.equal(r.status, 0, JSON.stringify({ value, stderr: r.stderr }));
  return value;
}
function selected(f: ReturnType<typeof fixture>, sessionId = 'repair-session') {
  // The explicit controller selection carries an actual controlled hook payload.
  return command(f.root, 'controller', 'select-session', { subject: f.subject, observation: {
    sessionId, timestamp: 0, cwd: f.root, prompt: 'Start this bounded ASDF work.',
  } });
}
function prepared(f: ReturnType<typeof fixture>) {
  return (controller.prepareController as any)(f.subject, undefined, adapter, native);
}
function taskPayload(f: ReturnType<typeof fixture>, p: any, args: unknown, result: unknown) {
  return { sessionId: 'repair-session', timestamp: Date.now(), cwd: f.root, toolName: 'task',
    toolArgs: args, toolResult: { resultType: 'success', textResultForLlm: JSON.stringify(result) } };
}
function argsFor(p: any) {
  return { agent_type: 'general-purpose', prompt: `${p.captureMarker}\n${p.invocationMarker}\nRead every selected context from the exact invocation.` };
}
function terminal(f: ReturnType<typeof fixture>) {
  return { outcome: 'complete', outputs: [proofFixture(f.work.artifactRoot, 'request.json',
    { schemaVersion: 2, kind: 'scoped-request', scope: 'Only the bounded fixture.' })], evidence: [], indexes: [] };
}
async function advanceToReview(f: ReturnType<typeof fixture>) {
  for (let n = 0; n < 6; n++) {
    const next = JSON.parse(runEngine(['next', '-Work', f.work.key]).output);
    if (next.stageId === 'design-review') break;
    const r = await controller.runController(f.subject, { executeInstructions: async i => ({ text: JSON.stringify({
      outcome: 'complete', evidence: [], indexes: [],
      outputs: i.directive.outputs.map(o => proofFixture(f.work.artifactRoot, o.relativePath,
        o.id === 'request' ? { schemaVersion: 2, scope: 'Bounded design fixture.' }
          : `# ${o.id}\n## Scope\nBounded fixture.\n## Requirements\nR-fixture.\n## Design\nBounded.\n## Verification\nReview the design.\n`)),
    }) }) });
    assert.equal(r.status, 'reported');
  }
}

it('repair A missing executor refuses before any started action', async () => {
  const f = fixture();
  await assert.rejects(controller.runController(f.subject), { code: 'ASDF_CONTROLLER_CAPABILITY' });
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot;
  assert.equal(s.stages.intake.state, 'pending');
  assert.equal(s.stages.intake.number, 0);
  assert.deepEqual(s.effects, {});
});

it('repair A known not-invoked recovery admits a new attempt but callback uncertainty cannot use it', async () => {
  const f = fixture();
  const p = (controller.prepareController as any)(f.subject, undefined, adapter);
  assert.equal(p.status, 'prepared');
  const recovered = command(f.root, 'controller', 'recover-not-invoked', { subject: f.subject, actionId: p.invocation.ticket.actionId });
  assert.equal(recovered.directive.kind, 'run-stage');
  assert.notEqual(recovered.directive.ticket.actionId, p.invocation.ticket.actionId);
  const replay = command(f.root, 'controller', 'recover-not-invoked', { subject: f.subject, actionId: p.invocation.ticket.actionId });
  assert.equal(replay.mutation.transitionId, recovered.mutation.transitionId);
  await assert.rejects(controller.runController(f.subject, { executeInstructions: async () => { throw new Error('callback may have acted'); } }),
    /callback may have acted/);
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot;
  const source = proofFixture(f.root, 'uncertain-recovery.json', { subject: f.subject, actionId: s.stages.intake.actionId });
  const r = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'controller', 'recover-not-invoked', '-File', source.path],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).error, 'ASDF_CONTROLLER_INVOCATION_UNCERTAIN');
  assert.equal(loadWorkflow(resolveWork(f.work.key)).snapshot.stages.intake.state, 'running');
});

it('repair A JSON-string task args retain their original payload and terminal result', () => {
  const f = fixture(), p = prepared(f);
  const payload = { ...taskPayload(f, p, JSON.stringify(argsFor(p)), terminal(f)), toolCallId: 'native-task-call',
    traceparent: 'host-trace', futureMetadata: { source: 'host' } };
  const captured = controller.captureToolResult(payload)!;
  assert.ok(captured, 'JSON-string arguments must be captured');
  const raw = JSON.parse(readFileSync(captured.proof.path, 'utf8'));
  assert.deepEqual(raw.original.payload, payload);
  assert.equal(raw.result.nativeRunId, undefined);
  assert.equal(raw.result.nativeMessageId, undefined);
});

it('repair A background acknowledgement never occupies the terminal lane', () => {
  const f = fixture(), p = prepared(f);
  assert.throws(() => controller.captureToolResult(taskPayload(f, p, argsFor(p), { agent_id: 'actual-start-ack', status: 'running' })),
    /terminal|synchronous|acknowledgement/i);
  const captured = controller.captureToolResult(taskPayload(f, p, argsFor(p), terminal(f)))!;
  assert.equal(JSON.parse(readFileSync(captured.proof.path, 'utf8')).result.text.includes('"complete"'), true);
});

it('repair A native named worker cannot be replaced by a generic executor', () => {
  const f = fixture();
  proofFixture(f.root, 'harness.json', { schemaVersion: 2, id: 'team', extends: 'asdf', stageOverrides: {
    intake: { mode: 'replace', agent: 'team:intake', skills: ['team:intake-skill'] } } });
  proofFixture(f.root, 'named-skill.md', '# Exact named intake skill\nOnly the bounded selected intake.\n');
  const s = loadWorkflow(f.work).snapshot;
  assert.equal(s.plan.mode, 'profile');
  const selection = structuredClone((s.plan as any).selection);
  selection.options.harness = { selection: 'harness.json', root: f.root };
  selection.options.capabilities = { agents: { 'team:intake': { available: true } },
    skills: { 'team:intake-skill': { available: true, path: 'named-skill.md', root: f.root } } };
  command(f.root, 'engine', 'compile', { eventId: `replace-${++sequence}`, work: f.work.key, expectedRevision: s.revision, selection });
  const p = command(f.root, 'controller', 'prepare', { subject: f.subject, native: { ...native, agents: ['team:intake'] } });
  assert.throws(() => controller.captureToolResult(taskPayload(f, p, argsFor(p), terminal(f))), /team:intake/);
  const captured = controller.captureToolResult(taskPayload(f, p, { ...argsFor(p), agent_type: 'team:intake' }, terminal(f)));
  assert.ok(captured);
});

it('repair A instruction executor must carry the exact selected invocation context', () => {
  const f = fixture(), p = prepared(f);
  assert.throws(() => controller.captureToolResult(taskPayload(f, p, { agent_type: 'general-purpose', prompt: p.captureMarker }, terminal(f))),
    /invocation|context/i);
  assert.ok(controller.captureToolResult(taskPayload(f, p, argsFor(p), terminal(f))));
});

it('repair A actual declared review-stage return completes once through the public controller', async () => {
  const f = fixture('feature');
  await advanceToReview(f);
  const before = loadWorkflow(resolveWork(f.work.key)).snapshot;
  assert.equal(before.stages['design-review'].state, 'pending');
  const p = prepared(f);
  const original = { verdict: 'pass', findings: [], report: '# Actual selected design review\nNo unresolved findings in these inputs.\n' };
  const prior = proofFixture(f.work.artifactRoot, 'design-review.md', '# Previously retained review\nKeep these original bytes.\n');
  const captured = controller.captureToolResult(taskPayload(f, p, argsFor(p), original))!;
  const result = command(f.root, 'controller', 'reconcile', { subject: f.subject });
  assert.equal(result.status, 'reported');
  assert.equal(p.invocation.responseContract.kind, 'review');
  assert.equal(result.directive.stageId, 'design-approval');
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot, evidence = s.stages['design-review'].evidence;
  const receipt = evidence.map(p => JSON.parse(readFileSync(p.path, 'utf8'))).find(r => r.kind === 'review');
  assert.ok(receipt);
  assert.equal(receipt.source.capture.path.includes('review-design-0'), true);
  assert.equal(readFileSync(s.artifacts['design-review'].path, 'utf8'), original.report);
  assert.equal(readFileSync(join(f.work.artifactRoot, 'evidence', 'history', `design-review-${prior.sha256}.bytes`), 'utf8'),
    '# Previously retained review\nKeep these original bytes.\n');
  assert.equal(JSON.parse(readFileSync(captured.proof.path, 'utf8')).result.text, JSON.stringify(original));
  assert.equal(s.stages['design-review'].number, 1);
});

function question(f: ReturnType<typeof fixture>) {
  const p = prepared(f), t = p.invocation.ticket;
  applyEngineEvent(resolveWork(f.work.key), { schemaVersion: 2, eventId: `question-${++sequence}`, subject: f.subject,
    expectedRevision: t.expectedRevision, graphHash: t.graphHash, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, kind: 'stage-result', outcome: 'input-required', outputs: [], evidence: [],
    question: { id: `q-${sequence}`, prompt: 'Choose the fixture output.', choices: ['A', 'B'],
      target: { hash: 'a'.repeat(64), artifacts: [] } } });
  // Presenting the current question in an already selected conversation does not start work again.
  return command(f.root, 'controller', 'prepare', { subject: f.subject, native });
}
function prompt(f: ReturnType<typeof fixture>, sessionId: string, timestamp = Date.now()) {
  return controller.captureUserPrompt({ sessionId, timestamp, cwd: f.root, prompt: 'Use A for this exact question.' });
}
function respond(f: ReturnType<typeof fixture>, capture: any) {
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot, a = s.stages.intake;
  return controller.respondController({ subject: f.subject, questionId: a.question!.id, targetHash: a.question!.target.hash,
    decision: 'answer', answer: 'A', capture: capture.proof });
}

it('repair A shared decision owner rejects a pre-question prompt despite a future caller timestamp', () => {
  const f = fixture();
  selected(f);
  const initial = prompt(f, 'repair-session', Date.now() + 86400000)!;
  question(f);
  assert.throws(() => respond(f, initial), { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot, a = s.stages.intake;
  const raw = JSON.parse(readFileSync(initial.proof.path, 'utf8'));
  const source = proofFixture(f.work.artifactRoot, 'copied-initial.json', raw);
  const decision = proofFixture(f.work.artifactRoot, 'direct-decision.json', { schemaVersion: 2, kind: 'human-decision',
    subject: f.subject, questionId: a.question!.id, targetHash: a.question!.target.hash, decision: 'answer', answer: 'A',
    source: { kind: 'host-message', role: 'user', sessionId: raw.sessionId, messageId: raw.observerId,
      messageIdSource: 'observer', text: raw.payload.prompt, observedAt: raw.observedAt, capture: source } });
  assert.throws(() => applyEngineEvent(resolveWork(f.work.key), { schemaVersion: 2, eventId: 'direct-stale-answer',
    subject: f.subject, expectedRevision: s.revision, graphHash: graphHash(s.plan), stageId: 'intake',
    attemptId: a.attemptId!, actionId: a.actionId!, kind: 'decision', decision: 'answer', source: decision }),
  { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
});

it('repair A fresh response replay and explicit conversation handoff preserve question authority', () => {
  const f = fixture();
  selected(f);
  question(f);
  assert.equal(prompt(f, 'unrelated-session'), null);
  const old = prompt(f, 'repair-session')!;
  selected(f, 'handoff-session');
  assert.throws(() => respond(f, old), { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
  const fresh = prompt(f, 'handoff-session', 0)!;
  const first = respond(f, fresh);
  const replay = respond(f, fresh);
  assert.equal(replay.mutation.transitionId, first.mutation.transitionId);
  assert.equal(loadWorkflow(resolveWork(f.work.key)).snapshot.stages.intake.answers.length, 1);
});

it('repair A uninitialized and unrelated prompt hooks no-op without durable archives', () => {
  const f = fixture();
  const hook = join(REPO, 'hooks', 'user-prompt.ts'), payload = JSON.stringify({ sessionId: 'unrelated', timestamp: 0, cwd: f.root, prompt: 'Unrelated chat.' });
  const run = () => independentNodeTests(() => spawnSync(process.execPath, [hook], { cwd: REPO, env: process.env, input: payload, encoding: 'utf8' }));
  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(existsSync(join(f.root, 'context', 'host-captures')), false);
  process.env.ASDF_SETTINGS = join(f.root, 'not-initialized.json');
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(existsSync(process.env.ASDF_SETTINGS), false);
});

it('repair A explicit selection promotes the original first entry without archiving another conversation', () => {
  const f = fixture();
  selected(f);
  const result = command(f.root, 'controller', 'user-captures', { sessionId: 'repair-session' });
  assert.equal(result.length, 1);
  assert.equal(result[0].text, 'Start this bounded ASDF work.');
  assert.equal(prompt(f, 'unrelated'), null);
  const root = join(f.work.artifactRoot, 'evidence', 'native-prompts');
  assert.equal(readdirSync(root).filter(n => n.endsWith('.json')).length, 1);
});

it('repair A emitted worker question captures a fresh hook response without another prepare or approval', async () => {
  const f = fixture();
  selected(f);
  const result = await controller.runController(f.subject, { executeInstructions: async () => ({ text: JSON.stringify({
    outcome: 'input-required', outputs: [], evidence: [], indexes: [],
    question: { id: 'actual-worker-question', prompt: 'Choose A or B.', choices: ['A', 'B'],
      target: { hash: 'b'.repeat(64), artifacts: [] } },
  }) }) });
  assert.equal(result.directive.kind, 'wait');
  const payload = JSON.stringify({ sessionId: 'repair-session', timestamp: Date.now(), cwd: f.root, prompt: 'Use A.' });
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'user-prompt.ts')],
    { cwd: REPO, env: process.env, input: payload, encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  const captures = controller.userCaptures('repair-session');
  const fresh = captures.find(c => c.text === 'Use A.')!;
  assert.ok(fresh);
  assert.equal(respond(f, fresh).directive.stageId, 'intake');
  assert.equal(loadWorkflow(resolveWork(f.work.key)).snapshot.stages.intake.answers.length, 1);
});

it('repair A provenance-field omission cannot turn a captured stale native prompt into a legacy answer', () => {
  const f = fixture();
  selected(f);
  const initial = prompt(f, 'repair-session')!;
  question(f);
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot, a = s.stages.intake;
  const raw = JSON.parse(readFileSync(initial.proof.path, 'utf8'));
  const capture = proofFixture(f.work.artifactRoot, 'omitted-provenance-original.json', raw);
  const source = proofFixture(f.work.artifactRoot, 'omitted-provenance-decision.json', {
    schemaVersion: 2, kind: 'human-decision', subject: f.subject, questionId: a.question!.id,
    targetHash: a.question!.target.hash, decision: 'answer', answer: 'A',
    source: { kind: 'host-message', role: 'user', sessionId: raw.sessionId, messageId: raw.observerId,
      text: raw.payload.prompt, observedAt: raw.observedAt, capture },
  });
  assert.throws(() => applyEngineEvent(resolveWork(f.work.key), { schemaVersion: 2, eventId: 'omitted-provenance',
    subject: f.subject, expectedRevision: s.revision, graphHash: graphHash(s.plan), stageId: 'intake',
    attemptId: a.attemptId!, actionId: a.actionId!, kind: 'decision', decision: 'answer', source }),
  { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
  const legacyShape = JSON.parse(readFileSync(source.path, 'utf8'));
  delete legacyShape.source.capture;
  const unproven = proofFixture(f.work.artifactRoot, 'omitted-native-capture.json', legacyShape);
  assert.throws(() => applyEngineEvent(resolveWork(f.work.key), { schemaVersion: 2, eventId: 'omitted-native-capture',
    subject: f.subject, expectedRevision: s.revision, graphHash: graphHash(s.plan), stageId: 'intake',
    attemptId: a.attemptId!, actionId: a.actionId!, kind: 'decision', decision: 'answer', source: unproven }),
  { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
});

it('repair A native terminal observation must match the invoking conversation', () => {
  const f = fixture();
  selected(f);
  const p = prepared(f);
  assert.throws(() => controller.captureToolResult({ ...taskPayload(f, p, argsFor(p), terminal(f)), sessionId: 'other-conversation' }),
    /conversation|session/i);
});

it('repair A a missing selected host skill leaves the exact stage pending', async () => {
  const f = fixture();
  proofFixture(f.root, 'harness.json', { schemaVersion: 2, id: 'team', extends: 'asdf', stageOverrides: {
    intake: { mode: 'replace', agent: 'team:intake', skills: ['team:host-skill'] } } });
  const s = loadWorkflow(f.work).snapshot, selection = structuredClone((s.plan as any).selection);
  selection.options.harness = { selection: 'harness.json', root: f.root };
  selection.options.capabilities = { agents: { 'team:intake': { available: true } }, skills: { 'team:host-skill': { available: true } } };
  command(f.root, 'engine', 'compile', { eventId: 'host-skill-plan', work: f.work.key, expectedRevision: s.revision, selection });
  await assert.rejects(controller.runController(f.subject, { workers: { 'team:intake': async () => { throw new Error('must not run'); } } }),
    /team:host-skill/);
  assert.equal(loadWorkflow(resolveWork(f.work.key)).snapshot.stages.intake.state, 'pending');
});

it('repair A replaying the same host observation after a question cannot manufacture a fresh response', () => {
  const f = fixture();
  const first = selected(f);
  const raw = JSON.parse(readFileSync(first.capture.path, 'utf8'));
  question(f);
  const repeated = controller.captureUserPrompt(raw.payload)!;
  assert.equal(repeated.proof.sha256, first.capture.sha256);
  assert.throws(() => respond(f, repeated), { code: 'ASDF_ENGINE_HUMAN_SOURCE' });
});

it('repair A sessionStart supplies non-durable native context for first plain entry selection', () => {
  const f = fixture();
  const sessionStart = { sessionId: 'first-entry-session', timestamp: Date.now(), cwd: f.root, source: 'new' };
  const hook = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'hooks', 'session-start.ts')],
    { cwd: REPO, env: process.env, input: JSON.stringify(sessionStart), encoding: 'utf8' }));
  assert.equal(hook.status, 0, hook.stderr);
  assert.ok(JSON.parse(hook.stdout).additionalContext.includes(JSON.stringify(sessionStart)));
  assert.equal(existsSync(join(f.root, 'context', 'host-captures')), false);
  const entry = 'Please use ASDF to design this bounded change locally.';
  const selected = command(f.root, 'controller', 'select-session', { subject: f.subject, sessionStart, entry });
  const raw = JSON.parse(readFileSync(selected.capture.path, 'utf8'));
  assert.equal(raw.kind, 'native-selection-entry');
  assert.deepEqual(raw.sessionStart, sessionStart);
  assert.equal(raw.entry, entry);
  const captures = controller.userCaptures('first-entry-session');
  assert.equal(captures[0].text, entry);
  assert.equal(captures[0].kind, 'native-selection-entry');
  assert.throws(() => controller.respondController({ subject: f.subject, questionId: 'not-a-question',
    targetHash: 'c'.repeat(64), decision: 'approve', answer: 'approve', capture: selected.capture }),
  { code: 'ASDF_CONTROLLER_CAPTURE' });
});

it('repair A retained v2 review-stage StageReturn still needs and admits a real additional review', async () => {
  const f = fixture('feature');
  await advanceToReview(f);
  const p = prepared(f), i = p.invocation;
  delete i.responseContract;
  const output = proofFixture(f.work.artifactRoot, 'design-review.md', '# Retained legacy stage output\nA domain-stage report, not review authority.\n');
  const captured = proofFixture(f.work.artifactRoot, 'retained-v2-worker.return.json', {
    schemaVersion: 2, kind: 'controller-host-return', observerId: 'retained-observer', observedAt: new Date().toISOString(),
    result: { text: JSON.stringify({ outcome: 'complete', outputs: [output], evidence: [], indexes: [] }) },
  });
  const completed = await controller.completeController(i, captured, { review: async (_invocation, request) => {
    assert.equal(request.scope, 'design');
    assert.equal(request.head, null);
    assert.equal(request.base, null);
    return { text: JSON.stringify({ verdict: 'pass', findings: [], report: '# Actual additional reviewer\nNo unresolved findings.\n' }) };
  } });
  assert.equal(completed.directive.stageId, 'design-approval');
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot;
  assert.equal(s.stages['design-review'].state, 'completed');
  assert.equal(readFileSync(output.path, 'utf8'), '# Retained legacy stage output\nA domain-stage report, not review authority.\n');
  assert.ok(s.stages['design-review'].evidence.some(p => JSON.parse(readFileSync(p.path, 'utf8')).kind === 'review'));
});

it('repair A an invoked reviewer exception cannot dispatch the reviewer again during reconciliation', async () => {
  const f = fixture('feature');
  await advanceToReview(f);
  const i = prepared(f).invocation;
  delete i.responseContract;
  const output = proofFixture(f.work.artifactRoot, 'design-review.md', '# Retained domain output\nRequires independent review.\n');
  const captured = proofFixture(f.work.artifactRoot, 'legacy-worker-return.json', {
    schemaVersion: 2, kind: 'controller-host-return', observerId: 'legacy-observer', observedAt: new Date().toISOString(),
    result: { text: JSON.stringify({ outcome: 'complete', outputs: [output], evidence: [], indexes: [] }) },
  });
  let calls = 0;
  const host = { review: async () => {
    proofFixture(f.work.artifactRoot, `actual-review-invocation-${++calls}.txt`, 'The selected reviewer callback executed.\n');
    throw new Error('Reviewer operation may have acted before this error');
  } };
  await assert.rejects(controller.completeController(i, captured, host), /may have acted/);
  await assert.rejects(controller.completeController(i, captured, host), { code: 'ASDF_CONTROLLER_INVOCATION_UNCERTAIN' });
  assert.equal(calls, 1);
  assert.equal(loadWorkflow(resolveWork(f.work.key)).snapshot.stages['design-review'].state, 'running');
});

it('repair A committed start observation failure retains a provably uninvoked recoverable attempt', async () => {
  const f = fixture(), original = fs.renameSync;
  let failure: any;
  try {
    // Fault only derived IO; the actual engine still admits and commits start.
    fs.renameSync = ((from: any, to: any) => {
      if (String(to) === join(f.work.artifactRoot, 'engine', 'status.json')) throw Object.assign(new Error('Controlled post-start observation failure'), { code: 'EPERM' });
      return original(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    try { (controller.prepareController as any)(f.subject, undefined, adapter); }
    catch (error) { failure = error; }
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(failure?.operationApplied, true);
  const s = loadWorkflow(resolveWork(f.work.key)).snapshot;
  assert.equal(s.stages.intake.state, 'running');
  const reconciled = await controller.reconcileController(f.subject);
  assert.equal(reconciled.status, 'not-invoked');
  assert.equal(controller.recoverNotInvoked(f.subject, s.stages.intake.actionId!).directive.kind, 'run-stage');
});

it('repair A native preparation metadata cannot silently select an adapter run instead', async () => {
  const f = fixture();
  const input = proofFixture(f.root, 'mixed-runner.json', { subject: f.subject, native });
  const result = await controller.runControllerCli(['run', '-File', input.path,
    '-Adapter', join(REPO, 'tests', 'fixtures', 'controller-host.ts')]);
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.output).error, 'ASDF_CONTROLLER_ARGUMENT');
  assert.equal(loadWorkflow(resolveWork(f.work.key)).snapshot.stages.intake.state, 'pending');
});

it('repair A resolving a selected request carries its conversation without another user choice', async () => {
  const root = newFolder('repair-a-request');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const opened = command(root, 'engine', 'open', { eventId: `request-${++sequence}`, request: {
    title: 'Design the bounded local request', tracking: 'local',
    selection: { profile: 'feature', options: { delivery: 'local' } },
  } });
  const subject = opened.directive.subject;
  const entry = 'Use ASDF to design this change locally without creating an ADO item.';
  const selected = command(root, 'controller', 'select-session', { subject,
    sessionStart: { sessionId: 'request-session', timestamp: Date.now(), cwd: root, source: 'new' }, entry });
  const original = readFileSync(selected.capture.path);
  const result = await controller.runController(subject);
  assert.ok(result.workKey.startsWith('local:'));
  const captured = controller.captureUserPrompt({ sessionId: 'request-session', timestamp: Date.now(), cwd: root,
    prompt: 'Continue this exact newly created work.' });
  assert.ok(captured, 'the confirmed canonical work must inherit the selected conversation');
  const raw = JSON.parse(readFileSync(captured.proof.path, 'utf8'));
  assert.deepEqual(raw.subject, { kind: 'work', key: result.workKey });
  const work = resolveWork(result.workKey), s = loadWorkflow(work).snapshot;
  assert.equal(JSON.parse(readFileSync(s.nativeConversation!.source.path, 'utf8')).kind, 'native-work-association');
  assert.deepEqual(readFileSync(selected.capture.path), original);
  assert.ok(controller.userCaptures('request-session').some(c => c.text === entry));
});
