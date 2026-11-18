// CLI/reducer and real filesystem boundaries: queries cannot grant execution,
// event retries cannot dispatch twice, and interrupted commits need exact proof.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it, mock } from 'node:test';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setSettings } from '../scripts/lib/settings.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { getItem, newItem } from '../scripts/lib/items.ts';
import { fixtureItem as setItem, fixtureRepo as setItemRepo, fixtureStage as setItemStage } from './helpers.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';
import { git, newContext, newFolder, newItemWorktree, newRepoWithTwoCommits, REPO, independentNodeTests } from './helpers.ts';
import { consumeLocalDesignFeedback, observeLocalDesignDriver, readLocalDesignFeedback } from '../scripts/lib/liveContinuation.ts';
import { adapterEvent } from '../scripts/lib/engineAdapters.ts';
import { heldRename } from './native-rename.ts';
import { historicalLocal } from './task7-helpers.ts';
import { bindingHash, fingerprint } from '../scripts/lib/engineEvidence.ts';

for (const mode of ['release', 'hold'] as const) {
  it(`filesystem reliability ${mode === 'release' ? 'recovers transient' : 'reports persistent'} native status replacement without replaying committed engine mutation`,
    { skip: process.platform !== 'win32' }, async () => {
      const a = await api(), { settings } = newContext(), root = dirname(settings);
      const work = createLocalWork({ title: 'One committed native filesystem result' });
      const invoke = (operation: string, value?: unknown) => {
        const args = [operation];
        if (value) args.push('-File', file(root, `${operation}.json`, value).path);
        else args.push('-Work', work.key);
        const result = a.runEngine(args);
        return { exit: result.exitCode, json: JSON.parse(result.output) };
      };
      const opened = invoke('open', { eventId: 'native-fs-open', work: work.key });
      assert.equal(opened.exit, 0, JSON.stringify(opened));
      const directive = invoke('next').json;
      assert.ok(directive.ticket, JSON.stringify(directive));
      const status = join(work.artifactRoot, 'engine', 'status.json');
      const old = JSON.stringify({ schemaVersion: 2, subject: { kind: 'work', key: work.key },
        revision: 1, transitionId: opened.json.transitionId }) + '\n';
      writeFileSync(status, old);
      const result = await heldRename(root, { matches: (_, to) => to === status, hold: 'destination', mode },
        () => invoke('start', directive.ticket));
      assert.equal(result.error, undefined);
      assert.equal(result.observed.oldBytes, old);
      assert.equal(result.value.exit, mode === 'hold' ? 1 : 0, JSON.stringify(result.value));
      if (mode === 'hold') {
        assert.equal(result.value.json.error, 'ASDF_ENGINE_OBSERVATION_FAILED');
        assert.equal(result.value.json.operationApplied, true);
        assert.equal(result.value.json.result.revision, 2);
        assert.match(result.value.json.message, /EPERM.*rename/);
        assert.equal(readFileSync(status, 'utf8'), old);
        assert.ok(result.elapsedMs >= 150 && result.elapsedMs < 1500, String(result.elapsedMs));
      } else {
        assert.equal(result.value.json.revision, 2);
        assert.equal(JSON.parse(readFileSync(status, 'utf8')).revision, 2);
      }
      const location = a.workLocation(work), snapshot = readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8');
      assert.equal(a.readSnapshot(location)!.revision, 2);
      const replay = invoke('start', directive.ticket);
      assert.equal(replay.exit, 0, JSON.stringify(replay));
      assert.equal(replay.json.revision, 2);
      assert.equal(replay.json.transitionId, (mode === 'hold' ? result.value.json.result : result.value.json).transitionId);
      assert.equal(replay.json.directive.kind, 'reconcile', 'a committed start cannot dispatch again');
      const recovered = invoke('recover');
      assert.equal(recovered.exit, 0, JSON.stringify(recovered));
      assert.equal(recovered.json.operationApplied, false);
      assert.equal(recovered.json.revision, 2);
      assert.equal(readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8'), snapshot);
      assert.equal(a.transitions(location).length, 2);
      assert.ok(a.transitions(location).every(t => t.status === 'committed'));
      assert.deepEqual(readdirSync(join(work.artifactRoot, 'engine')).filter(name => name.endsWith('.tmp')), []);
    });
}

async function api() {
  assert.ok(existsSync(join(REPO, 'scripts', 'lib', 'engine.ts')), 'shared deterministic engine must exist');
  const evidence = await import('../scripts/lib/engineEvidence.ts');
  return { ...await import('../scripts/lib/engine.ts'), ...await import('../scripts/lib/engineStore.ts'),
    ...await import('../scripts/lib/engineTransitions.ts'), ...evidence,
    executeTestEvidence: (...args: Parameters<typeof evidence.executeTestEvidence>) => independentNodeTests(() => evidence.executeTestEvidence(...args)) };
}
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
let sequence = 0;
function file(root: string, name: string, value: unknown) {
  const path = join(root, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  return { path, sha256: sha(readFileSync(path, 'utf8')) };
}
function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) Object.assign(result, tree(path));
    else result[path] = readFileSync(path, 'utf8');
  }
  return result;
}
function cli(root: string, operation: string, input?: unknown, flags: string[] = []) {
  const args = ['engine', operation, ...flags];
  if (input !== undefined) args.push('-File', file(root, `input-${++sequence}.json`, input).path);
  const r = spawnSync(process.execPath, [join(REPO, 'asdf.js'), ...args],
    { cwd: REPO, env: process.env, encoding: 'utf8' });
  return { code: r.status, json: JSON.parse(r.stdout || '{}'), stderr: r.stderr };
}
async function fixture(profile: 'express' | 'feature' = 'express', delivery: 'local' | 'pr' = 'local', linkParent = false) {
  const a = await api();
  const root = newFolder('engine');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  const { repo, base } = newRepoWithTwoCommits();
  git('-C', repo, 'remote', 'add', 'origin', delivery === 'pr' ? 'https://dev.azure.com/contoso/Storage/_git/Storage' : 'https://github.com/example/engine-fixture.git');
  git('-C', repo, 'switch', '-qc', 'user/jdoe/engine-fixture');
  file(repo, 'package.json', { type: 'module', scripts: { test: 'node --test acceptance.test.js', typecheck: 'node --check app.js' } });
  file(repo, 'app.js', 'export const answer = () => 42;\n');
  file(repo, 'acceptance.test.js', "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { answer } from './app.js'; test('bounded result',()=>assert.equal(answer(),42));\n");
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'actual executable fixture');
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  const parent = linkParent ? createLocalWork({ title: 'Actual local parent', profile: 'feature' }) : null;
  let work = createLocalWork({ title: 'Return the bounded result', profile, workspacePath: repo, delivery, ...(parent ? { parent: parent.ref } : {}) });
  recordWorkCheckout(work, repo, 'Use existing fixture branch');
  work = resolveWork(work.key);
  independentNodeTests(() => runBaseline(work, '', 'npm test', 'npm run typecheck'));
  const facts: any = {};
  for (const [name, value] of Object.entries({ breakdownRequired: false, contractAffected: false, nfrAffected: false,
    outcomeClear: true, acceptanceClear: true, smallIndependent: true, crossRepository: false,
    contractDesignRequired: false, migrationRequired: false, newDependency: false, nfrDecisionRequired: false,
    securityDesignRequired: false, repositoryUnderstood: true, verificationUnderstood: true,
    sourceOfTruthUnderstood: true, governingDesignRequired: false, implementationRequested: true,
    standaloneTaskOrBug: true, fewLines: true, managedChild: false })) {
    const ref = file(work.artifactRoot, `evidence/fact-${name}.json`, {
      schemaVersion: 2, kind: 'fact', workKey: work.key, fact: name, value,
      source: { kind: 'host-message', sessionId: 'fixture-session', messageId: `intent-${name}`,
        role: 'user', text: 'Implement this bounded request in the registered repository.',
        observedAt: '2026-11-07T08:00:00Z' },
    });
    facts[name] = { value, evidence: [ref.path] };
  }
  const selection = { profile, options: { delivery, facts } };
  const opened = cli(root, 'open', { eventId: `open-${++sequence}`, work: work.key, selection });
  assert.equal(opened.code, 0, JSON.stringify(opened));
  return { a, root, repo, base, work: resolveWork(work.key), selection, parent };
}
function next(f: any) {
  const r = cli(f.root, 'next', undefined, ['-Work', f.work.key]);
  assert.equal(r.code, 0, JSON.stringify(r)); return r.json;
}
function start(f: any, d = next(f)) {
  const r = cli(f.root, 'start', d.ticket);
  assert.equal(r.code, 0, JSON.stringify(r)); return r.json;
}
function event(started: any, kind: string, body: object = {}) {
  return { schemaVersion: 2, eventId: `event-${++sequence}`, subject: started.ticket.subject,
    expectedRevision: started.revision, graphHash: started.ticket.graphHash, actionId: started.ticket.actionId,
    stageId: started.ticket.stageId, attemptId: started.ticket.attemptId, kind, ...body };
}
function outputs(f: any, d: any) {
  return d.outputs.filter((o: any) => o.type !== 'approval').map((o: any) => file(f.work.artifactRoot,
    o.relativePath, o.type === 'plan' ? '# Plan\n## Task 1: Bounded result\nImplement and test acceptance.\n'
      : o.type === 'implementation' ? { schemaVersion: 2, tasks: [1] }
      : `# ${o.id}\nCurrent bounded request and applicable acceptance evidence.\n`));
}
function human(f: any, d: any, choice: string, targetHash = d.target.hash) {
  return file(f.work.artifactRoot, `evidence/human-${++sequence}.json`, {
    schemaVersion: 2, kind: 'human-decision', subject: d.ticket.subject, questionId: d.questionId,
    targetHash, decision: choice, answer: choice,
    source: { kind: 'host-message', sessionId: 'fixture-session', messageId: `message-${sequence}`,
      role: 'user', text: choice === 'approve' ? 'Yes, approve the presented design.' : choice,
      observedAt: '2026-11-07T08:01:00Z' },
  });
}
function review(f: any, d: any, s: any, scope: string, out: any[]) {
  const report = file(f.work.artifactRoot, `reviews/review-${++sequence}.md`, '# Review\nNo unresolved findings in the bounded inputs.\n');
  const captured = file(f.work.artifactRoot, `evidence/captured-review-${sequence}.json`, {
    schemaVersion: 2, kind: 'host-observation', subject: d.ticket.subject, stageId: d.stageId,
    attemptId: d.ticket.attemptId, actionId: d.ticket.actionId, runId: `review-run-${sequence}`, role: 'reviewer',
    status: 'completed', observedAt: '2026-11-07T08:02:00Z', scope, inputs: d.inputs, outputs: out,
    head: git('-C', f.repo, 'rev-parse', 'HEAD'), base: f.base, ...(scope === 'task' ? { taskNumber: 1 } : {}),
    finalMessage: { id: `native-review-message-${sequence}`, text: JSON.stringify({
      verdict: 'pass', findings: [], report: readFileSync(report.path, 'utf8'),
    }) },
  });
  const receipt = {
    schemaVersion: 2, kind: 'review', subject: d.ticket.subject, stageId: d.stageId,
    attemptId: d.ticket.attemptId, actionId: d.ticket.actionId, scope,
    inputs: d.inputs, outputs: out, head: git('-C', f.repo, 'rev-parse', 'HEAD'), base: f.base,
    verdict: 'pass', findings: [], report,
    source: { kind: 'host-run', runId: `review-run-${sequence}`, role: 'reviewer', status: 'completed',
      observedAt: '2026-11-07T08:02:00Z', capture: captured },
    ...(scope === 'task' ? { taskNumber: 1 } : {}),
  };
  return file(f.work.artifactRoot, `evidence/review-${sequence}.json`, receipt);
}
async function complete(f: any, cited: { path: string; sha256: string }[] = []) {
  const d = next(f);
  assert.equal(d.kind, 'run-stage');
  const s = start(f, d);
  const out = outputs(f, d), evidence: { path: string; sha256: string }[] = [...cited];
  if (d.stageId === 'design-review') evidence.push(review(f, d, s, 'design', out));
  if (d.stageId === 'implementation') {
    evidence.push(f.a.executeTestEvidence(f.work, s.ticket, 'task', 1, f.base));
    evidence.push(review(f, d, s, 'task', out));
  }
  if (d.stageId === 'verification') evidence.push(f.a.executeTestEvidence(f.work, s.ticket, 'final', 2, f.base));
  if (d.stageId === 'self-review') evidence.push(review(f, d, s, 'self', out));
  const indexProofs = out.map((proof: any) => {
    const output = d.outputs.find((o: any) => o.path === proof.path)!;
    const artifact = { ...proof, id: output.id, type: output.type };
    const entities: any[] = output.id === 'scope' || output.id === 'request' ? [{ id: 'R-bounded-result', kind: 'requirement' }]
      : output.id === 'hld' ? [{ id: 'design:bounded-result', kind: 'design', target: { kind: 'artifact', artifactId: output.id, ...proof } }]
      : output.id === 'plan' ? [{ id: 'task:1', kind: 'task', target: { kind: 'artifact', artifactId: output.id, ...proof } }]
      : output.id === 'implementation' ? [
        { id: 'code:bounded-result', kind: 'code', target: { kind: 'code', ...f.a.fingerprint(join(f.repo, 'app.js')) } },
        { id: 'test:bounded-result', kind: 'test', target: { kind: 'code', ...f.a.fingerprint(join(f.repo, 'acceptance.test.js')) } },
      ] : [];
    const targets = output.id === 'verification' ? [
      ...(d.policy?.eligibility.route === 'full' ? ['design:bounded-result', 'task:1'] : []), 'code:bounded-result', 'test:bounded-result',
    ] : entities.filter(e => e.kind !== 'requirement').map(e => e.id);
    return file(f.work.artifactRoot, `evidence/index-${output.id}-${++sequence}.json`, {
      schemaVersion: 2, kind: 'evidence-index', subject: d.ticket.subject, stageId: d.stageId, artifact, entities, claims: [],
      coverage: targets.length ? [{ requirementId: 'R-bounded-result', status: 'covered', targets, sources: [] }] : [],
    });
  });
  const r = cli(f.root, 'report', event(s, 'stage-result', { outcome: 'complete', outputs: out, evidence, sensorInputs: { indexes: indexProofs } }));
  assert.equal(r.code, 0, JSON.stringify(r));
  return { d, s, out, r };
}

it('sensor and real command admission rechecks exact policy and HEAD inside the commit guard', async () => {
  const f = await fixture();
  const sourceDirectory = join(f.repo, 'src'), movedSource = join(f.root, 'moved-src');
  file(f.repo, 'src/data.js', 'export const sourceValue = 42;\n');
  git('-C', f.repo, 'add', '.'); git('-C', f.repo, 'commit', '-qm', 'Owned source-boundary fixture');
  while (next(f).stageId !== 'verification') await complete(f);
  const d = next(f), s = start(f, d), out = outputs(f, d);
  const tests = f.a.executeTestEvidence(f.work, s.ticket, 'final', 1, f.base);
  const proof = out[0], index = file(f.work.artifactRoot, 'evidence/current-verification-index.json', {
    schemaVersion: 2, kind: 'evidence-index', subject: d.ticket.subject, stageId: d.stageId,
    artifact: { ...proof, id: 'verification', type: 'verification' }, entities: [], claims: [],
    coverage: [{ requirementId: 'R-bounded-result', status: 'covered', targets: ['code:bounded-result', 'test:bounded-result'], sources: [] }],
  });
  const originalPolicy = readFileSync(join(f.repo, 'package.json'), 'utf8'), originalRename = fs.renameSync;
  for (const [kind, expected] of [['policy', 'ASDF_ENGINE_EVIDENCE_STALE'], ['policy-presence', 'ASDF_ENGINE_EVIDENCE_STALE'],
    ['path', 'ASDF_ENGINE_EVIDENCE_STALE'], ['head', 'ASDF_ENGINE_EXECUTION_CHANGED']]) {
    let changed = false;
    const patched = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
      const result = Reflect.apply(originalRename, fs, args);
      if (!changed && String(args[1]).endsWith('.setup-guard')) {
        changed = true;
        if (kind === 'policy') writeFileSync(join(f.repo, 'package.json'), '{"scripts":{"test":"node --test other.test.js"}}\n');
        else if (kind === 'policy-presence') file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
          { id: 'test', command: { executable: process.execPath, args: ['--test', 'acceptance.test.js'] }, timeoutMs: 10000, result: 'exit-code' },
        ] });
        else if (kind === 'path') {
          Reflect.apply(originalRename, fs, [sourceDirectory, movedSource]);
          fs.symlinkSync(movedSource, sourceDirectory, process.platform === 'win32' ? 'junction' : 'dir');
        }
        else git('-C', f.repo, 'commit', '--allow-empty', '-qm', 'Actual concurrent HEAD change');
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => f.a.applyEngineEvent(f.work, event(s, 'stage-result', {
        outcome: 'complete', outputs: out, evidence: [tests], sensorInputs: { indexes: [index] },
      }) as import('../scripts/lib/engineTypes.ts').EngineEvent), { code: expected });
    } finally {
      patched.mock.restore(); syncBuiltinESMExports();
      writeFileSync(join(f.repo, 'package.json'), originalPolicy);
      if (kind === 'policy-presence') fs.rmSync(join(f.repo, '.asdf-verification.json'));
      if (fs.existsSync(movedSource)) {
        fs.rmSync(sourceDirectory, { recursive: true, force: true });
        Reflect.apply(originalRename, fs, [movedSource, sourceDirectory]);
      }
      assert.equal(changed, true, 'the race must actually occur inside guard acquisition');
    }
  }
  assert.equal(f.a.loadWorkflow(f.work).snapshot.stages.verification.state, 'running');
});

it('public root help and scripts entry expose strict engine operations', async () => {
  await api();
  const r = spawnSync(process.execPath, [join(REPO, 'asdf.js'), 'engine', '--help'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(r.status, 0); assert.match(r.stdout, /observe/); assert.match(r.stdout, /expectedRevision/);
  const bad = cli(newFolder(), 'next', undefined, ['-Work', 'local:missing', '-Anything', 'yes']);
  assert.equal(bad.code, 1);
});
it('an advisory check that could not run stays on record but is not handed to the next worker as a finding', async () => {
  const f = await fixture();
  await complete(f); await complete(f);
  const d = next(f);
  assert.equal(d.kind, 'run-stage');
  const recorded = Object.values(f.a.loadWorkflow(f.work).snapshot.stages).flatMap((a: any) => a.checkResults ?? []);
  assert.ok(recorded.some((r: any) => r.checkId === 'claim-sources' && r.outcome === 'could-not-run'), 'the result stays on record');
  assert.ok(!d.advisories?.some((r: any) => r.outcome === 'could-not-run'), 'only a failed check reaches the worker');
});
it('repeated CLI and reducer next/status are byte-identical and never write', async () => {
  const f = await fixture(), before = tree(f.work.artifactRoot);
  const x = next(f), y = next(f); assert.deepEqual(x, y);
  const loaded = f.a.loadWorkflow(f.work, { previewRules: true });
  assert.equal(loaded.snapshot.plan.mode, 'profile');
  if (loaded.snapshot.plan.mode !== 'profile') assert.fail('profile required');
  assert.deepEqual(f.a.nextAction(f.work, loaded.snapshot.plan.compiled, loaded.snapshot), x);
  cli(f.root, 'status', undefined, ['-Work', f.work.key]);
  assert.deepEqual(tree(f.work.artifactRoot), before);
});
it('ordinary unpinned inspection stays byte-pure with invalid guidance or a moved workspace, while executable next and start retain the genuine cause', async () => {
  const f = await fixture(), ticket = next(f).ticket;
  const config = join(f.work.artifactRoot, '..', '..', 'workflow-config.json'), moved = join(f.root, 'moved-workspace');
  for (const unavailable of ['unsupported-config', 'malformed-config', 'moved-workspace']) {
    if (unavailable === 'moved-workspace') fs.renameSync(f.repo, moved);
    else writeFileSync(config, unavailable === 'unsupported-config' ? '{"schemaVersion":1,"ruleMemberships":[]}' : '{invalid');
    const before = tree(f.work.artifactRoot);
    try {
      const status = cli(f.root, 'status', undefined, ['-Work', f.work.key]);
      assert.equal(status.code, 0, JSON.stringify(status));
      assert.equal(status.json.guidancePreview, 'not-requested');
      assert.equal(f.a.loadWorkflow(f.work).snapshot.rules, undefined, 'inspection must not install guessed guidance');
      assert.equal(readLocalDesignFeedback(f.work).pending, null);
      assert.equal(adapterEvent(f.work, 'display-update', { display: { title: 'Prepared, not applied' } }).kind, 'display-update');
      assert.equal(cli(f.root, 'recover', undefined, ['-Work', f.work.key]).code, 0);
      const executable = cli(f.root, 'next', undefined, ['-Work', f.work.key]);
      assert.equal(executable.code, 1, JSON.stringify(executable));
      const guidanceError = unavailable === 'unsupported-config' ? 'ASDF_RULE_INVALID'
        : unavailable === 'malformed-config' ? 'ASDF_ENGINE_INTERNAL' : 'ASDF_WORKSPACE_INVALID';
      assert.equal(executable.json.error, guidanceError, JSON.stringify(executable));
      const refused = cli(f.root, 'start', ticket);
      assert.equal(refused.code, 1, JSON.stringify(refused));
      assert.equal(refused.json.error, unavailable === 'moved-workspace' ? 'ASDF_EXECUTION_CONTEXT' : guidanceError,
        'failed guidance/execution resolution must not masquerade as a ticket race');
      assert.deepEqual(tree(f.work.artifactRoot), before);
      const pauseSource = file(f.work.artifactRoot, `evidence/pause-${unavailable}.json`, { schemaVersion: 2, kind: 'human-request',
        subject: ticket.subject, request: 'pause', source: { kind: 'host-message', role: 'user', sessionId: 'owned-session',
          messageId: `pause-${unavailable}`, text: 'Pause this work.', observedAt: '2026-11-07T18:01:00Z' } });
      const paused = cli(f.root, 'pause', { schemaVersion: 2, eventId: `pause-${unavailable}`, expectedRevision: status.json.revision,
        reason: 'Explicit owned pause.', source: pauseSource }, ['-Work', f.work.key]);
      assert.equal(paused.code, 0, JSON.stringify(paused));
      const resumed = cli(f.root, 'resume', undefined, ['-Work', f.work.key]);
      assert.equal(resumed.code, unavailable === 'moved-workspace' ? 1 : 0, JSON.stringify(resumed));
      if (unavailable === 'moved-workspace') assert.equal(resumed.json.error, 'ASDF_EXECUTION_CONTEXT', 'actual checkout resume still validates its recorded checkout');
    } finally {
      if (unavailable === 'moved-workspace') fs.renameSync(moved, f.repo);
      else fs.rmSync(config);
    }
    if (unavailable === 'moved-workspace') assert.equal(cli(f.root, 'resume', undefined, ['-Work', f.work.key]).code, 0);
  }
  const valid = next(f);
  assert.equal(start(f, valid).ticket.actionId, valid.ticket.actionId, 'restored guidance next/start must agree');
});
it('completed historical inspection does not validate an unused present-day workspace or rule configuration', async () => {
  await api();
  const context = newContext();
  newItem({ id: 4242, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Completed history' });
  setItemRepo(4242, 'Storage');
  setItemStage(4242, 'done');
  const work = resolveWork('ado:contoso:4242'), before = tree(work.artifactRoot);
  const config = join(context.context, 'workflow-config.json'), moved = join(context.src, 'moved-history-workspace');
  for (const unavailable of ['unsupported-config', 'malformed-config', 'moved-workspace']) {
    if (unavailable === 'moved-workspace') fs.renameSync(context.workspace, moved);
    else writeFileSync(config, unavailable === 'unsupported-config' ? '{"schemaVersion":1,"ruleMemberships":[]}' : '{invalid');
    try {
      const status = cli(context.context, 'status', undefined, ['-Work', work.key]);
      assert.equal(status.code, 0, JSON.stringify(status));
      assert.equal(status.json.state, 'completed');
      assert.equal(cli(context.context, 'next', undefined, ['-Work', work.key]).json.kind, 'done');
      assert.deepEqual(tree(work.artifactRoot), before);
    } finally {
      if (unavailable === 'moved-workspace') fs.renameSync(moved, context.workspace);
      else fs.rmSync(config);
    }
  }
});
it('blocked unpinned guidance preview does not resolve rules before checking its actual adopted inputs', async () => {
  const f = await fixture(), sourceRoot = newFolder('preview-input');
  const original = '# Selected knowledge\nCurrent source.\n';
  const source = file(sourceRoot, 'policy.md', original), selection = { ...f.selection, options: { ...f.selection.options,
    externalInputs: [{ id: 'policy', type: 'rule', path: 'policy.md', root: sourceRoot, evidence: ['explicit-source-selection'] }] } };
  assert.equal(cli(f.root, 'compile', { eventId: 'preview-source-revision', work: f.work.key,
    expectedRevision: next(f).revision, selection }).code, 0);
  const ticket = next(f).ticket, config = join(f.work.artifactRoot, '..', '..', 'workflow-config.json');
  file(sourceRoot, 'policy.md', '# Changed source\nNot yet adopted.\n');
  writeFileSync(config, '{"schemaVersion":1,"ruleMemberships":[]}');
  const before = tree(f.work.artifactRoot);
  try {
    const blocked = next(f);
    assert.equal(blocked.kind, 'blocked');
    assert.deepEqual(f.a.loadWorkflow(f.work, { previewRules: true }).snapshot.observedChanges, [source.path]);
    assert.equal(f.a.loadWorkflow(f.work, { previewRules: true }).snapshot.rules, undefined);
    const refused = cli(f.root, 'start', ticket);
    assert.equal(refused.json.error, 'ASDF_ENGINE_INPUT_STALE');
    assert.deepEqual(tree(f.work.artifactRoot), before);
  } finally {
    fs.rmSync(config);
    file(sourceRoot, 'policy.md', original);
  }
  assert.equal(next(f).kind, 'run-stage');
});
it('public verification executes and reads back its real unpinned receipt without unrelated rule configuration', async () => {
  const f = await fixture(), ticket = next(f).ticket;
  const config = join(f.work.artifactRoot, '..', '..', 'workflow-config.json');
  for (const unavailable of ['unsupported-config', 'malformed-config']) {
    writeFileSync(config, unavailable === 'unsupported-config' ? '{"schemaVersion":1,"ruleMemberships":[]}' : '{invalid');
    try {
      const verified = independentNodeTests(() => cli(f.root, 'verify', {
        schemaVersion: 2, work: f.work.key, ticket, scope: 'final', taskNumber: 1, base: f.base,
      }));
      assert.equal(verified.code, 0, JSON.stringify(verified));
      assert.equal(verified.json.outcome, 'pass');
      const receipt = JSON.parse(readFileSync(verified.json.proof.path, 'utf8'));
      assert.ok(receipt.runs.length > 0);
      assert.equal(receipt.runs.every((run: any) => run.outcome === 'pass' && run.exitCode === 0), true);
      for (const run of receipt.runs) assert.match(readFileSync(run.log.path, 'utf8'), /EXIT=0/);
      const loaded = f.a.loadWorkflow(f.work).snapshot;
      assert.equal(loaded.rules, undefined);
      assert.equal(loaded.revision, verified.json.revision);
      assert.deepEqual(loaded.checkRuns?.[receipt.runId], verified.json.proof, 'readback retains the actual owner journal receipt');
    } finally { fs.rmSync(config); }
  }
});
it('Express delivers a real tested reviewed local branch without an HLD, plan or approval', async () => {
  const f = await fixture();
  const stages = [];
  while (next(f).kind === 'run-stage') stages.push((await complete(f)).d.stageId);
  const d = next(f); assert.equal(d.kind, 'done'); assert.equal(d.outcome, 'reviewed-local-branch');
  assert.deepEqual(stages, ['intake', 'investigation', 'requirements', 'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'close-out']);
  assert.equal(existsSync(join(f.work.artifactRoot, 'hld.md')), false);
  assert.equal(existsSync(join(f.work.artifactRoot, 'plan.md')), false);
  assert.equal(existsSync(join(f.work.artifactRoot, 'design-approval.json')), false);
  assert.equal(resolveWork(f.work.key).lifecycle.stage, 'done');
  const delivery = resolveWork(f.work.key).delivery;
  assert.equal(delivery.mode, 'local');
  if (delivery.mode !== 'local') assert.fail('local delivery required');
  assert.equal(delivery.deliveryOutcome, 'reviewed-local-branch');
});
it('notes and logs a worker cites alongside its receipts never refuse its report', async () => {
  const f = await fixture();
  const note = file(f.work.artifactRoot, 'known-failures.md', '# Known failures\nNone at the recorded baseline.\n');
  const log = file(f.work.artifactRoot, 'evidence/baseline.log', 'ok 1 - bounded result\n');
  while (next(f).stageId !== 'checkout') await complete(f);
  await complete(f, [note]);
  while (next(f).stageId !== 'verification') await complete(f);
  await complete(f, [note, log]);
  const status = cli(f.root, 'status', undefined, ['-Work', f.work.key]).json;
  assert.ok(status.stages.verification.evidence.some((p: { path: string }) => p.path === note.path), 'the cited note is kept with the stage');
  while (next(f).kind === 'run-stage') await complete(f);
  assert.equal(next(f).kind, 'done', 'later stages re-read the completed evidence without refusing the note');
});
it('Feature design gate needs a current source-bound human receipt after real independent review', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f); assert.equal(d.kind, 'ask'); assert.equal(d.stageId, 'design-approval');
  const s = start(f, d);
  assert.equal(next(f).kind, 'wait');
  const bad = cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: human(f, d, 'approve', '0'.repeat(64)) }));
  assert.equal(bad.code, 1);
  const good = cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: human(f, d, 'approve') }));
  assert.equal(good.code, 0, JSON.stringify(good));
  assert.equal(next(f).stageId, 'planning');
  while (next(f).kind === 'run-stage') await complete(f);
  assert.equal(next(f).kind, 'done');
});
it('duplicate starts reconcile, identical reports replay and conflicting event IDs fail', async () => {
  const f = await fixture(), d = next(f), s = start(f, d);
  const duplicate = cli(f.root, 'start', d.ticket);
  assert.equal(duplicate.code, 0); assert.equal(duplicate.json.directive.kind, 'reconcile');
  const e = event(s, 'stage-result', { outcome: 'complete', outputs: outputs(f, d), evidence: [] });
  const first = cli(f.root, 'report', e); assert.equal(first.code, 0, JSON.stringify(first));
  assert.deepEqual(cli(f.root, 'report', e).json, first.json);
  assert.equal(cli(f.root, 'report', { ...e, outcome: 'failed' }).code, 1);
  assert.equal(cli(f.root, 'report', { ...e, eventId: 'stale-event' }).code, 1);
  assert.equal(cli(f.root, 'report', { ...e, eventId: 'wrong-attempt', attemptId: 'foreign' }).code, 1);
});
it('worker success booleans, missing files and unproved reviews never complete implementation', async () => {
  const f = await fixture();
  while (next(f).stageId !== 'implementation') await complete(f);
  const d = next(f), s = start(f, d), out = outputs(f, d);
  for (const extra of [{ testsPassed: true }, { evidence: [] }, { evidence: [file(f.work.artifactRoot, 'fake-review.json', { approved: true })] }]) {
    const r = cli(f.root, 'report', event(s, 'stage-result', { outcome: 'complete', outputs: out, evidence: [], ...extra }));
    assert.equal(r.code, 1);
  }
  assert.equal(next(f).kind, 'wait');
});
it('pause/resume preserves completed stages and distinct waiting state', async () => {
  const f = await fixture(); await complete(f);
  const before = next(f);
  const pause = cli(f.root, 'pause', { schemaVersion: 2, eventId: `pause-${++sequence}`, expectedRevision: before.ticket.expectedRevision,
    reason: 'Pause this work', source: file(f.work.artifactRoot, 'pause-source.json', {
      schemaVersion: 2, kind: 'human-request', subject: before.ticket.subject, request: 'pause',
      source: { kind: 'host-message', sessionId: 's', messageId: 'pause', role: 'user', text: 'Pause this work', observedAt: '2026-11-07T08:03:00Z' },
    }) }, ['-Work', f.work.key]);
  assert.equal(pause.code, 0, JSON.stringify(pause)); assert.equal(next(f).kind, 'paused');
  assert.equal(cli(f.root, 'resume', undefined, ['-Work', f.work.key]).code, 0);
  assert.equal(next(f).stageId, 'investigation');
});

it('unchanged target approvals survive revisions and stale concurrency answers rebind without another question', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f), s = start(f, d), proof = human(f, d, 'approve');
  const revision = cli(f.root, 'compile', { eventId: `reissue-${++sequence}`, work: f.work.key,
    expectedRevision: s.revision, selection: f.selection });
  assert.equal(revision.code, 0, JSON.stringify(revision));
  const decision = cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: proof }));
  assert.equal(decision.code, 0, JSON.stringify(decision));
  const before = next(f);
  assert.equal(before.stageId, 'planning');
  assert.equal(cli(f.root, 'compile', { eventId: `same-${++sequence}`, work: f.work.key,
    expectedRevision: before.revision, selection: f.selection }).code, 0);
  assert.equal(next(f).stageId, 'planning');
  file(f.work.artifactRoot, 'hld.md', '# Changed approved design\nAn actually different target.\n');
  assert.equal(next(f).kind, 'blocked');
  assert.equal(cli(f.root, 'compile', { eventId: `changed-${++sequence}`, work: f.work.key,
    expectedRevision: next(f).revision, selection: f.selection }).code, 0);
  assert.equal(next(f).stageId, 'design-review');
  assert.equal(f.a.loadWorkflow(f.work).snapshot.approvals['design-approval'], undefined);
});

for (const boundary of ['before-preparation', 'after-preparation', 'between-snapshot-projection', 'before-commit'] as const) {
  it(`recovers only exact writes at ${boundary}`, async () => {
    const f = await fixture(), d = next(f);
    const proof = file(f.work.artifactRoot, 'crash-pause-source.json', { schemaVersion: 2, kind: 'human-request',
      subject: d.ticket.subject, request: 'pause', source: { kind: 'host-message', sessionId: 's', messageId: 'pause',
        role: 'user', text: 'Pause this work', observedAt: '2026-11-07T08:03:00Z' } });
    const input: any = event({ ticket: d.ticket, revision: d.revision }, 'pause', { reason: 'Pause this work', source: proof });
    const { atomicText } = await import('../scripts/lib/localState.ts');
    const before = tree(f.work.artifactRoot);
    let prepared = false, snapshotWritten = false;
    assert.throws(() => f.a.applyEngineEvent(f.work, input, { storage: {
      writeAtomic(path: string, bytes: string) {
        const v = JSON.parse(bytes);
        if (boundary === 'before-preparation' && path.includes('transitions')) throw new Error('actual storage boundary interruption');
        if (boundary === 'after-preparation' && prepared && path.endsWith('workflow.json')) throw new Error('actual storage boundary interruption');
        if (boundary === 'between-snapshot-projection' && snapshotWritten && path.endsWith('work.json')) throw new Error('actual storage boundary interruption');
        if (boundary === 'before-commit' && v.status === 'committed') throw new Error('actual storage boundary interruption');
        atomicText(path, bytes);
        if (v.status === 'prepared') prepared = true;
        if (path.endsWith('workflow.json')) snapshotWritten = true;
      },
    } }), /storage boundary interruption/);
    if (boundary === 'before-preparation') assert.deepEqual(tree(f.work.artifactRoot), before);
    else {
      assert.equal(next(f).kind, 'reconcile');
      assert.equal(cli(f.root, 'recover', undefined, ['-Work', f.work.key]).code, 0);
      assert.equal(next(f).kind, 'paused');
      const settled = tree(f.work.artifactRoot);
      assert.equal(cli(f.root, 'recover', undefined, ['-Work', f.work.key]).code, 0);
      assert.deepEqual(tree(f.work.artifactRoot), settled);
    }
  });
}
it('recovery refuses an unrelated third state without overwriting any participant', async () => {
  const f = await fixture(), d = next(f), { atomicText } = await import('../scripts/lib/localState.ts');
  const input: any = { ...event({ ticket: d.ticket, revision: d.revision }, 'start'), eventId: d.ticket.eventId, ticket: d.ticket };
  assert.throws(() => f.a.applyEngineEvent(f.work, input, { storage: {
    writeAtomic(path: string, bytes: string) {
      if (path.endsWith('workflow.json')) throw new Error('stop after preparation');
      atomicText(path, bytes);
    },
  } }), /stop after preparation/);
  const path = join(f.work.artifactRoot, 'work.json'), old = JSON.parse(readFileSync(path, 'utf8'));
  file(f.work.artifactRoot, 'work.json', { ...old, title: 'Concurrent display edit, not journal before/after' });
  const before = tree(f.work.artifactRoot);
  const recovery = cli(f.root, 'recover', undefined, ['-Work', f.work.key]);
  assert.equal(recovery.code, 1); assert.equal(recovery.json.error, 'ASDF_ENGINE_CONFLICT');
  assert.deepEqual(tree(f.work.artifactRoot), before);
});
it('post-commit observation failure retains applied progress and idempotent event result', async () => {
  const f = await fixture(), d = next(f);
  const input: any = { ...event({ ticket: d.ticket, revision: d.revision }, 'start'), eventId: d.ticket.eventId, ticket: d.ticket };
  assert.throws(() => f.a.applyEngineEvent(f.work, input, { observeCommitted() { throw new Error('status unavailable'); } }),
    (e: any) => e.operationApplied === true && e.code === 'ASDF_ENGINE_OBSERVATION_FAILED');
  assert.equal(next(f).kind, 'wait');
  assert.equal(f.a.applyEngineEvent(f.work, input).operationApplied, true);
});
it('legacy ADO queries and adoption preserve v1 approval/task history without inventing Feature gates', async () => {
  const a = await api(), ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 401, kind: 'parent', type: 'User Story', title: 'Historical approved work' });
  newItemWorktree(ctx, 401);
  setItem(401, { hld: { version: 3, approvedAt: '2026-11-06T08:00:00Z', approvedBy: 'actual historical author' },
    ado: { hldId: 402, hldOwned: true } });
  setItemStage(401, 'implementing');
  const work = resolveWork('ado:contoso:401');
  const state = getItem(401); state.schemaVersion = 1;
  file(work.artifactRoot, 'state.json', state);
  file(work.artifactRoot, 'sdd/ledger.md', '- 2026-11-06T08:00:00Z Task 1: complete (commits abcdef0..abcdef1, tests: npm test → pass)\n');
  const before = tree(work.artifactRoot), f = { root: newFolder(), work };
  assert.equal(next(f).stageId, 'checkout');
  assert.equal(next(f).stageId, 'checkout');
  assert.deepEqual(tree(work.artifactRoot), before);
  assert.equal(cli(f.root, 'compile', { eventId: 'legacy-compile', work: work.key }).code, 0);
  assert.equal(cli(f.root, 'open', { eventId: 'legacy-open', work: work.key }).code, 0);
  const snapshot = a.loadWorkflow(work).snapshot;
  assert.equal(snapshot.plan.mode, 'legacy');
  assert.equal(snapshot.stages['design-approval'], undefined);
  assert.equal(getItem(401).schemaVersion, 1);
  assert.equal(getItem(401).hld.approvedBy, 'actual historical author');
  assert.equal(snapshot.schemaVersion, 2);
});
it('receipt-only legacy feedback is pure reconcile and a guarded version-preserving recovery', async () => {
  await api(); const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 411, kind: 'parent', type: 'User Story', title: 'Interrupted feedback' });
  setItem(411, { ado: { hldId: 412, hldOwned: true }, hld: { version: 2, approvalRequestedAt: '2026-11-06T08:00:00Z' } });
  setItemStage(411, 'awaiting-approval');
  const work = resolveWork('ado:contoso:411'), state = getItem(411);
  state.schemaVersion = 1; file(work.artifactRoot, 'state.json', state);
  const interactionId = '11111111-1111-4111-a111-111111111111';
  file(work.artifactRoot, `live-interactions/${interactionId}.json`, {
    schemaVersion: 1, interactionId, itemId: 411, key: { watchId: '22222222-2222-4222-a222-222222222222', generation: 1 },
    kind: 'feedback', target: { designId: 412, version: 2, requestedAt: '2026-11-06T08:00:00Z', roundPostedAt: null },
    receivedAt: '2026-11-06T09:00:00Z', author: 'Actual user', summary: 'Revise this behavior', recordedCommentId: 5, status: 'recorded',
  });
  const f = { root: newFolder(), work }, before = tree(work.artifactRoot);
  assert.equal(next(f).kind, 'reconcile'); assert.equal(next(f).id, interactionId);
  assert.deepEqual(tree(work.artifactRoot), before);
  const recovery = cli(f.root, 'recover', undefined, ['-Work', work.key]);
  assert.equal(recovery.code, 0, JSON.stringify(recovery));
  assert.equal(getItem(411).stage, 'answers-received');
  assert.equal(getItem(411).schemaVersion, 1);
  assert.equal(getItem(411).hld.pendingFeedback.feedbackId, interactionId);
  const settled = tree(work.artifactRoot);
  assert.equal(cli(f.root, 'recover', undefined, ['-Work', work.key]).code, 0);
  assert.deepEqual(tree(work.artifactRoot), settled);
});
it('pre-work requests prepare effects and reconcile uncertainty without duplicate creation', async () => {
  const f = await fixture();
  const opened = cli(f.root, 'open', { eventId: 'bounded-request', request: {
    title: 'Separate local request', tracking: 'local', workspacePath: f.repo, selection: f.selection,
  } });
  assert.equal(opened.code, 0, JSON.stringify(opened));
  const d = opened.json.directive, id = d.subject.id;
  assert.ok(existsSync(join(f.root, 'context', 'engine-requests', `${id}.json`)), 'canonical v2 request must be <uuid>.json');
  const s = cli(f.root, 'start', d.ticket); assert.equal(s.code, 0, JSON.stringify(s));
  const observe = (outcome: string, returnedId: string | null) => file(join(f.root, 'context', 'engine-requests', id),
    `evidence/result-${++sequence}.json`, { schemaVersion: 2, kind: 'effect-observation', subject: d.subject,
      effectId: d.ticket.effect.effectId, operation: 'create-local-work', outcome, returnedId,
      source: { kind: 'local-result', id: 'actual-cli-result', complete: true, observedAt: '2026-11-07T08:05:00Z' } });
  assert.equal(cli(f.root, 'report', event(s.json, 'effect-result', { effectId: d.ticket.effect.effectId,
    outcome: 'uncertain', returnedId: null, source: observe('uncertain', null) })).code, 0);
  const waiting = cli(f.root, 'next', undefined, ['-Request', id]);
  assert.equal(waiting.json.kind, 'reconcile');
  assert.equal(cli(f.root, 'start', d.ticket).json.directive.kind, 'reconcile');
  // The explicit recorded effect is executed by the permitted local adapter,
  // never by the reducer; the actual returned storage identity settles it.
  const created = createLocalWork({ title: 'Separate local request', profile: 'express', workspacePath: f.repo });
  const report = { ...event(s.json, 'effect-result', { effectId: d.ticket.effect.effectId, outcome: 'confirmed',
    returnedId: created.key, source: observe('confirmed', created.key) }), expectedRevision: waiting.json.revision };
  assert.equal(cli(f.root, 'report', report).code, 0);
  const done = cli(f.root, 'next', undefined, ['-Request', id]).json;
  assert.equal(done.kind, 'done'); assert.equal(done.workKey, created.key);
  const reopened = cli(f.root, 'open', { eventId: 'bounded-request', request: {
    title: 'Separate local request', tracking: 'local', workspacePath: f.repo, selection: f.selection,
  } }).json.directive;
  assert.equal(reopened.subject.id, id); assert.equal(reopened.workKey, created.key);
});
it('legacy work-aware execution ignores malformed retired customization files', async () => {
  const a = await api(), ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 421, kind: 'parent', type: 'User Story', title: 'No phase loader' });
  newItemWorktree(ctx, 421);
  file(ctx.context, 'custom-instructions/org-contoso/project-storage/repo-storage/instructions.json', 'malformed legacy file');
  const { workExecutionContext } = await import('../scripts/lib/execution.ts');
  const packet = workExecutionContext(resolveWork('ado:contoso:421'));
  assert.equal(Object.hasOwn(packet, 'customInstructions'), false);
});
it('complete provider observations are source-bound, duplicate-neutral, and failed reads stay infrastructure errors', async () => {
  await api(); const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 431, kind: 'parent', type: 'User Story', title: 'Observed legacy work' });
  const work = resolveWork('ado:contoso:431'), f = { root: newFolder(), work };
  assert.equal(cli(f.root, 'open', { eventId: 'observe-open', work: work.key }).code, 0);
  const observation = (complete: boolean, revision: number) => file(work.artifactRoot, `evidence/provider-${revision}.json`, {
    schemaVersion: 2, kind: 'provider-observation', subject: { kind: 'work', key: work.key }, provider: 'ado',
    target: { org: 'contoso', project: 'Storage', id: 431 }, revision, observedAt: '2026-11-07T08:00:00Z',
    complete, signals: complete ? { workItem: { id: 431, assignedToMe: true, stateCategory: 'InProgress' } } : {},
  });
  const send = (source: any, id: string) => {
    const state = cli(f.root, 'status', undefined, ['-Work', work.key]).json;
    return cli(f.root, 'observe', { schemaVersion: 2, eventId: id, subject: state.subject, expectedRevision: state.revision,
      graphHash: state.graphHash, stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'observation', source });
  };
  const missing = send(observation(false, 1), 'missing');
  assert.equal(missing.code, 0); assert.equal(next(f).kind, 'error');
  assert.notEqual(getItem(431).stage, 'blocked'); assert.equal(getItem(431).hld.approvedAt, null);
  const actual = observation(true, 2), first = send(actual, 'actual');
  assert.equal(first.code, 0);
  assert.notEqual(next(f).kind, 'error');
  const repeated = send(actual, 'duplicate-source-new-event');
  assert.equal(repeated.code, 0); assert.equal(repeated.json.revision, first.json.revision);
});
it('engine rejects protected projection changes made by an unadapted legacy writer', async () => {
  await api(); const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 441, kind: 'parent', type: 'User Story', title: 'One transition owner' });
  const work = resolveWork('ado:contoso:441'), f = { root: newFolder(), work };
  assert.equal(cli(f.root, 'open', { eventId: 'authority-open', work: work.key }).code, 0);
  setItemStage(441, 'done');
  const before = tree(work.artifactRoot);
  assert.equal(next(f).kind, 'error');
  assert.equal(next(f).code, 'ASDF_ENGINE_AUTHORITY_CONFLICT');
  assert.deepEqual(tree(work.artifactRoot), before);
});
it('outside bookkeeping edits do not stop an opened item, and a real conflict names the changed field', async () => {
  await api(); newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 442, kind: 'parent', type: 'User Story', title: 'Bookkeeping edits' });
  const work = resolveWork('ado:contoso:442'), f = { root: newFolder(), work };
  assert.equal(cli(f.root, 'open', { eventId: 'bookkeeping-open', work: work.key }).code, 0);
  setItem(442, { stats: { questionRounds: 9 } });
  assert.notEqual(next(f).kind, 'error');
  setItem(442, { route: 'small' });
  const conflict = next(f);
  assert.equal(conflict.code, 'ASDF_ENGINE_AUTHORITY_CONFLICT');
  assert.match(conflict.message, /\(route\)/);
});
it('built-in ASDF instructions follow the installed version while team instructions stay pinned', () => {
  const path = join(newFolder('bindings'), 'SKILL.md');
  writeFileSync(path, 'Updated by an ASDF upgrade after the plan was built.\n');
  const binding = (kind: string) => ({ name: 'asdf:example', kind: 'skill', path, provenance: { kind, source: path, hash: 'a'.repeat(64) } });
  assert.equal(bindingHash(binding('builtin')), fingerprint(path).sha256);
  assert.equal(bindingHash(binding('harness')), 'a'.repeat(64));
});
it('a blocked local item resumes on request instead of asking to retry an attempt it does not have', async () => {
  await api();
  const local = historicalLocal(newContext(), 'blocked'), f = { root: newFolder(), work: local.work };
  const blocked = next(f);
  assert.equal(blocked.kind, 'blocked');
  assert.equal(blocked.retry, undefined);
  assert.match(blocked.next, /engine resume/);
  const resumed = cli(f.root, 'resume', undefined, ['-Work', local.key]);
  assert.equal(resumed.code, 0, JSON.stringify(resumed));
  assert.notEqual(next(f).kind, 'blocked');
});
it('an edited pre-engine design is adopted and asked about again on its edited content', async () => {
  await api(); newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 444, kind: 'parent', type: 'User Story', title: 'Edited design' });
  setItem(444, { ado: { hldId: 4440, hldOwned: true }, hld: { version: 1 } });
  setItemStage(444, 'awaiting-approval');
  const work = resolveWork('ado:contoso:444'), f = { root: newFolder(), work };
  const hld = file(work.artifactRoot, 'hld.md', '# HLD\nOriginal design.\n');
  assert.equal(cli(f.root, 'open', { eventId: 'edited-design-open', work: work.key }).code, 0);
  const asked = next(f);
  assert.equal(asked.kind, 'wait'); assert.equal(asked.stageId, 'design-approval');
  const edited = '# HLD\nEdited by the person before approving.\n';
  file(work.artifactRoot, 'hld.md', edited);
  const blocked = next(f);
  assert.equal(blocked.kind, 'blocked');
  assert.deepEqual(blocked.adopt, asked.question.target.artifacts.map((a: { path: string }) => a.path));
  const adopted = cli(f.root, 'adopt', undefined, ['-Work', work.key]);
  assert.equal(adopted.code, 0, JSON.stringify(adopted));
  const reasked = next(f);
  assert.equal(reasked.kind, 'wait'); assert.equal(reasked.stageId, 'design-approval');
  assert.notEqual(reasked.question.target.hash, asked.question.target.hash);
  const current = fingerprint(hld.path).sha256;
  assert.notEqual(current, hld.sha256);
  assert.deepEqual(reasked.question.target.artifacts.map((a: { sha256: string }) => a.sha256), [current]);
  assert.equal(readFileSync(hld.path, 'utf8'), edited, 'adoption never rewrites the person\'s edit');
});
it('an edited approved design reopens its approval and redoes only the stages after it', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f), s = start(f, d);
  assert.equal(cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: human(f, d, 'approve') })).code, 0);
  assert.equal(next(f).stageId, 'planning');
  const hld = d.target.artifacts.find((a: { path: string }) => /hld\.md$/.test(a.path)).path;
  writeFileSync(hld, `${readFileSync(hld, 'utf8')}\nEdited by the person after approval.\n`);
  const blocked = next(f);
  assert.equal(blocked.kind, 'blocked');
  assert.deepEqual(blocked.adopt, [hld]);
  assert.equal(cli(f.root, 'adopt', undefined, ['-Work', f.work.key]).code, 0);
  const status = cli(f.root, 'status', undefined, ['-Work', f.work.key]).json;
  assert.equal(status.stages['hld-synthesis'].state, 'completed', 'the edited design is kept, not regenerated');
  assert.equal(status.stages['design-review'].state, 'pending');
  assert.equal(status.stages['design-approval'].state, 'pending');
  assert.equal(next(f).stageId, 'design-review', 'only the stages after the edited design are redone');
});
it('ADO admission verifies a real current checkout instead of nullable historical metadata', async () => {
  const a = await api(), ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 451, kind: 'task', type: 'Task', title: 'Historical nullable checkout' });
  const old = newItemWorktree(ctx, 451);
  setItem(451, { route: 'small' }); setItemStage(451, 'implementing');
  const work = resolveWork('ado:contoso:451'), f = { root: newFolder(), work };
  assert.equal(cli(f.root, 'open', { eventId: 'null-checkout-open', work: work.key }).code, 0);
  const d = next(f);
  git('-C', old.repo, 'switch', '-qc', 'user/jdoe/foreign-branch');
  const attempted = cli(f.root, 'start', d.ticket);
  assert.equal(attempted.code, 1); assert.match(attempted.json.error, /EXECUTION|ASSIGNMENT/);
});
it('approved design source removal cannot authorize planning despite unchanged artifact contents', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f), s = start(f, d), proof = human(f, d, 'approve');
  assert.equal(cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: proof })).code, 0);
  file(f.work.artifactRoot, join('evidence', proof.path.split(/[\\/]/).at(-1)!), { schemaVersion: 2, kind: 'worker-summary', approved: true });
  const p = next(f);
  assert.equal(p.stageId, 'planning');
  assert.equal(cli(f.root, 'start', p.ticket).code, 1);
});
it('local receipt-only feedback uses a pure local-keyed seam and creates no numeric HLD fields', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f), id = '55555555-5555-4555-a555-555555555555';
  const original = file(f.work.artifactRoot, `live-interactions/${id}.json`, {
    schemaVersion: 2, kind: 'local-design-feedback', feedbackId: id, workKey: f.work.key, target: d.target,
    receivedAt: '2026-11-07T08:06:00Z', status: 'pending', consumedAt: null,
    source: { kind: 'host-message', sessionId: 'fixture-session', messageId: 'change-request', role: 'user',
      text: 'Revise this behavior before approval.', observedAt: '2026-11-07T08:06:00Z' },
  });
  const before = tree(f.work.artifactRoot);
  assert.equal(next(f).kind, 'reconcile'); assert.deepEqual(tree(f.work.artifactRoot), before);
  assert.equal(cli(f.root, 'recover', undefined, ['-Work', f.work.key]).code, 0);
  assert.equal(resolveWork(f.work.key).lifecycle.stage, 'answers-received');
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(f.work.artifactRoot, 'work.json'), 'utf8')), 'ado'), false);
  assert.notEqual(next(f).kind, 'reconcile');
  const recorded = file(f.work.artifactRoot, 'evidence/local-feedback-recorded.json', {
    schemaVersion: 2, kind: 'local-feedback-recorded', subject: d.ticket.subject, feedbackId: id, receipt: original,
    source: { kind: 'host-result', id: 'actual-local-recording', observedAt: '2026-11-07T08:07:00Z', complete: true },
  });
  f.a.applyEngineEvent(f.work, adapterEvent(f.work, 'design-operation', { operation: 'record', source: recorded }, 'local-record-original-feedback'));
  const proof = f.a.fingerprint(original.path);
  const revised = file(f.work.artifactRoot, 'revised-local-draft.md', '# Revised behavior\nThe accepted change has been applied.\n');
  const summary = 'Applied the accepted local change', out = [revised], runId = 'local-resolution-run';
  const capture = file(f.work.artifactRoot, 'evidence/local-resolution-capture.json', {
    schemaVersion: 2, kind: 'feedback-resolution-capture', subject: d.ticket.subject, feedbackId: id, target: d.target,
    runId, observedAt: '2026-11-07T08:08:00Z', status: 'completed', outputs: out,
    finalMessage: { id: 'actual-local-result', text: JSON.stringify({ summary, feedbackId: id, outputs: out }) },
  });
  const source = file(f.work.artifactRoot, 'evidence/local-resolution.json', {
    schemaVersion: 2, kind: 'feedback-resolution', subject: d.ticket.subject, feedbackId: id, target: d.target, receipt: proof, summary, outputs: out,
    source: { kind: 'host-run', runId, observedAt: '2026-11-07T08:08:00Z', status: 'completed', capture },
  });
  const consumed = consumeLocalDesignFeedback(f.work, id, summary, source);
  assert.ok(consumed.consumedAt);
  const revision = f.a.loadWorkflow(f.work).snapshot.revision;
  assert.equal(consumeLocalDesignFeedback(f.work, id, summary, source).consumedAt, consumed.consumedAt);
  assert.equal(f.a.loadWorkflow(f.work).snapshot.revision, revision);
  for (const mode of ['shared', 'owned'] as const) {
    const choice = file(f.work.artifactRoot, `evidence/local-driver-${mode}.json`, {
      schemaVersion: 2, kind: 'local-design-driver', subject: d.ticket.subject, target: d.target, mode,
      source: { kind: 'host-message', sessionId: 'fixture-session', messageId: `driver-${mode}`, role: 'user',
        text: mode === 'shared' ? 'Keep this design human-managed' : 'Continue the design here', observedAt: '2026-11-07T08:09:00Z' },
    });
    observeLocalDesignDriver(f.work, mode, choice);
    assert.equal(next(f).kind, mode === 'shared' ? 'wait' : 'run-stage');
  }
  assert.equal(JSON.parse(readFileSync(join(f.work.artifactRoot, 'work.json'), 'utf8')).ado, undefined);
});
it('actual local design publication binds the completed reviewed target and captured host result without numeric identities', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f), subject = d.ticket.subject, artifacts = d.target.artifacts, time = '2026-11-07T08:04:00Z';
  const manifest = file(f.work.artifactRoot, 'hld.v1.manifest.json', {
    schemaVersion: 2, kind: 'design-manifest', subject, version: 1, artifacts,
  });
  const capture = file(f.work.artifactRoot, 'evidence/local-publication-capture.json', {
    schemaVersion: 2, kind: 'host-publication-result', subject, id: 'actual-published-design', observedAt: time,
    target: d.target, version: 1, requestedAt: time, manifest, artifacts,
  });
  const source = file(f.work.artifactRoot, 'evidence/local-publication.json', {
    schemaVersion: 2, kind: 'design-publication', subject, target: d.target, version: 1, requestedAt: time,
    manifest, artifacts, source: { kind: 'host-publication', id: 'actual-published-design', observedAt: time, complete: true, capture },
  });
  const publicationEvent = adapterEvent(f.work, 'design-operation', { operation: 'publish', source }, 'actual-local-publication');
  f.a.applyEngineEvent(f.work, publicationEvent);
  const beforeReplay = tree(f.work.artifactRoot);
  f.a.applyEngineEvent(f.work, publicationEvent);
  assert.deepEqual(tree(f.work.artifactRoot), beforeReplay);
  const raw = JSON.parse(readFileSync(join(f.work.artifactRoot, 'work.json'), 'utf8'));
  assert.equal(raw.hld.version, 1);
  assert.equal(raw.hld.approvedAt, null);
  assert.equal(raw.ado, undefined);
  const approval = next(f);
  assert.equal(approval.kind, 'wait');
  const attempt = f.a.loadWorkflow(f.work).snapshot.stages['design-approval'];
  const question = { ticket: { subject }, questionId: approval.question.id, target: approval.question.target };
  const decided = cli(f.root, 'decide', adapterEvent(f.work, 'decision', {
    stageId: 'design-approval', attemptId: attempt.attemptId, actionId: attempt.actionId,
    decision: 'approve', source: human(f, question, 'approve'),
  }));
  assert.equal(decided.code, 0, JSON.stringify(decided));
});
it('an actual completed local child effect uses its committed linked WorkRef rather than an asserted completion', async () => {
  const f = await fixture('express', 'local', true), parent = f.parent!;
  while (next(f).kind !== 'done') await complete(f);
  const subject = { kind: 'work', key: parent.key };
  const relation = file(parent.artifactRoot, 'actual-child-link.json', {
    schemaVersion: 2, kind: 'local-relation-result', subject, role: 'children', resultId: 'actual-linked-child',
    observedAt: '2026-11-07T08:05:00Z', complete: true, records: [{ key: f.work.key, parent: parent.ref }],
  });
  f.a.applyEngineEvent(parent, adapterEvent(parent, 'work-relation', { role: 'children', source: relation }));
  const source = file(parent.artifactRoot, 'actual-child-completion.json', {
    schemaVersion: 2, kind: 'local-task-result', subject, resultId: 'actual-committed-child', observedAt: '2026-11-07T08:06:00Z',
    complete: true, workKey: f.work.key, workflow: f.a.fingerprint(join(f.work.artifactRoot, 'workflow.json')),
  });
  const event = adapterEvent(parent, 'task-effect', { source }, 'actual-child-completion');
  f.a.applyEngineEvent(parent, event);
  const snapshot = f.a.loadWorkflow(parent).snapshot, effect = snapshot.taskEffects?.[f.work.key];
  assert.ok(effect?.transport === 'local');
  assert.deepEqual(effect.ref, f.work.ref);
  assert.equal(effect.state, 'completed');
  f.a.applyEngineEvent(parent, event);
  assert.equal(f.a.loadWorkflow(parent).snapshot.revision, snapshot.revision);
});
it('a real exited process leaves a prepared commit that recover finishes without another dispatch', async () => {
  const f = await fixture(), d = next(f);
  const ticket = file(f.root, 'process-interruption-ticket.json', d.ticket);
  const url = (name: string) => JSON.stringify(pathToFileURL(join(REPO, 'scripts', 'lib', `${name}.ts`)).href);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { Session } from 'node:inspector';
    import { atomicText } from ${url('localState')};
    import { runEngine } from ${url('engine')};
    const session = new Session(); session.connect();
    const post = (method, params = {}) => new Promise((resolve, reject) =>
      session.post(method, params, (error, result) => error ? reject(error) : resolve(result)));
    await post('Debugger.enable'); globalThis.writeBoundary = atomicText;
    const { result: { objectId } } = await post('Runtime.evaluate', { expression: 'globalThis.writeBoundary' });
    await post('Debugger.setBreakpointOnFunctionCall', { objectId });
    session.on('Debugger.paused', ({ params }) => {
      session.post('Debugger.evaluateOnCallFrame', {
        callFrameId: params.callFrames[0].callFrameId, expression: 'JSON.stringify({ path, text })',
      }, (error, result) => {
        if (error) throw error;
        const value = JSON.parse(result.result.value);
        if (value.path.includes('transitions') && JSON.parse(value.text).status === 'committed') process.exit(86);
      });
      session.post('Debugger.resume');
    });
    const result = runEngine(['start', '-File', ${JSON.stringify(ticket.path)}]);
    session.disconnect(); console.log(result.output); process.exitCode = result.exitCode;
  `], { cwd: REPO, env: process.env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.error, undefined, child.stderr); assert.equal(child.status, 86, child.stdout + child.stderr);
  assert.equal(next(f).kind, 'reconcile');
  const recovered = cli(f.root, 'recover', undefined, ['-Work', f.work.key]);
  assert.equal(recovered.code, 0, JSON.stringify(recovered)); assert.equal(next(f).kind, 'wait');
  assert.equal(cli(f.root, 'start', d.ticket).json.directive.kind, 'reconcile');
});
it('final-suite evidence does not fabricate completed implementation tasks in the legacy ledger', async () => {
  const f = await fixture(), d = next(f), s = start(f, d), ledger = join(f.work.artifactRoot, 'sdd', 'ledger.md');
  const before = existsSync(ledger) ? readFileSync(ledger, 'utf8') : null;
  const proof = f.a.executeTestEvidence(f.work, s.ticket, 'final', 999, f.base);
  assert.ok(existsSync(proof.path));
  assert.equal(existsSync(ledger) ? readFileSync(ledger, 'utf8') : null, before);
});
it('local ADO-repository PR delivery uses prepared effects, real votes/policies and actual merge observation', async () => {
  const f = await fixture('express', 'pr');
  while (next(f).stageId !== 'delivery') await complete(f);
  const d = next(f);
  assert.equal(d.operation, 'create-pr');
  const sourceHead = git('-C', f.repo, 'rev-parse', 'HEAD');
  const repository = { org: 'contoso', project: 'Storage', name: 'Storage' };
  const confirm = (directive: any, result: any) => {
    const started = start(f, directive);
    const source = file(f.work.artifactRoot, `evidence/pr-effect-${++sequence}.json`, {
      schemaVersion: 2, kind: 'effect-observation', subject: directive.ticket.subject, effectId: directive.ticket.effect.effectId,
      operation: directive.ticket.effect.operation, outcome: 'confirmed', returnedId: 901, result,
      source: { kind: 'provider-result', id: `server-result-${sequence}`, complete: true, observedAt: '2026-11-07T08:08:00Z' },
    });
    const r = cli(f.root, 'report', event(started, 'effect-result', { effectId: directive.ticket.effect.effectId,
      outcome: 'confirmed', returnedId: 901, source }));
    assert.equal(r.code, 0, JSON.stringify(r));
  };
  confirm(d, { provider: 'ado', repository, id: 901, sourceHead, status: 'active', mergeCommit: null });
  const gate = next(f);
  assert.equal(gate.kind, 'ask'); assert.equal(gate.stageId, 'pr-review');
  const s = start(f, gate);
  assert.equal(cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: human(f, gate, 'approve') })).code, 1);
  const proof = file(f.work.artifactRoot, 'evidence/actual-pr-votes.json', {
    schemaVersion: 2, kind: 'pr-approval', subject: gate.ticket.subject, questionId: gate.questionId, targetHash: gate.target.hash,
    repository, prId: 901, head: sourceHead, status: 'active', mergeConflicts: false, build: 'succeeded',
    reviewers: [{ id: 'actual-reviewer-id', vote: 10, isRequired: true }],
    policies: [{ id: 'actual-policy-id', status: 'approved', required: true }], threads: [],
    source: { kind: 'provider-snapshot', revision: 7, observedAt: '2026-11-07T08:09:00Z', complete: true },
  });
  git('-C', f.repo, 'commit', '--allow-empty', '-m', 'Another head the checkout is not at');
  const changedHead = git('-C', f.repo, 'rev-parse', 'HEAD');
  git('-C', f.repo, 'reset', '--hard', sourceHead);
  const stale = file(f.work.artifactRoot, 'evidence/changed-head-votes.json', {
    ...JSON.parse(readFileSync(proof.path, 'utf8')), head: changedHead,
  });
  assert.equal(cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: stale })).code, 1,
    'votes for a HEAD the checkout is not at cannot approve');
  const observation = file(f.work.artifactRoot, 'evidence/changed-head-observation.json', {
    schemaVersion: 2, kind: 'provider-observation', subject: gate.ticket.subject, provider: 'ado',
    target: { repository, prId: 901 }, revision: 8, observedAt: '2026-11-07T08:10:00Z', complete: true,
    signals: { pr: { id: 901, repository, head: changedHead, status: 'active',
      reviewers: [{ id: 'actual-reviewer-id', vote: 10, isRequired: true }],
      policies: [{ id: 'actual-policy-id', status: 'approved', required: true }],
      build: 'succeeded', threads: [], mergeConflicts: false, mergeCommit: null } },
  });
  assert.equal(cli(f.root, 'observe', event(s, 'observation', { source: observation })).code, 1,
    'nor can a provider observation of another HEAD');
  assert.equal(cli(f.root, 'decide', event(s, 'decision', { decision: 'approve', source: proof })).code, 0);
  const merge = next(f);
  assert.equal(merge.operation, 'merge-pr');
  confirm(merge, { provider: 'ado', repository, id: 901, sourceHead, status: 'completed', mergeCommit: 'a'.repeat(40) });
  assert.equal(next(f).stageId, 'close-out');
  await complete(f);
  assert.equal(next(f).kind, 'done'); assert.equal(next(f).outcome, 'merged');
  assert.equal(resolveWork(f.work.key).legacyId, undefined);
});
it('legacy observations cannot substitute an assistant approved boolean for actual PR votes/policies', async () => {
  await api(); const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 461, kind: 'parent', type: 'User Story', title: 'Actual PR proof only' });
  newItemWorktree(ctx, 461);
  setItem(461, { ado: { prId: 462 } }); setItemStage(461, 'pr-open');
  const work = resolveWork('ado:contoso:461'), f = { root: newFolder(), work };
  assert.equal(cli(f.root, 'open', { eventId: 'legacy-pr-open', work: work.key }).code, 0);
  const s = cli(f.root, 'status', undefined, ['-Work', work.key]).json;
  const source = file(work.artifactRoot, 'evidence/boolean-pr.json', { schemaVersion: 2, kind: 'provider-observation',
    subject: s.subject, provider: 'ado', target: { org: 'contoso', project: 'Storage', id: 461 }, revision: 2,
    observedAt: '2026-11-07T08:00:00Z', complete: true,
    signals: { pr: { status: 'active', approved: true, build: 'succeeded', threads: [], mergeConflicts: false } },
  });
  const r = cli(f.root, 'observe', { schemaVersion: 2, eventId: 'boolean-pr', subject: s.subject, expectedRevision: s.revision,
    graphHash: s.graphHash, stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'observation', source });
  assert.equal(r.code, 1); assert.equal(getItem(461).stage, 'pr-open');
});
it('an ADO Feature container approves breakdown once and waits for actual children, never parent implementation', async () => {
  const a = await api(), ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 471, kind: 'feature', type: 'Feature', title: 'Container deliveries' });
  setItem(471, { ado: { hldId: 471 } });
  const work = resolveWork('ado:contoso:471'), f = { a, root: newFolder(), work };
  const facts: any = {};
  for (const [name, value] of Object.entries({ breakdownRequired: true, contractAffected: false, nfrAffected: false })) {
    const proof = file(work.artifactRoot, `evidence/${name}.json`, { schemaVersion: 2, kind: 'fact', workKey: work.key,
      fact: name, value, source: { kind: 'host-message', sessionId: 's', messageId: name, role: 'user',
        text: 'Deliver the Feature through its approved children.', observedAt: '2026-11-07T08:00:00Z' } });
    facts[name] = { value, evidence: [proof.path] };
  }
  assert.equal(cli(f.root, 'open', { eventId: 'container-open', work: work.key,
    selection: { profile: 'feature', options: { delivery: 'pr', facts } } }).code, 0);
  const observe = (children?: any[]) => {
    const status = cli(f.root, 'status', undefined, ['-Work', work.key]).json;
    const source = file(work.artifactRoot, `evidence/children-${++sequence}.json`, { schemaVersion: 2, kind: 'provider-observation',
      subject: status.subject, provider: 'ado', target: { org: 'contoso', project: 'Storage', id: 471 }, revision: sequence,
      observedAt: '2026-11-07T08:00:00Z', complete: true,
      signals: { workItem: { id: 471, assignedToMe: true, stateCategory: 'InProgress' }, ...(children ? { pbis: children } : {}) } });
    const r = cli(f.root, 'observe', { schemaVersion: 2, eventId: `children-event-${sequence}`, subject: status.subject,
      expectedRevision: status.revision, graphHash: status.graphHash, stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'observation', source });
    assert.equal(r.code, 0, JSON.stringify(r));
  };
  observe();
  await complete(f);
  const d = next(f), s = start(f, d);
  assert.equal(d.stageId, 'breakdown');
  const ready = cli(f.root, 'report', event(s, 'stage-result', { outcome: 'ready-for-approval', outputs: outputs(f, d), evidence: [] }));
  assert.equal(ready.code, 0, JSON.stringify(ready));
  const waiting = next(f), q = waiting.question;
  const gate = { ...d, questionId: q.id, target: q.target };
  assert.equal(cli(f.root, 'decide', event({ ...s, revision: ready.json.revision }, 'decision', { decision: 'approve', source: human(f, gate, 'approve') })).code, 0);
  assert.equal(next(f).kind, 'wait');
  assert.equal(getItem(471).stage, 'awaiting-pbis');
  observe([{ id: 472, parentId: 471, stateCategory: 'Completed' }, { id: 473, parentId: 471, stateCategory: 'Completed' }]);
  assert.equal(next(f).stageId, 'close-out');
  const closure = file(work.artifactRoot, 'evidence/actual-container-closure.json', {
    schemaVersion: 2, kind: 'provider-task-result', subject: { kind: 'work', key: work.key }, operation: 'closed',
    resultId: 'actual-feature-closure', observedAt: '2026-11-07T08:06:00Z', complete: true,
    task: { id: 471, org: 'contoso', project: 'Storage', parentId: null, assignedToMe: true,
      stateCategory: 'Completed', stateChangedAt: '2026-11-07T08:06:00Z' },
  });
  a.applyEngineEvent(work, adapterEvent(work, 'task-effect', { source: closure }, 'actual-feature-closure'));
  await complete(f);
  assert.equal(next(f).kind, 'done'); assert.equal(next(f).outcome, 'children-completed');
  assert.equal(existsSync(join(work.artifactRoot, 'hld.md')), false);
  assert.equal(a.loadWorkflow(work).snapshot.stages.implementation, undefined);
});
it('with no recorded breakdown fact, a PBI goes from intake to investigation and an ADO Feature to its breakdown', async () => {
  const a = await api(); newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 481, kind: 'parent', type: 'Product Backlog Item', title: 'One deliverable' });
  newItem({ org: 'contoso', project: 'Storage', id: 482, kind: 'feature', type: 'Feature', title: 'Several deliverables' });
  for (const [id, first] of [[481, 'investigation'], [482, 'breakdown']] as const) {
    const work = resolveWork(`ado:contoso:${id}`), f = { a, root: newFolder(), work };
    const opened = cli(f.root, 'open', { eventId: `type-open-${id}`, work: work.key, selection: { profile: 'feature', options: { delivery: 'pr' } } });
    assert.equal(opened.code, 0, JSON.stringify(opened));
    await complete(f);
    assert.equal(next(f).stageId, first);
  }
});
it('a new ADO request needs no process reads and prepares no Azure DevOps write when it opens', async () => {
  await api(); newContext(); const root = newFolder();
  const adoTarget = { org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', parentId: null,
    assignee: 'user@example.test', areaPath: 'Storage', iterationPath: 'Storage' };
  const opened = cli(root, 'open', { eventId: 'actual-ado-request', request: { title: 'Confirmed ADO fixture', tracking: 'ado',
    adoTarget, selection: { profile: 'feature', options: { delivery: 'pr' } } } });
  assert.equal(opened.code, 0, JSON.stringify(opened));
  const d = opened.json.directive;
  assert.notEqual(d.kind, 'error', JSON.stringify(d));
  assert.equal(cli(root, 'next', undefined, ['-Request', d.subject.id]).json.kind, d.kind);
  assert.deepEqual((await api()).readSnapshot((await api()).requestLocation(d.subject.id))!.effects, {});
});
it('answering a technical input question cannot masquerade as a missing approval or verification receipt', async () => {
  const f = await fixture(), d = next(f), s = start(f, d);
  const question = { id: 'actual-input-question', prompt: 'Choose the requested behavior.', choices: ['approve', 'decline'],
    target: { hash: 'a'.repeat(64), artifacts: [] } };
  const r = cli(f.root, 'report', event(s, 'stage-result', { outcome: 'input-required', question, outputs: [], evidence: [] }));
  assert.equal(r.code, 0);
  const source = human(f, { ...d, questionId: question.id, target: question.target }, 'approve');
  const bad = cli(f.root, 'decide', event({ ...s, revision: r.json.revision }, 'decision', { decision: 'approve', source }));
  assert.equal(bad.code, 1);
  assert.equal(f.a.loadWorkflow(f.work).snapshot.stages.intake.state, 'awaiting-input');
});
it('declared external inputs remain readable without authorizing escaped output writes', async () => {
  const f = await fixture(), sourceRoot = newFolder('declared-source');
  file(sourceRoot, 'policy.md', '# Explicit external knowledge\nNo implicit policy promotion.\n');
  const selection = { ...f.selection, options: { ...f.selection.options,
    externalInputs: [{ id: 'policy', type: 'rule', path: 'policy.md', root: sourceRoot, evidence: ['explicit-source-selection'] }] } };
  const before = next(f);
  assert.equal(cli(f.root, 'compile', { eventId: 'declared-source-revision', work: f.work.key,
    expectedRevision: before.revision, selection }).code, 0);
  const n = next(f); assert.equal(n.kind, 'run-stage');
  const loaded = f.a.loadWorkflow(f.work).snapshot;
  assert.ok(loaded.artifacts.policy, 'adopted declared external input must be recorded');
  assert.equal(loaded.artifacts.policy.path, join(sourceRoot, 'policy.md'));
  const s = start(f, n);
  const escaped = file(sourceRoot, 'request.json', '# Unowned output\n');
  assert.equal(cli(f.root, 'report', event(s, 'stage-result', { outcome: 'complete', outputs: [escaped], evidence: [] })).code, 1);
});
it('design-only local work binds a verified repository through its typed owner without creating a checkout', async () => {
  const f = await fixture(), work = createLocalWork({ title: 'Design before repository selection', profile: 'feature' });
  assert.equal(cli(f.root, 'open', { eventId: 'design-only-open', work: work.key }).code, 0);
  const status = cli(f.root, 'status', undefined, ['-Work', work.key]).json;
  const proof = file(work.artifactRoot, 'evidence/repository-choice.json', { schemaVersion: 2, kind: 'repository-selection',
    subject: status.subject, workspacePath: f.repo,
    source: { kind: 'host-message', sessionId: 's', messageId: 'repository-selection', role: 'user',
      text: 'Use the selected registered repository.', observedAt: '2026-11-07T08:00:00Z' } });
  const result = cli(f.root, 'observe', { schemaVersion: 2, eventId: 'bind-repository', subject: status.subject,
    expectedRevision: status.revision, graphHash: status.graphHash, stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow',
    kind: 'repository-bind', workspacePath: f.repo, source: proof });
  assert.equal(result.code, 0, JSON.stringify(result));
  const bound = resolveWork(work.key);
  assert.equal(bound.repository?.identity.provider, 'github');
  assert.equal(bound.repository?.checkout, null);
  assert.equal(bound.delivery.mode, 'local');
  assert.equal(git('-C', f.repo, 'branch', '--show-current'), 'user/jdoe/engine-fixture');
});
it('a plausible review header without its captured source cannot complete implementation', async () => {
  const f = await fixture();
  while (next(f).stageId !== 'implementation') await complete(f);
  const d = next(f), s = start(f, d), out = outputs(f, d);
  const tests = f.a.executeTestEvidence(f.work, s.ticket, 'task', 1, f.base);
  const plausible = review(f, d, s, 'task', out);
  const value = JSON.parse(readFileSync(plausible.path, 'utf8'));
  delete value.source.capture;
  const noCapture = file(f.work.artifactRoot, 'evidence/plausible-uncaptured-review.json', value);
  const r = cli(f.root, 'report', event(s, 'stage-result', { outcome: 'complete', outputs: out, evidence: [tests, noCapture] }));
  assert.equal(r.code, 1); assert.equal(next(f).kind, 'wait');
});
it('request profile compilation settles the missing selection without inventing human approval', async () => {
  await api(); const root = newFolder('request-profile');
  process.env.ASDF_SETTINGS = join(root, 'settings.json'); setSettings(join(root, 'context'));
  const opened = cli(root, 'open', { eventId: 'missing-profile', request: { title: 'Choose the bounded local recipe', tracking: 'local' } });
  assert.equal(opened.code, 0);
  const question = opened.json.directive, id = question.subject.id;
  const s = cli(root, 'start', question.ticket); assert.equal(s.code, 0);
  const compiled = cli(root, 'compile', { eventId: 'choose-profile', request: id, expectedRevision: s.json.revision,
    selection: { profile: 'express', options: { delivery: 'local' } } });
  assert.equal(compiled.code, 0, JSON.stringify(compiled));
  const d = cli(root, 'next', undefined, ['-Request', id]).json;
  assert.equal(d.kind, 'run-stage');
  const action = cli(root, 'start', d.ticket);
  assert.equal(action.code, 0, JSON.stringify(action));
  const state = JSON.parse(readFileSync(join(root, 'context', 'engine-requests', `${id}.json`), 'utf8'));
  assert.deepEqual(state.approvals, {});
});
it('plan revision rechecks compiled instruction content inside the real commit guard', async () => {
  const f = await fixture(), harnessRoot = join(f.root, 'harness');
  const instruction = file(harnessRoot, 'worker.md', '# Original bounded investigation\n');
  const input = file(f.root, 'revision-with-instruction.json', {
    eventId: 'instruction-race', work: f.work.key, expectedRevision: next(f).revision,
    selection: { ...f.selection, options: { ...f.selection.options,
      harness: { root: harnessRoot, selection: { schemaVersion: 2, id: 'fixture', extends: 'asdf',
        stageOverrides: { investigation: { mode: 'replace', instructionsFile: 'worker.md' } } } } } },
  });
  const before = tree(f.work.artifactRoot);
  const url = (name: string) => JSON.stringify(pathToFileURL(join(REPO, 'scripts', 'lib', `${name}.ts`)).href);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { Session } from 'node:inspector';
    import { writeFileSync } from 'node:fs';
    import { withSettingsGuard } from ${url('settings')};
    import { runEngine } from ${url('engine')};
    const session = new Session(); session.connect();
    const post = (method, params = {}) => new Promise((resolve, reject) =>
      session.post(method, params, (error, result) => error ? reject(error) : resolve(result)));
    await post('Debugger.enable'); globalThis.commitGuard = withSettingsGuard;
    const { result: { objectId } } = await post('Runtime.evaluate', { expression: 'globalThis.commitGuard' });
    await post('Debugger.setBreakpointOnFunctionCall', { objectId });
    let changed = false;
    session.on('Debugger.paused', () => {
      if (!changed) { changed = true; writeFileSync(${JSON.stringify(instruction.path)}, '# Changed before commit\\n'); }
      session.post('Debugger.resume');
    });
    const result = runEngine(['compile', '-File', ${JSON.stringify(input.path)}]);
    session.disconnect(); console.log(result.output); process.exitCode = result.exitCode;
  `], { cwd: REPO, env: process.env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.error, undefined, child.stderr);
  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.equal(JSON.parse(child.stdout).error, 'ASDF_ENGINE_EVIDENCE_STALE');
  assert.deepEqual(tree(f.work.artifactRoot), before);
});
it('pre-work profile selections use the real compiler validation rather than a success-shaped wrapper', async () => {
  await api(); const root = newFolder('request-validation');
  process.env.ASDF_SETTINGS = join(root, 'settings.json'); setSettings(join(root, 'context'));
  const invalidSelection = { profile: 'express', options: { delivery: 'local', variant: 'full' } };
  const rejected = cli(root, 'open', { eventId: 'invalid-request-profile', request: {
    title: 'Reject the invalid Express variant', tracking: 'local', selection: invalidSelection,
  } });
  assert.equal(rejected.code, 1, JSON.stringify(rejected));
  const opened = cli(root, 'open', { eventId: 'valid-request-profile', request: {
    title: 'Validate the explicit profile before creating work', tracking: 'local',
  } });
  assert.equal(opened.code, 0);
  const id = opened.json.directive.subject.id;
  const compiled = cli(root, 'compile', { eventId: 'invalid-profile-revision', request: id,
    expectedRevision: opened.json.revision, selection: invalidSelection });
  assert.equal(compiled.code, 1, JSON.stringify(compiled));
  assert.equal(cli(root, 'next', undefined, ['-Request', id]).json.stageId, 'profile-choice');
});
it('a PR intake binds its missing repository and preserves selected delivery during creation reconciliation', async () => {
  const f = await fixture('express', 'pr');
  const opened = cli(f.root, 'open', { eventId: 'request-needs-repository', request: {
    title: 'Create the explicitly selected PR delivery', tracking: 'local',
    selection: { profile: 'express', options: { delivery: 'pr' } },
  } });
  assert.equal(opened.code, 0);
  const d = opened.json.directive, id = d.subject.id;
  assert.equal(d.kind, 'ask'); assert.equal(d.stageId, 'repository-choice');
  const started = cli(f.root, 'start', d.ticket); assert.equal(started.code, 0);
  const root = join(f.root, 'context', 'engine-requests', id);
  const source = file(root, 'evidence/repository.json', { schemaVersion: 2, kind: 'repository-selection',
    subject: d.subject, workspacePath: f.repo,
    source: { kind: 'host-message', sessionId: 'fixture-session', messageId: 'requested-repository', role: 'user',
      text: 'Use the registered ADO repository for PR delivery.', observedAt: '2026-11-07T08:12:00Z' },
  });
  const bound = cli(f.root, 'observe', event(started.json, 'repository-bind', { workspacePath: f.repo, source }));
  assert.equal(bound.code, 0, JSON.stringify(bound));
  const create = cli(f.root, 'next', undefined, ['-Request', id]).json;
  assert.equal(create.stageId, 'create-work'); assert.equal(create.ticket.effect.inputs.delivery, 'pr');
  const s = cli(f.root, 'start', create.ticket); assert.equal(s.code, 0);
  const confirm = (work: any) => {
    const proof = file(root, `evidence/created-${work.ref.uuid}.json`, { schemaVersion: 2, kind: 'effect-observation',
      subject: d.subject, effectId: create.ticket.effect.effectId, operation: 'create-local-work', outcome: 'confirmed',
      returnedId: work.key, source: { kind: 'local-result', id: work.key, observedAt: '2026-11-07T08:13:00Z', complete: true },
    });
    return cli(f.root, 'report', event(s.json, 'effect-result', { effectId: create.ticket.effect.effectId,
      outcome: 'confirmed', returnedId: work.key, source: proof }));
  };
  const wrong = createLocalWork({ title: 'Create the explicitly selected PR delivery', profile: 'express', workspacePath: f.repo, delivery: 'local' });
  assert.equal(confirm(wrong).code, 1);
  const work = createLocalWork({ title: 'Create the explicitly selected PR delivery', profile: 'express', workspacePath: f.repo, delivery: 'pr' });
  assert.equal(confirm(work).code, 0);
  assert.equal(cli(f.root, 'next', undefined, ['-Request', id]).json.workKey, work.key);
});
it('governing provider signals cannot borrow assignment from another work item', async () => {
  await api(); newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 541, kind: 'parent', type: 'User Story', title: 'Exact assignment source' });
  const work = resolveWork('ado:contoso:541'), root = newFolder('assignment-binding');
  assert.equal(cli(root, 'open', { eventId: 'assignment-open', work: work.key }).code, 0);
  const state = cli(root, 'status', undefined, ['-Work', work.key]).json;
  const before = tree(work.artifactRoot);
  const proof = file(work.artifactRoot, 'evidence/wrong-work-assignment.json', { schemaVersion: 2, kind: 'provider-observation',
    subject: state.subject, provider: 'ado', target: { org: 'contoso', project: 'Storage', id: 541 },
    revision: 1, observedAt: '2026-11-07T08:14:00Z', complete: true,
    signals: { workItem: { id: 542, assignedToMe: true, stateCategory: 'InProgress', parentId: null } },
  });
  const r = cli(root, 'observe', { schemaVersion: 2, eventId: 'foreign-assignment', subject: state.subject,
    expectedRevision: state.revision, graphHash: state.graphHash, stageId: 'workflow', attemptId: 'workflow',
    actionId: 'workflow', kind: 'observation', source: proof });
  assert.equal(r.code, 1, JSON.stringify(r));
  const after = tree(work.artifactRoot); delete after[proof.path];
  assert.deepEqual(after, before);
});

for (const historical of [false, true]) for (const change of ['rebuild', 'delete'] as const) {
  it(`derived cache ${change} cannot wedge ${historical ? 'historical-image' : 'new'} prepared recovery`, async () => {
    const f = await fixture(), d = next(f), location = f.a.workLocation(f.work);
    const before = f.a.readSnapshot(location); assert.ok(before);
    const plan = before.plan, cache = join(f.work.artifactRoot, 'engine', 'compiled-plan.json');
    if (plan.mode !== 'profile') assert.fail('opened profile required');
    const journal = (id: string) => join(f.work.artifactRoot, 'engine', 'transitions', `${sha(id)}.json`);
    const addOldCacheImage = (transition: any) => {
      if (!transition.images.some((i: any) => i.path === cache)) {
        transition.images.push(f.a.image(cache, { schemaVersion: 2, ...plan }));
        writeFileSync(journal(transition.eventId), JSON.stringify(transition, null, 2) + '\n');
      }
    };
    if (historical) addOldCacheImage(f.a.transitions(location).find((t: any) => t.status === 'committed'));
    const source = file(f.work.artifactRoot, 'evidence/cache-recovery-pause.json', { schemaVersion: 2, kind: 'human-request',
      subject: d.subject, request: 'pause', source: { kind: 'host-message', sessionId: 'fixture-session', messageId: 'cache-pause',
        role: 'user', text: 'Pause this selected work.', observedAt: '2026-11-07T12:00:00Z' } });
    const input: any = event({ ticket: d.ticket, revision: d.revision }, 'pause', { reason: 'Pause this selected work', source });
    const { atomicText } = await import('../scripts/lib/localState.ts');
    assert.throws(() => f.a.applyEngineEvent(f.work, input, { storage: { writeAtomic(path: string, bytes: string) {
      if (path.endsWith('workflow.json')) throw new Error('interrupted after preparation');
      atomicText(path, bytes);
    } } }), /interrupted after preparation/);
    const pending = f.a.preparedTransitions(location)[0];
    if (historical) addOldCacheImage(pending);
    const images = JSON.stringify(pending.images);
    if (change === 'rebuild') {
      const candidate = cli(f.root, 'compile', { eventId: 'cache-candidate', work: f.work.key,
        selection: { profile: 'express', options: { delivery: 'local' } } });
      assert.equal(candidate.code, 0); assert.equal(candidate.json.operationApplied, false);
      assert.deepEqual(candidate.json.plan.compiled.facts, { breakdownRequired: { value: false, evidence: ['local-work'] } });
    } else rmSync(cache);
    assert.equal(next(f).kind, 'reconcile');
    const recovered = cli(f.root, 'recover', undefined, ['-Work', f.work.key]);
    assert.equal(recovered.code, 0, JSON.stringify(recovered));
    assert.equal(next(f).kind, 'paused');
    const snapshot = f.a.readSnapshot(location); assert.ok(snapshot);
    assert.deepEqual(snapshot.plan, plan);
    assert.deepEqual(JSON.parse(readFileSync(cache, 'utf8')).compiled.facts, plan.compiled.facts);
    const committed = f.a.readTransition(location, input.eventId);
    assert.ok(committed);
    assert.equal(committed.status, 'committed'); assert.equal(JSON.stringify(committed.images), images);
    const settled = tree(f.work.artifactRoot);
    assert.equal(f.a.applyEngineEvent(f.work, input).revision, recovered.json.revision);
    assert.deepEqual(tree(f.work.artifactRoot), settled);
    assert.equal(cli(f.root, 'resume', undefined, ['-Work', f.work.key]).code, 0);
    assert.equal(next(f).stageId, 'intake');
  });
}
it('no-selection cache rebuild preserves the admitted facts and candidate compilation never adopts', async () => {
  const f = await fixture(), location = f.a.workLocation(f.work), before = f.a.readSnapshot(location);
  assert.ok(before);
  if (before.plan.mode !== 'profile') assert.fail('opened profile required');
  const directive = next(f), cache = join(f.work.artifactRoot, 'engine', 'compiled-plan.json');
  const rebuilt = cli(f.root, 'compile', { eventId: 'admitted-cache', work: f.work.key });
  assert.equal(rebuilt.code, 0); assert.equal(rebuilt.json.operationApplied, false);
  assert.equal(rebuilt.json.plan.compiled.facts.outcomeClear?.value, true);
  assert.deepEqual(rebuilt.json.plan, before.plan);
  assert.deepEqual(JSON.parse(readFileSync(cache, 'utf8')).compiled.facts, before.plan.compiled.facts);
  const candidate = cli(f.root, 'compile', { eventId: 'unadopted-cache', work: f.work.key,
    selection: { profile: 'express', options: { delivery: 'local' } } });
  assert.equal(candidate.code, 0); assert.equal(candidate.json.operationApplied, false);
  assert.deepEqual(candidate.json.plan.compiled.facts, { breakdownRequired: { value: false, evidence: ['local-work'] } });
  assert.deepEqual(f.a.readSnapshot(location), before); assert.deepEqual(next(f), directive);
});
it('derived cache failure after approval retains the committed receipt without replay', async () => {
  const f = await fixture('feature');
  while (next(f).kind === 'run-stage') await complete(f);
  const d = next(f), started = start(f, d), source = human(f, d, 'approve');
  const input: any = event(started, 'decision', { decision: 'approve', source });
  const cache = join(f.work.artifactRoot, 'engine', 'compiled-plan.json');
  rmSync(cache); mkdirSync(cache);
  assert.throws(() => f.a.applyEngineEvent(f.work, input), (e: any) =>
    e.operationApplied === true && e.code === 'ASDF_ENGINE_OBSERVATION_FAILED');
  const location = f.a.workLocation(f.work), committed = f.a.readSnapshot(location);
  assert.ok(committed);
  assert.equal(committed.stages['design-approval'].state, 'completed');
  assert.deepEqual(committed.approvals['design-approval'].source, source);
  assert.equal(next(f).stageId, 'planning');
  assert.equal(f.a.applyEngineEvent(f.work, input).revision, committed.revision);
  assert.deepEqual(f.a.readSnapshot(location), committed);
  rmSync(cache, { recursive: true });
  assert.equal(cli(f.root, 'compile', { eventId: 'repair-approved-cache', work: f.work.key }).code, 0);
  assert.deepEqual(f.a.readSnapshot(location), committed); assert.equal(next(f).stageId, 'planning');
});
it('derived cache failure while opening leaves an applied idempotent work record', async () => {
  await api(); newContext();
  const work = createLocalWork({ title: 'Open independently of the derived cache', profile: 'express' });
  const root = newFolder('cache-open'), cache = join(work.artifactRoot, 'engine', 'compiled-plan.json');
  mkdirSync(cache, { recursive: true });
  const input = { eventId: 'cache-open', work: work.key, selection: { profile: 'express', options: { delivery: 'local' } } };
  const opened = cli(root, 'open', input);
  assert.equal(opened.code, 1); assert.equal(opened.json.operationApplied, true, JSON.stringify(opened));
  const bytes = readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8');
  assert.equal(cli(root, 'open', input).code, 0);
  assert.equal(readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8'), bytes);
});

export { api, fixture, cli, next, start, event, outputs, human, review, complete, file, tree };
