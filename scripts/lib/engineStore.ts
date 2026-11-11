import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { canonical, hashContent } from './harness.ts';
import { atomicText, inside, physical, stat, withDirectoryGuard } from './localState.ts';
import { contextPath, validateContextPath, withSettingsGuard } from './settings.ts';
import { internalWorkStore, refreshWork, withLocalWorkGuard, workArtifactPath, type WorkContext } from './work.ts';
import { writeLocalRecord } from './workRecordStore.ts';
import { withItemGuard } from './itemGuard.ts';
import { readRecordVersion } from './recordVersion.ts';
import { AsdfError, fail, parseJson } from './util.ts';
import { digest, integer, parseSubject, record, string, type EnginePlan, type MutationResult, type Subject, type WorkflowSnapshot } from './engineTypes.ts';
import { parseRuleTarget, rulePackPath, type RuleTarget } from './rules.ts';

export interface EngineLocation {
  subject: Subject; root: string; work: WorkContext | null; readSet?: Map<string, string>;
  absentPaths?: Set<string>; pathBindings?: Map<string, string>; sharedTargets?: RuleTarget[];
}
export interface FileImage { path: string; before: string | null; after: string; beforeHash: string | null; afterHash: string; version: 1 | 2 | null; format?: 'text' | 'unversioned-json'; sharedTarget?: RuleTarget }
export interface TransitionRecord {
  schemaVersion: 2; transitionId: string; subject: Subject; eventId: string; payloadHash: string; event: unknown; capturedAt: string;
  status: 'prepared' | 'committed'; beforeRevision: number; afterRevision: number;
  images: FileImage[]; result: MutationResult;
}
// This is the actual atomic filesystem boundary; injected implementations
// retain identical semantics. Checks/builds/host operations never run here.
export interface EngineStorageIO { writeAtomic(path: string, content: string): void }
const nativeIO: EngineStorageIO = { writeAtomic: atomicText };
export const jsonBytes = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
export function writeCompiledPlan(location: EngineLocation, plan: EnginePlan, io: EngineStorageIO = nativeIO): void {
  io.writeAtomic(enginePath(location, 'engine', 'compiled-plan.json'), jsonBytes({ schemaVersion: 2, ...plan }));
}
export function requestLocation(id: string): EngineLocation {
  parseSubject({ kind: 'request', id });
  const context = physical(validateContextPath(contextPath()), 'ASDF_ENGINE_PATH');
  const root = resolve(context, 'engine-requests', id);
  if (!inside(context, physical(root, 'ASDF_ENGINE_PATH'))) fail('ASDF_ENGINE_PATH', 'request path escaped the context');
  return { subject: { kind: 'request', id }, root, work: null };
}
export function workLocation(work: WorkContext): EngineLocation {
  const current = refreshWork(work);
  return { subject: { kind: 'work', key: current.key }, root: current.artifactRoot, work: current };
}
export function enginePath(location: EngineLocation, ...parts: string[]): string {
  const path = resolve(location.root, ...parts), actual = physical(path, 'ASDF_ENGINE_PATH');
  if (!inside(location.root, path) || !inside(location.root, actual)) fail('ASDF_ENGINE_PATH', 'engine path escaped its subject artifact root');
  if (location.work) return workArtifactPath(location.work, ...parts);
  return actual;
}
export function readBytes(path: string): string | null {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export function readSnapshot(location: EngineLocation): WorkflowSnapshot | null {
  const bytes = readBytes(snapshotPath(location));
  if (bytes === null) return null;
  let v: unknown;
  try { v = parseJson(bytes); } catch (error) { fail('ASDF_ENGINE_STATE', `cannot parse workflow: ${(error as Error).message}`); }
  const s = record(v, ['schemaVersion', 'runtimeCapability', 'subject', 'revision', 'state', 'resumeState', 'plan', 'stages', 'artifacts',
    'approvals', 'effects', 'observationIds', 'observationEvents', 'observationTimes', 'authority', 'execution', 'feedbackMarkers', 'pr', 'children', 'localRelations', 'taskEffects', 'localDesignDriver', 'repositoryBinding', 'hostCaptures', 'pauseReason', 'blocker', 'error', 'pendingRecovery', 'pendingFeedback', 'observedChanges', 'updatedAt', 'indexes', 'rules', 'checkRuns', 'sensorDecisions', 'nativeConversation', 'prTarget', 'completedTasks'], 'workflow');
  if (readRecordVersion(s, 'ASDF_ENGINE_STATE', 'workflow') !== 2 || s.runtimeCapability !== 'asdf-engine-v2') fail('ASDF_ENGINE_STATE', 'workflow needs the engine-v2 runtime');
  if (canonical(parseSubject(s.subject)) !== canonical(location.subject)) fail('ASDF_ENGINE_BINDING', 'workflow subject does not match its location');
  integer(s.revision, 'snapshot revision');
  if (!['active', 'waiting', 'paused', 'blocked', 'completed'].includes(s.state)
    || !['profile', 'legacy', 'request'].includes(s.plan?.mode)
    || !s.stages || !s.artifacts || !s.approvals || !s.effects || !Array.isArray(s.observedChanges)) fail('ASDF_ENGINE_STATE', 'invalid workflow record');
  for (const a of Object.values(s.stages) as any[]) {
    if (!['pending', 'running', 'awaiting-input', 'awaiting-approval', 'revising', 'completed', 'skipped', 'failed'].includes(a?.state)
      || !Array.isArray(a.inputs) || !Array.isArray(a.outputs) || !Array.isArray(a.evidence) || !Array.isArray(a.history)) fail('ASDF_ENGINE_STATE', 'invalid stage attempt');
    integer(a.number, 'attempt number');
  }
  return s as WorkflowSnapshot;
}
export function projectionPath(location: EngineLocation): string | null {
  return location.work ? enginePath(location, location.work.ref.kind === 'local' ? 'work.json' : 'state.json') : null;
}
export function guarded<T>(location: EngineLocation, action: () => T): T {
  const targets = location.sharedTargets ?? preparedTransitions(location).flatMap(t => t.images.flatMap(i => i.sharedTarget ? [i.sharedTarget] : []));
  const workGuard = () => location.work
    ? location.work.ref.kind === 'local' ? withLocalWorkGuard(location.work, action) : withItemGuard(location.work.legacyId!, action)
    : withDirectoryGuard(enginePath(location, '.engine-guard'), action);
  return withSettingsGuard(() => targets.length
    ? withDirectoryGuard(join(dirname(rulePackPath(targets[0])), '.promotion-guard'), workGuard) : workGuard());
}
function transitionFile(location: EngineLocation, eventId: string): string {
  return enginePath(location, 'engine', 'transitions', `${hashContent(eventId)}.json`);
}
function derivedPlanImage(location: EngineLocation, path: string): boolean {
  return path === resolve(location.root, 'engine', 'compiled-plan.json');
}
function ownedImage(location: EngineLocation, path: string): boolean {
  const expected = snapshotPath(location);
  return path === expected || path === projectionPath(location)
    || derivedPlanImage(location, path)
    || inside(enginePath(location, 'engine', 'effects'), path)
    || inside(enginePath(location, 'live-interactions'), path)
    || /^[0-9a-f]{64}\.json$/.test(basename(path)) && dirname(path) === enginePath(location, 'engine', 'rules')
    || path === enginePath(location, 'live-watch.json')
    || location.work !== null && path === enginePath(location, 'session', 'host.json')
    || location.work?.ref.kind === 'local' && path === enginePath(location, 'session', 'live-watch.local.json')
    || path === enginePath(location, 'baseline.json')
    || path === enginePath(location, 'sdd', 'ledger.md')
    || /^hld\.v[1-9]\d*\.manifest\.json$/.test(basename(path)) && path === resolve(location.root, basename(path))
    || ['design-approval.json', 'breakdown-approval.json', 'pr-review.json', 'delivery.json', 'merge.json'].some(name => path === enginePath(location, name));
}
export function snapshotPath(location: EngineLocation): string {
  if (location.work) return enginePath(location, 'workflow.json');
  if (location.subject.kind !== 'request') fail('ASDF_ENGINE_BINDING', 'request identity is required');
  const path = join(dirname(location.root), `${location.subject.id}.json`);
  if (physical(path, 'ASDF_ENGINE_PATH') !== path) fail('ASDF_ENGINE_PATH', 'canonical request file cannot be a link');
  return path;
}
export function parseTransition(location: EngineLocation, value: unknown): TransitionRecord {
  const v = record(value, ['schemaVersion', 'transitionId', 'subject', 'eventId', 'payloadHash', 'event', 'capturedAt', 'status',
    'beforeRevision', 'afterRevision', 'images', 'result'], 'transition');
  if (v.schemaVersion !== 2 || !['prepared', 'committed'].includes(v.status)
    || canonical(v.subject) !== canonical(location.subject) || !Array.isArray(v.images) || !v.images.length) fail('ASDF_ENGINE_JOURNAL', 'invalid transition record');
  string(v.eventId, 'journal event ID'); digest(v.payloadHash); digest(v.transitionId);
  if (v.transitionId !== hashContent(canonical({ subject: v.subject, eventId: v.eventId }))
    || hashContent(canonical(v.event)) !== v.payloadHash) fail('ASDF_ENGINE_JOURNAL', 'transition identity/payload hash differs');
  integer(v.beforeRevision, 'before revision'); integer(v.afterRevision, 'after revision');
  if (v.afterRevision !== v.beforeRevision + 1) fail('ASDF_ENGINE_JOURNAL', 'invalid transition revisions');
  if (v.result?.revision !== v.afterRevision || v.result?.transitionId !== v.transitionId || v.result?.operationApplied !== true) fail('ASDF_ENGINE_JOURNAL', 'invalid recorded transition result');
  const paths = new Set<string>();
  for (const raw of v.images) {
    const i = record(raw, ['path', 'before', 'after', 'beforeHash', 'afterHash', 'version', 'format', 'sharedTarget'], 'transition image');
    let shared = false;
    if (i.sharedTarget !== undefined) {
      const target = parseRuleTarget(i.sharedTarget);
      shared = v.event?.kind === 'rule-operation' && ['promote', 'revoke'].includes(v.event.operation)
        && canonical(v.event.target) === canonical(target) && i.path === rulePackPath(target)
        && JSON.parse(i.after).kind === 'rule-pack' && canonical(JSON.parse(i.after).target) === canonical(target);
      if (!shared || i.format !== undefined) fail('ASDF_ENGINE_JOURNAL', 'shared images require the exact typed authorized rule-pack target/event');
    }
    if ((!shared && !ownedImage(location, i.path)) || paths.has(i.path) || !(i.before === null || typeof i.before === 'string') || typeof i.after !== 'string'
      || ![null, 1, 2].includes(i.version) || (i.before === null ? i.beforeHash !== null : hashContent(i.before) !== i.beforeHash)
      || hashContent(i.after) !== i.afterHash) fail('ASDF_ENGINE_JOURNAL', 'invalid or unowned before/after image');
    if (!shared && !derivedPlanImage(location, i.path) && i.path !== snapshotPath(location) && enginePath(location, i.path) !== i.path) {
      fail('ASDF_ENGINE_JOURNAL', 'authoritative images must retain their exact contained physical path');
    }
    paths.add(i.path);
    if (i.format === 'text') {
      if (i.path !== enginePath(location, 'sdd', 'ledger.md') || i.version !== null) fail('ASDF_ENGINE_JOURNAL', 'text images are only the existing SDD ledger');
    } else {
      const after = JSON.parse(i.after);
      if (i.format === 'unversioned-json') {
        if (i.path !== enginePath(location, 'baseline.json') || i.before === null || i.version !== null || after.schemaVersion !== undefined) fail('ASDF_ENGINE_JOURNAL', 'retain only an existing unversioned baseline');
      } else if (i.format !== undefined || after.schemaVersion !== (i.version ?? 2)) fail('ASDF_ENGINE_JOURNAL', 'image changes the original record version');
    }
  }
  return v as TransitionRecord;
}
export function readTransition(location: EngineLocation, eventId: string): TransitionRecord | null {
  const bytes = readBytes(transitionFile(location, eventId));
  return bytes === null ? null : parseTransition(location, parseJson(bytes));
}
export function preparedTransitions(location: EngineLocation): TransitionRecord[] {
  return transitions(location).filter(t => t.status === 'prepared');
}
export function transitions(location: EngineLocation): TransitionRecord[] {
  const path = enginePath(location, 'engine', 'transitions');
  if (!stat(path)) return [];
  return readdirSync(path).filter(name => /^[0-9a-f]{64}\.json$/.test(name))
    .map(name => parseTransition(location, parseJson(readFileSync(enginePath(location, 'engine', 'transitions', name), 'utf8'))))
    .sort((a, b) => a.beforeRevision - b.beforeRevision);
}
export function projectionConflict(location: EngineLocation): string | null {
  const path = projectionPath(location);
  if (!path) return null;
  const latest = transitions(location).filter(t => t.status === 'committed').at(-1);
  const expected = latest?.images.find(i => i.path === path);
  if (!expected) return null;
  // Bookkeeping (stats) and display (slug) edits are harmless; everything else
  // here decides what the engine does or what the person approved.
  const fields = ['schemaVersion', 'id', 'org', 'project', 'kind', 'type', 'key', 'ref', 'createdAt', 'stage',
    'resumeStage', 'blocker', 'route', 'size', 'profile', 'repo', 'repository', 'delivery', 'lifecycle', 'ado', 'hld', 'relations'];
  const actual = readBytes(path);
  if (actual === null) return `Protected authority at ${path} is missing; restore it from the engine's last committed record.`;
  const now = parseJson(actual), recorded = parseJson(expected.after);
  const changed = fields.filter(k => canonical(now[k] ?? null) !== canonical(recorded[k] ?? null));
  return changed.length ? `${path} was changed outside ASDF (${changed.join(', ')}); undo that edit or make the change through ASDF.` : null;
}
export function workflowConflict(location: EngineLocation): string | null {
  const latest = transitions(location).filter(t => t.status === 'committed').at(-1);
  const path = snapshotPath(location), actual = readBytes(path);
  if (!latest) return actual === null ? null : 'Workflow snapshot has no committed transition authority; restore its exact journal rather than guessing progress.';
  const expected = latest.images.find(i => i.path === path);
  return !expected || actual === null || hashContent(actual) !== expected.afterHash
    ? 'Workflow snapshot differs from its last committed transition image; preserve it and reconcile the exact conflict.' : null;
}
export function image(path: string, after: unknown): FileImage {
  const before = readBytes(path), bytes = jsonBytes(after);
  let version: 1 | 2 | null = null;
  let format: FileImage['format'];
  if (before !== null) {
    const value = parseJson(before);
    if (basename(path) === 'baseline.json' && value.schemaVersion === undefined) format = 'unversioned-json';
    else version = readRecordVersion(value, 'ASDF_ENGINE_STATE', path);
  }
  if (version !== null && (after as any).schemaVersion !== version) fail('ASDF_ENGINE_VERSION', 'retain the file original schemaVersion');
  return { path, before, after: bytes, beforeHash: before === null ? null : hashContent(before), afterHash: hashContent(bytes), version, ...(format ? { format } : {}) };
}
export function textImage(path: string, text: string): FileImage {
  const before = readBytes(path);
  return { path, before, after: text, beforeHash: before === null ? null : hashContent(before), afterHash: hashContent(text), version: null, format: 'text' };
}
function writeImages(location: EngineLocation, transition: TransitionRecord, io: EngineStorageIO): void {
  // Historical journals retain their cache image as evidence, not authority.
  const images = transition.images.filter(i => !derivedPlanImage(location, i.path));
  // Validate every authoritative participant before the first write; a third-state edit of
  // the projection must not allow the snapshot to be partially overwritten.
  for (const i of images) {
    const current = readBytes(i.path), hash = current === null ? null : hashContent(current);
    if (hash !== i.beforeHash && hash !== i.afterHash) fail('ASDF_ENGINE_CONFLICT', `unexpected third state at ${i.path}; preserve the journal and restore/reconcile this exact file`);
  }
  for (const i of images) {
    if (readBytes(i.path) === i.after) continue;
    if (location.work?.ref.kind === 'local' && i.path === projectionPath(location) && io === nativeIO) {
      writeLocalRecord(location.work, JSON.parse(i.after));
    } else io.writeAtomic(i.path, i.after);
  }
}
export function commitPrepared(location: EngineLocation, transition: TransitionRecord, io: EngineStorageIO = nativeIO): MutationResult {
  parseTransition(location, transition);
  writeImages(location, transition, io);
  io.writeAtomic(transitionFile(location, transition.eventId), jsonBytes({ ...transition, status: 'committed' }));
  try {
    const snapshot = readSnapshot(location);
    if (!snapshot) fail('ASDF_ENGINE_STATE', 'committed transition has no workflow to project');
    writeCompiledPlan(location, snapshot.plan, io);
  } catch (error) {
    throw Object.assign(new AsdfError('ASDF_ENGINE_OBSERVATION_FAILED', (error as Error).message),
      { operationApplied: true, result: transition.result });
  }
  return transition.result;
}
export function commitTransition(location: EngineLocation, event: { eventId: string }, beforeRevision: number,
  images: FileImage[], result: Omit<MutationResult, 'transitionId'>, capturedAt: string, io: EngineStorageIO = nativeIO): MutationResult {
  const transitionId = hashContent(canonical({ subject: location.subject, eventId: event.eventId }));
  const transition: TransitionRecord = { schemaVersion: 2, transitionId, subject: location.subject, eventId: event.eventId,
    payloadHash: hashContent(canonical(event)), event, capturedAt, status: 'prepared', beforeRevision, afterRevision: result.revision,
    images, result: { ...result, transitionId } };
  parseTransition(location, transition);
  io.writeAtomic(transitionFile(location, event.eventId), jsonBytes(transition));
  return commitPrepared(location, transition, io);
}
export function recoverPrepared(location: EngineLocation, io: EngineStorageIO = nativeIO): MutationResult | null {
  const pending = preparedTransitions(location);
  if (pending.length > 1) fail('ASDF_ENGINE_CONFLICT', 'multiple prepared transitions need explicit maintenance; do not guess their ordering');
  return pending.length ? commitPrepared(location, pending[0], io) : null;
}
