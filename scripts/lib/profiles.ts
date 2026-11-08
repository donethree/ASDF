import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_STAGES, FACT_NAMES, PROFILE_IDS, canonical, hashContent, keys, object, parseInputs, parseStageDefinition, physicalRoot, readDefinition, resolveFile, resolveHarness, text, texts, version2 } from './harness.ts';
import { fail } from './util.ts';
import { DOCUMENT_SENSORS, TOOL_SENSORS, sensorDefinitionHash } from './sensors.ts';
import type { ApplicabilityDecision, ApprovalPolicy, ArtifactInput, ArtifactType, Capability, CapabilityRegistry, CompileOptions, CompiledExternalInput, CompiledPlan, CompiledStage, DefinitionProvenance, EligibilityCheck, FactEvidence, FactName, HarnessResolution, Predicate, PredicateFact, ProfileId, ResolvedBinding, ResolvedStageOverride, RuntimeCheckId, StageDefinition } from './workflowTypes.ts';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECKS = ['identity', 'artifact-shape', 'claim-sources', 'upstream-coverage', 'traceability', 'approval-boundary', 'independent-design-review', 'checkout-baseline', 'task-review', 'verification-floor', 'whole-change-review', 'pr-policy', 'regression', 'behavior-preservation', 'acceptance', ...TOOL_SENSORS];
const PROTECTED_ARTIFACTS = ['request', 'scope', 'breakdown-approval', 'hld', 'design-review', 'design-approval', 'plan', 'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'pr-review', 'merge'];
const MANDATORY_CHECKS: Partial<Record<typeof BUILTIN_STAGES[number], string[]>> = {
  intake: ['identity'], breakdown: ['approval-boundary'], 'design-review': ['independent-design-review'],
  'design-approval': ['approval-boundary'], planning: ['approval-boundary'], checkout: ['checkout-baseline'],
  implementation: ['task-review'], verification: ['verification-floor'], 'self-review': ['whole-change-review'],
  delivery: ['verification-floor', 'whole-change-review'], 'pr-review': ['pr-policy'], merge: ['pr-policy'],
};
const CUSTOM_PHASE_POLICY: Record<StageDefinition['phase'], { after: string[]; before: string; outputs: ArtifactType[] }> = {
  intake: { after: ['intake'], before: 'breakdown', outputs: ['request', 'scope', 'analysis', 'requirements', 'evidence', 'knowledge', 'rule'] },
  design: { after: ['requirements'], before: 'hld-synthesis', outputs: ['analysis', 'scope', 'requirements', 'design', 'review', 'breakdown', 'evidence', 'knowledge', 'rule'] },
  planning: { after: ['design-approval'], before: 'checkout', outputs: ['plan', 'evidence', 'knowledge', 'rule'] },
  implementation: { after: ['checkout'], before: 'verification', outputs: ['checkout', 'implementation', 'evidence', 'knowledge', 'rule'] },
  review: { after: ['verification'], before: 'self-review', outputs: ['review', 'verification', 'evidence', 'knowledge', 'rule'] },
  delivery: { after: ['self-review'], before: 'close-out', outputs: ['delivery', 'review', 'verification', 'evidence', 'knowledge', 'rule'] },
  'close-out': { after: ['delivery', 'merge'], before: 'close-out', outputs: ['close-out', 'evidence', 'knowledge', 'rule'] },
};
const SMALL_CHECKS: EligibilityCheck[] = [
  { fact: 'breakdownRequired', equals: false }, { fact: 'outcomeClear', equals: true },
  { fact: 'acceptanceClear', equals: true }, { fact: 'smallIndependent', equals: true },
  { fact: 'crossRepository', equals: false }, { fact: 'contractDesignRequired', equals: false },
  { fact: 'migrationRequired', equals: false }, { fact: 'newDependency', equals: false },
  { fact: 'nfrDecisionRequired', equals: false }, { fact: 'securityDesignRequired', equals: false },
  { fact: 'repositoryUnderstood', equals: true }, { fact: 'verificationUnderstood', equals: true },
  { fact: 'sourceOfTruthUnderstood', equals: true }, { fact: 'governingDesignRequired', equals: false },
  { fact: 'implementationRequested', equals: true },
];
const EXCEPTION_CHECKS: EligibilityCheck[] = [
  ...SMALL_CHECKS, { fact: 'standaloneTaskOrBug', equals: true },
  { fact: 'fewLines', equals: true }, { fact: 'managedChild', equals: false },
];

function invalid(message: string): never { return fail('ASDF_WORKFLOW_INVALID', message); }
type Facts = Partial<Record<PredicateFact, FactEvidence>>;
interface Candidate {
  stage: StageDefinition;
  provenance: DefinitionProvenance;
  root: string;
  agentRoot: string;
  skillsRoot: string;
  instructionsRoot: string;
  instructionsKind: DefinitionProvenance['kind'];
  explicit: boolean;
}

function parseFacts(value: unknown): Partial<Record<FactName, FactEvidence>> {
  if (value === undefined) return {};
  const record = object(value, 'facts');
  keys(record, FACT_NAMES, 'facts');
  const facts: Partial<Record<FactName, FactEvidence>> = {};
  for (const name of FACT_NAMES) {
    if (record[name] === undefined) continue;
    const fact = object(record[name], `fact ${name}`);
    keys(fact, ['value', 'evidence'], `fact ${name}`);
    if (typeof fact.value !== 'boolean') invalid(`fact ${name}: expected a recorded boolean`);
    facts[name] = { value: fact.value, evidence: texts(fact.evidence, `fact ${name} evidence`, false).sort() };
  }
  return facts;
}

function evaluate(predicate: Predicate, facts: Facts): ApplicabilityDecision {
  let value: ApplicabilityDecision['value'];
  let missingFacts: PredicateFact[] = [];
  let evidence: string[] = [];
  switch (predicate.op) {
    case 'always': value = 'true'; break;
    case 'never': value = 'false'; break;
    case 'fact': {
      const fact = facts[predicate.fact];
      value = fact === undefined ? 'unknown' : fact.value === predicate.equals ? 'true' : 'false';
      if (fact) evidence = fact.evidence;
      else missingFacts = [predicate.fact];
      break;
    }
    case 'not': {
      const inner = evaluate(predicate.predicate, facts);
      value = inner.value === 'unknown' ? 'unknown' : inner.value === 'true' ? 'false' : 'true';
      missingFacts = inner.missingFacts;
      evidence = inner.evidence;
      break;
    }
    case 'all': case 'any': {
      const children = predicate.predicates.map((child) => evaluate(child, facts));
      value = predicate.op === 'all'
        ? children.some((child) => child.value === 'false') ? 'false' : children.every((child) => child.value === 'true') ? 'true' : 'unknown'
        : children.some((child) => child.value === 'true') ? 'true' : children.every((child) => child.value === 'false') ? 'false' : 'unknown';
      missingFacts = children.flatMap((child) => child.missingFacts);
      evidence = children.flatMap((child) => child.evidence);
      break;
    }
  }
  return {
    value, missingFacts: [...new Set(missingFacts)].sort(), evidence: [...new Set(evidence)].sort(),
    reason: value === 'unknown' ? 'Waiting for recorded applicability facts.' : value === 'false' ? 'Not applicable under the selected route and recorded facts.' : 'Applicable under the selected route and recorded facts.',
  };
}

// Check implication in the closed boolean language, pruning branches already decided by recorded facts.
function canLackProducer(consumer: Predicate, producer: Predicate, facts: Facts): boolean {
  const need = evaluate(consumer, facts);
  const available = evaluate(producer, facts);
  if (need.value === 'false' || available.value === 'true') return false;
  if (need.value === 'true' && available.value === 'false') return true;
  const name = [...need.missingFacts, ...available.missingFacts][0];
  if (!name) return true;
  return [false, true].some((value) => canLackProducer(consumer, producer, { ...facts, [name]: { value, evidence: [] } }));
}

function sourceFile(path: string, root: string, kind: DefinitionProvenance['kind']): DefinitionProvenance {
  return { kind, source: relative(root, path), path, hash: hashContent(readFileSync(path, 'utf8')) };
}

function parseCapabilities(value: unknown): CapabilityRegistry | undefined {
  if (value === undefined) return undefined;
  const registry = object(value, 'capabilities');
  keys(registry, ['agents', 'skills', 'sensors'], 'capabilities');
  const result: CapabilityRegistry = {};
  for (const lane of ['agents', 'skills', 'sensors'] as const) {
    if (registry[lane] === undefined) continue;
    const entries = object(registry[lane], `capabilities ${lane}`);
    const parsed: Record<string, Capability> = {};
    for (const [name, value] of Object.entries(entries)) {
      text(name, 'capability name');
      const capability = object(value, `capability ${name}`);
      if (capability.available === false) {
        keys(capability, ['available', 'reason'], `capability ${name}`);
        parsed[name] = { available: false, reason: text(capability.reason, 'capability reason') };
      } else {
        keys(capability, ['available', 'path', 'root'], `capability ${name}`);
        if (capability.available !== true) invalid(`capability ${name}: expected explicit availability`);
        if ((capability.path !== undefined) !== (capability.root !== undefined)) invalid(`capability ${name}: path and root must be supplied together`);
        parsed[name] = { available: true, ...(capability.path !== undefined ? { path: text(capability.path, 'capability path'), root: text(capability.root, 'capability root') } : {}) };
      }
    }
    result[lane] = parsed;
  }
  return result;
}

function binding(name: string, kind: ResolvedBinding['kind'], root: string, registry: CapabilityRegistry | undefined, sourceKind: DefinitionProvenance['kind'], shippedRoot: string): ResolvedBinding {
  if (kind === 'instruction') {
    const path = resolveFile(name, root);
    return { name, kind, resolution: 'instruction-file', execution: 'not-executed', path, authorizedRoot: physicalRoot(root), provenance: sourceFile(path, root, sourceKind) };
  }
  const entries = kind === 'agent' ? registry?.agents : kind === 'skill' ? registry?.skills : registry?.sensors;
  const capability = entries && Object.hasOwn(entries, name) ? entries[name] : undefined;
  if (capability !== undefined) {
    if (!capability.available) invalid(`unavailable binding ${name}: ${capability.reason}`);
    if (capability.path !== undefined) {
      const base = physicalRoot(capability.root!);
      const path = resolveFile(capability.path, base);
      return { name, kind, resolution: 'instruction-file', execution: 'not-executed', path, authorizedRoot: base, provenance: sourceFile(path, base, 'capability') };
    }
    return { name, kind, resolution: 'host-capability', execution: 'not-executed', provenance: { kind: 'capability', source: `${kind}:${name}`, hash: hashContent(canonical(capability)) } };
  }
  if (kind === 'sensor' && CHECKS.includes(name)) {
    return { name, kind, resolution: 'declared-check', execution: 'not-executed', provenance: { kind: 'builtin', source: `check:${name}`, hash: [...DOCUMENT_SENSORS, ...TOOL_SENSORS].includes(name) ? sensorDefinitionHash(name) : hashContent(name) } };
  }
  if ((kind === 'agent' || kind === 'skill') && /^asdf:[a-z][a-z0-9-]*$/.test(name)) {
    const path = resolveFile(join('skills', name.slice(5), 'SKILL.md'), shippedRoot);
    return { name, kind, resolution: 'instruction-file', execution: 'not-executed', path, authorizedRoot: shippedRoot, provenance: sourceFile(path, shippedRoot, 'builtin') };
  }
  return invalid(`unresolved named ${kind} binding: ${name}`);
}

function applyOverride(candidate: Candidate, replacement: ResolvedStageOverride): Candidate {
  const previous = candidate.stage;
  const override = replacement.override;
  if (override.consumes) {
    for (const input of previous.consumes.filter((entry) => PROTECTED_ARTIFACTS.includes(entry.id))) {
      if (!override.consumes.some((entry) => canonical(entry) === canonical(input))) invalid(`stage ${previous.id}: replacement cannot weaken mandatory input ${input.id}`);
    }
  }
  if (override.produces) {
    for (const output of previous.produces.filter((entry) => PROTECTED_ARTIFACTS.includes(entry.id))) {
      if (!override.produces.some((entry) => canonical(entry) === canonical(output))) invalid(`stage ${previous.id}: replacement cannot weaken mandatory output ${output.id}`);
    }
    validateCustomOutputs({ ...previous, produces: override.produces.filter((output) => !previous.produces.some((entry) => canonical(entry) === canonical(output))) });
  }
  const sensors = previous.sensors.map((sensor) => ({ ...sensor }));
  for (const sensor of override.sensors ?? []) {
    const existing = sensors.find((entry) => entry.id === sensor.id);
    if (!existing) sensors.push(sensor);
    else if (sensor.mode === 'blocking') existing.mode = 'blocking';
  }
  return {
    ...candidate, root: replacement.root, explicit: true, provenance: replacement.provenance,
    agentRoot: override.agent ? replacement.root : candidate.agentRoot,
    skillsRoot: override.skills ? replacement.root : candidate.skillsRoot,
    instructionsRoot: override.instructionsFile ? replacement.root : candidate.instructionsRoot,
    instructionsKind: override.instructionsFile ? replacement.provenance.kind : candidate.instructionsKind,
    stage: {
      ...previous, dependsOn: override.dependsOn ?? previous.dependsOn,
      consumes: override.consumes ?? previous.consumes, produces: override.produces ?? previous.produces, sensors,
      worker: {
        ...previous.worker, ...(override.agent ? { agent: override.agent } : {}),
        ...(override.skills ? { skills: override.skills } : {}),
        ...(override.instructionsFile ? { instructionsFiles: [override.instructionsFile] } : {}),
      },
    },
  };
}

function applyHarness(candidates: Candidate[], harness: HarnessResolution, profile: ProfileId, variant: CompiledPlan['variant'], kind: 'harness' | 'work'): { candidates: Candidate[]; detail?: CompiledPlan['detail'] } {
  const local = harness.profileOverrides[profile];
  const replacements = [...harness.stageOverrides, ...local?.stageOverrides ?? []];
  const seen = new Map<string, string>();
  for (const replacement of replacements) {
    if (seen.has(replacement.stageId)) invalid(`multiple replacements for ${replacement.stageId} at ${kind} precedence: ${seen.get(replacement.stageId)} and ${replacement.provenance.source}`);
    seen.set(replacement.stageId, replacement.provenance.source);
  }
  const previous = candidates;
  candidates = candidates.map((candidate) => {
    const replacement = replacements.find((entry) => entry.stageId === candidate.stage.id);
    return replacement ? applyOverride(candidate, { ...replacement, provenance: { ...replacement.provenance, kind } }) : candidate;
  });
  // Changing a supplemental contract requires explicitly replacing every consumer at the same precedence.
  for (const old of previous) {
    const replacement = replacements.find((entry) => entry.stageId === old.stage.id);
    if (!replacement?.override.produces) continue;
    for (const output of old.stage.produces) {
      if (replacement.override.produces.some((entry) => canonical(entry) === canonical(output))) continue;
      for (const consumer of previous.filter((entry) => entry.stage.consumes.some((input) => input.id === output.id))) {
        if (!seen.has(consumer.stage.id)) invalid(`changed producer ${old.stage.id} requires replacement of consumer ${consumer.stage.id}`);
      }
    }
  }
  for (const entry of local?.addedStages ?? []) {
    if (variant !== 'full' && (['design', 'planning'].includes(entry.stage.phase) || entry.stage.produces.some((output) => ['design', 'plan', 'approval', 'breakdown'].includes(output.type)))) invalid(`${variant} cannot add design/planning work: ${entry.stage.id}`);
    candidates.push({
      stage: entry.stage, root: entry.root, agentRoot: entry.root, skillsRoot: entry.root,
      instructionsRoot: entry.root, instructionsKind: kind, explicit: true, provenance: { ...entry.provenance, kind },
    });
  }
  return { candidates, detail: local?.detail };
}

function ordered(candidates: Candidate[], dependencies: Map<string, Set<string>>): Candidate[] {
  const pending = [...candidates];
  const emitted = new Set<string>();
  const result: Candidate[] = [];
  while (pending.length) {
    const index = pending.findIndex((entry) => [...dependencies.get(entry.stage.id)!].every((id) => emitted.has(id)));
    if (index < 0) invalid(`stage dependency cycle: ${pending.map((entry) => entry.stage.id).join(', ')}`);
    const [entry] = pending.splice(index, 1);
    result.push(entry);
    emitted.add(entry.stage.id);
  }
  return result;
}

function externalInputs(value: unknown): CompiledExternalInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid('externalInputs: expected an array');
  const inputs = value.map((entry): CompiledExternalInput => {
    const input = object(entry, 'external input');
    keys(input, ['id', 'type', 'path', 'root', 'evidence'], 'external input');
    const parsed = parseInputs([{ id: input.id, type: input.type, requirement: 'required' }])[0];
    const root = physicalRoot(text(input.root, 'external root'));
    const path = resolveFile(input.path, root);
    return { id: parsed.id, type: parsed.type, root, path, evidence: texts(input.evidence, 'external evidence', false).sort(), provenance: sourceFile(path, root, 'external') };
  });
  if (new Set(inputs.map((input) => input.id)).size !== inputs.length) invalid('duplicate external input');
  return inputs.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function approval(stages: CompiledStage[], id: string): ApprovalPolicy['designApproval'] {
  const stage = stages.find((entry) => entry.id === id);
  return stage ? stage.selection === 'conditional' ? 'conditional' : 'required' : 'not-required';
}

function validateCustomOutputs(stage: Pick<StageDefinition, 'id' | 'phase' | 'produces'>): void {
  const policy = CUSTOM_PHASE_POLICY[stage.phase];
  for (const output of stage.produces) {
    if (!policy.outputs.includes(output.type)) invalid(`stage ${stage.id}: output ${output.id} (${output.type}) is incompatible with ${stage.phase} phase`);
    if (stage.id === 'checkout' && output.type === 'implementation') invalid('checkout cannot produce product edits before its baseline is established');
  }
}

function customStageBounds(stage: StageDefinition, variant: CompiledPlan['variant']): { after: string[]; before: string } {
  validateCustomOutputs(stage);
  const policy = CUSTOM_PHASE_POLICY[stage.phase];
  // Design-producing stages feed synthesis; review-only design work follows the HLD and precedes its approval.
  if (stage.phase === 'design' && stage.produces.some((output) => output.type === 'review') &&
      stage.produces.every((output) => ['review', 'evidence', 'knowledge', 'rule'].includes(output.type))) {
    return { after: ['hld-synthesis'], before: 'design-approval' };
  }
  return {
    after: [...policy.after, ...(stage.phase === 'implementation' && variant === 'full' ? ['design-approval'] : [])],
    before: policy.before,
  };
}

export function compilePlan(profile: ProfileId, options: CompileOptions): CompiledPlan {
  if (!PROFILE_IDS.includes(profile)) invalid(`unknown profile: ${String(profile)}`);
  const supplied = object(options, 'compile options');
  keys(supplied, ['delivery', 'variant', 'facts', 'externalInputs', 'harness', 'workSelection', 'capabilities', 'definitionRoot'], 'compile options');
  if (options.delivery !== 'local' && options.delivery !== 'pr') invalid('delivery must be local or pr');
  if (options.variant !== undefined && options.variant !== 'full' && options.variant !== 'small') invalid('unknown route variant');
  if (profile === 'express' && options.variant !== undefined) invalid('Express does not accept an explicit route variant');
  if (options.variant === 'small' && profile !== 'bugfix' && profile !== 'refactor') invalid(`small variant is unavailable for ${profile}`);
  const capabilities = parseCapabilities(options.capabilities);
  const variant = profile === 'express' ? 'express' : options.variant ?? 'full';
  const recordedFacts = parseFacts(options.facts);
  const checks = variant === 'express' ? SMALL_CHECKS : variant === 'small' ? EXCEPTION_CHECKS : [];
  const missingFacts = checks.filter((check) => !recordedFacts[check.fact]).map((check) => check.fact);
  if (checks.some((check) => recordedFacts[check.fact] && recordedFacts[check.fact]!.value !== check.equals)) invalid(`ineligible ${variant} route for ${profile}; resolve the required scope/design before product edits`);
  if (variant === 'small' && missingFacts.length) invalid('unknown small-task eligibility; record all qualifying facts before selecting the exception');
  const facts: Facts = {
    ...recordedFacts,
    fullDesign: { value: variant === 'full', evidence: [`profile:${profile}/${variant}`] },
    prDelivery: { value: options.delivery === 'pr', evidence: [`delivery:${options.delivery}`] },
  };
  const root = physicalRoot(options.definitionRoot ?? DEFAULT_ROOT);
  const profilePath = resolveFile(join('workflows', 'profiles', `${profile}.json`), root);
  const definition = version2(readDefinition(profilePath), 'profile definition');
  keys(definition, ['schemaVersion', 'id', 'detail', 'stages', 'stageBoundaries', 'domainChecks'], 'profile definition');
  if (definition.id !== profile) invalid(`profile ID does not match ${profile}`);
  if (!['comprehensive', 'focused', 'concise'].includes(definition.detail as string)) invalid('unknown profile detail');
  const stageIds = texts(definition.stages, 'profile stages', false);
  if (canonical([...stageIds].sort()) !== canonical([...BUILTIN_STAGES].sort())) invalid('profile must retain the approved stage matrix');
  const boundaries = object(definition.stageBoundaries, 'stageBoundaries');
  const domainChecks = object(definition.domainChecks, 'domainChecks');
  keys(boundaries, BUILTIN_STAGES, 'stageBoundaries');
  keys(domainChecks, BUILTIN_STAGES, 'domainChecks');
  const provenance: DefinitionProvenance[] = [{ kind: 'builtin', source: relative(root, profilePath), path: profilePath, hash: hashContent(canonical(definition)) }];
  let candidates = stageIds.map((id): Candidate => {
    const path = resolveFile(join('workflows', 'stages', `${id}.json`), root);
    const value = readDefinition(path);
    const stage = parseStageDefinition(value);
    if (stage.id !== id) invalid(`stage ID does not match ${id}`);
    const requiredApproval = id === 'breakdown' ? 'breakdown' : id === 'design-approval' ? 'design' : id === 'pr-review' ? 'pr' : 'none';
    if (stage.approval !== requiredApproval) invalid(`stage ${id}: mandatory approval policy cannot be changed`);
    for (const check of MANDATORY_CHECKS[id as typeof BUILTIN_STAGES[number]] ?? []) {
      if (!stage.sensors.some((sensor) => sensor.id === check && sensor.mode === 'blocking')) invalid(`stage ${id}: mandatory ${check} check is missing or weakened`);
    }
    stage.worker.behavior = profile;
    stage.worker.boundaries.push(...(boundaries[id] === undefined ? [] : texts(boundaries[id], 'profile boundaries', false)));
    for (const check of domainChecks[id] === undefined ? [] : texts(domainChecks[id], 'domain checks', false)) {
      if (!stage.sensors.some((sensor) => sensor.id === check)) stage.sensors.push({ id: check, mode: 'blocking' });
    }
    const source: DefinitionProvenance = { kind: 'builtin', source: relative(root, path), path, hash: hashContent(canonical(value)) };
    provenance.push(source);
    return { stage, provenance: source, root, agentRoot: root, skillsRoot: root, instructionsRoot: root, instructionsKind: 'builtin', explicit: false };
  });
  let detail = definition.detail as CompiledPlan['detail'];
  for (const [selection, kind] of [[options.harness, 'harness'], [options.workSelection, 'work']] as const) {
    if (selection === undefined) continue;
    keys(object(selection, 'harness selection'), ['selection', 'root'], 'harness selection');
    const harness = resolveHarness(selection.selection, selection.root);
    provenance.push(...harness.provenance.map((source) => ({ ...source, kind })));
    const applied = applyHarness(candidates, harness, profile, variant, kind);
    candidates = applied.candidates;
    detail = applied.detail ?? detail;
  }
  const ids = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  const outputs = new Map<string, { candidate: Candidate; type: string }>();
  const paths = new Map<string, string>();
  for (const candidate of candidates) {
    const stage = candidate.stage;
    if (ids.has(stage.id)) invalid(`duplicate stage ID: ${stage.id}`);
    ids.add(stage.id);
    dependencies.set(stage.id, new Set(stage.dependsOn));
    for (const output of stage.produces) {
      if (outputs.has(output.id)) invalid(`conflicting producer for artifact ${output.id}`);
      const path = output.path.replace(/\\/g, '/').toLowerCase();
      for (const [existing, owner] of paths) {
        if (existing === path || existing.startsWith(`${path}/`) || path.startsWith(`${existing}/`)) invalid(`conflicting producer path ${output.path}: ${owner} and ${stage.id}`);
      }
      paths.set(path, stage.id);
      outputs.set(output.id, { candidate, type: output.type });
    }
  }
  for (const [id, deps] of dependencies) for (const dep of deps) if (!ids.has(dep)) invalid(`unknown dependency ${dep} in stage ${id}`);
  ordered(candidates, dependencies);
  const decisions = new Map(candidates.map((entry) => [entry.stage.id, evaluate(entry.stage.applicability, facts)]));
  // Only active or unresolved added work receives gate edges; a recorded skip must not move a gate.
  for (const candidate of candidates.filter((entry) => entry.stage.id.includes(':'))) {
    const bounds = customStageBounds(candidate.stage, variant);
    if (decisions.get(candidate.stage.id)!.value === 'false') continue;
    for (const dependency of bounds.after) dependencies.get(candidate.stage.id)!.add(dependency);
    dependencies.get(bounds.before)!.add(candidate.stage.id);
  }
  const external = externalInputs(options.externalInputs);
  for (const input of external) {
    const producer = outputs.get(input.id);
    if (producer && decisions.get(producer.candidate.stage.id)!.value !== 'false') invalid(`conflicting external/selected producer: ${input.id}`);
  }
  const active = candidates.filter((entry) => decisions.get(entry.stage.id)!.value !== 'false');
  const compiledInputs = new Map<string, ArtifactInput[]>();
  for (const candidate of active) {
    const inputs: ArtifactInput[] = [];
    for (const input of candidate.stage.consumes) {
      const when = input.when ? evaluate(input.when, facts) : undefined;
      if (when?.value === 'false') continue;
      if (variant !== 'full' && input.requirement !== 'optional' && ['design', 'plan', 'approval', 'breakdown'].includes(input.type)) invalid(`${variant} cannot require design/planning or approval inputs in ${candidate.stage.id}`);
      const producer = outputs.get(input.id);
      const suppliedExternal = external.find((entry) => entry.id === input.id);
      const selectedProducer = producer && decisions.get(producer.candidate.stage.id)!.value !== 'false';
      if (selectedProducer && producer.type !== input.type || suppliedExternal && suppliedExternal.type !== input.type) invalid(`artifact input type mismatch: ${candidate.stage.id}/${input.id}`);
      const required = input.requirement !== 'optional';
      if (required && !selectedProducer && !suppliedExternal) invalid(`required input ${input.id} has no selected producer or explicit external input in ${candidate.stage.id}`);
      if (required && selectedProducer && canLackProducer(
        input.when ? { op: 'all', predicates: [candidate.stage.applicability, input.when] } : candidate.stage.applicability,
        producer.candidate.stage.applicability, facts,
      )) invalid(`required input ${input.id} has a conditional producer not guaranteed for ${candidate.stage.id}`);
      if (selectedProducer) dependencies.get(candidate.stage.id)!.add(producer.candidate.stage.id);
      inputs.push(input);
    }
    compiledInputs.set(candidate.stage.id, inputs);
  }
  // Omitted ordering nodes leave no output or approval behind; their prerequisite edges remain.
  function activeDependencies(id: string, visiting = new Set<string>()): string[] {
    if (visiting.has(id)) invalid(`stage dependency cycle at ${id}`);
    const next = new Set(visiting).add(id);
    return [...dependencies.get(id)!].flatMap((dep) => decisions.get(dep)!.value === 'false' ? activeDependencies(dep, next) : [dep]);
  }
  const activeDeps = new Map(active.map((entry) => [entry.stage.id, new Set(activeDependencies(entry.stage.id))]));
  const order = ordered(active, activeDeps);
  const resolved = new Map<string, CompiledStage['bindings']>();
  for (const candidate of candidates.filter((entry) => entry.explicit || decisions.get(entry.stage.id)!.value !== 'false')) {
    const stage = candidate.stage;
    const bindings: CompiledStage['bindings'] = {
      agent: binding(stage.worker.agent, 'agent', candidate.agentRoot, capabilities, candidate.provenance.kind, root),
      skills: stage.worker.skills.map((name) => binding(name, 'skill', candidate.skillsRoot, capabilities, candidate.provenance.kind, root)),
      instructions: stage.worker.instructionsFiles.map((name) => binding(name, 'instruction', candidate.instructionsRoot, undefined, candidate.instructionsKind, root)),
      sensors: stage.sensors.map((sensor) => binding(sensor.id, 'sensor', root, capabilities, candidate.provenance.kind, root)),
    };
    resolved.set(stage.id, bindings);
    provenance.push(candidate.provenance, bindings.agent.provenance, ...bindings.skills.map((entry) => entry.provenance), ...bindings.instructions.map((entry) => entry.provenance), ...bindings.sensors.map((entry) => entry.provenance));
  }
  const stages = order.map((entry): CompiledStage => ({
    ...entry.stage, dependsOn: [...activeDeps.get(entry.stage.id)!].sort(), consumes: compiledInputs.get(entry.stage.id)!,
    selection: decisions.get(entry.stage.id)!.value === 'unknown' ? 'conditional' : 'selected',
    decision: decisions.get(entry.stage.id)!, provenance: entry.provenance, bindings: resolved.get(entry.stage.id)!,
  }));
  const fullOnly = ['hld-synthesis', 'design-review', 'design-approval', 'planning'];
  const alwaysRequired = ['intake', 'investigation', 'requirements', 'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'close-out'];
  for (const id of [...alwaysRequired, ...(variant === 'full' ? fullOnly : []), ...(options.delivery === 'pr' ? ['pr-review', 'merge'] : [])]) {
    if (!stages.some((stage) => stage.id === id && stage.selection === 'selected')) invalid(`mandatory stage ${id} is not selected`);
  }
  if (variant !== 'full' && stages.some((stage) => [...fullOnly, 'breakdown', 'contract-requirements', 'nfr-requirements', 'contract-design', 'nfr-design'].includes(stage.id))) invalid(`${variant} cannot include full-design stages`);
  if (options.delivery === 'local' && stages.some((stage) => stage.id === 'pr-review' || stage.id === 'merge')) invalid('local delivery cannot require PR approval or merge');
  const skippedStages = candidates.filter((entry) => decisions.get(entry.stage.id)!.value === 'false').map((entry) => ({
    id: entry.stage.id, applicability: entry.stage.applicability, decision: decisions.get(entry.stage.id)!, provenance: entry.provenance,
  }));
  const requiredRuntimeChecks: RuntimeCheckId[] = ['identity', 'ownership', 'branch', 'checkout', 'path', 'baseline', 'governing-approval', 'artifact-fingerprints', 'required-verification', 'task-review', 'self-review'];
  if (variant === 'full') requiredRuntimeChecks.push('independent-design-review', 'design-approval');
  if (options.delivery === 'pr') requiredRuntimeChecks.push('pr-policies');
  const policy: ApprovalPolicy = {
    designApproval: approval(stages, 'design-approval'), breakdownApproval: approval(stages, 'breakdown'), prApproval: approval(stages, 'pr-review'),
    eligibility: {
      route: variant, status: 'requires-runtime-evidence', checks: checks.map((check) => ({ ...check })),
      missingFacts, requiredBefore: 'product-edits', onViolation: variant === 'express' ? 'reclassify' : 'full-design',
    },
    requiredRuntimeChecks,
    verification: { finalSuite: true, taskReview: true, selfReview: true, knownFailures: 'preserve' },
  };
  provenance.push(...external.map((entry) => entry.provenance));
  const sources = [...new Map(provenance.map((entry) => [canonical(entry), entry])).values()].sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0);
  const result: Omit<CompiledPlan, 'graphHash'> = {
    schemaVersion: 2 as const, profile, variant, detail, delivery: options.delivery, stages, skippedStages,
    provenance: sources, facts: recordedFacts, externalInputs: external, policy,
  };
  return { ...result, graphHash: hashContent(canonical(result)) };
}
