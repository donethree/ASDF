// Route compilation must preserve the approved design and verification boundaries without claiming execution.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import type { CompileOptions, FactName, ProfileId } from '../scripts/lib/workflowTypes.ts';
import { copyPlugin, REPO } from './helpers.ts';

async function compiler() {
  const path = join(REPO, 'scripts', 'lib', 'profiles.ts');
  assert.ok(readable(path), 'Task 2 compiler must exist before routes can be compiled');
  return (await import('../scripts/lib/profiles.ts')).compilePlan;
}

function readable(path: string): boolean {
  try { readFileSync(path); return true; } catch { return false; }
}

export function facts(values: Partial<Record<FactName, boolean>>): NonNullable<CompileOptions['facts']> {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value, evidence: [`intake:${name}`] }]));
}

const full = facts({ breakdownRequired: false, contractAffected: false, nfrAffected: false });
const qualified = facts({
  breakdownRequired: false, outcomeClear: true, acceptanceClear: true, smallIndependent: true,
  crossRepository: false, contractDesignRequired: false, migrationRequired: false, newDependency: false,
  nfrDecisionRequired: false, securityDesignRequired: false, repositoryUnderstood: true,
  verificationUnderstood: true, sourceOfTruthUnderstood: true, governingDesignRequired: false,
  implementationRequested: true, standaloneTaskOrBug: true, fewLines: true, managedChild: false,
});
const fullRoute = [
  'intake', 'investigation', 'requirements', 'hld-synthesis', 'design-review', 'design-approval',
  'planning', 'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'close-out',
];
const shortRoute = [
  'intake', 'investigation', 'requirements', 'checkout', 'implementation', 'verification',
  'self-review', 'delivery', 'close-out',
];

for (const profile of ['feature', 'bugfix', 'refactor'] as const) {
  it(`${profile} keeps the full design route even when the estimate is small`, async () => {
    const compile = await compiler();
    const plan = compile(profile, { delivery: 'local', facts: { ...full, ...qualified } });
    assert.deepEqual(plan.stages.map((stage) => stage.id), fullRoute);
    assert.equal(plan.policy.designApproval, 'required');
    assert.equal(plan.stages.find((stage) => stage.id === 'implementation')?.worker.behavior, profile);
  });
}

for (const profile of ['bugfix', 'refactor'] as const) {
  it(`${profile} uses only the explicitly requested qualifying small-task route`, async () => {
    const compile = await compiler();
    const plan = compile(profile, { delivery: 'local', variant: 'small', facts: qualified });
    assert.deepEqual(plan.stages.map((stage) => stage.id), shortRoute);
    assert.equal(plan.policy.designApproval, 'not-required');
    assert.equal(plan.policy.eligibility.status, 'requires-runtime-evidence');
    assert.equal(plan.stages.find((stage) => stage.id === 'implementation')?.worker.behavior, profile);
    assert.ok(plan.skippedStages.some((stage) => stage.id === 'hld-synthesis'));
    assert.ok(plan.stages.every((stage) => stage.consumes.every((input) => input.id !== 'hld' && input.id !== 'plan')));
  });
}

it('Express never acquires a synthetic HLD, planning, or approval input', async () => {
  const plan = (await compiler())('express', { delivery: 'local', facts: qualified });
  assert.deepEqual(plan.stages.map((stage) => stage.id), shortRoute);
  assert.equal(plan.policy.designApproval, 'not-required');
  assert.equal(plan.policy.eligibility.status, 'requires-runtime-evidence');
  assert.ok(plan.policy.eligibility.checks.some((check) => check.fact === 'implementationRequested'));
  assert.ok(plan.stages.every((stage) => stage.approval === 'none'));
  assert.ok(plan.stages.every((stage) => stage.consumes.every((input) => !['hld', 'plan', 'design-approval'].includes(input.id))));
  assert.ok(plan.stages.find((stage) => stage.id === 'verification')?.sensors.some((sensor) => sensor.id === 'verification-floor' && sensor.mode === 'blocking'));
  assert.ok(plan.stages.find((stage) => stage.id === 'implementation')?.sensors.some((sensor) => sensor.id === 'task-review' && sensor.mode === 'blocking'));
});

it('Express rejects every explicit route variant instead of dropping the selection', async () => {
  const compile = await compiler();
  for (const variant of ['full', 'small'] as const) {
    assert.throws(() => compile('express', { delivery: 'local', variant, facts: qualified }), /express.*variant|variant.*express/i);
  }
  const plan = compile('express', { delivery: 'local', facts: qualified });
  assert.deepEqual(plan.stages.map((stage) => stage.id), shortRoute);
  assert.equal(plan.policy.designApproval, 'not-required');
});

it('full conditional design and parent prelude are selected only from recorded facts', async () => {
  const plan = (await compiler())('feature', {
    delivery: 'pr', facts: facts({ breakdownRequired: true, contractAffected: true, nfrAffected: true }),
  });
  assert.deepEqual(plan.stages.map((stage) => stage.id), [
    'intake', 'breakdown', 'investigation', 'requirements', 'contract-requirements', 'nfr-requirements',
    'contract-design', 'nfr-design', 'hld-synthesis', 'design-review', 'design-approval', 'planning',
    'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'pr-review', 'merge', 'close-out',
  ]);
  assert.equal(plan.policy.breakdownApproval, 'required');
  assert.equal(plan.policy.prApproval, 'required');
  assert.ok(plan.stages.find((stage) => stage.id === 'hld-synthesis')?.consumes.some((input) => input.id === 'contract-design'));
});

it('unknown applicability stays conditional and never becomes a fabricated skip', async () => {
  const plan = (await compiler())('feature', { delivery: 'local' });
  const contract = plan.stages.find((stage) => stage.id === 'contract-design')!;
  assert.equal(contract.selection, 'conditional');
  assert.deepEqual(contract.decision.missingFacts, ['contractAffected']);
  assert.equal(plan.policy.breakdownApproval, 'conditional');
  assert.ok(!plan.skippedStages.some((stage) => stage.id === 'contract-design'));
  assert.ok(plan.stages.find((stage) => stage.id === 'hld-synthesis')?.consumes.some((input) => input.requirement === 'conditional'));
});

it('PR and local tails never invent the other delivery result', async () => {
  const compile = await compiler();
  const local = compile('express', { delivery: 'local', facts: qualified });
  const pr = compile('express', { delivery: 'pr', facts: qualified });
  assert.deepEqual(pr.stages.map((stage) => stage.id), [...shortRoute.slice(0, -1), 'pr-review', 'merge', 'close-out']);
  assert.ok(!local.stages.some((stage) => stage.id === 'pr-review' || stage.id === 'merge'));
  assert.equal(local.policy.prApproval, 'not-required');
  assert.ok(!local.stages.find((stage) => stage.id === 'close-out')?.consumes.some((input) => input.id === 'merge'));
});

it('ineligible Express is an error, not a silent full-profile fallback', async () => {
  const compile = await compiler();
  for (const [name, value] of [
    ['breakdownRequired', true], ['contractDesignRequired', true], ['migrationRequired', true],
    ['newDependency', true], ['nfrDecisionRequired', true], ['securityDesignRequired', true],
    ['governingDesignRequired', true], ['implementationRequested', false], ['smallIndependent', false],
    ['crossRepository', true], ['acceptanceClear', false],
  ] as const) {
    assert.throws(() => compile('express', { delivery: 'local', facts: { ...qualified, ...facts({ [name]: value }) } }), /ineligible.*express/i);
  }
});

it('unknown Express eligibility cannot authorize code or remove runtime evidence checks', async () => {
  const plan = (await compiler())('express', { delivery: 'local' });
  assert.equal(plan.policy.eligibility.status, 'requires-runtime-evidence');
  assert.ok(plan.policy.eligibility.missingFacts.includes('implementationRequested'));
  assert.deepEqual(plan.stages.map((stage) => stage.id), shortRoute);
});

it('small exceptions reject managed children, PBI-like work and needed design', async () => {
  const compile = await compiler();
  for (const changed of [
    { standaloneTaskOrBug: false }, { managedChild: true }, { fewLines: false },
    { governingDesignRequired: true }, { contractDesignRequired: true }, { nfrDecisionRequired: true },
  ]) assert.throws(() => compile('bugfix', { delivery: 'local', variant: 'small', facts: { ...qualified, ...facts(changed) } }), /ineligible.*small/i);
  assert.throws(() => compile('bugfix', { delivery: 'local', variant: 'small' }), /unknown.*small/i);
});

it('rejects a fifth profile, invalid values, and schema-1 new definitions', async () => {
  const compile = await compiler();
  assert.throws(() => compile('legacy' as ProfileId, { delivery: 'local' }), /profile/i);
  assert.throws(() => compile('feature', { delivery: 'local', variant: 'small' }), /variant/i);
  assert.throws(() => compile('feature', { delivery: 'none' } as unknown as CompileOptions), /delivery/i);
  assert.throws(() => compile('feature', { delivery: 'local', facts: { contractAffected: { value: 'false', evidence: ['scope'] } } } as unknown as CompileOptions), /fact/i);
  const root = copyPlugin();
  const path = join(root, 'workflows', 'profiles', 'feature.json');
  const definition = JSON.parse(readFileSync(path, 'utf8'));
  definition.schemaVersion = 1;
  writeFileSync(path, JSON.stringify(definition));
  assert.throws(() => compile('feature', { delivery: 'local', definitionRoot: root }), /schemaVersion.*2/i);
});

it('compiles byte-stable snapshots and hashes relevant instruction and definition content', async () => {
  const compile = await compiler();
  const root = copyPlugin();
  const options: CompileOptions = { delivery: 'local', definitionRoot: root, facts: full };
  const before = compile('feature', options);
  assert.equal(JSON.stringify(before), JSON.stringify(compile('feature', options)));
  const instruction = join(root, 'skills', 'brainstorming', 'SKILL.md');
  writeFileSync(instruction, readFileSync(instruction, 'utf8') + '\nAdditional bounded design guidance.\n');
  const changed = compile('feature', options);
  assert.notEqual(before.graphHash, changed.graphHash);
  assert.ok(changed.provenance.some((source) => source.path === instruction));
  const stagePath = join(root, 'workflows', 'stages', 'investigation.json');
  const stage = JSON.parse(readFileSync(stagePath, 'utf8'));
  stage.worker.boundaries.push('Read only the affected package.');
  writeFileSync(stagePath, JSON.stringify(stage));
  assert.notEqual(changed.graphHash, compile('feature', options).graphHash);
});

it('full routes require independent design-review evidence, not just an advisory document check', async () => {
  const compile = await compiler();
  const plan = compile('feature', { delivery: 'local', facts: full });
  assert.ok(plan.policy.requiredRuntimeChecks.includes('independent-design-review'));
  assert.ok(plan.stages.find((stage) => stage.id === 'design-review')?.sensors.some((sensor) => sensor.id === 'independent-design-review' && sensor.mode === 'blocking'));
});

it('definition changes cannot erase the mandatory approval and review floor', async () => {
  const compile = await compiler();
  for (const [id, field, value] of [
    ['design-approval', 'approval', 'none'],
    ['implementation', 'sensors', []],
    ['pr-review', 'approval', 'none'],
  ] as const) {
    const root = copyPlugin();
    const path = join(root, 'workflows', 'stages', `${id}.json`);
    const stage = JSON.parse(readFileSync(path, 'utf8'));
    stage[field] = value;
    writeFileSync(path, JSON.stringify(stage));
    assert.throws(() => compile('feature', { delivery: 'pr', definitionRoot: root, facts: full }), /approval|review|mandatory/i);
  }
  const root = copyPlugin();
  const path = join(root, 'workflows', 'stages', 'investigation.json');
  const stage = JSON.parse(readFileSync(path, 'utf8'));
  stage.schemaVersion = 1;
  writeFileSync(path, JSON.stringify(stage));
  assert.throws(() => compile('feature', { delivery: 'local', definitionRoot: root }), /schemaVersion.*2/i);
});
