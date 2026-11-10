// An open PR adopted from earlier ASDF work carries only its remaining stages.
// PR review and merge must not demand engine records for stages that ran
// before adoption, and a repair commit is re-tested on its new HEAD before merge.
// A PR change, observed PR feedback or recorded pr-feedback work goes to the PR
// repair worker, never back to the same question or to delivery.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { git, proofFixture, independentNodeTests, REPO } from './helpers.ts';
import { localPRFixture } from './task7-helpers.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';
import { prepareController } from '../scripts/lib/controller.ts';
import { loadWorkflow } from '../scripts/lib/engine.ts';
import { graphHash } from '../scripts/lib/engineTransitions.ts';
import { resolveWork } from '../scripts/lib/work.ts';

let sequence = 0;
const repository = { org: 'contoso', project: 'Storage', name: 'Storage' };
function cli(root: string, operation: string, input?: unknown, flags: string[] = []) {
  const args = ['engine', operation, ...flags];
  if (input !== undefined) args.push('-File', proofFixture(root, `adopted-${++sequence}.json`, input).path);
  const r = spawnSync(process.execPath, [join(REPO, 'asdf.js'), ...args], { cwd: REPO, env: process.env, encoding: 'utf8' });
  return { code: r.status, json: JSON.parse(r.stdout || '{}') };
}
function adopted(stage = 'pr-open') {
  const f = localPRFixture();
  if (stage !== 'pr-open') writeFileSync(join(f.root, 'work.json'), JSON.stringify({ ...f.record, lifecycle: { stage, resumeStage: null } }));
  const work = resolveWork(f.key);
  independentNodeTests(() => runBaseline(work, '', 'node --version'));
  proofFixture(f.root, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['--version'] }, timeoutMs: 30000, result: 'exit-code' },
  ] });
  const subject = { kind: 'work' as const, key: f.key };
  return { ...f, work, subject, next: () => cli(f.root, 'next', undefined, ['-Work', f.key]).json };
}
function observeAt(f: ReturnType<typeof adopted>, head: string, pr: Record<string, unknown> = {}) {
  const s = cli(f.root, 'status', undefined, ['-Work', f.key]).json;
  const source = proofFixture(f.root, `pr-observation-${++sequence}.json`, { schemaVersion: 2, kind: 'provider-observation',
    subject: f.subject, provider: 'ado', target: { repository, prId: 71 }, revision: sequence,
    observedAt: new Date().toISOString(), complete: true,
    signals: { pr: { id: 71, repository, head, status: 'active', reviewers: [{ id: 'actual-reviewer', vote: 10, isRequired: true }],
      policies: [{ id: 'actual-policy', status: 'approved', required: true }], build: 'succeeded', threads: [],
      mergeConflicts: false, mergeCommit: null, ...pr } } });
  return cli(f.root, 'observe', { schemaVersion: 2, eventId: `pr-observed-${sequence}`, subject: s.subject,
    expectedRevision: s.revision, graphHash: s.graphHash, stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow',
    kind: 'observation', source });
}
const approveAt = (f: ReturnType<typeof adopted>, head: string) => observeAt(f, head);
function bound(f: ReturnType<typeof adopted>, kind: string, body: object) {
  const s = loadWorkflow(resolveWork(f.key)).snapshot, a = s.stages['pr-review'];
  return { schemaVersion: 2, eventId: `${kind}-${++sequence}`, subject: f.subject, expectedRevision: s.revision,
    graphHash: graphHash(s.plan), stageId: 'pr-review', attemptId: a.attemptId, actionId: a.actionId, kind, ...body };
}
function requestChange(f: ReturnType<typeof adopted>, text: string) {
  const a = loadWorkflow(resolveWork(f.key)).snapshot.stages['pr-review'];
  const source = proofFixture(f.root, `pr-change-${++sequence}.json`, { schemaVersion: 2, kind: 'human-decision',
    subject: f.subject, questionId: a.question!.id, targetHash: a.question!.target.hash, decision: 'change', answer: text,
    source: { kind: 'host-message', role: 'user', sessionId: 'fixture-session', messageId: `message-${sequence}`,
      text, observedAt: new Date().toISOString() } });
  return cli(f.root, 'decide', bound(f, 'decision', { decision: 'change', source }));
}
const head = (f: ReturnType<typeof adopted>) => git('-C', f.ctx.workspace, 'rev-parse', 'HEAD');

it('an adopted open PR starts review and merges without stages that ran before adoption', () => {
  const f = adopted();
  assert.equal(f.next().stageId, 'pr-review');
  const review = prepareController(f.subject);
  assert.equal(review.status, 'question', JSON.stringify(review));
  const approved = approveAt(f, head(f));
  assert.equal(approved.code, 0, JSON.stringify(approved));
  const merge = f.next();
  assert.equal(merge.stageId, 'merge');
  const started = cli(f.root, 'start', merge.ticket);
  assert.equal(started.code, 0, `an unchanged adopted PR needs no new local run: ${JSON.stringify(started)}`);
});
it('a repair on an adopted PR moves its approval to the new HEAD and is re-tested before merge', () => {
  const f = adopted();
  assert.equal(prepareController(f.subject).status, 'question');
  writeFileSync(join(f.ctx.workspace, 'source.txt'), 'repaired after review feedback\n');
  git('-C', f.ctx.workspace, 'commit', '-qam', 'Repair review feedback');
  const approved = approveAt(f, head(f));
  assert.equal(approved.code, 0, `votes observed on the repaired head approve it: ${JSON.stringify(approved)}`);
  const merge = f.next();
  assert.equal(merge.stageId, 'merge');
  const untested = cli(f.root, 'start', merge.ticket);
  assert.equal(untested.code, 1);
  assert.equal(untested.json.error, 'ASDF_ENGINE_TEST_REQUIRED');
  const prepared = prepareController(f.subject, undefined, { effect: async () => { throw new Error('not invoked here'); } });
  assert.equal(prepared.status, 'prepared', 'the controller runs the repository checks on the new HEAD itself');
  assert.equal(prepared.invocation.ticket.stageId, 'merge');
});
it('a PR change dispatches the PR repair worker, whose report returns the gate to the PR votes at the new HEAD', () => {
  const f = adopted();
  assert.equal(prepareController(f.subject).status, 'question');
  const changed = requestChange(f, 'Rename the private catalog fields.');
  assert.equal(changed.code, 0, JSON.stringify(changed));
  const repair = f.next();
  assert.equal(repair.kind, 'run-stage', `a change must not ask the same question again: ${JSON.stringify(repair)}`);
  assert.equal(repair.stageId, 'pr-review');
  assert.equal(repair.worker.agent, 'asdf:receiving-code-review');
  assert.deepEqual(repair.outputs, [], 'the PR approval record is the engine\'s, not the worker\'s');
  assert.equal(repair.answers.at(-1).answer, 'Rename the private catalog fields.');
  assert.ok(!repair.checks.some((c: { id: string }) => c.id === 'pr-policy'), 'PR votes and policies gate approval and merge, not the repair');
  const prepared = prepareController(f.subject, undefined, { executeInstructions: async () => { throw new Error('not invoked here'); } });
  assert.equal(prepared.status, 'prepared', `the repair worker passes preflight: ${JSON.stringify(prepared)}`);
  assert.equal(prepared.invocation.ticket.stageId, 'pr-review');
  writeFileSync(join(f.ctx.workspace, 'source.txt'), 'renamed private fields\n');
  git('-C', f.ctx.workspace, 'commit', '-qam', 'Rename private fields');
  const reported = cli(f.root, 'report', bound(f, 'stage-result', { outcome: 'ready-for-approval', outputs: [], evidence: [] }));
  assert.equal(reported.code, 0, JSON.stringify(reported));
  const waiting = f.next();
  assert.equal(waiting.kind, 'wait');
  assert.equal(waiting.stageId, 'pr-review');
  const approved = approveAt(f, head(f));
  assert.equal(approved.code, 0, `votes on the repaired head approve it: ${JSON.stringify(approved)}`);
  assert.equal(f.next().stageId, 'merge');
});
it('a second repair round starts without demanding a test run the repair has not made yet', () => {
  const f = adopted();
  assert.equal(prepareController(f.subject).status, 'question');
  assert.equal(requestChange(f, 'First round.').code, 0);
  assert.equal(cli(f.root, 'start', f.next().ticket).code, 0);
  writeFileSync(join(f.ctx.workspace, 'source.txt'), 'first repair\n');
  git('-C', f.ctx.workspace, 'commit', '-qam', 'First repair');
  assert.equal(cli(f.root, 'report', bound(f, 'stage-result', { outcome: 'ready-for-approval', outputs: [], evidence: [] })).code, 0);
  assert.equal(requestChange(f, 'Second round.').code, 0);
  const second = cli(f.root, 'start', f.next().ticket);
  assert.equal(second.code, 0, JSON.stringify(second));
});
it('PR feedback observed while the PR waits dispatches the repair worker instead of asking again', () => {
  const f = adopted();
  assert.equal(prepareController(f.subject).status, 'question');
  const observed = observeAt(f, head(f), { reviewers: [{ id: 'actual-reviewer', vote: 0, isRequired: true }],
    threads: [{ id: 5, status: 'active', lastComment: { id: 9, text: 'Please rename this field.', author: 'Reviewer' } }] });
  assert.equal(observed.code, 0, JSON.stringify(observed));
  const repair = f.next();
  assert.equal(repair.kind, 'run-stage', JSON.stringify(repair));
  assert.equal(repair.stageId, 'pr-review');
});
it('work recorded mid-repair before the engine existed starts with its PR repair worker', () => {
  const f = adopted('pr-feedback');
  const repair = f.next();
  assert.equal(repair.kind, 'run-stage', JSON.stringify(repair));
  assert.equal(repair.stageId, 'pr-review');
});
