import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { fixture, file, sha } from './task6-helpers.ts';
import { REPO } from './helpers.ts';
import { targetFor } from '../scripts/lib/engineTransitions.ts';
import * as evidenceOwner from '../scripts/lib/engineEvidence.ts';
const { executeTestEvidence } = evidenceOwner;
const admitTestReceipt = (evidenceOwner as any).admitTestReceipt;
import { workLocation } from '../scripts/lib/engineStore.ts';
import { independentNodeTests } from './helpers.ts';
import { createLocalWork } from '../scripts/lib/work.ts';
import { loadWorkflow, runEngine } from '../scripts/lib/engine.ts';
import { git } from './helpers.ts';

async function api() {
  assert.ok(existsSync(join(REPO, 'scripts', 'lib', 'sensors.ts')), 'deterministic artifact evaluator is not implemented');
  return import('../scripts/lib/sensors.ts');
}
async function document() {
  const a = await api(), f = await fixture();
  const scope = { ...file(f.work.artifactRoot, 'item.md', '## Scope\nReturn answer.\n## Acceptance criteria\nR-1: answer is 42.\nR-2: output remains bounded.\n'), id: 'scope', type: 'scope' };
  f.snapshot.artifacts.scope = scope;
  const index = file(f.work.artifactRoot, 'scope.index.json', { schemaVersion: 2, kind: 'evidence-index', subject: f.subject,
    stageId: 'requirements', artifact: scope, entities: [
      { id: 'R-1', kind: 'requirement' }, { id: 'R-2', kind: 'requirement' },
    ], claims: [], coverage: [] });
  f.snapshot.indexes = { scope: index };
  const output = file(f.work.artifactRoot, 'verification.json', '{"schemaVersion":2,"result":"actual checks"}\n');
  const code = { id: 'code:answer', kind: 'code', target: { kind: 'code', ...file(f.repo, 'app.js', readFileSync(join(f.repo, 'app.js'), 'utf8')) } };
  const test = { id: 'test:answer', kind: 'test', target: { kind: 'code', ...file(f.repo, 'acceptance.test.js', readFileSync(join(f.repo, 'acceptance.test.js'), 'utf8')) } };
  const value = { schemaVersion: 2, kind: 'evidence-index', subject: f.subject, stageId: 'verification',
    artifact: { ...output, id: 'verification', type: 'verification' }, entities: [code, test], claims: [],
    coverage: [{ requirementId: 'R-1', status: 'covered', targets: ['code:answer', 'test:answer'], sources: [] }] };
  const inputs: import('../scripts/lib/sensors.ts').SensorInputs = { outputs: [output], indexes: [file(f.work.artifactRoot, 'verification.index.json', value)] };
  const context: import('../scripts/lib/sensors.ts').SensorContext = { work: f.work, snapshot: f.snapshot, ticket: f.ticket, base: f.base };
  return { a, f, value, inputs, context, scope };
}
it('derives omitted requirements from the authoritative upstream index and Express requires code and executed test proof', async () => {
  const { a, f, inputs, context } = await document();
  const results = a.evaluateSensors(context, f.stage, inputs);
  const trace = results.find(r => r.checkId === 'traceability')!;
  assert.equal(trace.outcome, 'fail');
  assert.ok(trace.findings.some(x => x.id === 'R-2'));
  assert.ok(trace.findings.some(x => /executed/.test(x.reason)));
});
it('contradictory coverage rows in multiple current artifact registers are ambiguous, not resolved by last-writer order', async () => {
  const { a, f, value, inputs, context } = await document();
  const output = file(f.work.artifactRoot, 'supplemental.json', { scope: 'Supplemental evidence' });
  const stage = { ...f.stage, produces: [...f.stage.produces, { id: 'supplemental', type: 'evidence' as const, path: 'supplemental.json' }],
    sensors: [{ id: 'upstream-coverage', mode: 'advisory' as const }] };
  const contradictory = file(f.work.artifactRoot, 'supplemental.index.json', { ...value,
    artifact: { ...output, id: 'supplemental', type: 'evidence' }, entities: [],
    coverage: [{ requirementId: 'R-1', status: 'gap', targets: [], sources: [], reason: 'This register contradicts the claimed coverage.' }],
  });
  inputs.outputs.push(output); inputs.indexes.push(contradictory);
  assert.equal(a.evaluateSensors(context, stage, inputs)[0].outcome, 'could-not-run');
  inputs.indexes.reverse();
  assert.equal(a.evaluateSensors(context, stage, inputs)[0].outcome, 'could-not-run');
});
it('sections ignore fences and comments; missing, empty, duplicates and unsupported markup never pass', async () => {
  const a = await api(), f = await fixture();
  const stage = structuredClone(f.stage);
  stage.id = 'requirements'; stage.produces = [{ id: 'scope', type: 'scope', path: 'item.md' }];
  stage.sensors = [{ id: 'artifact-shape', mode: 'advisory' }];
  const context = { work: f.work, snapshot: f.snapshot, ticket: { ...f.ticket, stageId: 'requirements' }, base: f.base };
  for (const [text, expected] of [
    ['```md\n## Scope\n## Acceptance criteria\n```\n<!--\n## Scope\n## Acceptance criteria\n-->\n', 'fail'],
    ['', 'fail'], ['## Scope\n## Scope\n## Acceptance criteria\n', 'could-not-run'],
    ['> ## Scope\n## Acceptance criteria\n', 'could-not-run'], ['Scope\n-----\n## Acceptance criteria\n', 'could-not-run'],
    ['````\n## Scope\n', 'could-not-run'], ['<div>\n## Scope\n</div>\n', 'could-not-run'],
    ['## Scope\nReal content\n## Acceptance criteria\nReal criteria\n', 'pass'],
  ]) {
    const output = file(f.work.artifactRoot, 'item.md', text);
    assert.equal(a.evaluateSensors(context, stage, { outputs: [output], indexes: [] })[0].outcome, expected);
  }
  assert.notEqual(a.evaluateSensors(context, stage, { outputs: [], indexes: [] })[0].outcome, 'pass');
});
it('stale or foreign indexes, undeclared sources, escaped code paths and fake exclusions cannot verify', async () => {
  const { a, f, value, inputs, context } = await document();
  for (const change of [
    (v: any) => { v.subject.key = 'local:00000000-0000-0000-0000-000000000000'; },
    (v: any) => { v.artifact.sha256 = sha('stale'); },
    (v: any) => { v.claims = [{ id: 'claim-1', sources: ['unknown-source'] }]; },
    (v: any) => { v.entities[0].target.path = join(f.repo, '..', 'outside.js'); },
    (v: any) => { v.coverage.push({ requirementId: 'R-2', status: 'deferred', targets: [], sources: [], reason: 'later' }); },
  ]) {
    const v = structuredClone(value); change(v);
    inputs.indexes = [file(f.work.artifactRoot, 'verification.index.json', v)];
    const results = a.evaluateSensors(context, { ...f.stage, sensors: [{ id: 'claim-sources', mode: 'advisory' }, { id: 'traceability', mode: 'advisory' }] }, inputs);
    assert.ok(results.some(r => r.outcome !== 'pass'));
  }
  writeFileSync(inputs.indexes[0].path, '{}');
  assert.ok(a.evaluateSensors(context, f.stage, inputs).some(r => r.outcome !== 'pass'));
});
it('the approved design target includes authoritative source-register hashes, not just prose hashes', async () => {
  const { f, context } = await document();
  const gate = { ...f.stage, approval: 'design' as const };
  const original = targetFor(gate, f.snapshot, f.work);
  f.snapshot.indexes!.scope = file(f.work.artifactRoot, 'scope.index.json', '{"schemaVersion":2,"different":"register"}\n');
  const changed = targetFor(gate, f.snapshot, f.work);
  assert.notEqual(original.hash, changed.hash, 'register changes must change the approved content target');
});
it('Express traces actual acceptance to current code and real checks with an exact justified scoped exclusion', async () => {
  const { a, f, value, inputs, context } = await document();
  const tests = independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base));
  inputs.tests = [tests];
  context.verifyTests = p => admitTestReceipt(workLocation(f.work), p, f.ticket, 'final');
  const decision = file(f.work.artifactRoot, 'exclusion.json', { schemaVersion: 2, kind: 'sensor-exclusion', subject: f.subject,
    stageId: 'verification', requirementId: 'R-2', status: 'not-applicable', reason: 'The explicitly excluded behavior is outside this request.',
    artifactHash: f.snapshot.artifacts.scope.sha256, register: f.snapshot.indexes!.scope,
    source: { ...f.user, messageId: 'exclude-r2', text: 'Exclude R-2 from this scoped request; it is outside the accepted work.' } });
  (evidenceOwner as any).recordSensorDecision(f.work, decision);
  context.verifyDecision = p => (evidenceOwner as any).admitSensorDecision(workLocation(f.work), p);
  value.coverage.push({ requirementId: 'R-2', status: 'not-applicable', targets: [], sources: [], reason: 'The explicitly excluded behavior is outside this request.', decision } as any);
  inputs.indexes = [file(f.work.artifactRoot, 'verification.index.json', value)];
  const results = a.evaluateSensors(context, f.stage, inputs);
  assert.equal(results.find(r => r.checkId === 'traceability')!.outcome, 'pass', JSON.stringify(results));
  const full = { ...context, snapshot: structuredClone(context.snapshot) };
  if (full.snapshot.plan.mode !== 'profile') assert.fail('profile required');
  full.snapshot.plan.compiled.variant = 'full';
  full.verifyTests = context.verifyTests;
  assert.equal(a.evaluateSensors(full, f.stage, inputs).find(r => r.checkId === 'traceability')!.outcome, 'fail');
});
it('source attribution can verify an explicit immutable Git source before checkout without pretending current code is unchanged', async () => {
  const a = await api(), f = await fixture();
  const work = createLocalWork({ title: 'Read-only design grounding', profile: 'feature', workspacePath: f.repo });
  const { snapshot } = loadWorkflow(work);
  if (snapshot.plan.mode !== 'profile') assert.fail('profile required');
  const stage = snapshot.plan.compiled.stages.find(s => s.id === 'investigation')!;
  const output = file(work.artifactRoot, 'analysis.json', { summary: 'At the referenced commit the exported answer was 42.' });
  const index = file(work.artifactRoot, 'source.index.json', { schemaVersion: 2, kind: 'evidence-index',
    subject: { kind: 'work', key: work.key }, stageId: stage.id, artifact: { ...output, id: 'analysis', type: 'analysis' },
    entities: [{ id: 'source:answer', kind: 'source', target: { kind: 'git-source', path: join(f.repo, 'app.js'),
      head: git('-C', f.repo, 'rev-parse', 'HEAD'), sha256: sha(readFileSync(join(f.repo, 'app.js'), 'utf8')) } }],
    claims: [{ id: 'C-1', sources: ['source:answer'] }], coverage: [] });
  const context = { work, snapshot, ticket: { ...f.ticket, subject: { kind: 'work' as const, key: work.key }, stageId: stage.id,
    graphHash: snapshot.plan.compiled.graphHash }, base: f.base };
  const first = a.evaluateSensors(context, stage, { outputs: [output], indexes: [index] });
  assert.equal(first[0].outcome, 'pass', JSON.stringify(first));
  file(f.repo, 'app.js', 'export const answer = 13;\n');
  assert.equal(a.evaluateSensors(context, stage, { outputs: [output], indexes: [index] })[0].outcome, 'pass',
    'an explicitly historical source is verified against its Git object, not misrepresented as current code');
});
it('a plausible worker-written exclusion is not an adopted human scope decision', async () => {
  const { a, f, value, inputs, context } = await document();
  inputs.tests = [independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base))];
  context.verifyTests = p => admitTestReceipt(workLocation(f.work), p, f.ticket, 'final');
  const decision = file(f.work.artifactRoot, 'unadopted-exclusion.json', { schemaVersion: 2, kind: 'sensor-exclusion', subject: f.subject,
    stageId: 'verification', requirementId: 'R-2', status: 'not-applicable', reason: 'Outside this request.',
    artifactHash: value.artifact.sha256, source: f.user });
  value.coverage.push({ requirementId: 'R-2', status: 'not-applicable', targets: [], sources: [], reason: 'Outside this request.', decision } as any);
  inputs.indexes = [file(f.work.artifactRoot, 'verification.index.json', value)];
  assert.notEqual(a.evaluateSensors(context, f.stage, inputs).find(r => r.checkId === 'traceability')!.outcome, 'pass',
    'matching user-shaped JSON cannot adopt an exception outside the one decision owner');
});
it('configured tool sensors consume actual owner-admitted runs and explicit not-applicable policy, not manifest availability', async () => {
  const { a, f, inputs, context } = await document();
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['--test', 'acceptance.test.js'] }, timeoutMs: 10000, result: 'exit-code' },
    { id: 'lint', command: { executable: process.execPath, args: ['--check', 'app.js'] }, timeoutMs: 10000, result: 'exit-code' },
    { id: 'typecheck', notApplicable: 'No separate type checker is configured for this source.' },
  ] });
  inputs.tests = [independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base))];
  context.verifyTests = p => admitTestReceipt(workLocation(f.work), p, f.ticket, 'final');
  const results = a.evaluateSensors(context, { ...f.stage, sensors: [{ id: 'lint', mode: 'advisory' }, { id: 'typecheck', mode: 'advisory' }] }, inputs);
  assert.deepEqual(results.map(r => r.outcome), ['pass', 'not-applicable']);
});
it('an input index registers only against an explicitly accepted external artifact through the same engine owner', async () => {
  const f = await fixture(), externalRoot = join(f.root, 'external');
  const source = file(externalRoot, 'scope.md', '## Scope\nImported scope.\n## Acceptance criteria\nE-1: preserve the imported boundary.\n');
  const selection = file(f.work.artifactRoot, 'import-selection.json', { eventId: 'accepted-external-source', work: f.work.key,
    expectedRevision: loadWorkflow(f.work).snapshot.revision, selection: { profile: 'express', options: {
      delivery: 'local', externalInputs: [{ id: 'external-scope', type: 'scope', path: 'scope.md', root: externalRoot, evidence: ['Explicitly accepted source.'] }],
    } } });
  const compiled = runEngine(['compile', '-File', selection.path]);
  assert.equal(compiled.exitCode, 0, compiled.output);
  const index = file(f.work.artifactRoot, 'import.index.json', { schemaVersion: 2, kind: 'evidence-index', subject: f.subject,
    stageId: 'external-input', artifact: { ...source, id: 'external-scope', type: 'scope' }, entities: [{ id: 'E-1', kind: 'requirement' }], claims: [], coverage: [] });
  assert.equal(typeof (evidenceOwner as any).registerInputIndex, 'function', 'accepted external registers need an actual admitted operation');
  (evidenceOwner as any).registerInputIndex(f.work, index);
  assert.deepEqual(loadWorkflow(f.work).snapshot.indexes!['external-scope'], index);
  const invalid = JSON.parse(readFileSync(index.path, 'utf8')); invalid.artifact.id = 'unregistered-source';
  assert.throws(() => (evidenceOwner as any).registerInputIndex(f.work, file(f.work.artifactRoot, 'wrong-import.index.json', invalid)));
  const revised = JSON.parse(readFileSync(index.path, 'utf8'));
  revised.entities.push({ id: 'E-2', kind: 'requirement' });
  const fresh = file(f.work.artifactRoot, 'import.index.json', revised);
  const revision = file(f.work.artifactRoot, 'import-revision.json', {
    ...JSON.parse(readFileSync(selection.path, 'utf8')), eventId: 'explicit-external-index-revision',
    expectedRevision: loadWorkflow(f.work).snapshot.revision,
  });
  const adopted = runEngine(['compile', '-File', revision.path]);
  assert.equal(adopted.exitCode, 0, adopted.output);
  assert.deepEqual(loadWorkflow(f.work).snapshot.indexes!['external-scope'], fresh,
    'the explicit source revision must adopt the current external register instead of retaining a stale-index loop');
  assert.deepEqual(loadWorkflow(f.work).snapshot.observedChanges, []);
});
