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
      selection: Selection | null; adoTarget: AdoCreationTarget | null; resolvedWork: string | null; canceled: boolean;
      intake?: import('./backlogIntake.ts').IntakeState; intakeRequired?: true; entry?: string };
export interface DecisionTarget { hash: string; artifacts: FileProof[] }
export interface Question {
  id: string; prompt: string; choices: string[]; target: DecisionTarget; answerSchema?: { kind: 'text' };
  nativeBoundary?: { sessionId: string; selectionId: string; boundaryId: string };
}
export interface StageAttempt {
  state: AttemptState; number: number; attemptId: string | null; actionId: string | null;
  inputs: ArtifactProof[]; outputs: ArtifactProof[]; evidence: FileProof[];
  question: Question | null; history: { attemptId: string; state: AttemptState; evidence: FileProof[] }[];
  retryQuestion?: Question;
  answers: { questionId: string; answer: string; source?: FileProof; at: string }[];
  checks?: FileProof[];
  checkResults?: import('./sensors.ts').SensorResult[];
}
export interface EffectRecord {
  schemaVersion: 2; effectId: string; subject: Subject; actionId: string; stageId: string; attemptId: string;
  operation: 'create-local-work' | 'create-ado-work' | 'link-ado-parent' | 'adopt-ado-work' | 'create-pr' | 'merge-pr' | 'publish-design' | 'dispatch-worker' | 'register-schedule';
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
  observationTimes?: Record<string, string>;
  authority: { source: FileProof; observedAt: string; assignedToMe: boolean; eligible: boolean } | null;
  execution: WorkExecutionContext | null;
  feedbackMarkers: Record<string, { receipt: FileProof; targetHash: string; consumedAt: string | null }>;
  pr: PRProof | null;
  children: { source: FileProof; ids: number[]; completed: boolean } | null;
  localRelations?: { source: FileProof; children: import('./work.ts').WorkRef[] };
  taskEffects?: Record<string,
    | { transport: 'ado'; ref: import('./work.ts').WorkRef; role: 'root' | 'hld' | 'review' | 'implementation'; stateCategory: string; assignedToMe: boolean; source: FileProof; observedAt?: string }
    | { transport: 'local'; ref: import('./work.ts').WorkRef; role: 'root' | 'child'; state: 'completed'; source: FileProof; observedAt?: string }>;
  localDesignDriver?: { mode: 'owned' | 'shared'; target: DecisionTarget; source: FileProof };
  repositoryBinding: { repository: WorkRepository; source: FileProof | null } | null;
  hostCaptures: Record<string, FileProof>;
  pauseReason: string | null; blocker: string | null; error: { code: string; message: string } | null;
  pendingRecovery: string | null; pendingFeedback: { receipt: FileProof; feedbackId: string; targetHash: string } | null;
  observedChanges: string[]; updatedAt: string | null;
  indexes?: Record<string, FileProof>;
  rules?: import('./rules.ts').RuleResolution;
  checkRuns?: Record<string, FileProof>;
  sensorDecisions?: Record<string, FileProof>;
  nativeConversation?: { sessionId: string; selectionId: string; source: FileProof };
  prTarget?: { connectionId: string; repositoryId: string; sourceRefName: string; sourceHead: string;
    targetRefName: string; targetHead: string; source: FileProof };
  // Plan tasks implementation has reported done; implementation runs again while any remain.
  completedTasks?: number[];
}
export interface ActionTicket {
  schemaVersion: 2; eventId: string; subject: Subject; expectedRevision: number; graphHash: string;
  directiveId: string; actionId: string; stageId: string; attemptId: string; kind: 'run-stage' | 'ask';
  inputs: ArtifactProof[]; target: DecisionTarget | null; effect: Omit<EffectRecord, 'status' | 'returnedId' | 'source'> | null;
  rulesHash?: string;
}
interface Actionable {
  subject: Subject; revision: number; directiveId: string; stageId: string; ticket: ActionTicket;
  response: { operation: 'report' | 'decide' | 'observe'; arguments: string[]; kinds: string[] };
}
export interface RetryResponse {
  stageId: string; attemptId: string; actionId: string; questionId: string; target: DecisionTarget;
}
export type Directive =
  | (Actionable & { kind: 'run-stage'; worker: CompiledStage['worker'] | null; bindings: CompiledStage['bindings'] | null;
      inputs: ArtifactProof[]; outputs: { id: string; type: string; path: string; relativePath: string }[];
      checks: CompiledStage['sensors']; policy: CompiledPlan['policy'] | null; operation: string;
      context: WorkContext | null; answers: StageAttempt['answers']; completedTasks: number[];
      rules?: import('./rules.ts').RuleResolution;
      advisories?: { stageId: string; checkId: string; outcome: string; reason: string; findings: import('./sensors.ts').Finding[]; proof: FileProof }[] })
  | (Actionable & { kind: 'ask'; questionId: string; prompt: string; choices: string[]; target: DecisionTarget })
  | { kind: 'wait'; subject: Subject; revision: number; stageId: string; reason: string; question: Question | null }
  | { kind: 'reconcile'; subject: Subject; revision: number; reason: string; operation: string; id: string; arguments: string[] }
  | { kind: 'paused'; subject: Subject; revision: number; reason: string }
  | { kind: 'blocked'; subject: Subject; revision: number; reason: string; next: string; retry?: RetryResponse; adopt?: string[] }
  | { kind: 'done'; subject: Subject; revision: number; outcome: 'reviewed-local-branch' | 'merged' | 'children-completed' | 'request-resolved' | 'canceled';
      workKey?: string }
  | { kind: 'error'; subject: Subject; revision: number; code: string; message: string; retry?: RetryResponse };
export interface EventBinding {
  schemaVersion: 2; eventId: string; subject: Subject; expectedRevision: number; graphHash: string;
  stageId: string; attemptId: string; actionId: string;
}
export type EngineEvent =
  | (EventBinding & { kind: 'native-conversation'; source: FileProof })
  | (EventBinding & { kind: 'native-question'; questionId: string; targetHash: string })
  | (EventBinding & { kind: 'dispatch-not-invoked'; source: FileProof })
  | (EventBinding & { kind: 'terminal-return-failure'; source: FileProof; lane: string })
  | (EventBinding & { kind: 'intake-preview'; source: FileProof })
  | (EventBinding & { kind: 'input-index'; source: FileProof })
  | (EventBinding & { kind: 'sensor-decision'; source: FileProof })
  | (EventBinding & { kind: 'check-execution'; source: FileProof })
  | (EventBinding & { kind: 'rules-refresh'; source: FileProof })
  | (EventBinding & { kind: 'rule-operation'; operation: 'candidate' | 'approve' | 'promote' | 'revoke';
      candidateHash?: string; target: import('./rules.ts').RuleTarget; ruleIds?: string[]; source: FileProof })
  | (EventBinding & { kind: 'display-update'; display: unknown })
  | (EventBinding & { kind: 'design-operation'; operation: 'receive' | 'record' | 'consume' | 'driver' | 'publish' | 'question' | 'close' | 'adopt'; source: FileProof })
  | (EventBinding & { kind: 'start'; ticket: ActionTicket })
  | (EventBinding & { kind: 'stage-result'; outcome: 'complete' | 'ready-for-approval' | 'input-required' | 'failed' | 'skip';
      outputs: FileProof[]; evidence: FileProof[]; sensorInputs?: { indexes: FileProof[] }; question?: Question; failure?: { kind: 'infrastructure' | 'check' | 'business'; reason: string; source: FileProof }; reason?: string; tasks?: number[] })
  | (EventBinding & { kind: 'decision'; decision: 'approve' | 'change' | 'answer' | 'retry' | 'cancel' | 'local' | 'ado' | 'create' | 'select'; answer?: string; source: FileProof })
  | (EventBinding & { kind: 'effect-result'; effectId: string; outcome: 'confirmed' | 'uncertain' | 'not-applied'; returnedId: string | number | null; source: FileProof })
  | (EventBinding & { kind: 'observation'; source: FileProof })
  | (EventBinding & { kind: 'repository-bind'; workspacePath: string; source: FileProof })
  | (EventBinding & { kind: 'workspace-binding'; workspacePath: string; source: FileProof })
  | (EventBinding & { kind: 'checkout-binding'; path: string; reason: string; source: FileProof })
  | (EventBinding & { kind: 'work-relation'; role: 'hld' | 'review' | 'implementation' | 'children' | 'parent'; source: FileProof })
  | (EventBinding & { kind: 'watch-update'; operation: 'prepare' | 'bind' | 'enter' | 'finish' | 'suspend' | 'stop'; watch: unknown; previous: FileProof | null; source?: FileProof })
  | (EventBinding & { kind: 'worktree-reservation'; path: string })
  | (EventBinding & { kind: 'execution-record'; operation: 'baseline-start' | 'baseline-result' | 'task-result'; source: FileProof })
  | (EventBinding & { kind: 'blocker-result'; source: FileProof })
  | (EventBinding & { kind: 'task-effect'; source: FileProof })
  | (EventBinding & { kind: 'plan-revision'; selection: Selection })
  | (EventBinding & { kind: 'artifact-revision'; artifacts: FileProof[] })
  | (EventBinding & { kind: 'pause'; reason: string; source: FileProof })
  | (EventBinding & { kind: 'resume' })
  | (EventBinding & { kind: 'reopen'; reason: string })
  | (EventBinding & { kind: 'feedback-reconcile'; receipt: FileProof });
export interface MutationResult {
  operationApplied: true; revision: number; transitionId: string;
  ticket?: ActionTicket; directive?: Directive;
  legacySignals?: { reason: string | null; ready?: number[] };
  checks?: { proof: FileProof; result: import('./sensors.ts').SensorResult; mode: 'advisory' | 'blocking' }[];
}
export function invalid(message: string): never { return fail('ASDF_ENGINE_INVALID', message); }
export function record(value: unknown, allowed: readonly string[], label: string): Record<string, any> {
  if (!isObject(value)) invalid(`${label}: expected an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`${label}: unknown field ${key}`);
  return value;
}
export function parseDisplayPatch(value: unknown): Record<string, string> {
  if (!isObject(value)) fail('ASDF_BAD_ARGUMENT', 'item-set requires an object containing registered display fields only');
  for (const key of Object.keys(value)) if (key !== 'title') fail('ASDF_PATCH_FORBIDDEN_KEY', `${key} is protected or unregistered; use its source-bound typed engine operation, not item-set`);
  if (Object.hasOwn(value, 'title')) bodyText(value.title, 'display title');
  return value as Record<string, string>;
}
export function parseCapturedUser(value: unknown): Record<string, any> {
  const v = record(value, ['kind', 'sessionId', 'messageId', 'role', 'text', 'observedAt', 'messageIdSource', 'capture'], 'human source');
  if (v.kind !== 'host-message' || v.role !== 'user') fail('ASDF_ENGINE_HUMAN_SOURCE', 'use the original captured user message');
  string(v.sessionId, 'session ID'); string(v.messageId, 'message ID'); bodyText(v.text, 'original user message');
  if (!Number.isFinite(Date.parse(v.observedAt))) fail('ASDF_ENGINE_HUMAN_SOURCE', 'source observation time is required');
  if (v.messageIdSource !== undefined && !['native', 'observer'].includes(v.messageIdSource)) invalid('unknown message identity provenance');
  if (v.capture !== undefined) parseProof(v.capture);
  return v;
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
    'native-conversation': ['source'],
    'native-question': ['questionId', 'targetHash'],
    'dispatch-not-invoked': ['source'],
    'terminal-return-failure': ['source', 'lane'],
    'intake-preview': ['source'],
    'input-index': ['source'],
    'sensor-decision': ['source'],
    'check-execution': ['source'],
    'rules-refresh': ['source'],
    'rule-operation': ['operation', 'candidateHash', 'target', 'ruleIds', 'source'],
    'display-update': ['display'],
    'design-operation': ['operation', 'source'],
    'checkout-binding': ['path', 'reason', 'source'],
    'work-relation': ['role', 'source'],
    'watch-update': ['operation', 'watch', 'previous', 'source'],
    'worktree-reservation': ['path'],
    'execution-record': ['operation', 'source'],
    'blocker-result': ['source'],
    'task-effect': ['source'],
    start: ['ticket'], 'stage-result': ['outcome', 'outputs', 'evidence', 'sensorInputs', 'question', 'failure', 'reason', 'tasks'],
    decision: ['decision', 'answer', 'source'], 'effect-result': ['effectId', 'outcome', 'returnedId', 'source'],
    observation: ['source'], 'repository-bind': ['workspacePath', 'source'], 'workspace-binding': ['workspacePath', 'source'], 'plan-revision': ['selection'], 'artifact-revision': ['artifacts'], pause: ['reason', 'source'], resume: [], reopen: ['reason'],
    'feedback-reconcile': ['receipt'],
  };
  if (!Object.hasOwn(extra, value.kind)) invalid('unknown engine event kind');
  const v = record(value, [...BINDING, ...extra[value.kind]], 'event');
  if (v.schemaVersion !== 2) invalid('engine events require schemaVersion 2');
  string(v.eventId, 'event ID'); integer(v.expectedRevision, 'revision'); parseSubject(v.subject); digest(v.graphHash);
  for (const key of ['stageId', 'attemptId', 'actionId']) string(v[key], key);
  if (v.kind === 'native-question') {
    string(v.questionId, 'question ID'); digest(v.targetHash);
  } else if (v.kind === 'native-conversation' || v.kind === 'dispatch-not-invoked') parseProof(v.source);
  else if (v.kind === 'terminal-return-failure') {
    parseProof(v.source);
    if (!/^(worker|review-(design|self)-0|review-task-[1-9]\d*)$/.test(v.lane)) invalid('unknown terminal result lane');
  }
  else if (v.kind === 'stage-result') {
    if (!['complete', 'ready-for-approval', 'input-required', 'failed', 'skip'].includes(v.outcome)) invalid('unknown stage outcome');
    proofs(v.outputs); proofs(v.evidence);
    if (v.sensorInputs !== undefined) {
      const input = record(v.sensorInputs, ['indexes'], 'sensor inputs');
      proofs(input.indexes);
    }
    if (v.question !== undefined) parseQuestion(v.question);
    if (v.failure !== undefined) {
      const f = record(v.failure, ['kind', 'reason', 'source'], 'failure');
      if (!['infrastructure', 'check', 'business'].includes(f.kind)) invalid('invalid failure kind');
      string(f.reason, 'failure reason'); parseProof(f.source);
    }
    if (v.reason !== undefined) string(v.reason, 'reason');
    if (v.tasks !== undefined && (!Array.isArray(v.tasks) || v.tasks.some((n: unknown) => !Number.isSafeInteger(n) || Number(n) < 1))) invalid('tasks are plan task numbers');
    if ((v.outcome === 'failed') !== (v.failure !== undefined) || (v.outcome === 'input-required') !== (v.question !== undefined)) invalid('incompatible result fields');
  } else if (v.kind === 'rules-refresh' || v.kind === 'check-execution' || v.kind === 'sensor-decision' || v.kind === 'input-index' || v.kind === 'intake-preview') parseProof(v.source);
  else if (v.kind === 'rule-operation') {
    if (!['candidate', 'approve', 'promote', 'revoke'].includes(v.operation)) invalid('unknown rule operation');
    parseProof(v.source);
    if (v.operation === 'revoke') {
      if (v.candidateHash !== undefined || !Array.isArray(v.ruleIds) || !v.ruleIds.length || new Set(v.ruleIds).size !== v.ruleIds.length) invalid('revoke requires exact distinct rule IDs only');
      v.ruleIds.forEach(digest);
    } else {
      digest(v.candidateHash);
      if (v.ruleIds !== undefined) invalid('candidate operations cannot carry rule IDs');
    }
  } else if (v.kind === 'decision') {
    if (!['approve', 'change', 'answer', 'retry', 'cancel', 'local', 'ado', 'create', 'select'].includes(v.decision)) invalid('unknown decision');
    if (v.answer !== undefined) string(v.answer, 'answer');
    parseProof(v.source);
  } else if (v.kind === 'effect-result') {
    if (!['confirmed', 'uncertain', 'not-applied'].includes(v.outcome)) invalid('invalid effect outcome');
    string(v.effectId, 'effect ID'); parseProof(v.source);
    if (!(v.returnedId === null || typeof v.returnedId === 'string' && v.returnedId.trim()
      || Number.isSafeInteger(v.returnedId) && v.returnedId > 0)) invalid('invalid returned effect identity');
  } else if (v.kind === 'watch-update') {
    if (!['prepare', 'bind', 'enter', 'finish', 'suspend', 'stop'].includes(v.operation)) invalid('unknown live watch operation');
    if (v.previous !== null) parseProof(v.previous);
    if (v.source !== undefined) parseProof(v.source);
  } else if (v.kind === 'blocker-result' || v.kind === 'task-effect') parseProof(v.source);
  else if (v.kind === 'execution-record') {
    if (!['baseline-start', 'baseline-result', 'task-result'].includes(v.operation)) invalid('unknown execution record operation');
    parseProof(v.source);
  } else if (v.kind === 'worktree-reservation') string(v.path, 'reserved worktree path');
  else if (v.kind === 'work-relation') {
    if (!['hld', 'review', 'implementation', 'children', 'parent'].includes(v.role)) invalid('unknown actual work relation role');
    parseProof(v.source);
  } else if (v.kind === 'checkout-binding') {
    string(v.path, 'checkout path'); string(v.reason, 'checkout reason'); parseProof(v.source);
  } else if (v.kind === 'design-operation') {
    if (!['receive', 'record', 'consume', 'driver', 'publish', 'question', 'close', 'adopt'].includes(v.operation)) invalid('unknown typed design operation');
    parseProof(v.source);
  } else if (v.kind === 'observation' || v.kind === 'pause' || v.kind === 'repository-bind') {
    parseProof(v.source); if (v.kind === 'pause') string(v.reason, 'pause reason');
    if (v.kind === 'repository-bind') string(v.workspacePath, 'workspace path');
  } else if (v.kind === 'plan-revision') parseSelection(v.selection);
  else if (v.kind === 'artifact-revision') {
    proofs(v.artifacts);
    if (!v.artifacts.length) invalid('adopt at least one changed document');
  }
  else if (v.kind === 'workspace-binding') { string(v.workspacePath, 'configured workspace path'); parseProof(v.source); }
  else if (v.kind === 'feedback-reconcile') parseProof(v.receipt);
  else if (v.kind === 'reopen') bodyText(v.reason, 'reopen reason');
  return v as EngineEvent;
}
