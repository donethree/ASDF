import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, hashContent, safeRelative } from './harness.ts';
import { inside, physical, stat } from './localState.ts';
import { workArtifactPath, type WorkContext } from './work.ts';
import { workCodePath, workExecutionContext, workGitSource } from './execution.ts';
import { record, parseProof, parseCapturedUser, string, bodyText, type FileProof, type ArtifactProof, type ActionTicket, type WorkflowSnapshot } from './engineTypes.ts';
import type { CompiledStage } from './workflowTypes.ts';
import { proofOf, type CheckOutcome } from './verification.ts';
import { fail } from './util.ts';

export interface SensorInputs { outputs: FileProof[]; indexes: FileProof[]; tests?: FileProof[] }
export interface SensorContext {
  work: WorkContext; snapshot: WorkflowSnapshot; ticket: ActionTicket; base: string;
  readSet?: Map<string, string>; verifyTests?: (proof: FileProof, scope?: 'task' | 'final') => void;
  readArtifact?: (proof: FileProof) => string;
  verifyDecision?: (proof: FileProof) => void;
}
export interface Finding { id: string; reason: string }
export interface SensorResult {
  schemaVersion: 2; checkId: string; definitionHash: string; outcome: CheckOutcome;
  findings: Finding[]; coverage: { criterion: string; evidence: FileProof[] }[]; reason: string;
}
export const DOCUMENT_SENSORS = ['artifact-shape', 'claim-sources', 'upstream-coverage', 'traceability', 'acceptance', 'regression', 'behavior-preservation'];
export const TOOL_SENSORS = ['build', 'test', 'lint', 'typecheck'];
export function sensorDefinitionHash(id: string): string {
  return hashContent(canonical({ id, version: 2, implementation: proofOf(fileURLToPath(import.meta.url)).sha256 }));
}
function error(reason: string): never { return fail('ASDF_SENSOR_INPUT', reason); }
function evidence(context: SensorContext, proof: FileProof): string {
  parseProof({ path: proof.path, sha256: proof.sha256 });
  const path = context.readArtifact ? context.readArtifact(proof) : workArtifactPath(context.work, proof.path);
  if (!stat(path)?.isFile() || proofOf(path).sha256 !== proof.sha256) error(`missing or stale evidence: ${proof.path}`);
  context.readSet?.set(path, proof.sha256);
  return readFileSync(path, 'utf8');
}
function same(a: unknown, b: unknown) { return canonical(a) === canonical(b); }
interface Entity { id: string; kind: string; target?: { kind: 'artifact' | 'code' | 'git-source'; artifactId?: string; path: string; sha256: string; head?: string } }
interface Coverage { requirementId: string; status: 'covered' | 'gap' | 'not-applicable' | 'deferred'; targets: string[]; sources: string[]; reason?: string; decision?: FileProof }
interface Index {
  artifact: ArtifactProof; stageId: string; entities: Entity[];
  claims: { id: string; sources: string[] }[]; coverage: Coverage[]; proof: FileProof;
}
function ids(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) error(`${label} must be an array`);
  const values = value.map(x => string(x, label));
  if (new Set(values).size !== values.length) error(`${label} contains duplicate IDs`);
  return values;
}
function declared(context: SensorContext, stage: CompiledStage, inputs: SensorInputs): Record<string, ArtifactProof> {
  const artifacts = { ...context.snapshot.artifacts };
  for (const p of inputs.outputs) {
    const output = stage.produces.find(o => workArtifactPath(context.work, o.path) === resolve(context.work.artifactRoot, p.path));
    if (!output) error(`undeclared output target: ${p.path}`);
    evidence(context, p);
    artifacts[output.id] = { ...p, path: workArtifactPath(context.work, p.path), id: output.id, type: output.type };
  }
  return artifacts;
}
function parseIndex(context: SensorContext, proof: FileProof, artifacts: Record<string, ArtifactProof>): Index {
  const v = record(JSON.parse(evidence(context, proof)), ['schemaVersion', 'kind', 'subject', 'stageId', 'artifact', 'entities', 'claims', 'coverage'], 'evidence index');
  if (v.schemaVersion !== 2 || v.kind !== 'evidence-index' || !same(v.subject, context.ticket.subject)) error('index is not bound to the actual work');
  const artifact = record(v.artifact, ['id', 'type', 'path', 'sha256'], 'indexed artifact') as ArtifactProof;
  string(v.stageId, 'index stage');
  if (!artifacts[artifact.id] || !same(artifact, artifacts[artifact.id])) error('index has a stale, foreign or unregistered artifact target');
  evidence(context, artifact);
  if (!Array.isArray(v.entities) || !Array.isArray(v.claims) || !Array.isArray(v.coverage)) error('index entities/claims/coverage are required arrays');
  const entityIds = new Set<string>();
  for (const raw of v.entities) {
    const e = record(raw, ['id', 'kind', 'target'], 'indexed entity');
    string(e.id, 'entity ID');
    if (!['requirement', 'design', 'task', 'code', 'test', 'decision', 'source'].includes(e.kind) || entityIds.has(e.id)) error('invalid or duplicated entity ID/kind');
    entityIds.add(e.id);
    if (e.target) {
      const t = record(e.target, ['kind', 'artifactId', 'path', 'sha256', 'head'], 'entity target');
      parseProof({ path: t.path, sha256: t.sha256 });
      if (t.kind !== 'git-source' && t.head !== undefined) error('only an explicit immutable Git source carries a historical commit');
      if (t.kind === 'artifact') {
        const target = artifacts[t.artifactId];
        if (!target || target.path !== t.path || target.sha256 !== t.sha256) error('artifact source must be registered at its current canonical target/hash');
        if (e.kind === 'design' && target.type !== 'design' || e.kind === 'task' && target.type !== 'plan'
          || ['code', 'test'].includes(e.kind)) error('design/plan/code/test target kinds must match their actual artifact contracts');
        evidence(context, target);
      } else if (t.kind === 'code') {
        if (!['code', 'test', 'source'].includes(e.kind) || t.artifactId !== undefined) error('code evidence has incompatible identity fields');
        const execution = workExecutionContext(context.work), path = isAbsolute(t.path) ? t.path : resolve(execution.codeRoot, safeRelative(t.path, 'code target'));
        const actual = workCodePath(context.work, path).path;
        if (actual !== t.path || !stat(actual)?.isFile() || proofOf(actual).sha256 !== t.sha256) error('code/test source must name the current canonical path/hash inside the verified checkout');
        context.readSet?.set(actual, t.sha256);
      } else if (t.kind === 'git-source') {
        if (e.kind !== 'source' || t.artifactId !== undefined) error('immutable Git references are source attribution, not current implementation/test proof');
        const actual = workGitSource(context.work, t.path, t.head);
        if (actual.path !== t.path || actual.sha256 !== t.sha256) error('Git source path/commit/content differs from its exact referenced object');
      } else error('unknown entity target kind');
    } else if (e.kind !== 'requirement') error(`${e.kind} must have an exact target`);
  }
  const rows = new Set<string>();
  for (const raw of v.coverage) {
    const r = record(raw, ['requirementId', 'status', 'targets', 'sources', 'reason', 'decision'], 'coverage row');
    string(r.requirementId, 'requirement ID');
    if (!['covered', 'gap', 'not-applicable', 'deferred'].includes(r.status) || rows.has(r.requirementId)) error('invalid or duplicated coverage row');
    rows.add(r.requirementId); ids(r.targets, 'target IDs'); ids(r.sources, 'source IDs');
    if (r.status !== 'covered') bodyText(r.reason, 'gap/exclusion reason');
    if (r.decision !== undefined) parseProof(r.decision);
  }
  for (const raw of v.claims) {
    const c = record(raw, ['id', 'sources'], 'claim');
    string(c.id, 'claim ID'); ids(c.sources, 'claim sources');
  }
  return { artifact, stageId: v.stageId, entities: v.entities, claims: v.claims, coverage: v.coverage, proof };
}
export function validateEvidenceIndexes(context: SensorContext, stage: CompiledStage, inputs: SensorInputs): Record<string, FileProof> {
  const artifacts = declared(context, stage, inputs), result: Record<string, FileProof> = {};
  for (const proof of inputs.indexes) {
    const index = parseIndex(context, proof, artifacts);
    if (index.stageId !== stage.id || !stage.produces.some(o => o.id === index.artifact.id) || result[index.artifact.id]) error('a stage can register only one index for each of its own declared outputs');
    result[index.artifact.id] = proof;
  }
  return result;
}
export function decisionRegister(context: SensorContext, proof: FileProof): Index {
  const raw = JSON.parse(evidence(context, proof));
  const artifact = record(raw.artifact, ['id', 'type', 'path', 'sha256'], 'decision register artifact') as ArtifactProof;
  const graph = context.snapshot.plan.mode === 'profile' ? context.snapshot.plan.compiled.stages : context.snapshot.plan.mode === 'legacy' ? context.snapshot.plan.stages : [];
  const producer = graph.find(s => s.produces.some(o => o.id === artifact.id && o.type === artifact.type && workArtifactPath(context.work, o.path) === artifact.path));
  if (!context.snapshot.artifacts[artifact.id] && !producer) error('decision register has no declared source artifact');
  return parseIndex(context, proof, { ...context.snapshot.artifacts, [artifact.id]: context.snapshot.artifacts[artifact.id] ?? artifact });
}
export function validateInputIndex(context: SensorContext, proof: FileProof): Record<string, FileProof> {
  const index = parseIndex(context, proof, context.snapshot.artifacts);
  if (context.snapshot.plan.mode !== 'profile' || index.stageId !== 'external-input'
    || !context.snapshot.plan.compiled.externalInputs.some(i => i.id === index.artifact.id && i.path === index.artifact.path)) error('input index must bind an explicitly accepted external artifact');
  return { [index.artifact.id]: proof };
}
// Deliberately bounded template syntax, not a CommonMark interpreter. Ambiguous
// containers, raw HTML, Setext headings and unclosed delimiters are unknown.
export function sectionHeadings(text: string): string[] {
  const headings: string[] = [];
  let fence: { char: string; length: number } | null = null, comment = false;
  for (const line of text.split(/\r?\n/)) {
    if (comment) {
      if (line.includes('-->')) {
        if (!/^\s*-->\s*$/.test(line)) error('ambiguous inline HTML comment terminator');
        comment = false;
      }
      continue;
    }
    if (fence) {
      const closing = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
      if (closing && closing[2][0] === fence.char && closing[2].length >= fence.length) fence = null;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!/^\s*<!--(?:.*?-->)?\s*$/.test(line)) error('ambiguous HTML comment');
      comment = !line.includes('-->'); continue;
    }
    if (/<!--|-->|<[/!A-Za-z]/.test(line)) error('unsupported HTML/inline comment');
    const opening = /^( {0,3})(`{3,}|~{3,})([^`]*)$/.exec(line);
    if (opening) { fence = { char: opening[2][0], length: opening[2].length }; continue; }
    if (/^(?: {1,3}#{1,6}\s| {4,}|\t|[>]|(?:[-+*]|\d+[.)])\s+#{1,6}\s)/.test(line)
      || /^\s*(?:=+|-+)\s*$/.test(line) || /^#{1,6}[^ #]/.test(line)) error('unsupported or ambiguous Markdown heading/container');
    const h = /^## ([^#].*?)(?: +#+)?\s*$/.exec(line);
    if (h) {
      const title = h[1].trim();
      if (/[<>\[\]`*_\\]/.test(title) || headings.includes(title)) error('ambiguous or duplicated H2 heading');
      headings.push(title);
    }
  }
  if (fence || comment) error('unclosed fenced code or HTML comment');
  return headings;
}
const SECTIONS: Record<string, string[]> = {
  scope: ['Scope', 'Acceptance criteria'], hld: ['Intent', 'Requirements', 'Design', 'Compatibility', 'Verification'],
  'contract-requirements': ['Boundaries', 'Requirements'], 'nfr-requirements': ['Requirements', 'Sources'],
  'contract-design': ['Design', 'Compatibility', 'Verification'], 'nfr-design': ['Design', 'Verification'],
};
function result(checkId: string, outcome: CheckOutcome, findings: Finding[], coverage: SensorResult['coverage'], reason: string): SensorResult {
  return { schemaVersion: 2, checkId, definitionHash: sensorDefinitionHash(checkId), outcome, findings, coverage, reason };
}
export function evaluateSensors(context: SensorContext, stage: CompiledStage, inputs: SensorInputs): SensorResult[] {
  const runtime = ['identity', 'approval-boundary', 'independent-design-review', 'checkout-baseline', 'task-review', 'verification-floor', 'whole-change-review', 'pr-policy'];
  return stage.sensors.filter(s => !runtime.includes(s.id)).map(({ id }) => {
    const findings: Finding[] = [], coverage: SensorResult['coverage'] = [];
    try {
      if (!same(context.ticket.subject, { kind: 'work', key: context.work.key }) || context.ticket.stageId !== stage.id) error('sensor context differs from its work/stage/attempt');
      if (TOOL_SENSORS.includes(id)) {
        if (!inputs.tests?.length || !context.verifyTests) error('the configured check requires actual owner-admitted command evidence');
        for (const proof of inputs.tests) {
          const receipt = JSON.parse(evidence(context, proof));
          if (!['task', 'final'].includes(receipt.scope)) error('configured check receipt has an invalid scope');
          context.verifyTests(proof, receipt.scope);
          const run = receipt.runs.find((r: any) => r.id === id);
          if (!run) continue;
          return result(id, run.outcome, run.outcome === 'fail' || run.outcome === 'could-not-run' ? [{ id, reason: run.reason }] : [],
            [{ criterion: id, evidence: [proof, ...(run.log ? [run.log] : [])] }], run.reason);
        }
        error('the configured check did not execute or carry an explicit not-applicable policy');
      }
      if (!DOCUMENT_SENSORS.includes(id)) error(`no configured deterministic executor for sensor ${id}`);
      if (id === 'artifact-shape') {
        const expected = stage.produces.filter(o => o.type !== 'approval');
        for (const o of expected) {
          const proof = inputs.outputs.find(p => resolve(context.work.artifactRoot, p.path) === workArtifactPath(context.work, o.path));
          if (!proof) { findings.push({ id: o.id, reason: 'Required artifact is missing.' }); continue; }
          const text = evidence(context, proof);
          if (!text.trim()) { findings.push({ id: o.id, reason: 'Required artifact is empty.' }); continue; }
          if (o.path.endsWith('.md')) {
            const headings = sectionHeadings(text);
            for (const heading of SECTIONS[o.id] ?? []) if (!headings.includes(heading)) findings.push({ id: o.id, reason: `Missing top-level H2: ${heading}.` });
          } else if (o.path.endsWith('.json')) {
            const value = JSON.parse(text);
            if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) findings.push({ id: o.id, reason: 'Required structured artifact is empty.' });
          }
          coverage.push({ criterion: o.id, evidence: [proof] });
        }
        return result(id, findings.length ? 'fail' : 'pass', findings, coverage, 'Required artifact and supported section shape checked.');
      }
      const artifacts = declared(context, stage, inputs);
      const current = inputs.indexes.map(p => parseIndex(context, p, artifacts));
      if (!current.length) error('a current output evidence-index is required');
      validateEvidenceIndexes(context, stage, inputs);
      const graph = context.snapshot.plan.mode === 'profile' ? context.snapshot.plan.compiled.stages
        : context.snapshot.plan.mode === 'legacy' ? context.snapshot.plan.stages : [];
      const ancestors = new Set<string>();
      const visit = (id: string) => {
        if (ancestors.has(id)) return;
        ancestors.add(id); graph.find(s => s.id === id)?.dependsOn.forEach(visit);
      };
      stage.dependsOn.forEach(visit);
      const upstreamIds = new Set([...stage.consumes.map(c => c.id), ...graph.filter(s => ancestors.has(s.id)).flatMap(s => s.produces.map(o => o.id))]);
      const upstream = Object.entries(context.snapshot.indexes ?? {}).filter(([artifactId]) => artifacts[artifactId]
        && upstreamIds.has(artifactId) && !stage.produces.some(o => o.id === artifactId))
        .map(([, p]) => parseIndex(context, p, artifacts));
      const all = [...upstream, ...current], entities = new Map<string, Entity>();
      for (const index of all) for (const e of index.entities) {
        if (entities.has(e.id) && !same(entities.get(e.id), e)) error(`conflicting authoritative entity ID: ${e.id}`);
        entities.set(e.id, e);
      }
      for (const index of current) for (const c of index.claims) {
        if (!c.sources.length) findings.push({ id: c.id, reason: 'Claim has no registered source/decision.' });
        for (const source of c.sources) if (!['source', 'decision'].includes(entities.get(source)?.kind ?? '')) findings.push({ id: c.id, reason: `Unregistered claim source: ${source}.` });
      }
      if (id === 'claim-sources') {
        if (!current.some(i => i.claims.length)) error('no structured claims were supplied; prose attribution was not guessed');
        for (const i of current) coverage.push({ criterion: i.artifact.id, evidence: [i.proof] });
        return result(id, findings.length ? 'fail' : 'pass', findings, coverage, 'Structured source references checked; semantic support remains review work.');
      }
      const needed = stage.consumes.filter(c => c.requirement !== 'optional' && ['scope', 'requirements', 'design', 'plan', 'analysis'].includes(c.type));
      for (const input of needed) if (!upstream.some(i => i.artifact.id === input.id)) error(`authoritative upstream index missing: ${input.id}`);
      const authoritative = [...new Map(upstream.flatMap(i => i.entities.filter(e => e.kind === 'requirement')).map(e => [e.id, e])).values()];
      if (!authoritative.length) error('no authoritative upstream requirement IDs; coverage was not guessed');
      const rows = new Map<string, Coverage>();
      for (const row of current.flatMap(i => i.coverage)) {
        if (rows.has(row.requirementId) && !same(rows.get(row.requirementId), row)) error(`conflicting current coverage row: ${row.requirementId}`);
        rows.set(row.requirementId, row);
      }
      for (const row of rows.values()) if (!authoritative.some(r => r.id === row.requirementId)) findings.push({ id: row.requirementId, reason: 'Orphan coverage row is not in the authoritative upstream register.' });
      const final = stage.id === 'verification' || ['acceptance'].includes(id);
      const route = context.snapshot.plan.mode === 'profile' ? context.snapshot.plan.compiled.variant : 'small';
      for (const requirement of authoritative) {
        const row = rows.get(requirement.id);
        if (!row || row.status === 'gap') { findings.push({ id: requirement.id, reason: row?.reason ?? 'Authoritative upstream requirement was omitted.' }); continue; }
        if (row.status !== 'covered') {
          if (!row.decision || !context.verifyDecision) { findings.push({ id: requirement.id, reason: 'Exclusion/deferral requires its recorded explicit scoped decision.' }); continue; }
          context.verifyDecision(row.decision);
          const decision = record(JSON.parse(evidence(context, row.decision)), ['schemaVersion', 'kind', 'subject', 'stageId', 'requirementId', 'status', 'reason', 'artifactHash', 'register', 'designTargetHash', 'source'], 'sensor exclusion');
          if (decision.schemaVersion !== 2 || decision.kind !== 'sensor-exclusion' || !same(decision.subject, context.ticket.subject)
            || decision.stageId !== stage.id || decision.requirementId !== row.requirementId || decision.status !== row.status || decision.reason !== row.reason
            || !upstream.some(i => i.artifact.sha256 === decision.artifactHash && same(i.proof, decision.register) && i.entities.some(e => e.kind === 'requirement' && e.id === requirement.id))) error('exclusion differs from the actual scoped content/decision');
          coverage.push({ criterion: requirement.id, evidence: [row.decision] }); continue;
        }
        for (const target of [...row.targets, ...row.sources]) if (!entities.has(target)) findings.push({ id: requirement.id, reason: `Unregistered target/source ID: ${target}.` });
        if (!row.targets.length) findings.push({ id: requirement.id, reason: 'Coverage has no actual target.' });
        if (id !== 'upstream-coverage') {
          const kinds = new Set(row.targets.map(target => entities.get(target)?.kind));
          const required = final ? [...(route === 'full' ? ['design', 'task'] : []), 'code', 'test']
            : stage.id === 'planning' ? ['task'] : stage.id === 'implementation' ? ['code', 'test'] : [];
          for (const kind of required) if (!kinds.has(kind)) findings.push({ id: requirement.id, reason: `Trace lacks actual ${kind} evidence on the active route.` });
          if (final || ['regression', 'behavior-preservation'].includes(id) && stage.id !== 'investigation') {
            if (!inputs.tests?.length || !context.verifyTests) findings.push({ id: requirement.id, reason: 'Trace lacks actual executed test/check evidence.' });
            else for (const proof of inputs.tests) { context.verifyTests(proof); coverage.push({ criterion: requirement.id, evidence: [proof] }); }
          }
        }
        coverage.push({ criterion: requirement.id, evidence: current.map(i => i.proof) });
      }
      return result(id, findings.length ? 'fail' : 'pass', findings, coverage, 'Coverage derived from authoritative upstream IDs and current targets.');
    } catch (e) {
      return result(id, 'could-not-run', [{ id: stage.id, reason: (e as Error).message }], coverage, 'Unsupported, missing, ambiguous or stale input; no pass was inferred.');
    }
  });
}
