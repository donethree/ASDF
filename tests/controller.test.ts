// Public controller journeys use the actual engine, Git, configured checks and
// executable host fixture. No provider, model, scheduler or native session runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';
import { independentNodeTests, newFolder, newRepoWithTwoCommits, git, proofFixture, REPO, newContext, providerSnapshotFixture } from './helpers.ts';
import { newItem, itemPath } from '../scripts/lib/itemStore.ts';

let sequence = 0;
const NATIVE = { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose', terminal: 'synchronous' };
function cli(root: string, args: string[], input?: unknown) {
  if (args[0] === 'controller' && args[1] === 'prepare' && !args.includes('-Adapter')) input = { native: NATIVE, ...(input as object) };
  const file = input === undefined ? [] : ['-File', proofFixture(root, `input-${++sequence}.json`, input).path];
  const result = independentNodeTests(() => spawnSync(process.execPath, [join(REPO, 'asdf.js'), ...args, ...file],
    { cwd: REPO, env: process.env, encoding: 'utf8' }));
  return { code: result.status, json: JSON.parse(result.stdout || '{}'), error: result.stderr };
}
function fixture(profile: 'feature' | 'bugfix' | 'refactor' | 'express', checkout = true, supplemental = true, delivery: 'local' | 'pr' = 'local') {
  const root = newFolder('controller');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  const { repo, base } = newRepoWithTwoCommits();
  if (delivery === 'pr') git('-C', repo, 'remote', 'add', 'origin', 'https://dev.azure.com/contoso/Storage/_git/Storage');
  git('-C', repo, 'switch', '-qc', 'user/jdoe/controller');
  proofFixture(repo, 'app.js', 'export const answer = 42;\n');
  proofFixture(repo, 'acceptance.test.js', "import { test } from 'node:test';import assert from 'node:assert/strict';import { answer } from './app.js';test('bounded answer',()=>assert.equal(answer,42));\n");
  proofFixture(repo, 'package.json', { type: 'module', scripts: { test: 'node --test acceptance.test.js', typecheck: 'node --check app.js' } });
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'Actual acceptance fixture');
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  let work = createLocalWork({ title: 'Return the bounded answer', profile, workspacePath: repo, delivery });
  if (checkout) recordWorkCheckout(work, repo, 'Existing authorized fixture checkout');
  work = resolveWork(work.key);
  if (checkout) independentNodeTests(() => runBaseline(work, '', 'npm test', 'npm run typecheck'));
  const facts: Record<string, unknown> = {};
  for (const [name, value] of Object.entries({ breakdownRequired: false, contractAffected: profile === 'feature' && supplemental,
    nfrAffected: profile === 'feature' && supplemental, outcomeClear: true, acceptanceClear: true, smallIndependent: true,
    crossRepository: false, contractDesignRequired: false, migrationRequired: false, newDependency: false,
    nfrDecisionRequired: false, securityDesignRequired: false, repositoryUnderstood: true,
    verificationUnderstood: true, sourceOfTruthUnderstood: true, governingDesignRequired: false, implementationRequested: true })) {
    const proof = proofFixture(work.artifactRoot, `evidence/fact-${name}.json`, { schemaVersion: 2, kind: 'fact',
      workKey: work.key, fact: name, value, source: { kind: 'host-message', sessionId: 'fixture-native',
        messageId: 'fixture-original-request', role: 'user', text: 'Implement exactly the bounded answer.',
        observedAt: '2026-11-08T10:00:00Z' } });
    facts[name] = { value, evidence: [proof.path] };
  }
  const opened = cli(root, ['engine', 'open'], { eventId: `open-${++sequence}`, work: work.key,
    selection: { profile, options: { delivery, facts } } });
  assert.equal(opened.code, 0, JSON.stringify(opened));
  const selected = cli(root, ['controller', 'select-session'], { subject: { kind: 'work', key: work.key },
    observation: { sessionId: 'fixture-native', timestamp: Date.now(), cwd: repo, prompt: 'Continue this exact bounded ASDF work.' } });
  assert.equal(selected.code, 0, JSON.stringify(selected));
  return { root, repo, base, work };
}
const ADAPTER = join(REPO, 'tests', 'fixtures', 'controller-host.ts');

for (const profile of ['feature', 'bugfix', 'refactor', 'express'] as const) {
  it(`public ${profile} follows engine stages, real verification and retained local delivery`, () => {
    const f = fixture(profile, false), stages: string[] = [];
    for (let count = 0; count < 30; count++) {
      const result = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject: { kind: 'work', key: f.work.key }, base: f.base });
      assert.equal(result.code, 0, JSON.stringify(result));
      const value = result.json;
      if (value.status === 'done') {
        assert.equal(value.directive.outcome, 'reviewed-local-branch');
        break;
      }
      if (value.status === 'question') {
        assert.notEqual(profile, 'express', 'Express must not acquire a mini-plan gate');
        assert.equal(value.directive.stageId, 'design-approval');
        const capture = cli(f.root, ['controller', 'capture-user'], {
          sessionId: 'fixture-native', timestamp: '2026-11-08T10:01:00Z', cwd: f.repo, prompt: 'Approve this exact complete design.',
        });
        assert.equal(capture.code, 0, JSON.stringify(capture));
        const decision = cli(f.root, ['controller', 'respond'], { subject: value.directive.subject,
          questionId: value.directive.questionId, targetHash: value.directive.target.hash, decision: 'approve', answer: 'approve',
          capture: capture.json.proof });
        assert.equal(decision.code, 0, JSON.stringify(decision));
        continue;
      }
      assert.equal(value.status, 'reported', JSON.stringify(value));
      stages.push(value.stageId);
    }
    const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'work.json'), 'utf8'));
    assert.equal(state.lifecycle.stage, 'done');
    assert.equal(state.delivery.deliveryOutcome, 'reviewed-local-branch');
    assert.equal(git('-C', f.repo, 'branch', '--show-current'), 'user/jdoe/controller');
    assert.ok(existsSync(join(f.repo, 'app.js')));
    assert.ok(stages.includes('verification') && stages.includes('self-review'));
    if (profile === 'express') assert.equal(existsSync(join(f.work.artifactRoot, 'hld.md')), false);
    if (profile === 'feature') {
      assert.ok(stages.includes('contract-requirements') && stages.includes('nfr-design'));
      assert.ok(existsSync(join(f.work.artifactRoot, 'design', 'contract-design.md')));
    }
  });
}

it('public prepare records once, loads selected context, and cannot redispatch an unfinished worker', () => {
  const f = fixture('express');
  const input = { subject: { kind: 'work', key: f.work.key } };
  const first = cli(f.root, ['controller', 'prepare'], input);
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.json.status, 'prepared');
  assert.ok(first.json.invocation.context.length);
  assert.equal(first.json.invocation.cli.script, join(REPO, 'asdf.js'));
  const second = cli(f.root, ['controller', 'prepare'], input);
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(second.json.status, 'wait');
  assert.equal(second.json.directive.stageId, 'intake');
});

it('no-item local enrollment is public and canonical request replay creates no second work', () => {
  const root = newFolder('controller-intake');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [] });
  const open = cli(root, ['engine', 'open'], { eventId: `local-open-${++sequence}`, request: {
    title: 'Design locally', tracking: 'local', selection: { profile: 'feature', options: { delivery: 'local' } } } });
  assert.equal(open.code, 0, JSON.stringify(open));
  const subject = open.json.directive.subject;
  const result = cli(root, ['controller', 'run'], { subject });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.json.status, 'run-stage', JSON.stringify(result.json));
  assert.equal(result.json.workKey, `local:${subject.id}`);
  const replay = cli(root, ['controller', 'run'], { subject });
  assert.equal(replay.code, 0, JSON.stringify(replay));
  assert.equal(replay.json.workKey, result.json.workKey, JSON.stringify(replay.json));
  assert.equal(readdirSync(join(root, 'context', 'local')).length, 1);
});

it('documented postToolUse captures general-purpose returns without inventing native message IDs', () => {
  const f = fixture('express');
  const p = cli(f.root, ['controller', 'prepare'], { subject: { kind: 'work', key: f.work.key } });
  assert.equal(p.code, 0, JSON.stringify(p));
  const i = p.json.invocation;
  const output = proofFixture(f.work.artifactRoot, 'request.json', { schemaVersion: 2, kind: 'scoped-request', scope: 'Keep the bounded answer.' });
  const result = JSON.stringify({ outcome: 'complete', outputs: [output], evidence: [], indexes: [] });
  const captured = cli(f.root, ['controller', 'capture-tool'], {
    sessionId: 'fixture-native', timestamp: Date.now(), cwd: f.repo, toolName: 'task',
    toolArgs: { agent_type: 'general-purpose', prompt: `${p.json.captureMarker}\n${p.json.invocationMarker}\nRead the supplied current invocation.` },
    toolResult: { resultType: 'success', textResultForLlm: result },
  });
  assert.equal(captured.code, 0, JSON.stringify(captured));
  const raw = JSON.parse(readFileSync(captured.json.proof.path, 'utf8'));
  assert.equal(raw.result.text, result);
  assert.equal(raw.result.nativeMessageId, undefined);
  assert.equal(raw.original.payload.toolArgs.agent_type, 'general-purpose');
  const completed = cli(f.root, ['controller', 'reconcile'], { subject: i.ticket.subject });
  assert.equal(completed.code, 0, JSON.stringify(completed));
  assert.equal(completed.json.status, 'reported');
  assert.equal(completed.json.directive.stageId, 'investigation');
});

it('selected named replacements fail explicitly without the exact host worker instead of running built-ins', () => {
  const f = fixture('express');
  const skill = proofFixture(f.root, 'selected.md', '# Custom intake\nExecute only the custom intake contract.\n');
  const harness = proofFixture(f.root, 'harness.json', { schemaVersion: 2, id: 'team', extends: 'asdf',
    stageOverrides: { intake: { mode: 'replace', agent: 'team:only-intake', skills: ['team:only-skill'] } } });
  const snapshot = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  const selection = snapshot.plan.selection;
  selection.options.harness = { selection: 'harness.json', root: f.root };
  selection.options.capabilities = { agents: { 'team:only-intake': { available: true } },
    skills: { 'team:only-skill': { available: true, path: 'selected.md', root: f.root } } };
  const revised = cli(f.root, ['engine', 'compile'], { eventId: `custom-${++sequence}`, work: f.work.key,
    expectedRevision: snapshot.revision, selection });
  assert.equal(revised.code, 0, JSON.stringify(revised));
  const result = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject: snapshot.subject, base: f.base });
  assert.equal(result.code, 1);
  assert.equal(result.json.error, 'ASDF_CONTROLLER_CAPABILITY');
  assert.match(result.json.message, /team:only-intake/);
  assert.equal(existsSync(join(f.work.artifactRoot, 'request.json')), false);
  assert.ok(skill.sha256 && harness.sha256);
});

it('applied report observation failure is retained and recovery never repeats the completed worker', () => {
  const f = fixture('express'), subject = { kind: 'work', key: f.work.key };
  const result = cli(f.root, ['controller', 'run', '-Adapter', join(REPO, 'tests', 'fixtures', 'controller-status-failure.ts')], { subject, base: f.base });
  assert.equal(result.code, 1);
  assert.equal(result.json.error, 'ASDF_ENGINE_OBSERVATION_FAILED');
  assert.equal(result.json.operationApplied, true);
  const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.equal(state.revision, result.json.result.revision);
  assert.equal(state.stages.intake.state, 'completed');
  const recovered = cli(f.root, ['controller', 'reconcile', '-Adapter', ADAPTER], { subject });
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.json.directive.stageId, 'investigation');
  assert.equal(JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8')).stages.investigation.state, 'pending');
});

it('public classification creates fresh facts only for an existing canonical work key', () => {
  const f = fixture('express'), subject = { kind: 'work', key: f.work.key };
  const captured = cli(f.root, ['controller', 'capture-user'], { sessionId: 'fixture-native', timestamp: Date.now(),
    cwd: f.repo, prompt: 'Implement exactly the bounded answer; no new contracts or dependencies.' });
  assert.equal(captured.code, 0, JSON.stringify(captured));
  const result = cli(f.root, ['controller', 'classify'], { subject, values: { contractAffected: false, nfrAffected: false },
    capture: captured.json.proof });
  assert.equal(result.code, 0, JSON.stringify(result));
  const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  const proof = state.plan.compiled.facts.contractAffected.evidence[0];
  const fact = JSON.parse(readFileSync(proof, 'utf8'));
  assert.equal(fact.workKey, f.work.key);
  assert.equal(fact.source.messageIdSource, 'observer');
  assert.ok(existsSync(fact.source.capture.path));
  const bad = cli(f.root, ['controller', 'classify'], { subject: { kind: 'work', key: 'local:00000000-0000-4000-a000-000000000000' },
    values: { contractAffected: false }, capture: captured.json.proof });
  assert.equal(bad.code, 1);
});

it('public native mapping uses the captured sessionStart ID and in-session handoff stays command-only', () => {
  const f = fixture('express'), subject = { kind: 'work', key: f.work.key };
  const native = 'cafecafe-0000-4000-a000-000000000001', home = join(f.root, 'copilot-home');
  process.env.COPILOT_HOME = home;
  proofFixture(home, join('session-state', native, 'events.jsonl'), '{"type":"session.start"}\n');
  const captured = cli(f.root, ['controller', 'capture-session'], { sessionId: native, timestamp: Date.now(), cwd: f.repo, source: 'resume' });
  assert.equal(captured.code, 0, JSON.stringify(captured));
  const mapped = cli(f.root, ['controller', 'bind-session'], { subject, threadId: null, capture: captured.json.proof });
  assert.equal(mapped.code, 0, JSON.stringify(mapped));
  const catalog = cli(f.root, ['session-catalog']);
  assert.equal(catalog.code, 0, JSON.stringify(catalog));
  const row = catalog.json.rows.find((r: any) => r.nativeSessionId === native);
  assert.equal(row.availability, 'verified');
  const result = cli(f.root, ['controller', 'session-handoff'], { selection: row.selection });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.json.status, 'command-only');
  assert.equal(result.json.switched, false);
  assert.match(result.json.command, new RegExp(native));
});

it('a stage-worker human receipt is refused instead of entering the authority evidence list', () => {
  const f = fixture('express');
  const result = cli(f.root, ['controller', 'run', '-Adapter', join(REPO, 'tests', 'fixtures', 'controller-worker-receipt.ts')],
    { subject: { kind: 'work', key: f.work.key }, base: f.base });
  assert.equal(result.code, 1);
  assert.equal(result.json.error, 'ASDF_CONTROLLER_WORKER_AUTHORITY');
  const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.equal(Object.keys(state.approvals).length, 0);
  assert.equal(state.stages.intake.state, 'running');
});

it('the exact selected custom worker actually executes through the public host bridge', () => {
  const f = fixture('express');
  proofFixture(f.root, 'selected.md', '# Custom instructions\nProduce the selected request only.\n');
  proofFixture(f.root, 'harness.json', { schemaVersion: 2, id: 'team', extends: 'asdf', stageOverrides: {
    intake: { mode: 'replace', agent: 'team:only-intake', skills: ['team:only-skill'] } } });
  const snapshot = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  const selection = snapshot.plan.selection;
  selection.options.harness = { selection: 'harness.json', root: f.root };
  selection.options.capabilities = { agents: { 'team:only-intake': { available: true } },
    skills: { 'team:only-skill': { available: true, path: 'selected.md', root: f.root } } };
  const revised = cli(f.root, ['engine', 'compile'], { eventId: `custom-success-${++sequence}`, work: f.work.key,
    expectedRevision: snapshot.revision, selection });
  assert.equal(revised.code, 0, JSON.stringify(revised));
  const result = cli(f.root, ['controller', 'run', '-Adapter', join(REPO, 'tests', 'fixtures', 'controller-custom-host.ts')], { subject: snapshot.subject });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(JSON.parse(readFileSync(join(f.work.artifactRoot, 'request.json'), 'utf8')).executedWorker, 'team:only-intake');
  assert.equal(result.json.directive.stageId, 'investigation');
});

it('a required actual command failure cannot become reviewed local delivery or rerun its worker', () => {
  const f = fixture('express'), subject = { kind: 'work', key: f.work.key };
  const policy = JSON.parse(readFileSync(join(f.repo, 'package.json'), 'utf8'));
  policy.scripts.test = 'node -e "process.exit(7)"';
  proofFixture(f.repo, 'package.json', policy);
  let failure;
  for (let count = 0; count < 8; count++) {
    const result = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base });
    assert.equal(result.code, 0, JSON.stringify(result));
    if (result.json.directive?.kind === 'blocked') { failure = result; break; }
  }
  assert.ok(failure);
  assert.equal(failure.json.directive.kind, 'blocked');
  const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.equal(state.stages.implementation.state, 'failed');
  const proof = Object.values(state.checkRuns)[0] as any;
  assert.equal(JSON.parse(readFileSync(proof.path, 'utf8')).runs[0].exitCode, 7);
  const replay = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base });
  assert.equal(replay.json.status, 'blocked');
  assert.notEqual(JSON.parse(readFileSync(join(f.work.artifactRoot, 'work.json'), 'utf8')).lifecycle.stage, 'done');
});

it('scope preparation retains the exact historical provider snapshot before producing acceptance sections', () => {
  const f = fixture('express'), subject = { kind: 'work', key: f.work.key };
  const original = '# Original provider snapshot\r\nDescription and provider revision 18, as originally observed.\r\n';
  proofFixture(f.work.artifactRoot, 'item.md', original);
  assert.equal(cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base }).code, 0);
  assert.equal(cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base }).code, 0);
  const prepared = cli(f.root, ['controller', 'prepare'], { subject, base: f.base });
  assert.equal(prepared.code, 0, JSON.stringify(prepared));
  const directory = join(f.work.artifactRoot, 'evidence', 'history');
  assert.ok(existsSync(directory));
  const preserved = readdirSync(directory).filter(n => n.endsWith('.bytes'));
  assert.equal(preserved.length, 1);
  assert.equal(readFileSync(join(directory, preserved[0]), 'utf8'), original);
  assert.equal(readFileSync(join(f.work.artifactRoot, 'item.md'), 'utf8'), original);
});

it('full local design review and approval do not require an implementation checkout or baseline', () => {
  const f = fixture('feature', false, false), subject = { kind: 'work', key: f.work.key };
  let question;
  for (let count = 0; count < 10; count++) {
    const result = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base });
    assert.equal(result.code, 0, JSON.stringify(result));
    if (result.json.status === 'question') { question = result.json; break; }
  }
  assert.ok(question);
  assert.equal(question.directive.stageId, 'design-approval');
  assert.equal(resolveWork(f.work.key).repository!.checkout, null);
  assert.equal(existsSync(join(f.work.artifactRoot, 'baseline.json')), false);
});

it('the selected checkout worker can record a real checkout and baseline before implementation entry', () => {
  const f = fixture('express', false, false), subject = { kind: 'work', key: f.work.key };
  let next;
  for (let count = 0; count < 5; count++) {
    const result = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base });
    assert.equal(result.code, 0, JSON.stringify(result));
    next = result.json.directive;
    if (next.stageId === 'implementation') break;
  }
  assert.equal(next.stageId, 'implementation');
  assert.equal(resolveWork(f.work.key).repository!.checkout!.codeRoot, f.repo);
  assert.ok(existsSync(join(f.work.artifactRoot, 'baseline.json')));
  const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.equal(state.stages.checkout.state, 'completed');
  assert.equal(state.stages.implementation.state, 'pending');
});

it('public ADO PR delivery takes the PR read at face value and records the merge only when a read shows it completed', () => {
  const f = fixture('express', false, false, 'pr'), subject = { kind: 'work', key: f.work.key };
  const adapter = join(REPO, 'tests', 'fixtures', 'controller-pr-host.ts');
  const check = (pr: Record<string, unknown>) => cli(f.root, ['controller', 'check'], { subject, signals: { pr: { id: 404, ...pr } } });
  let done = false, reviews = 0, scheduleId = 0;
  for (let count = 0; count < 30 && !done; count++) {
    const result = cli(f.root, ['controller', 'run', '-Adapter', adapter], { subject, base: f.base });
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.notEqual(result.json.directive?.kind, 'error', JSON.stringify(result.json.directive));
    if (result.json.status === 'done') {
      assert.equal(result.json.directive.outcome, 'merged'); done = true; break;
    }
    if (result.json.status !== 'question') continue;
    assert.equal(result.json.directive.stageId, 'pr-review');
    reviews++;
    // The reply that opens the PR wait carries its timer; each tick reads the PR, its threads and its builds.
    const timer = result.json.next;
    assert.equal(timer?.command, 'manage_schedule', JSON.stringify(timer));
    assert.equal(timer.input.action, 'create');
    assert.equal(timer.input.interval, '15m');
    assert.match(timer.input.prompt, /^ASDF_WATCH_TICK=/);
    assert.match(timer.input.prompt, /pipelines_build .*refs\/pull\/404\/merge/);
    scheduleId = 6 + reviews;
    const bound = cli(f.root, ['controller', 'watch'], { workKey: f.work.key, operation: 'bind', scheduleId });
    assert.equal(bound.json.status, 'scheduled', JSON.stringify(bound.json));
    const head = JSON.parse(readFileSync(join(f.work.artifactRoot, 'fixture-pr.json'), 'utf8')).sourceHead;
    if (reviews === 1) {
      // A failed build sends the PR to its repair worker, with the build's errors, and ends this wait's timer.
      const failed = check({ status: 'active', head, reviewers: [], build: 'failed', threads: [], mergeConflicts: false,
        buildFailures: [{ buildId: 77, pipeline: 'CI', errors: ['acceptance.test.js: expected 42, got 41'] }] });
      assert.equal(failed.code, 0, JSON.stringify(failed));
      assert.equal(failed.json.status, 'run-stage', JSON.stringify(failed.json));
      assert.equal(failed.json.directive.stageId, 'pr-review');
      assert.deepEqual(failed.json.stopSchedule, { tool: 'manage_schedule', arguments: { action: 'stop', id: scheduleId } });
      continue;
    }
    assert.match(JSON.parse(readFileSync(join(f.work.artifactRoot, 'fixture-pr-repair-context.json'), 'utf8')).prFeedback ?? '', /expected 42, got 41/);
    // Votes without a build result are not a passing build; the armed timer leaves nothing to run.
    const unknown = check({ status: 'active', head, reviewers: [{ vote: 10, isRequired: true }], threads: [], mergeConflicts: false });
    assert.equal(unknown.code, 0, JSON.stringify(unknown));
    assert.equal(unknown.json.status, 'wait', JSON.stringify(unknown.json));
    assert.equal(unknown.json.next, null);
    assert.equal(unknown.json.stopSchedule, undefined);
    const approved = check({ id: '404', status: 'Active', head, reviewers: [{ vote: 10, isRequired: true }],
      policies: [{ required: true, status: 'approved' }], build: 'succeeded', threads: [], mergeConflicts: false });
    assert.equal(approved.code, 0, JSON.stringify(approved));
    assert.equal(approved.json.status, 'ado-write');
    assert.equal(approved.json.arguments.autoComplete, true);
    assert.equal(approved.json.stopSchedule, undefined, 'the timer carries on into the merge');
    const pending = cli(f.root, ['controller', 'report'], { subject, actionId: approved.json.actionId, result: { outcome: 'confirmed', id: 404 } });
    assert.equal(pending.code, 0, JSON.stringify(pending));
    assert.equal(pending.json.status, 'lookup', 'autocomplete is not a merge');
    assert.equal(pending.json.next, null, JSON.stringify(pending.json));
    assert.match(pending.json.say, /timer/);
    assert.equal(resolveWork(f.work.key).lifecycle.stage, 'merging');
    const completed = check({ status: 'completed', head, mergeCommit: head });
    assert.equal(completed.code, 0, JSON.stringify(completed));
    assert.equal(completed.json.directive.stageId, 'close-out');
    assert.deepEqual(completed.json.stopSchedule, { tool: 'manage_schedule', arguments: { action: 'stop', id: scheduleId } });
  }
  assert.equal(done, true);
  assert.equal(reviews, 2);
  const work = resolveWork(f.work.key);
  assert.equal(work.legacyId, undefined);
  assert.equal(work.delivery.mode, 'pr');
  if (work.delivery.mode === 'pr') assert.equal(work.delivery.prId, 404);
});

it('public response replay preserves the original decision bytes and committed approval instead of re-binding its event', () => {
  const f = fixture('feature', false, false), subject = { kind: 'work', key: f.work.key };
  let d;
  for (let count = 0; count < 8; count++) {
    const r = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base });
    assert.equal(r.code, 0, JSON.stringify(r));
    if (r.json.status === 'question') { d = r.json.directive; break; }
  }
  assert.ok(d);
  const captured = cli(f.root, ['controller', 'capture-user'], { sessionId: 'fixture-native', timestamp: Date.now(), cwd: f.repo, prompt: 'Approve this complete design.' });
  assert.equal(captured.code, 0, JSON.stringify(captured));
  const input = { subject, questionId: d.questionId, targetHash: d.target.hash, decision: 'approve', answer: 'approve', capture: captured.json.proof };
  const first = cli(f.root, ['controller', 'respond'], input);
  assert.equal(first.code, 0, JSON.stringify(first));
  const state = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  const proof = state.approvals['design-approval'].source, bytes = readFileSync(proof.path);
  const handoff = cli(f.root, ['controller', 'select-session'], { subject, observation: { sessionId: 'fixture-handoff',
    timestamp: Date.now(), cwd: f.repo, prompt: 'Continue this already approved work in this conversation.' } });
  assert.equal(handoff.code, 0, JSON.stringify(handoff));
  const handedOff = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.equal(handedOff.stages['design-approval'].state, 'completed');
  assert.deepEqual(handedOff.approvals['design-approval'], state.approvals['design-approval']);
  const replay = cli(f.root, ['controller', 'respond'], input);
  assert.equal(replay.code, 0, JSON.stringify(replay));
  assert.equal(replay.json.mutation.transitionId, first.json.mutation.transitionId);
  assert.equal(JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8')).revision, handedOff.revision);
  const conflict = cli(f.root, ['controller', 'respond'], { ...input, decision: 'change', answer: 'change' });
  assert.equal(conflict.code, 1);
  assert.deepEqual(readFileSync(proof.path), bytes);
});

it('the public response binds an actual Feature-container breakdown approval to the engine graph', () => {
  const ctx = newContext();
  newItem({ id: 481, org: 'contoso', project: 'Storage', kind: 'feature', type: 'Feature', title: 'Actual fixture container' });
  const root = itemPath(481)!, subject = { kind: 'work', key: 'ado:contoso:481' };
  const fact = proofFixture(root, 'evidence/container-fact.json', { schemaVersion: 2, kind: 'fact',
    workKey: subject.key, fact: 'breakdownRequired', value: true,
    source: { kind: 'host-message', role: 'user', sessionId: 'fixture-native', messageId: 'container-request',
      text: 'Break this container into independent child deliveries.', observedAt: new Date().toISOString() } });
  assert.equal(cli(root, ['engine', 'open'], { eventId: 'open-container', work: subject.key,
    selection: { profile: 'feature', options: { delivery: 'pr', facts: { breakdownRequired: { value: true, evidence: [fact.path] } } } } }).code, 0);
  assert.equal(cli(root, ['controller', 'select-session'], { subject, observation: { sessionId: 'fixture-native',
    timestamp: Date.now(), cwd: ctx.src, prompt: 'Work on this selected fixture container.' } }).code, 0);
  const issued = cli(root, ['engine', 'next', '-Work', subject.key]).json.ticket;
  const source = proofFixture(root, 'current-owner.json', providerSnapshotFixture(481,
    { workItem: { assignedToMe: true, stateCategory: 'InProgress' } }));
  const observed = cli(root, ['engine', 'observe'], { schemaVersion: 2, eventId: 'observe-container', subject,
    expectedRevision: issued.expectedRevision, graphHash: issued.graphHash, stageId: 'workflow', attemptId: 'workflow',
    actionId: 'workflow', kind: 'observation', source });
  assert.equal(observed.code, 0, JSON.stringify(observed));
  const relation = proofFixture(root, 'actual-breakdown-task.json', { schemaVersion: 2, kind: 'provider-relation-result', subject,
    role: 'hld', provider: 'ado', observedAt: new Date().toISOString(), complete: true, resultId: 'fixture-breakdown-task-read',
    workItem: { id: 481, assignedToMe: true, stateCategory: 'InProgress', parentId: null },
    records: [{ id: 483, org: 'contoso', project: 'Storage', type: 'Task', parentId: 481, assignedToMe: true, stateCategory: 'InProgress' }] });
  const adopted = cli(root, ['work-relations', '-Work', subject.key, '-Role', 'hld'], JSON.parse(readFileSync(relation.path, 'utf8')));
  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  assert.equal(cli(root, ['controller', 'run', '-Adapter', ADAPTER], { subject }).code, 0);
  const breakdown = cli(root, ['controller', 'run', '-Adapter', ADAPTER], { subject });
  assert.equal(breakdown.code, 0, JSON.stringify(breakdown));
  const question = breakdown.json.directive.question;
  assert.ok(question);
  const capture = cli(root, ['controller', 'capture-user'], { sessionId: 'fixture-native', timestamp: Date.now(),
    cwd: ctx.src, prompt: 'Approve this exact child breakdown.' }).json.proof;
  const decision = cli(root, ['controller', 'respond'], { subject, questionId: question.id, targetHash: question.target.hash,
    decision: 'approve', answer: 'approve', capture });
  assert.equal(decision.code, 0, JSON.stringify(decision));
  assert.equal(decision.json.directive.kind, 'create-children');
  assert.equal(decision.json.status, 'children');
  assert.match(decision.json.next.command, /controller children/);
});

it('repair A task review uses its own instruction runner and original response contract', async () => {
  const f = fixture('express'), subject = { kind: 'work', key: f.work.key };
  const executableHost = (await import('./fixtures/controller-host.ts')).default;
  for (let n = 0; n < 5; n++) {
    const d = cli(f.root, ['engine', 'next', '-Work', f.work.key]).json;
    if (d.stageId === 'implementation') break;
    const r = cli(f.root, ['controller', 'run', '-Adapter', ADAPTER], { subject, base: f.base });
    assert.equal(r.code, 0, JSON.stringify(r));
  }
  proofFixture(f.root, 'harness.json', { schemaVersion: 2, id: 'team', extends: 'asdf', stageOverrides: {
    implementation: { mode: 'replace', agent: 'team:implement', skills: ['asdf:executing-plans'] } } });
  const s = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8')), selection = structuredClone(s.plan.selection);
  selection.options.harness = { selection: 'harness.json', root: f.root };
  selection.options.capabilities = { agents: { 'team:implement': { available: true } } };
  assert.equal(cli(f.root, ['engine', 'compile'], { eventId: `task-review-plan-${++sequence}`, work: f.work.key,
    expectedRevision: s.revision, selection }).code, 0);
  const missingReviewer = cli(f.root, ['controller', 'prepare'], { subject, base: f.base,
    native: { ...NATIVE, agents: ['team:implement'] } });
  assert.equal(missingReviewer.code, 1, 'known missing task-review executor must refuse before implementation starts');
  assert.equal(missingReviewer.json.error, 'ASDF_CONTROLLER_CAPABILITY');
  assert.equal(JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8')).stages.implementation.state, 'pending');
  const p = cli(f.root, ['controller', 'prepare'], { subject, base: f.base,
    native: { ...NATIVE, agents: ['team:implement', 'general-purpose'] } }).json;
  // The domain fixture supplies real files; native transport is controlled input.
  const returned = await executableHost.executeInstructions(p.invocation);
  const worker = cli(f.root, ['controller', 'capture-tool'], { sessionId: 'fixture-native', timestamp: Date.now(), cwd: f.repo,
    toolName: 'task', toolArgs: { agent_type: 'team:implement', prompt: `${p.captureMarker}\n${p.invocationMarker}` },
    toolResult: { resultType: 'success', textResultForLlm: returned.text } });
  assert.equal(worker.code, 0, JSON.stringify(worker));
  const review = cli(f.root, ['controller', 'review-prepare'], { subject, native: NATIVE });
  assert.equal(review.code, 0, JSON.stringify(review));
  assert.equal(review.json.invocation.scope, 'task');
  assert.equal(review.json.invocation.native.agentType, 'general-purpose');
  assert.equal(review.json.invocation.base, f.base);
  assert.ok(review.json.invocation.context.some((c: any) => c.kind === 'review-skill' && c.name === 'asdf:requesting-code-review'));
  const payload = { sessionId: 'fixture-native', timestamp: Date.now(), cwd: f.repo, toolName: 'task',
    toolArgs: { agent_type: 'team:implement', prompt: `${review.json.captureMarker}\n${review.json.invocationMarker}` },
    toolResult: { resultType: 'success', textResultForLlm: JSON.stringify({ verdict: 'pass', findings: [], report: '# Actual task review\nNo unresolved fixture findings.\n' }) } };
  assert.equal(cli(f.root, ['controller', 'capture-tool'], payload).code, 1);
  const captured = cli(f.root, ['controller', 'capture-tool'], { ...payload, toolArgs: JSON.stringify({ ...payload.toolArgs, agent_type: 'general-purpose' }) });
  assert.equal(captured.code, 0, JSON.stringify(captured));
  const completed = cli(f.root, ['controller', 'reconcile'], { subject });
  assert.equal(completed.code, 0, JSON.stringify(completed));
  assert.equal(completed.json.directive.stageId, 'verification');
});

it('repair A customized effect preflight validates its selected adapter rather than a provider replacement', async () => {
  const f = fixture('express', false, false, 'pr'), subject = { kind: 'work' as const, key: f.work.key };
  const host = (await import('./fixtures/controller-pr-host.ts')).default;
  const controller = await import('../scripts/lib/controller.ts');
  for (let n = 0; n < 10; n++) {
    const d = cli(f.root, ['engine', 'next', '-Work', f.work.key]).json;
    if (d.stageId === 'delivery') break;
    const result = await controller.runController(subject, host, f.base);
    assert.equal(result.status, 'reported');
  }
  const s = JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8')), selection = structuredClone(s.plan.selection);
  assert.equal(s.stages.delivery.state, 'pending');
  proofFixture(f.root, 'effect-harness.json', { schemaVersion: 2, id: 'team', extends: 'asdf', stageOverrides: {
    delivery: { mode: 'replace', agent: 'team:create-pr', skills: ['asdf:finishing-a-development-branch'] } } });
  selection.options.harness = { selection: 'effect-harness.json', root: f.root };
  selection.options.capabilities = { agents: { 'team:create-pr': { available: true } } };
  assert.equal(cli(f.root, ['engine', 'compile'], { eventId: `effect-plan-${++sequence}`, work: f.work.key,
    expectedRevision: s.revision, selection }).code, 0);
  const result = await controller.runController(subject, { effects: { 'team:create-pr': host.effect } }, f.base);
  assert.equal(result.status, 'reported');
  assert.equal(JSON.parse(readFileSync(join(f.work.artifactRoot, 'workflow.json'), 'utf8')).stages.delivery.state, 'completed');
});
