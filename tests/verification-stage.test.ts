// Verification is ASDF's own step: it runs the work's recorded build and test
// commands itself, reuses a passing run at the same HEAD, notes a check that
// cannot run and sends a real failure back to implementation.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { runControllerCli } from '../scripts/lib/controller.ts';
import { loadWorkflow, runEngine } from '../scripts/lib/engine.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { git, newFolder, newRepoWithTwoCommits, proofFixture } from './helpers.ts';

let sequence = 0;
const NATIVE = { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose', terminal: 'synchronous' };
const node = (script: string, timeoutMs = 60000) => ({ command: { executable: process.execPath, args: ['-e', script] }, timeoutMs });
function engine(operation: string, ...args: string[]) {
  const r = runEngine([operation, ...args]);
  assert.equal(r.exitCode, 0, r.output);
  return JSON.parse(r.output);
}
async function controller(operation: string, input: unknown) {
  const r = await runControllerCli([operation, '-Json', JSON.stringify(input)]);
  assert.equal(r.exitCode, 0, r.output);
  return JSON.parse(r.output);
}
function finish(f: ReturnType<typeof fixture>, stageId?: string) {
  const d = engine('next', '-Work', f.work.key);
  if (stageId) assert.equal(d.stageId, stageId);
  const started = engine('start', '-Json', JSON.stringify(d.ticket));
  const outputs = d.outputs.filter((o: any) => o.type !== 'approval').map((o: any) => proofFixture(f.work.artifactRoot, o.relativePath,
    o.id === 'implementation' ? { schemaVersion: 2, tasks: [1] } : `# ${o.id}\nThe bounded answer.\n`));
  const t = started.ticket ?? d.ticket;
  engine('report', '-Json', JSON.stringify({ schemaVersion: 2, eventId: `done-${++sequence}`, subject: t.subject,
    expectedRevision: loadWorkflow(f.work).snapshot.revision, graphHash: t.graphHash, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, kind: 'stage-result', outcome: 'complete', outputs, evidence: [] }));
}
function fixture(build: ReturnType<typeof node> | null, test: ReturnType<typeof node> | null) {
  const root = newFolder('verification-stage');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  const { repo } = newRepoWithTwoCommits();
  git('-C', repo, 'switch', '-qc', 'user/jdoe/verify');
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  const created = createLocalWork({ title: 'Return the bounded answer', profile: 'express', workspacePath: repo, delivery: 'local' });
  recordWorkCheckout(created, repo, 'Fixture checkout');
  const work = resolveWork(created.key), subject = { kind: 'work' as const, key: work.key };
  if (build && test) proofFixture(work.artifactRoot, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy',
    checks: [{ id: 'build', ...build }, { id: 'test', ...test }] });
  engine('open', '-Json', JSON.stringify({ eventId: `open-${++sequence}`, work: work.key, selection: { profile: 'express', options: { delivery: 'local' } } }));
  const f = { root, repo, work, subject };
  while (engine('next', '-Work', work.key).stageId !== 'verification') finish(f);
  return f;
}
const snapshot = (f: ReturnType<typeof fixture>) => loadWorkflow(resolveWork(f.work.key)).snapshot;
const record = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.work.artifactRoot, 'verification.json'), 'utf8'));

it('runs the recorded build and tests itself, with no worker, and moves on to self-review', async () => {
  const f = fixture(node('process.exit(0)'), node('console.log("1 passing")'));
  writeFileSync(join(f.repo, 'app.js'), '// na\u00efve\nexport const answer = 42;\n', 'utf8');
  git('-C', f.repo, 'add', '.'); git('-C', f.repo, 'commit', '-qm', 'implementation');
  const prepared = await controller('prepare', { subject: f.subject, native: NATIVE });
  assert.notEqual(prepared.status, 'prepared', 'no worker is prepared for verification');
  assert.match(prepared.next.command, /controller verify -Json$/);
  const r = await controller('verify', { subject: f.subject });
  assert.equal(r.verification.outcome, 'pass');
  assert.equal(r.directive.stageId, 'self-review');
  assert.equal(snapshot(f).stages.verification.state, 'completed');
  const v = record(f);
  assert.deepEqual(v.commands.map((c: any) => [c.id, c.outcome]), [['build', 'pass'], ['test', 'pass']]);
  assert.deepEqual(v.repositoryChecks.findings.map((x: any) => `${x.rule} ${x.path}:${x.line}`), ['non-ascii app.js:1']);
  assert.ok(v.notes.some((n: string) => /non-ASCII/.test(n)), 'a repository-rule finding is a note, not a failure');
});

it('a second verification at the same HEAD reuses the passing run instead of running the build again', async () => {
  const f = fixture(node('process.exit(0)'), node('process.exit(0)'));
  await controller('verify', { subject: f.subject });
  const runs = Object.keys(snapshot(f).checkRuns ?? {}).length;
  engine('reopen', '-Work', f.work.key, '-Json', JSON.stringify({ stageId: 'verification', reason: 'Check again.' }));
  const r = await controller('verify', { subject: f.subject });
  assert.equal(r.verification.outcome, 'pass');
  assert.ok(record(f).reused, 'the record names the run it reused');
  assert.equal(Object.keys(snapshot(f).checkRuns ?? {}).length, runs);
});

it('a check that cannot start is tried once more, then noted, and the work moves on to the PR', async () => {
  const missing = { command: { executable: join(newFolder('no-tool'), 'missing-tool.exe'), args: [] }, timeoutMs: 60000 };
  const f = fixture(node('process.exit(0)'), missing);
  const r = await controller('verify', { subject: f.subject });
  assert.equal(r.verification.outcome, 'not-verified');
  assert.equal(r.directive.stageId, 'self-review');
  assert.equal(Object.keys(snapshot(f).checkRuns ?? {}).length, 2, 'tried twice');
  assert.ok(record(f).notes.some((n: string) => /Not verified locally/.test(n)));
});

it('a check that times out is noted at once, without waiting through it a second time', async () => {
  const f = fixture(node('process.exit(0)'), node('setTimeout(() => {}, 20000)', 500));
  const r = await controller('verify', { subject: f.subject });
  assert.equal(r.verification.outcome, 'not-verified');
  assert.equal(r.directive.stageId, 'self-review');
  assert.equal(Object.keys(snapshot(f).checkRuns ?? {}).length, 1, 'run once');
  assert.ok(record(f).notes.some((n: string) => /Not verified locally.*timed out/.test(n)));
});

it('with no verification configured, runs the build and test commands the baseline recorded', async () => {
  const f = fixture(null, null);
  const quoted = JSON.stringify(process.execPath);
  writeFileSync(join(f.work.artifactRoot, 'baseline.json'), JSON.stringify({ buildCommand: `${quoted} -e "console.log('built')"`,
    testCommand: `${quoted} -e "console.log('tested')"`, exitCode: 0, passed: true }), 'utf8');
  const r = await controller('verify', { subject: f.subject });
  assert.equal(r.verification.outcome, 'pass');
  assert.deepEqual(record(f).commands.map((c: any) => [c.id, c.outcome]), [['build', 'pass'], ['test', 'pass']]);
  assert.match(record(f).commands[1].command, /tested/);
});

it('a real test failure goes back to implementation with its output, and after two repairs the person decides', async () => {
  const f = fixture(node('process.exit(0)'), node('console.log("expected 42, got 41"); process.exit(1)'));
  for (const round of [1, 2]) {
    const r = await controller('verify', { subject: f.subject });
    assert.equal(r.verification.outcome, 'fail');
    assert.equal(r.directive.kind, 'run-stage', `round ${round}`);
    assert.equal(r.directive.stageId, 'implementation');
    assert.ok(r.directive.answers.some((a: any) => /expected 42, got 41/.test(a.answer)), 'the worker gets the failure output');
    finish(f, 'implementation');
  }
  const last = await controller('verify', { subject: f.subject });
  assert.equal(last.directive.kind, 'blocked');
  assert.ok(last.next.ask, 'the person is asked whether to retry');
});
