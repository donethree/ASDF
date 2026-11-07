import type { CompiledPlan, CompiledStage, CompileOptions, ProfileId } from './workflowTypes.ts';
import type { WorkContext, WorkLifecycle, WorkRepository } from './work.ts';
import type { WorkExecutionContext } from './execution.ts';
import { uuid } from './localState.ts';
import { fail, isObject } from './util.ts';

export type Subject = { kind: 'work'; key: string } | { kind: 'request'; id: string };
export type WorkflowState = 'active' | 'waiting' | 'paused' | 'blocked' | 'completed';
export type AttemptState = 'pending' | 'running' | 'awaiting-input' | 'awaiting-approval' | 'revising' | 'completed' | 'skipped' | 'failed';
export interface FileProof { path: string; sha256: string }
export interface ArtifactProof extends FileProof { id: string; type: string }
export interface Selection { profile: ProfileId; options: Omit<CompileOptions, 'definitionRoot'> }
export interface AdoCreationTarget {
  org: string; project: string; kind: 'parent' | 'task' | 'feature'; type: string; parentId: number | null;
  assignee: string; areaPath: string; iterationPath: string;
}
// Legacy is an internal remaining-work adapter, never a selectable ProfileId.
export type EnginePlan =
  | { mode: 'profile'; compiled: CompiledPlan; selection: Selection; executionMode?: 'container' }
  | { mode: 'legacy'; graphHash: string; stages: CompiledStage[]; originalLifecycle: WorkLifecycle; completedTasks: number[]; executionMode?: 'container' }
  | { mode: 'request'; graphHash: string; title: string; tracking: null | 'local' | 'ado'; workspacePath: string | null;
      selection: Selection | null; adoTarget: AdoCreationTarget | null; resolvedWork: string | null; canceled: boolean };
export interface DecisionTarget { hash: string; artifacts: FileProof[] }
export interface Question { id: string; prompt: string; choices: string[]; target: DecisionTarget; answerSchema?: { kind: 'text' } }
export interface StageAttempt {
  state: AttemptState; number: number; attemptId: string | null; actionId: string | null;
  inputs: ArtifactProof[]; outputs: ArtifactProof[]; evidence: FileProof[];
  question: Question | null; history: { attemptId: string; state: AttemptState; evidence: FileProof[] }[];
  answers: { questionId: string; answer: string; source: FileProof; at: string }[];
}
export interface EffectRecord {
  schemaVersion: 2; effectId: string; subject: Subject; actionId: string; stageId: string; attemptId: string;
  operation: 'create-local-work' | 'create-ado-work' | 'create-pr' | 'merge-pr' | 'publish-design' | 'dispatch-worker' | 'register-schedule';
  target: Record<string, unknown>; inputs: Record<string, unknown>; reconciliation: Record<string, unknown>;
  status: 'prepared' | 'uncertain' | 'confirmed' | 'not-applied'; returnedId: string | number | null; source: FileProof | null;
}
export interface PRProof {
  id: number; repository: { org: string; project: string; name: string };
  sourceHead: string; status: 'active' | 'completed'; mergeCommit: string | null; source: FileProof;
}
export interface WorkflowSnapshot {
  schemaVersion: 2; runtimeCapability: 'asdf-engine-v2'; subject: Subject; revision: number;
  state: WorkflowState; resumeState: 'active' | 'waiting' | null; plan: EnginePlan;
  stages: Record<string, StageAttempt>; artifacts: Record<string, ArtifactProof>;
  approvals: Record<string, { target: DecisionTarget; questionId: string; source: FileProof; at: string }>;
  effects: Record<string, EffectRecord>; observationIds: Record<string, string>; observationEvents: Record<string, string>;
  authority: { source: FileProof; observedAt: string; assignedToMe: boolean; eligible: boolean } | null;
  execution: WorkExecutionContext | null;
  feedbackMarkers: Record<string, { receipt: FileProof; targetHash: string; consumedAt: string | null }>;
  pr: PRProof | null;
  children: { source: FileProof; ids: number[]; completed: boolean } | null;
  repositoryBinding: { repository: WorkRepository; source: FileProof } | null;
  hostCaptures: Record<string, FileProof>;
  pauseReason: string | null; blocker: string | null; error: { code: string; message: string } | null;
  pendingRecovery: string | null; pendingFeedback: { receipt: FileProof; feedbackId: string; targetHash: string } | null;
  observedChanges: string[]; updatedAt: string | null;
}
export interface ActionTicket {
  schemaVersion: 2; eventId: string; subject: Subject; expectedRevision: number; graphHash: string;
  directiveId: string; actionId: string; stageId: string; attemptId: string; kind: 'run-stage' | 'ask';
  inputs: ArtifactProof[]; target: DecisionTarget | null; effect: Omit<EffectRecord, 'status' | 'returnedId' | 'source'> | null;
}
interface Actionable {
  subject: Subject; revision: number; directiveId: string; stageId: string; ticket: ActionTicket;
  response: { operation: 'report' | 'decide' | 'observe'; arguments: string[]; kinds: string[] };
}
export type Directive =
  | (Actionable & { kind: 'run-stage'; worker: CompiledStage['worker'] | null; bindings: CompiledStage['bindings'] | null;
      inputs: ArtifactProof[]; outputs: { id: string; type: string; path: string; relativePath: string }[];
      checks: CompiledStage['sensors']; policy: CompiledPlan['policy'] | null; operation: string;
      context: WorkContext | null; answers: StageAttempt['answers']; completedTasks: number[] })
  | (Actionable & { kind: 'ask'; questionId: string; prompt: string; choices: string[]; target: DecisionTarget })
  | { kind: 'wait'; subject: Subject; revision: number; stageId: string; reason: string; question: Question | null }
  | { kind: 'reconcile'; subject: Subject; revision: number; reason: string; operation: string; id: string; arguments: string[] }
  | { kind: 'paused'; subject: Subject; revision: number; reason: string }
  | { kind: 'blocked'; subject: Subject; revision: number; reason: string; next: string }
  | { kind: 'done'; subject: Subject; revision: number; outcome: 'reviewed-local-branch' | 'merged' | 'children-completed' | 'request-resolved' | 'canceled';
      workKey?: string }
  | { kind: 'error'; subject: Subject; revision: number; code: string; message: string };
export interface EventBinding {
  schemaVersion: 2; eventId: string; subject: Subject; expectedRevision: number; graphHash: string;
  stageId: string; attemptId: string; actionId: string;
}
export type EngineEvent =
  | (EventBinding & { kind: 'start'; ticket: ActionTicket })
  | (EventBinding & { kind: 'stage-result'; outcome: 'complete' | 'ready-for-approval' | 'input-required' | 'failed' | 'skip';
      outputs: FileProof[]; evidence: FileProof[]; question?: Question; failure?: { kind: 'infrastructure' | 'check' | 'business'; reason: string; source: FileProof }; reason?: string })
  | (EventBinding & { kind: 'decision'; decision: 'approve' | 'change' | 'answer' | 'retry' | 'cancel' | 'local' | 'ado'; source: FileProof })
  | (EventBinding & { kind: 'effect-result'; effectId: string; outcome: 'confirmed' | 'uncertain' | 'not-applied'; returnedId: string | number | null; source: FileProof })
  | (EventBinding & { kind: 'observation'; source: FileProof })
  | (EventBinding & { kind: 'repository-bind'; workspacePath: string; source: FileProof })
  | (EventBinding & { kind: 'plan-revision'; selection: Selection })
  | (EventBinding & { kind: 'pause'; reason: string; source: FileProof })
  | (EventBinding & { kind: 'resume' })
  | (EventBinding & { kind: 'feedback-reconcile'; receipt: FileProof });
export interface MutationResult {
  operationApplied: true; revision: number; transitionId: string;
  ticket?: ActionTicket; directive?: Directive;
}
export function invalid(message: string): never { return fail('ASDF_ENGINE_INVALID', message); }
export function record(value: unknown, allowed: readonly string[], label: string): Record<string, any> {
  if (!isObject(value)) invalid(`${label}: expected an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`${label}: unknown field ${key}`);
  return value;
}
export function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f]/.test(value)) invalid(`${label}: expected a nonempty string`);
  return value;
}
export function bodyText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid(`${label}: expected original nonempty text`);
  return value;
}
export function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) invalid('expected a SHA-256 digest');
  return value;
}
export function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalid(`${label}: expected a nonnegative safe integer`);
  return Number(value);
}
export function parseSubject(value: unknown): Subject {
  if (!isObject(value)) invalid('subject is required');
  if (value.kind === 'work') {
    const v = record(value, ['kind', 'key'], 'work subject');
    return { kind: 'work', key: string(v.key, 'work key') };
  }
  const v = record(value, ['kind', 'id'], 'request subject');
  if (v.kind !== 'request' || !uuid(v.id)) invalid('invalid request identity');
  return { kind: 'request', id: v.id.toLowerCase() };
}
export function parseProof(value: unknown): FileProof {
  const v = record(value, ['path', 'sha256'], 'file proof');
  return { path: string(v.path, 'proof path'), sha256: digest(v.sha256) };
}
export function proofs(value: unknown): FileProof[] {
  if (!Array.isArray(value)) invalid('evidence/outputs must be arrays of file proofs');
  return value.map(parseProof);
}
export function parseTarget(value: unknown): DecisionTarget {
  const v = record(value, ['hash', 'artifacts'], 'decision target');
  return { hash: digest(v.hash), artifacts: proofs(v.artifacts) };
}
export function parseQuestion(value: unknown): Question {
  const v = record(value, ['id', 'prompt', 'choices', 'target', 'answerSchema'], 'question');
  if (v.answerSchema !== undefined) {
    const schema = record(v.answerSchema, ['kind'], 'answer schema');
    if (schema.kind !== 'text') invalid('unknown answer schema');
  }
  if (!Array.isArray(v.choices) || (!v.choices.length && v.answerSchema === undefined) || v.choices.length && v.answerSchema !== undefined) invalid('question requires either choices or an explicit text answer schema');
  return { id: string(v.id, 'question ID'), prompt: bodyText(v.prompt, 'question prompt'),
    choices: v.choices.map((x: unknown) => string(x, 'choice')), target: parseTarget(v.target), ...(v.answerSchema ? { answerSchema: { kind: 'text' } as const } : {}) };
}
export function parseSelection(value: unknown): Selection {
  const v = record(value, ['profile', 'options'], 'selection');
  if (!['feature', 'bugfix', 'refactor', 'express'].includes(v.profile)) invalid('choose one of the four profiles');
  record(v.options, ['delivery', 'variant', 'facts', 'externalInputs', 'harness', 'workSelection', 'capabilities'], 'compile options');
  return v as Selection;
}
const BINDING = ['schemaVersion', 'eventId', 'subject', 'expectedRevision', 'graphHash', 'stageId', 'attemptId', 'actionId', 'kind'];
export function parseEvent(value: unknown): EngineEvent {
  if (!isObject(value)) invalid('event must be an object');
  const extra: Record<string, string[]> = {
    start: ['ticket'], 'stage-result': ['outcome', 'outputs', 'evidence', 'question', 'failure', 'reason'],
    decision: ['decision', 'source'], 'effect-result': ['effectId', 'outcome', 'returnedId', 'source'],
    observation: ['source'], 'repository-bind': ['workspacePath', 'source'], 'plan-revision': ['selection'], pause: ['reason', 'source'], resume: [],
    'feedback-reconcile': ['receipt'],
  };
  if (!Object.hasOwn(extra, value.kind)) invalid('unknown engine event kind');
  const v = record(value, [...BINDING, ...extra[value.kind]], 'event');
  if (v.schemaVersion !== 2) invalid('engine events require schemaVersion 2');
  string(v.eventId, 'event ID'); integer(v.expectedRevision, 'revision'); parseSubject(v.subject); digest(v.graphHash);
  for (const key of ['stageId', 'attemptId', 'actionId']) string(v[key], key);
  if (v.kind === 'stage-result') {
    if (!['complete', 'ready-for-approval', 'input-required', 'failed', 'skip'].includes(v.outcome)) invalid('unknown stage outcome');
    proofs(v.outputs); proofs(v.evidence);
    if (v.question !== undefined) parseQuestion(v.question);
    if (v.failure !== undefined) {
      const f = record(v.failure, ['kind', 'reason', 'source'], 'failure');
      if (!['infrastructure', 'check', 'business'].includes(f.kind)) invalid('invalid failure kind');
      string(f.reason, 'failure reason'); parseProof(f.source);
    }
    if (v.reason !== undefined) string(v.reason, 'reason');
    if ((v.outcome === 'failed') !== (v.failure !== undefined) || (v.outcome === 'input-required') !== (v.question !== undefined)) invalid('incompatible result fields');
  } else if (v.kind === 'decision') {
    if (!['approve', 'change', 'answer', 'retry', 'cancel', 'local', 'ado'].includes(v.decision)) invalid('unknown decision');
    parseProof(v.source);
  } else if (v.kind === 'effect-result') {
    if (!['confirmed', 'uncertain', 'not-applied'].includes(v.outcome)) invalid('invalid effect outcome');
    string(v.effectId, 'effect ID'); parseProof(v.source);
    if (!(v.returnedId === null || typeof v.returnedId === 'string' && v.returnedId.trim()
      || Number.isSafeInteger(v.returnedId) && v.returnedId > 0)) invalid('invalid returned effect identity');
  } else if (v.kind === 'observation' || v.kind === 'pause' || v.kind === 'repository-bind') {
    parseProof(v.source); if (v.kind === 'pause') string(v.reason, 'pause reason');
    if (v.kind === 'repository-bind') string(v.workspacePath, 'workspace path');
  } else if (v.kind === 'plan-revision') parseSelection(v.selection);
  else if (v.kind === 'feedback-reconcile') parseProof(v.receipt);
  return v as EngineEvent;
}
