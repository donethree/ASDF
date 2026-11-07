// Explicit harness selection replaces one worker and validates the active artifact graph and physical roots.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import type { CapabilityRegistry, CompileOptions, StageDefinition } from '../scripts/lib/workflowTypes.ts';
import { copyPlugin, newFolder, REPO } from './helpers.ts';

async function api() {
  assert.ok(existsSync(join(REPO, 'scripts', 'lib', 'harness.ts')), 'Task 2 harness resolver must exist');
  return { ...(await import('../scripts/lib/profiles.ts')), ...(await import('../scripts/lib/harness.ts')) };
}

function harness(value: Record<string, unknown> = {}) {
  const root = newFolder('harness');
  mkdirSync(join(root, 'instructions'));
  writeFileSync(join(root, 'instructions', 'implementation.md'), 'Implement only the selected stage.\n');
  const selection = { schemaVersion: 2, id: 'team', extends: 'asdf', ...value };
  writeFileSync(join(root, 'harness.json'), JSON.stringify(selection));
  return { root, selection: 'harness.json' };
}

const capabilities: CapabilityRegistry = {
  agents: { 'team-builder': { available: true } },
  skills: { 'team-tdd': { available: true } },
  sensors: { 'contract-coverage': { available: true } },
};
const replacement = {
  mode: 'replace', agent: 'team-builder', skills: ['team-tdd'],
  instructionsFile: 'instructions/implementation.md', sensors: ['contract-coverage'],
};
const base: CompileOptions = {
  delivery: 'local',
  facts: {
    breakdownRequired: { value: false, evidence: ['intake'] },
    contractAffected: { value: false, evidence: ['analysis'] },
    nfrAffected: { value: false, evidence: ['analysis'] },
  },
};
function added(id = 'team:audit', dependsOn = ['implementation']): StageDefinition {
  return {
    schemaVersion: 2, id, phase: 'review', dependsOn,
    consumes: [{ id: 'implementation', type: 'implementation', requirement: 'required' }],
    produces: [{ id: 'audit', type: 'evidence', path: 'audit.json' }],
    worker: { agent: 'team-builder', skills: ['team-tdd'], instructionsFiles: ['instructions/implementation.md'], behavior: 'custom', boundaries: ['Audit only; do not implement.'] },
    sensors: [{ id: 'contract-coverage', mode: 'advisory' }],
    applicability: { op: 'always' }, approval: 'none',
  };
}

it('custom replacement selects exactly one worker and preserves mandatory review checks', async () => {
  const { compilePlan, resolveHarness } = await api();
  const selected = harness({ stageOverrides: { implementation: replacement } });
  const resolved = resolveHarness(selected.selection, selected.root);
  assert.equal(resolved.id, 'team');
  const plan = compilePlan('feature', { ...base, harness: selected, capabilities });
  const implementation = plan.stages.filter((stage) => stage.id === 'implementation');
  assert.equal(implementation.length, 1);
  assert.equal(implementation[0].worker.agent, 'team-builder');
  assert.deepEqual(implementation[0].worker.skills, ['team-tdd']);
  assert.equal(implementation[0].bindings.instructions[0].path, join(selected.root, 'instructions', 'implementation.md'));
  assert.ok(implementation[0].sensors.some((sensor) => sensor.id === 'task-review' && sensor.mode === 'blocking'));
  assert.equal(implementation[0].provenance.kind, 'harness');
});

it('work-specific replacement wins explicitly over the selected harness', async () => {
  const { compilePlan } = await api();
  const selected = harness({ stageOverrides: { implementation: replacement } });
  const work = harness({ id: 'work', stageOverrides: { implementation: { ...replacement, agent: 'work-builder' } } });
  const plan = compilePlan('feature', { ...base, harness: selected, workSelection: work, capabilities: { ...capabilities, agents: { ...capabilities.agents, 'work-builder': { available: true } } } });
  assert.equal(plan.stages.find((stage) => stage.id === 'implementation')?.worker.agent, 'work-builder');
  assert.equal(plan.stages.find((stage) => stage.id === 'implementation')?.provenance.kind, 'work');
});

it('namespaced additions topologically order dependencies and validate explicit external inputs', async () => {
  const { compilePlan } = await api();
  const stage = added('team:audit', ['implementation', 'team:knowledge']);
  stage.consumes.push({ id: 'knowledge', type: 'knowledge', requirement: 'required' });
  const knowledge = added('team:knowledge', ['requirements']);
  knowledge.consumes = [{ id: 'request', type: 'request', requirement: 'required' }];
  knowledge.produces = [{ id: 'knowledge', type: 'knowledge', path: 'knowledge.json' }];
  const selected = harness({ profileOverrides: { feature: { detail: 'comprehensive', addedStages: [stage, knowledge] } } });
  const plan = compilePlan('feature', { ...base, harness: selected, capabilities });
  const ids = plan.stages.map((node) => node.id);
  assert.ok(ids.indexOf('team:knowledge') < ids.indexOf('team:audit'));
  assert.ok(ids.indexOf('implementation') < ids.indexOf('team:audit'));
  stage.consumes.push({ id: 'policy', type: 'rule', requirement: 'required' });
  const externalHarness = harness({ profileOverrides: { feature: { addedStages: [stage, knowledge] } } });
  assert.throws(() => compilePlan('feature', { ...base, harness: externalHarness, capabilities }), /required input.*policy/i);
  assert.throws(() => compilePlan('feature', { ...base, harness: externalHarness, capabilities, externalInputs: [{ id: 'policy', type: 'rule', path: 'rules.md', root: externalHarness.root, evidence: ['approved-rule'] }] }), /file/i);
});

it('readable explicit external artifacts resolve without inventing a producer', async () => {
  const { compilePlan } = await api();
  const stage = added();
  stage.consumes.push({ id: 'policy', type: 'rule', requirement: 'required' });
  const selected = harness({ profileOverrides: { feature: { addedStages: [stage] } } });
  writeFileSync(join(selected.root, 'rules.md'), 'Approved team rule.\n');
  const plan = compilePlan('feature', { ...base, harness: selected, capabilities, externalInputs: [{ id: 'policy', type: 'rule', path: 'rules.md', root: selected.root, evidence: ['approval:rule'] }] });
  assert.ok(plan.externalInputs.some((input) => input.id === 'policy' && input.path === join(selected.root, 'rules.md')));
  assert.ok(!plan.stages.some((node) => node.produces.some((output) => output.id === 'policy')));
});

it('rejects unknown and fifth profile overrides, duplicate replacements and legacy boundary keys', async () => {
  const { compilePlan, resolveHarness } = await api();
  for (const value of [
    { profileOverrides: { legacy: {} } }, { profileOverrides: { feature: {}, hotfix: {} } },
    { before: {} }, { stageOverrides: { implementation: { ...replacement, after: [] } } },
    { schemaVersion: 1 }, { stageOverrides: { missing: replacement } },
  ]) {
    const selected = harness(value);
    assert.throws(() => resolveHarness(selected.selection, selected.root), /profile|unknown|schemaVersion|stage/i);
  }
  const selected = harness({
    stageOverrides: { implementation: replacement },
    profileOverrides: { feature: { stageOverrides: { implementation: replacement } } },
  });
  assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities }), /multiple replacements.*implementation/i);
});

it('missing explicitly selected workers, skills, instructions and sensors never silently fall back', async () => {
  const { compilePlan } = await api();
  for (const override of [
    { ...replacement, agent: 'not-installed' }, { ...replacement, skills: ['not-installed'] },
    { ...replacement, instructionsFile: 'missing.md' }, { ...replacement, sensors: ['not-installed'] },
  ]) {
    const selected = harness({ stageOverrides: { implementation: override } });
    assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities }), /binding|instruction|file/i);
  }
  const selected = harness({ stageOverrides: { implementation: replacement } });
  assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities: { ...capabilities, agents: { 'team-builder': { available: false, reason: 'disabled' } } } }), /unavailable.*team-builder/i);
});

it('rejects traversal, absolute, missing and physically escaped selected paths', async () => {
  const { resolveHarness } = await api();
  const selected = harness();
  assert.throws(() => resolveHarness('../harness.json', selected.root), /unsafe|outside/i);
  assert.throws(() => resolveHarness(join(selected.root, 'harness.json'), selected.root), /unsafe|relative/i);
  assert.throws(() => resolveHarness('missing.json', selected.root), /file/i);
  const outside = newFolder('outside');
  mkdirSync(join(selected.root, 'linked'));
  const link = join(selected.root, 'escape');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(outside, 'instructions.md'), 'Outside authorized root.\n');
  const escaping = harness({ stageOverrides: { implementation: { ...replacement, instructionsFile: 'escape/instructions.md' } } });
  symlinkSync(outside, join(escaping.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveHarness(escaping.selection, escaping.root), /outside|unsafe/i);
});

it('rejects cycles, unknown dependencies, duplicate IDs and conflicting artifact owners', async () => {
  const { compilePlan } = await api();
  for (const stages of [
    [added('team:a', ['team:b']), added('team:b', ['team:a'])],
    [added('team:a', ['absent'])],
    [added('team:a'), added('team:a')],
    [added('team:a'), added('team:b')],
    [{ ...added(), produces: [{ id: 'other', type: 'evidence' as const, path: 'implementation.json' }] }],
    [{ ...added(), produces: [{ id: 'other', type: 'evidence' as const, path: '../outside.json' }] }],
    [added('audit')],
  ]) {
    const selected = harness({ profileOverrides: { feature: { addedStages: stages } } });
    assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities }), /cycle|dependency|duplicate|producer|namespace|unsafe/i);
  }
});

it('required inputs cannot use omitted, optional or mismatched producers', async () => {
  const { compilePlan } = await api();
  for (const input of [
    { id: 'hld', type: 'design' as const, requirement: 'required' as const },
    { id: 'implementation', type: 'design' as const, requirement: 'required' as const },
    { id: 'unknown', type: 'evidence' as const, requirement: 'required' as const },
  ]) {
    const stage = added();
    stage.consumes = [input];
    const selected = harness({ profileOverrides: { express: { addedStages: [stage] } } });
    assert.throws(() => compilePlan('express', { delivery: 'local', harness: selected, capabilities }), /input|producer/i);
  }
  const stage = added();
  stage.consumes.push({ id: 'contract-design', type: 'design', requirement: 'required' });
  const selected = harness({ profileOverrides: { feature: { addedStages: [stage] } } });
  assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities }), /required input.*contract-design/i);
  assert.throws(() => compilePlan('feature', { delivery: 'local', harness: selected, capabilities }), /conditional producer/i);
});

it('customizations cannot remove full-design gates or add mini-plan gates to Express', async () => {
  const { compilePlan, resolveHarness } = await api();
  for (const override of [
    { ...replacement, applicability: { op: 'never' } }, { ...replacement, approval: 'none' },
  ]) {
    const selected = harness({ stageOverrides: { 'design-approval': override } });
    assert.throws(() => resolveHarness(selected.selection, selected.root), /unknown|gate/i);
  }
  const gate = added();
  gate.approval = 'design';
  const selected = harness({ profileOverrides: { express: { addedStages: [gate] } } });
  assert.throws(() => compilePlan('express', { delivery: 'local', harness: selected, capabilities }), /approval|express/i);
});

it('active graph hashes change for explicit replacements and copied plugin compilation works', async () => {
  const { compilePlan } = await api();
  const root = copyPlugin();
  const builtin = compilePlan('feature', { ...base, definitionRoot: root });
  const selected = harness({ stageOverrides: { implementation: replacement } });
  const options = { ...base, definitionRoot: root, harness: selected, capabilities };
  const custom = compilePlan('feature', options);
  assert.notEqual(builtin.graphHash, custom.graphHash);
  assert.equal(JSON.stringify(custom), JSON.stringify(compilePlan('feature', options)));
  const path = join(selected.root, 'instructions', 'implementation.md');
  writeFileSync(path, readFileSync(path, 'utf8') + '\nUse the approved team rule.\n');
  assert.notEqual(custom.graphHash, compilePlan('feature', options).graphHash);
});

it('shipped names in a replacement resolve from the plugin, not a different custom root', async () => {
  const { compilePlan } = await api();
  const selected = harness({ stageOverrides: { implementation: { ...replacement, agent: 'asdf:executing-plans', skills: ['asdf:test-driven-development'] } } });
  const plan = compilePlan('feature', { ...base, harness: selected, capabilities });
  const stage = plan.stages.find((entry) => entry.id === 'implementation')!;
  assert.equal(stage.bindings.agent.path, join(REPO, 'skills', 'executing-plans', 'SKILL.md'));
  assert.equal(stage.bindings.skills[0].path, join(REPO, 'skills', 'test-driven-development', 'SKILL.md'));
  assert.equal(stage.bindings.agent.provenance.kind, 'builtin');
  assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities: { ...capabilities, agents: { 'asdf:executing-plans': { available: false, reason: 'disabled' } } } }), /unavailable/);
});

it('keeps absent optional input contracts visible without requiring fabricated outputs', async () => {
  const { compilePlan } = await api();
  const stage = added();
  stage.consumes.push({ id: 'historical-notes', type: 'evidence', requirement: 'optional' });
  const selected = harness({ profileOverrides: { feature: { addedStages: [stage] } } });
  const plan = compilePlan('feature', { ...base, harness: selected, capabilities });
  assert.deepEqual(plan.stages.find((entry) => entry.id === stage.id)?.consumes.find((input) => input.id === 'historical-notes'), { id: 'historical-notes', type: 'evidence', requirement: 'optional' });
  assert.ok(!plan.stages.some((entry) => entry.produces.some((output) => output.id === 'historical-notes')));
});

it('explicit blocking custom sensors never downgrade the built-in verification floor', async () => {
  const { compilePlan } = await api();
  const selected = harness({ stageOverrides: { implementation: { ...replacement, sensors: [{ id: 'contract-coverage', mode: 'blocking' }, { id: 'task-review', mode: 'advisory' }] } } });
  const stage = compilePlan('feature', { ...base, harness: selected, capabilities }).stages.find((entry) => entry.id === 'implementation')!;
  assert.ok(stage.sensors.some((entry) => entry.id === 'contract-coverage' && entry.mode === 'blocking'));
  assert.ok(stage.sensors.some((entry) => entry.id === 'task-review' && entry.mode === 'blocking'));
});

it('rejects file-versus-directory output collisions and malformed capability registries', async () => {
  const { compilePlan } = await api();
  const stage = added();
  stage.produces = [{ id: 'nested', type: 'evidence', path: 'implementation.json/report.md' }];
  const selected = harness({ profileOverrides: { feature: { addedStages: [stage] } } });
  assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities }), /producer.*path|path.*producer/i);
  for (const registry of [null, 'available', { workers: {} }, { agents: [] }]) {
    assert.throws(() => compilePlan('feature', { ...base, capabilities: registry } as unknown as CompileOptions), /capabilit/i);
  }
});

it('explicitly replaced supplemental producers require all consumer replacements', async () => {
  const { compilePlan } = await api();
  const selected = harness({ stageOverrides: {
    'contract-design': { ...replacement, produces: [{ id: 'team-contract', type: 'design', path: 'team-contract.md' }] },
  } });
  assert.throws(() => compilePlan('feature', { ...base, harness: selected, capabilities }), /consumer.*hld-synthesis/i);
  const hldConsumes = JSON.parse(readFileSync(join(REPO, 'workflows', 'stages', 'hld-synthesis.json'), 'utf8')).consumes;
  const complete = harness({ stageOverrides: {
    'contract-design': { ...replacement, produces: [{ id: 'team-contract', type: 'design', path: 'team-contract.md' }] },
    'hld-synthesis': { ...replacement, consumes: hldConsumes.map((input: { id: string }) => input.id === 'contract-design' ? { ...input, id: 'team-contract' } : input) },
  } });
  const plan = compilePlan('feature', { ...base, facts: { ...base.facts, contractAffected: { value: true, evidence: ['boundary'] } }, harness: complete, capabilities });
  assert.ok(plan.stages.find((entry) => entry.id === 'hld-synthesis')?.consumes.some((input) => input.id === 'team-contract'));
});

it('closed conditional predicates preserve unknown facts and reject code or keywords', async () => {
  const { compilePlan } = await api();
  const stage = added();
  stage.applicability = { op: 'any', predicates: [{ op: 'fact', fact: 'contractAffected', equals: true }, { op: 'not', predicate: { op: 'fact', fact: 'nfrAffected', equals: false } }] };
  const selected = harness({ profileOverrides: { feature: { addedStages: [stage] } } });
  const plan = compilePlan('feature', { delivery: 'local', harness: selected, capabilities });
  assert.equal(plan.stages.find((entry) => entry.id === stage.id)?.selection, 'conditional');
  assert.deepEqual(plan.stages.find((entry) => entry.id === stage.id)?.decision.missingFacts, ['contractAffected', 'nfrAffected']);
  for (const predicate of [{ op: 'eval', code: 'true' }, { op: 'keyword', text: 'approve' }, { op: 'fact', fact: 'unknown', equals: true }]) {
    const unsafe = harness({ profileOverrides: { feature: { addedStages: [{ ...stage, applicability: predicate }] } } });
    assert.throws(() => compilePlan('feature', { ...base, harness: unsafe, capabilities }), /predicate|fact|operator/i);
  }
});

it('authorized roots must be absolute rather than depend on the launching directory', async () => {
  const { resolveHarness } = await api();
  assert.throws(() => resolveHarness(null, '.'), /absolute|root/i);
});

it('added stage work remains inside the mandatory common verification and delivery tail', async () => {
  const { compilePlan } = await api();
  const audit = added();
  const implementation = added('team:extra-implementation', ['implementation']);
  implementation.phase = 'implementation';
  implementation.produces = [{ id: 'extra-code-evidence', type: 'evidence', path: 'extra-code.json' }];
  const selected = harness({ profileOverrides: { feature: { addedStages: [audit, implementation] } } });
  const plan = compilePlan('feature', { ...base, harness: selected, capabilities });
  const ids = plan.stages.map((stage) => stage.id);
  assert.ok(ids.indexOf(implementation.id) < ids.indexOf('verification'));
  assert.ok(ids.indexOf(audit.id) < ids.indexOf('self-review'));
  assert.ok(plan.stages.find((stage) => stage.id === 'verification')?.dependsOn.includes(implementation.id));
  assert.ok(plan.stages.find((stage) => stage.id === 'self-review')?.dependsOn.includes(audit.id));
});

it('an explicitly supplied artifact can satisfy a skipped producer without fabricating its stage', async () => {
  const { compilePlan } = await api();
  const stage = added();
  stage.consumes.push({ id: 'contract-design', type: 'design', requirement: 'required' });
  const selected = harness({ profileOverrides: { feature: { addedStages: [stage] } } });
  writeFileSync(join(selected.root, 'previous-contract.md'), 'Existing approved contract.\n');
  const plan = compilePlan('feature', {
    ...base, harness: selected, capabilities,
    externalInputs: [{ id: 'contract-design', type: 'design', root: selected.root, path: 'previous-contract.md', evidence: ['approved-contract'] }],
  });
  assert.ok(plan.externalInputs.some((input) => input.id === 'contract-design'));
  assert.ok(plan.skippedStages.some((entry) => entry.id === 'contract-design'));
  assert.ok(!plan.stages.some((entry) => entry.id === 'contract-design'));
});

it('Express cannot acquire a required HLD from an external artifact through a custom reviewer', async () => {
  const { compilePlan } = await api();
  const stage = added();
  stage.consumes.push({ id: 'historical-design', type: 'design', requirement: 'required' });
  const selected = harness({ profileOverrides: { express: { addedStages: [stage] } } });
  writeFileSync(join(selected.root, 'design.md'), 'Prior design.\n');
  assert.throws(() => compilePlan('express', {
    delivery: 'local', harness: selected, capabilities,
    externalInputs: [{ id: 'historical-design', type: 'design', root: selected.root, path: 'design.md', evidence: ['previous-design'] }],
  }), /express.*design/i);
});

it('invalid explicit selection envelopes never silently select the built-in worker', async () => {
  const { compilePlan } = await api();
  for (const field of ['harness', 'workSelection']) {
    for (const value of [false, null, 0, '']) {
      assert.throws(() => compilePlan('feature', { ...base, [field]: value } as unknown as CompileOptions), /selection.*object/i);
    }
  }
});
