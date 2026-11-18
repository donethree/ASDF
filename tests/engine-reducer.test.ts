// Literal transition expectations exercise the pure owner, not a mocked CLI.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { compilePlan } from '../scripts/lib/profiles.ts';
import { initialSnapshot, nextAction, reduceEvent } from '../scripts/lib/engineTransitions.ts';
import type { EngineEvent, WorkflowSnapshot } from '../scripts/lib/engineTypes.ts';
import { parseEvent } from '../scripts/lib/engineTypes.ts';
import type { WorkContext } from '../scripts/lib/work.ts';
import { newFolder } from './helpers.ts';
const work: WorkContext = { key: 'local:11111111-1111-4111-a111-111111111111', ref: { kind: 'local', uuid: '11111111-1111-4111-a111-111111111111' },
  artifactRoot: newFolder('pure-engine'), title: 'Bounded request', profile: 'express', schemaVersion: 2,
  lifecycle: { stage: 'tracked', resumeStage: null }, repository: null,
  delivery: { mode: 'local', deliveryOutcome: null, branch: null, head: null, evidence: [] } };
const plan = compilePlan('express', { delivery: 'local' });
function snapshot(state: string): WorkflowSnapshot {
  const s = initialSnapshot({ kind: 'work', key: work.key }, { mode: 'profile', compiled: plan,
    selection: { profile: 'express', options: { delivery: 'local' } } });
  const a = s.stages.intake;
  a.state = state as any; a.number = state === 'pending' ? 0 : 1; a.attemptId = 'attempt'; a.actionId = 'action';
  if (state === 'awaiting-input' || state === 'awaiting-approval') {
    a.question = { id: 'q', prompt: 'Resolve the recorded input', choices: ['A', 'B'],
      target: { hash: 'a'.repeat(64), artifacts: [] } }; s.state = 'waiting';
  }
  return s;
}
function event(s: WorkflowSnapshot, kind: string, body: object = {}): EngineEvent {
  return { schemaVersion: 2, eventId: 'event', subject: s.subject, expectedRevision: s.revision,
    graphHash: plan.graphHash, stageId: 'intake', attemptId: 'attempt', actionId: 'action', kind, ...body } as EngineEvent;
}
for (const row of [
  { from: 'running', kind: 'stage-result', body: { outcome: 'complete', outputs: [], evidence: [] }, want: 'completed', flow: 'active' },
  { from: 'running', kind: 'stage-result', body: { outcome: 'input-required', outputs: [], evidence: [],
    question: { id: 'q', prompt: 'Actual unresolved input', choices: ['answer'], target: { hash: 'a'.repeat(64), artifacts: [] } } }, want: 'awaiting-input', flow: 'waiting' },
  { from: 'awaiting-input', kind: 'decision', body: { decision: 'answer', source: { path: 'user-message.json', sha256: 'a'.repeat(64) } }, want: 'running', flow: 'active' },
  { from: 'running', kind: 'stage-result', body: { outcome: 'failed', outputs: [], evidence: [],
    failure: { kind: 'check', reason: 'Actual failed command', source: { path: 'failed.log', sha256: 'a'.repeat(64) } } }, want: 'failed', flow: 'blocked' },
  { from: 'running', kind: 'stage-result', body: { outcome: 'failed', outputs: [], evidence: [],
    failure: { kind: 'infrastructure', reason: 'Missing required host operation', source: { path: 'failure.json', sha256: 'a'.repeat(64) } } }, want: 'failed', flow: 'active' },
  { from: 'failed', kind: 'decision', body: { decision: 'retry', source: { path: 'remedy.json', sha256: 'a'.repeat(64) } }, want: 'revising', flow: 'active' },
] as const) {
  it(`pure ${row.from}/${row.kind}/${'outcome' in row.body ? row.body.outcome : row.body.decision} yields ${row.want}, never another stage`, () => {
    const s = snapshot(row.from), bytes = JSON.stringify(s);
    const a = { event: event(s, row.kind, row.body), at: '2026-11-07T08:00:00Z', answer: 'A' };
    const result = reduceEvent(work, s, a);
    assert.equal(result.stages.intake.state, row.want); assert.equal(result.state, row.flow);
    assert.equal(JSON.stringify(s), bytes);
    assert.deepEqual(reduceEvent(work, s, a), result);
    assert.equal(result.stages.investigation.state, 'pending');
  });
}
for (const from of ['pending', 'completed', 'skipped', 'awaiting-input', 'awaiting-approval', 'failed']) {
  it(`refuses completion from ${from}`, () => {
    const s = snapshot(from);
    assert.throws(() => reduceEvent(work, s, { event: event(s, 'stage-result', { outcome: 'complete', outputs: [], evidence: [] }),
      at: '2026-11-07T08:00:00Z' }), /running|revising/);
  });
}
it('starts only the emitted exact ticket and preserves a paused running attempt', () => {
  const s = snapshot('pending'), d = nextAction(work, plan, s);
  assert.equal(d.kind, 'run-stage'); if (d.kind !== 'run-stage') assert.fail('action required');
  const e: EngineEvent = { ...event(s, 'start'), attemptId: d.ticket.attemptId, actionId: d.ticket.actionId, ticket: d.ticket, kind: 'start' };
  const started = reduceEvent(work, s, { event: e, at: '2026-11-07T08:00:00Z' });
  assert.equal(started.stages.intake.state, 'running');
  assert.throws(() => reduceEvent(work, s, { event: { ...e, ticket: { ...d.ticket, actionId: 'wrong' } }, at: '2026-11-07T08:00:00Z' }), /exact emitted/);
  const paused = reduceEvent(work, started, { event: event(started, 'pause', { reason: 'Actual pause', source: { path: 'message.json', sha256: 'a'.repeat(64) } }),
    at: '2026-11-07T08:01:00Z' });
  assert.equal(paused.state, 'paused'); assert.equal(paused.stages.intake.state, 'running');
});
it('a complete result with plan tasks left records them and runs the stage again', () => {
  const s = snapshot('running');
  const more = reduceEvent(work, s, { event: event(s, 'stage-result', { outcome: 'complete', outputs: [], evidence: [], tasks: [2] }),
    at: '2026-11-07T08:00:00Z', taskProgress: { completed: [1, 2], remaining: [3] } });
  assert.equal(more.stages.intake.state, 'pending'); assert.deepEqual(more.completedTasks, [1, 2]);
  const d = nextAction(work, plan, more);
  assert.equal(d.kind, 'run-stage'); if (d.kind !== 'run-stage') assert.fail('action required');
  assert.equal(d.stageId, 'intake'); assert.deepEqual(d.completedTasks, [1, 2]);
  const last = reduceEvent(work, s, { event: event(s, 'stage-result', { outcome: 'complete', outputs: [], evidence: [], tasks: [3] }),
    at: '2026-11-07T08:00:00Z', taskProgress: { completed: [1, 2, 3], remaining: [] } });
  assert.equal(last.stages.intake.state, 'completed');
});
it('reopen sends a finished stage and the stages after it back, keeping their history', () => {
  const s = snapshot('completed');
  Object.assign(s.stages.investigation, { state: 'completed', number: 1, attemptId: 'later', actionId: 'later' });
  const r = reduceEvent(work, s, { event: event(s, 'reopen', { reason: 'Tasks remain.' }), at: '2026-11-07T08:00:00Z', taskProgress: { completed: [1], remaining: [] } });
  assert.equal(r.stages.intake.state, 'pending'); assert.equal(r.stages.intake.history.length, 1);
  assert.equal(r.stages.investigation.state, 'pending'); assert.equal(r.stages.investigation.history.length, 1);
  assert.deepEqual(r.completedTasks, [1]);
  const d = nextAction(work, plan, r);
  assert.equal(d.kind === 'run-stage' && d.stageId, 'intake');
});
it('reopen hands its reason to the reopened stage\'s worker', () => {
  const s = snapshot('completed');
  const r = reduceEvent(work, s, { event: event(s, 'reopen', { reason: 'Verification failed: expected 42, got 41.' }), at: '2026-11-07T08:00:00Z' });
  const d = nextAction(work, plan, r);
  assert.equal(d.kind, 'run-stage'); if (d.kind !== 'run-stage') assert.fail('action required');
  assert.deepEqual(d.answers.map(a => a.answer), ['Verification failed: expected 42, got 41.']);
});
it('a reopen reason may span lines, as the person\'s words and a failing log do', () => {
  const s = snapshot('completed'), reason = 'Fix the failing test:\nexpected 42, got 41.';
  assert.equal((parseEvent(event(s, 'reopen', { reason })) as any).reason, reason);
});
it('a check that could not run stays on record but reaches the next worker only when it failed', () => {
  const s = snapshot('completed');
  const result = (outcome: 'fail' | 'could-not-run') => ({ schemaVersion: 2 as const, checkId: 'traceability', definitionHash: 'a'.repeat(64),
    outcome, findings: [], coverage: [], reason: `The check reported ${outcome}.` });
  s.stages.intake.checkResults = [result('could-not-run'), result('fail')];
  s.stages.intake.checks = [{ path: 'check-1.json', sha256: 'a'.repeat(64) }, { path: 'check-2.json', sha256: 'b'.repeat(64) }];
  const d = nextAction(work, plan, s);
  assert.equal(d.kind, 'run-stage'); if (d.kind !== 'run-stage') assert.fail('action required');
  assert.deepEqual(d.advisories?.map(a => a.outcome), ['fail']);
});
it('reopen leaves work alone when a later stage already changed Azure DevOps or git', () => {
  const s = snapshot('completed');
  Object.assign(s.stages.investigation, { state: 'completed', number: 1, attemptId: 'later', actionId: 'later' });
  s.effects.pr = { stageId: 'investigation', status: 'confirmed' } as any;
  assert.throws(() => reduceEvent(work, s, { event: event(s, 'reopen', { reason: 'Redo.' }), at: '2026-11-07T08:00:00Z' }), { code: 'ASDF_ENGINE_REOPEN' });
});
it('a design change asked for in chat sends the HLD back with the person\'s words for its worker', () => {
  const feature = compilePlan('feature', { delivery: 'local' }), featureWork = { ...work, profile: 'feature' } as WorkContext;
  const s = initialSnapshot({ kind: 'work', key: work.key }, { mode: 'profile', compiled: feature, selection: { profile: 'feature', options: { delivery: 'local' } } });
  const proof = (id: string, path: string) => ({ id, type: 'markdown', path: `${work.artifactRoot}\\${path}`, sha256: id.padEnd(64, '0').slice(0, 64) });
  const hld = proof('hld', 'hld.md'), review = proof('design-review', 'design-review.md');
  for (const stage of feature.stages) {
    if (stage.id === 'design-approval') break;
    Object.assign(s.stages[stage.id], { state: 'completed', number: 1, attemptId: stage.id, actionId: stage.id });
  }
  Object.assign(s.artifacts, { hld, 'design-review': review });
  const gate = s.stages['design-approval'];
  Object.assign(gate, { state: 'awaiting-approval', number: 1, attemptId: 'gate', actionId: 'gate',
    question: { id: 'gate-q', prompt: 'Decide on the design.', choices: ['approve', 'change'], target: { hash: 'c'.repeat(64), artifacts: [hld, review] } } });
  s.state = 'waiting';
  const decision = { schemaVersion: 2, eventId: 'change', subject: s.subject, expectedRevision: s.revision, graphHash: feature.graphHash,
    stageId: 'design-approval', attemptId: 'gate', actionId: 'gate', kind: 'decision', decision: 'change',
    source: { path: 'decision.json', sha256: 'd'.repeat(64) } } as EngineEvent;
  const r = reduceEvent(featureWork, s, { event: decision, at: '2026-11-16T16:54:31Z', answer: 'Follow the P1 schema and its PR comments.' });
  assert.equal(r.stages['hld-synthesis'].state, 'revising');
  const d = nextAction(featureWork, feature, r);
  assert.equal(d.kind === 'run-stage' && d.stageId, 'hld-synthesis');
  if (d.kind !== 'run-stage') assert.fail('the HLD is revised next');
  assert.deepEqual(d.answers.map(x => [x.questionId, x.answer]), [['gate-q', 'Follow the P1 schema and its PR comments.']]);
});
