import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readRecordVersion } from './recordVersion.ts';
import { fail } from './util.ts';
import type { ArtifactInput, ArtifactOutput, ArtifactType, DefinitionProvenance, HarnessResolution, Predicate, PredicateFact, ProfileId, ResolvedProfileOverride, ResolvedStageOverride, SensorBinding, StageDefinition, StageOverride } from './workflowTypes.ts';

export const PROFILE_IDS: readonly ProfileId[] = ['feature', 'bugfix', 'refactor', 'express'];
export const BUILTIN_STAGES = [
  'intake', 'breakdown', 'investigation', 'requirements', 'contract-requirements', 'nfr-requirements',
  'contract-design', 'nfr-design', 'hld-synthesis', 'design-review', 'design-approval', 'planning',
  'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'pr-review', 'merge', 'close-out',
] as const;
export const FACT_NAMES = [
  'breakdownRequired', 'contractAffected', 'nfrAffected', 'outcomeClear', 'acceptanceClear',
  'smallIndependent', 'crossRepository', 'contractDesignRequired', 'migrationRequired', 'newDependency',
  'nfrDecisionRequired', 'securityDesignRequired', 'repositoryUnderstood', 'verificationUnderstood',
  'sourceOfTruthUnderstood', 'governingDesignRequired', 'implementationRequested', 'standaloneTaskOrBug',
  'fewLines', 'managedChild',
] as const;
const ARTIFACT_TYPES: readonly ArtifactType[] = ['request', 'scope', 'analysis', 'requirements', 'design', 'approval', 'plan', 'checkout', 'implementation', 'verification', 'review', 'delivery', 'breakdown', 'close-out', 'evidence', 'knowledge', 'rule'];

function invalid(message: string): never { return fail('ASDF_WORKFLOW_INVALID', message); }

export function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label}: expected an object`);
  return value as Record<string, unknown>;
}

export function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`${label}: unknown key ${key}`);
}

export function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\u0000-\u001f]/.test(value)) invalid(`${label}: expected a nonempty string`);
  return value;
}

export function texts(value: unknown, label: string, allowEmpty = true): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) invalid(`${label}: expected a string array`);
  const result = value.map((entry) => text(entry, label));
  if (new Set(result).size !== result.length) invalid(`${label}: duplicate entry`);
  return result;
}

export function version2(value: unknown, label: string): Record<string, unknown> {
  const record = object(value, label);
  if (readRecordVersion(record, 'ASDF_WORKFLOW_INVALID', label) !== 2) invalid(`${label}: schemaVersion must be 2`);
  return record;
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashContent(content: string): string { return createHash('sha256').update(content).digest('hex'); }

export function safeRelative(path: unknown, label: string): string {
  const name = text(path, label);
  const parts = name.split(/[\\/]/);
  if (isAbsolute(name) || /^[a-z]:/i.test(name) || name.startsWith('\\') || name.startsWith('/') ||
      parts.some((part) => !part || part === '.' || part === '..' || /[<>:"|?*]/.test(part) || /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) invalid(`${label}: unsafe relative path ${name}`);
  return parts.join(sep);
}

export function physicalRoot(root: string): string {
  if (!isAbsolute(text(root, 'authorized root'))) invalid(`authorized root must be absolute: ${root}`);
  try {
    const path = realpathSync(text(root, 'authorized root'));
    if (!statSync(path).isDirectory()) invalid(`authorized root is not a directory: ${root}`);
    return path;
  } catch { return invalid(`authorized root is unavailable: ${root}`); }
}

export function resolveFile(path: unknown, root: string): string {
  const base = physicalRoot(root);
  const name = safeRelative(path, 'file');
  let target: string;
  try { target = realpathSync(resolve(base, name)); }
  catch { return invalid(`selected file is missing or unreadable: ${name}`); }
  const remainder = relative(base, target);
  if (!remainder || remainder === '..' || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) invalid(`selected file is outside its authorized root: ${name}`);
  try {
    if (!statSync(target).isFile()) invalid(`selected file is not a regular file: ${name}`);
    readFileSync(target);
  } catch { invalid(`selected file is unreadable: ${name}`); }
  return target;
}

export function readDefinition(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return invalid(`definition file is unreadable or invalid JSON: ${path}`); }
}

function identifier(value: unknown, label: string): string {
  const id = text(value, label);
  if (!/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/.test(id)) invalid(`${label}: invalid ID ${id}`);
  return id;
}

export function parsePredicate(value: unknown, depth = 0): Predicate {
  if (depth > 32) invalid('applicability predicate is too deeply nested');
  const record = object(value, 'predicate');
  switch (record.op) {
    case 'always': case 'never':
      keys(record, ['op'], 'predicate');
      return { op: record.op };
    case 'fact':
      keys(record, ['op', 'fact', 'equals'], 'predicate');
      if (![...FACT_NAMES, 'fullDesign', 'prDelivery'].includes(record.fact as typeof FACT_NAMES[number]) || typeof record.equals !== 'boolean') invalid('predicate: unknown fact or nonboolean value');
      return { op: 'fact', fact: record.fact as PredicateFact, equals: record.equals };
    case 'all': case 'any':
      keys(record, ['op', 'predicates'], 'predicate');
      if (!Array.isArray(record.predicates) || !record.predicates.length) invalid('predicate: expected nonempty predicates');
      return { op: record.op, predicates: record.predicates.map((entry) => parsePredicate(entry, depth + 1)) };
    case 'not':
      keys(record, ['op', 'predicate'], 'predicate');
      return { op: 'not', predicate: parsePredicate(record.predicate, depth + 1) };
    default: return invalid('predicate: unknown declarative operator');
  }
}

export function parseInputs(value: unknown): ArtifactInput[] {
  if (!Array.isArray(value)) invalid('consumes: expected an array');
  const result = value.map((entry): ArtifactInput => {
    const input = object(entry, 'input');
    keys(input, ['id', 'type', 'requirement', 'when'], 'input');
    if (!ARTIFACT_TYPES.includes(input.type as ArtifactType)) invalid('input: unknown artifact type');
    if (!['required', 'optional', 'conditional'].includes(input.requirement as string)) invalid('input: unknown requirement');
    if ((input.requirement === 'conditional') !== (input.when !== undefined)) invalid('input: conditional inputs require exactly one predicate');
    return {
      id: identifier(input.id, 'input'), type: input.type as ArtifactType,
      requirement: input.requirement as ArtifactInput['requirement'],
      ...(input.when !== undefined ? { when: parsePredicate(input.when) } : {}),
    };
  });
  if (new Set(result.map((input) => input.id)).size !== result.length) invalid('duplicate input ID');
  return result;
}

export function parseOutputs(value: unknown): ArtifactOutput[] {
  if (!Array.isArray(value)) invalid('produces: expected an array');
  const result = value.map((entry): ArtifactOutput => {
    const output = object(entry, 'output');
    keys(output, ['id', 'type', 'path'], 'output');
    if (!ARTIFACT_TYPES.includes(output.type as ArtifactType)) invalid('output: unknown artifact type');
    return { id: identifier(output.id, 'output'), type: output.type as ArtifactType, path: safeRelative(output.path, 'output path') };
  });
  if (new Set(result.map((output) => output.id)).size !== result.length) invalid('duplicate producer ID');
  return result;
}

function parseSensors(value: unknown, allowNames = false): SensorBinding[] {
  if (!Array.isArray(value)) invalid('stage sensors: expected an array');
  const sensors = value.map((entry): SensorBinding => {
    if (allowNames && typeof entry === 'string') return { id: identifier(entry, 'sensor binding'), mode: 'advisory' };
    const sensor = object(entry, 'sensor');
    keys(sensor, ['id', 'mode'], 'sensor');
    if (sensor.mode !== 'blocking' && sensor.mode !== 'advisory') invalid('sensor: unknown mode');
    return { id: identifier(sensor.id, 'sensor'), mode: sensor.mode };
  });
  if (new Set(sensors.map((sensor) => sensor.id)).size !== sensors.length) invalid('duplicate sensor binding');
  return sensors;
}

export function parseStageDefinition(value: unknown): StageDefinition {
  const record = version2(value, 'stage definition');
  keys(record, ['schemaVersion', 'id', 'phase', 'dependsOn', 'consumes', 'produces', 'worker', 'sensors', 'applicability', 'approval'], 'stage');
  const worker = object(record.worker, 'worker');
  keys(worker, ['agent', 'skills', 'instructionsFiles', 'behavior', 'boundaries'], 'worker');
  if (![...PROFILE_IDS, 'custom'].includes(worker.behavior as ProfileId)) invalid('worker: unknown behavior');
  if (!['intake', 'design', 'planning', 'implementation', 'review', 'delivery', 'close-out'].includes(record.phase as string)) invalid('stage: unknown phase');
  if (!['none', 'breakdown', 'design', 'pr'].includes(record.approval as string)) invalid('stage: unknown approval');
  const sensors = parseSensors(record.sensors);
  return {
    schemaVersion: 2, id: identifier(record.id, 'stage'), phase: record.phase as StageDefinition['phase'],
    dependsOn: texts(record.dependsOn, 'dependency IDs').map((id) => identifier(id, 'dependency')),
    consumes: parseInputs(record.consumes), produces: parseOutputs(record.produces),
    worker: {
      agent: text(worker.agent, 'agent binding'), skills: texts(worker.skills, 'skill bindings', false),
      instructionsFiles: texts(worker.instructionsFiles, 'instructions', false).map((path) => safeRelative(path, 'instruction')),
      behavior: worker.behavior as StageDefinition['worker']['behavior'], boundaries: texts(worker.boundaries, 'worker boundaries', false),
    },
    sensors, applicability: parsePredicate(record.applicability), approval: record.approval as StageDefinition['approval'],
  };
}

function overrides(value: unknown, root: string, provenance: DefinitionProvenance): ResolvedStageOverride[] {
  if (value === undefined) return [];
  const entries = object(value, 'stageOverrides');
  return Object.keys(entries).sort().map((stageId) => {
    if (!BUILTIN_STAGES.includes(stageId as typeof BUILTIN_STAGES[number])) invalid(`unknown stage override: ${stageId}`);
    const record = object(entries[stageId], `override ${stageId}`);
    keys(record, ['mode', 'agent', 'skills', 'instructionsFile', 'sensors', 'dependsOn', 'consumes', 'produces'], `override ${stageId}`);
    if (record.mode !== 'replace') invalid(`stage ${stageId}: only mode replace is supported`);
    const override: StageOverride = { mode: 'replace' };
    if (record.agent !== undefined) override.agent = text(record.agent, 'agent binding');
    if (record.skills !== undefined) override.skills = texts(record.skills, 'skill bindings', false);
    if (record.instructionsFile !== undefined) {
      override.instructionsFile = safeRelative(record.instructionsFile, 'instruction');
      resolveFile(override.instructionsFile, root);
    }
    if (record.sensors !== undefined) override.sensors = parseSensors(record.sensors, true);
    if (record.dependsOn !== undefined) override.dependsOn = texts(record.dependsOn, 'dependencies');
    if (record.consumes !== undefined) override.consumes = parseInputs(record.consumes);
    if (record.produces !== undefined) override.produces = parseOutputs(record.produces);
    if (Object.keys(override).length === 1) invalid(`empty stage replacement: ${stageId}`);
    return { stageId, override, root, provenance: { ...provenance, source: `${provenance.source}#stageOverrides/${stageId}` } };
  });
}

export function resolveHarness(selection: unknown, root: string): HarnessResolution {
  const authorizedRoot = physicalRoot(root);
  if (selection === undefined || selection === null) return { schemaVersion: 2, id: 'asdf', root: authorizedRoot, stageOverrides: [], profileOverrides: {}, provenance: [] };
  const path = typeof selection === 'string' ? resolveFile(selection, authorizedRoot) : undefined;
  const record = version2(path ? readDefinition(path) : selection, 'harness manifest');
  keys(record, ['schemaVersion', 'id', 'extends', 'stageOverrides', 'profileOverrides'], 'harness manifest');
  const id = identifier(record.id, 'harness ID');
  if (id.includes(':') || id === 'asdf') invalid('custom harness ID must be a distinct namespace');
  if (record.extends !== 'asdf') invalid('harness extends must be asdf');
  const source = path ? relative(authorizedRoot, path) : `${id}:inline`;
  const provenance: DefinitionProvenance = { kind: 'harness', source, ...(path ? { path } : {}), hash: hashContent(canonical(record)) };
  const profileOverrides: Partial<Record<ProfileId, ResolvedProfileOverride>> = {};
  if (record.profileOverrides !== undefined) {
    const profiles = object(record.profileOverrides, 'profileOverrides');
    keys(profiles, PROFILE_IDS, 'profileOverrides');
    for (const profile of PROFILE_IDS) {
      if (profiles[profile] === undefined) continue;
      const value = object(profiles[profile], `profile ${profile}`);
      keys(value, ['detail', 'stageOverrides', 'addedStages'], `profile ${profile}`);
      if (value.detail !== undefined && !['comprehensive', 'focused', 'concise'].includes(value.detail as string)) invalid('profile: unknown detail');
      if (value.addedStages !== undefined && !Array.isArray(value.addedStages)) invalid('addedStages must be an array');
      const addedStages = (value.addedStages as unknown[] | undefined ?? []).map((entry) => {
        const stage = parseStageDefinition(entry);
        if (!stage.id.startsWith(`${id}:`)) invalid(`added stage ${stage.id} requires namespace ${id}`);
        if (stage.approval !== 'none') invalid('added stages cannot add human approval gates');
        for (const instruction of stage.worker.instructionsFiles) resolveFile(instruction, authorizedRoot);
        return { stage, root: authorizedRoot, provenance: { ...provenance, source: `${source}#profileOverrides/${profile}/${stage.id}` } };
      });
      profileOverrides[profile] = {
        ...(value.detail !== undefined ? { detail: value.detail as ResolvedProfileOverride['detail'] } : {}),
        stageOverrides: overrides(value.stageOverrides, authorizedRoot, { ...provenance, source: `${source}#profileOverrides/${profile}` }),
        addedStages,
      };
    }
  }
  return { schemaVersion: 2, id, root: authorizedRoot, stageOverrides: overrides(record.stageOverrides, authorizedRoot, provenance), profileOverrides, provenance: [provenance] };
}
