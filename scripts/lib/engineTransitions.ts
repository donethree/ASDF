import { basename, join } from 'node:path';
import { canonical, hashContent } from './harness.ts';
import { fail } from './util.ts';
import type { WorkContext } from './work.ts';
import { rulesForStage } from './rules.ts';
import type { CompiledPlan, CompiledStage } from './workflowTypes.ts';
import type { ActionTicket, ArtifactProof, Directive, EngineEvent, EnginePlan, FileProof, StageAttempt, Subject, WorkflowSnapshot, Question, RetryResponse } from './engineTypes.ts';

export const graphHash = (plan: EnginePlan): string => plan.mode === 'profile'
  ? plan.executionMode === 'container' ? hashContent(canonical({ graph: plan.compiled.graphHash, executionMode: 'container' })) : plan.compiled.graphHash : plan.graphHash;
export function stagesOf(plan: EnginePlan): CompiledStage[] {
  if (plan.mode === 'request') return [];
  if (plan.mode === 'legacy') return plan.stages;
  if (plan.executionMode !== 'container') return plan.compiled.stages;
  // The compiler's recipe is unchanged. Work-item containers run its approved
  // parent prelude, not another copy of each child's implementation recipe.
  return plan.compiled.stages.filter(s => ['intake', 'breakdown', 'close-out'].includes(s.id))
    .map(s => s.id === 'close-out' ? { ...s, dependsOn: ['breakdown'], consumes: [
      { id: 'breakdown', type: 'breakdown', requirement: 'required' },
      { id: 'breakdown-approval', type: 'approval', requirement: 'required' },
    ] } : s);
}
export const sameValue = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export function emptyAttempt(): StageAttempt {
  return { state: 'pending', number: 0, attemptId: null, actionId: null, inputs: [], outputs: [], evidence: [], question: null, history: [], answers: [] };
}
export function failedAttemptQuestion(snapshot: WorkflowSnapshot, stageId: string): Question {
  const a = snapshot.stages[stageId];
  if (a?.state !== 'failed' || !a.actionId || !a.attemptId) fail('ASDF_ENGINE_TRANSITION', 'retry requires this exact failed attempt');
  const effects = Object.values(snapshot.effects).filter(e => e.actionId === a.actionId && e.attemptId === a.attemptId && e.status === 'not-applied');
  const artifacts = [...a.evidence, ...effects.flatMap(e => e.source ? [e.source] : [])]
    .filter((p, index, all) => all.findIndex(other => sameValue(p, other)) === index);
  const hash = hashContent(canonical({ subject: snapshot.subject, stageId, attemptId: a.attemptId, actionId: a.actionId,
    inputs: a.inputs, outputs: a.outputs, evidence: artifacts, effects }));
  const q: Question = { id: `retry-${hash}`, prompt: `Retry the exact failed ${stageId} attempt after addressing its failure.`,
    choices: ['retry'], target: { hash, artifacts } };
  if (a.retryQuestion?.id === q.id) q.nativeBoundary = a.retryQuestion.nativeBoundary;
  return q;
}
function recordFailedReply(snapshot: WorkflowSnapshot, stageId: string, boundaryId: string) {
  const q = failedAttemptQuestion(snapshot, stageId), selected = snapshot.nativeConversation;
  if (selected) q.nativeBoundary = { sessionId: selected.sessionId, selectionId: selected.selectionId, boundaryId };
  snapshot.stages[stageId].retryQuestion = q;
}
function retryResponse(snapshot: WorkflowSnapshot): RetryResponse | undefined {
  const failed = Object.entries(snapshot.stages).find(([, a]) => a.state === 'failed');
  if (!failed) return;
  const [stageId, a] = failed, q = failedAttemptQuestion(snapshot, stageId);
  return { stageId, attemptId: a.attemptId!, actionId: a.actionId!, questionId: q.id, target: q.target };
}
export function initialSnapshot(subject: Subject, plan: EnginePlan): WorkflowSnapshot {
  return { schemaVersion: 2, runtimeCapability: 'asdf-engine-v2', subject, revision: 0, state: 'active', resumeState: null, plan,
    stages: Object.fromEntries(stagesOf(plan).map(stage => [stage.id, emptyAttempt()])), artifacts: {}, approvals: {}, effects: {},
    observationIds: {}, observationEvents: {}, authority: null, execution: null, feedbackMarkers: {}, pr: null, children: null, repositoryBinding: null, hostCaptures: {}, pauseReason: null, blocker: null, error: null, pendingRecovery: null, pendingFeedback: null,
    observedChanges: [], updatedAt: null };
}
// A gate's approval record is written by the engine when the gate is approved,
// never by its worker; the PR gate declares its record as a review output.
export function gateRecord(stage: CompiledStage, output: { id: string; type: string }): boolean {
  return output.type === 'approval' || stage.approval === 'pr' && output.id === 'pr-review';
}
// The PR's own votes and policies are enforced where the gate is approved (a
// provider observation) and where it merges, never on the worker repairing it.
export function gateCheck(stage: CompiledStage, check: { id: string }): boolean {
  return stage.approval === 'pr' && check.id === 'pr-policy';
}
// Built-in ASDF content follows the installed ASDF (bindingHash), so its
// recorded hash is not part of a stage's identity.
function installedBindings(b: CompiledStage['bindings']) {
  const pin = <T extends { provenance: { kind: string; hash: string } }>(x: T) => x.provenance.kind === 'builtin' ? { ...x, provenance: { ...x.provenance, hash: 'installed' } } : x;
  return { agent: pin(b.agent), skills: b.skills.map(pin), instructions: b.instructions.map(pin), sensors: b.sensors.map(pin) };
}
export function targetFor(stage: CompiledStage, snapshot: WorkflowSnapshot, context: WorkContext | null) {
  const activeIds = new Set(stagesOf(snapshot.plan).flatMap(s => s.produces.map(o => o.id)));
  if (snapshot.plan.mode === 'profile') for (const input of snapshot.plan.compiled.externalInputs) activeIds.add(input.id);
  const selected = stage.approval === 'design' ? Object.values(snapshot.artifacts)
    .filter(x => activeIds.has(x.id) && ['scope', 'requirements', 'design'].includes(x.type))
    : stage.consumes.filter(x => x.type !== 'approval').map(x => snapshot.artifacts[x.id]).filter(Boolean);
  const target = selected
    .flatMap(({ id, path, sha256 }) => [{ path, sha256 }, ...(snapshot.indexes?.[id] ? [snapshot.indexes[id]] : [])]);
  return { hash: hashContent(canonical({ subject: snapshot.subject, gate: stage.approval, artifacts: target,
    ...(stage.approval === 'pr' ? { delivery: context?.delivery, head: snapshot.execution?.head } : {}) })), artifacts: target };
}
function ticketFor(snapshot: WorkflowSnapshot, stageId: string, kind: 'run-stage' | 'ask', inputs: ArtifactProof[],
  target: ActionTicket['target'], effect: ActionTicket['effect'] = null): ActionTicket {
  const attempt = snapshot.stages[stageId] ?? emptyAttempt();
  const attemptId = attempt.state === 'awaiting-input' || attempt.state === 'awaiting-approval' ? attempt.attemptId!
    : hashContent(canonical({ subject: snapshot.subject, stageId, number: attempt.number + 1, graph: graphHash(snapshot.plan), inputs,
      ...(snapshot.rules ? { rulesHash: snapshot.rules.hash } : {}) }));
  const actionId = hashContent(canonical({ subject: snapshot.subject, stageId, attemptId, kind, target }));
  const directiveId = hashContent(canonical({ actionId, revision: snapshot.revision, graph: graphHash(snapshot.plan) }));
  return { schemaVersion: 2, eventId: `start-${directiveId}`, subject: snapshot.subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan), directiveId, actionId, stageId, attemptId, kind, inputs, target, effect,
    ...(snapshot.rules ? { rulesHash: snapshot.rules.hash } : {}) };
}
function intakePrompt(p: import('./backlogIntake.ts').IntakePreview): string {
  if (p.mode === 'existing') return `Work on this existing ${p.type}?\n${p.existing!.id}: ${p.title}\nIn: ${p.destination.label}`;
  const parent = p.parent ? `${p.parent.id}: ${p.parent.title}` : p.newFeature ? `a new ${p.newFeature.type} "${p.newFeature.title}"` : 'none';
  return [`Create this ${p.type} in ${p.destination.label}?`, `Title: ${p.title}`, `Parent: ${parent}`,
    `Assigned to: ${p.assignee || 'nobody'}`, `Area: ${p.areaPath || 'the team default'}`, `Iteration: ${p.iterationPath || 'the team default'}`,
    ...(p.tag ? [`Tag: ${p.tag} (lets ASDF find it again if a reply is lost)`] : [])].join('\n');
}
function requestNext(snapshot: WorkflowSnapshot): Directive {
  if (snapshot.plan.mode !== 'request') throw new Error('request route required');
  const p = snapshot.plan, subject = snapshot.subject, revision = snapshot.revision;
  if (p.canceled) return { kind: 'done', subject, revision, outcome: 'canceled' };
  if (p.resolvedWork) return { kind: 'done', subject, revision, outcome: 'request-resolved', workKey: p.resolvedWork };
  if (p.intake && !p.intake.authorized) {
    const stageId = 'intake-confirmation', a = snapshot.stages[stageId];
    if (a?.state === 'awaiting-approval') return { kind: 'wait', subject, revision, stageId, reason: 'Choose the previewed work item or cancel.', question: a.question };
    const preview = p.intake.preview;
    const target = { hash: hashContent(canonical({ subject, preview, source: p.intake.source })), artifacts: [p.intake.source] };
    const ticket = ticketFor(snapshot, stageId, 'ask', [], target);
    return { kind: 'ask', subject, revision, directiveId: ticket.directiveId, stageId, ticket,
      response: { operation: 'decide', arguments: ['-File', '<intake-decision.json>'], kinds: ['decision'] },
      questionId: ticket.actionId, prompt: intakePrompt(preview),
      choices: [preview.mode === 'create' ? 'create' : 'select', 'cancel'], target };
  }
  if (p.tracking === 'ado' && p.intakeRequired && !p.intake) return { kind: 'error', subject, revision,
    code: 'ASDF_INTAKE_PROCESS_REQUIRED', message: 'Start Azure DevOps work with controller start, which builds the preview to confirm.' };
  const stageId = p.tracking === null ? 'tracking-choice' : p.selection === null ? 'profile-choice'
    : p.tracking === 'local' && p.selection.options.delivery === 'pr' && !p.workspacePath ? 'repository-choice' : 'create-work';
  const a = snapshot.stages[stageId];
  if (a && ['running', 'awaiting-input', 'awaiting-approval'].includes(a.state)) {
    return { kind: 'wait', subject, revision, stageId, reason: 'Intake is still running.', question: a.question };
  }
  if (stageId !== 'create-work') {
    const target = { hash: hashContent(canonical(p)), artifacts: [] };
    const ticket = ticketFor(snapshot, stageId, 'ask', [], target);
    return { kind: 'ask', subject, revision, directiveId: ticket.directiveId, stageId, ticket,
      response: stageId === 'repository-choice' ? { operation: 'observe', arguments: ['-File', '<repository-selection.json>'], kinds: ['repository-bind'] }
        : { operation: 'decide', arguments: ['-File', '<decision.json>'], kinds: ['decision'] },
      questionId: ticket.actionId, prompt: stageId === 'tracking-choice' ? 'Choose tracking for this request.'
        : stageId === 'repository-choice' ? 'Choose a registered ADO repository through observe repository-bind for the selected PR delivery.'
        : 'Choose an explicit profile through compile.',
      choices: stageId === 'tracking-choice' ? ['local', 'ado', 'cancel'] : ['cancel'], target };
  }
  if (p.tracking === 'ado' && !p.adoTarget && !p.intake) return { kind: 'error', subject, revision, code: 'ASDF_ENGINE_INTAKE_TARGET_REQUIRED',
    message: 'Choose the exact ADO creation target, type, parent, assignee, area and iteration before preparing creation.' };
  if (p.tracking === 'ado' && p.selection!.options.delivery !== 'pr') return { kind: 'error', subject, revision, code: 'ASDF_ENGINE_DELIVERY',
    message: 'The ADO work adapter uses PR delivery; compile the matching explicit selection before creation.' };
  const ticket = ticketFor(snapshot, stageId, 'run-stage', [], null);
  ticket.effect = { schemaVersion: 2, effectId: ticket.actionId, subject, stageId, attemptId: ticket.attemptId, actionId: ticket.actionId,
    operation: p.tracking === 'local' ? 'create-local-work' : 'create-ado-work',
    target: { requestId: subject.kind === 'request' ? subject.id : null,
      ...(p.tracking === 'local' && subject.kind === 'request' ? { workKey: `local:${subject.id}` } : {}) },
    inputs: { title: p.title, profile: p.selection!.profile, delivery: p.selection!.options.delivery, ...(p.workspacePath ? { workspacePath: p.workspacePath } : {}),
      ...(p.adoTarget ? { adoTarget: p.adoTarget } : {}) },
    reconciliation: { operation: 'observe-returned-identity', requestId: subject.kind === 'request' ? subject.id : null } };
  if (p.intake) {
    const i = p.intake, preview = i.preview, step = preview.recipe[i.step];
    ticket.effect.operation = step.operation;
    ticket.effect.target = { requestId: subject.kind === 'request' ? subject.id : null, connectionId: preview.connection.id,
      org: preview.destination.org, project: preview.destination.project, scopeId: preview.destination.id,
      id: step.role === 'feature' ? null : i.returnedId, parentId: step.parentFromStep !== undefined ? i.featureId ?? null : step.parentId,
      relation: step.relation, capabilityId: step.capabilityId };
    ticket.effect.inputs = { title: step.role === 'feature' ? preview.newFeature?.title ?? preview.title : preview.title,
      type: step.role === 'feature' ? preview.newFeature?.type ?? preview.type : preview.type, kind: preview.kind, fields: step.fields,
      role: step.role ?? 'item', preview: i.source };
    ticket.effect.reconciliation = { operation: 'read-exact-intake-effect', connectionId: preview.connection.id,
      org: preview.destination.org, project: preview.destination.project, id: i.returnedId, effectId: ticket.effect.effectId };
  }
  return { kind: 'run-stage', subject, revision, directiveId: ticket.directiveId, stageId, ticket, worker: null, bindings: null,
    inputs: [], outputs: [], checks: [], policy: null, operation: ticket.effect.operation, context: null, answers: [], completedTasks: [],
    response: { operation: 'report', arguments: ['-File', '<effect-result.json>'], kinds: ['effect-result'] } };
}
export function nextFromSnapshot(context: WorkContext | null, snapshot: WorkflowSnapshot): Directive {
  const subject = snapshot.subject, revision = snapshot.revision;
  if (snapshot.pendingRecovery) return { kind: 'reconcile', subject, revision, reason: 'An interrupted update needs to be finished; run engine recover.',
    operation: 'recover', id: snapshot.pendingRecovery, arguments: subject.kind === 'work' ? ['-Work', subject.key] : ['-Request', subject.id] };
  if (snapshot.pendingFeedback) return { kind: 'reconcile', subject, revision, reason: 'Recorded feedback has no corresponding state marker.',
    operation: 'recover', id: snapshot.pendingFeedback.feedbackId, arguments: subject.kind === 'work' ? ['-Work', subject.key] : ['-Request', subject.id] };
  const retry = retryResponse(snapshot);
  if (snapshot.error) return { kind: 'error', subject, revision, ...snapshot.error, ...(retry ? { retry } : {}) };
  if (snapshot.observedChanges.length) {
    // The plan pins an external input; a new version of one is a new plan.
    const external = snapshot.plan.mode === 'profile' ? snapshot.plan.compiled.externalInputs.map(i => i.path) : [];
    if (snapshot.observedChanges.some(p => external.includes(p))) return { kind: 'blocked', subject, revision,
      reason: 'A selected external input changed; select its new version.', next: 'engine compile -File <explicit-plan-revision.json>' };
    return { kind: 'blocked', subject, revision,
      reason: `Edited since ASDF recorded them: ${snapshot.observedChanges.map(p => basename(p)).join(', ')}. Adopting them reopens the approvals that covered them and redoes only the stages after them.`,
      next: 'engine adopt', adopt: snapshot.observedChanges };
  }
  if (snapshot.state === 'paused') return { kind: 'paused', subject, revision, reason: snapshot.pauseReason ?? 'Work is paused.' };
  if (snapshot.state === 'blocked') return { kind: 'blocked', subject, revision, reason: snapshot.blocker ?? 'A required remedy is unresolved.',
    next: retry ? 'Report the verified remedy or decide retry for the current failed attempt.' : 'Resume when the blocker is resolved: engine resume.', ...(retry ? { retry } : {}) };
  const uncertain = Object.values(snapshot.effects).find(e => e.status === 'prepared' || e.status === 'uncertain');
  if (uncertain) return { kind: 'reconcile', subject, revision, reason: 'An Azure DevOps or git change may already have happened; read it back before trying again.',
    operation: 'observe-effect', id: uncertain.effectId, arguments: ['-File', '<source-bound-effect-result.json>'] };
  if (snapshot.plan.mode === 'request') return requestNext(snapshot);
  if (snapshot.state === 'completed') return { kind: 'done', subject, revision,
    outcome: snapshot.plan.executionMode === 'container' ? 'children-completed' : context?.delivery.mode === 'local' ? 'reviewed-local-branch' : 'merged' };
  if (snapshot.plan.executionMode === 'container' && (snapshot.stages.breakdown?.state === 'completed' || !snapshot.stages.breakdown)
    && !snapshot.children?.completed) return { kind: 'wait', subject, revision, stageId: 'close-out',
      reason: 'Waiting for the child items to be delivered.', question: null };
  if (snapshot.plan.mode === 'legacy' && context?.lifecycle.stage === 'merged' && snapshot.pr?.status !== 'completed') {
    return { kind: 'reconcile', subject, revision, operation: 'observe-merged-pr',
      id: context.delivery.mode === 'pr' ? String(context.delivery.prId) : context.key,
      arguments: ['-File', '<actual-completed-pr-observation.json>'], reason: 'Confirm the PR is completed, then close out.' };
  }
  for (const stage of stagesOf(snapshot.plan)) {
    const a = snapshot.stages[stage.id];
    if (!a) fail('ASDF_ENGINE_STATE', `missing stage state ${stage.id}`);
    if (['completed', 'skipped'].includes(a.state)) continue;
    if (stage.id === 'hld-synthesis' && snapshot.localDesignDriver?.mode === 'shared') return {
      kind: 'wait', subject, revision, stageId: stage.id, question: null,
      reason: 'The design is being handled by a person; record its publication, or choose to continue it here.',
    };
    // A stage whose applicability is unknown runs; its worker reports skip,
    // with the reason, when it does not apply.
    if (stage.dependsOn.some(id => !['completed', 'skipped'].includes(snapshot.stages[id]?.state))) {
      return { kind: 'blocked', subject, revision, reason: `Dependencies for ${stage.id} are unsettled.`, next: 'Resolve the named upstream stage.' };
    }
    if (a.state === 'failed') return { kind: 'blocked', subject, revision, reason: `The current ${stage.id} attempt failed.`, next: 'decide retry with a source-bound remedy.', ...(retry ? { retry } : {}) };
    if (a.state === 'running') return { kind: 'wait', subject, revision, stageId: stage.id, reason: 'This stage is still running.', question: null };
    if (['awaiting-input', 'awaiting-approval'].includes(a.state) && a.question) {
      return { kind: 'wait', subject, revision, stageId: stage.id, reason: 'Waiting for your answer to the open question.', question: a.question };
    }
    // Inputs are the declared documents that exist; the worker works with what it has.
    const inputs = stage.consumes.map(x => snapshot.artifacts[x.id]).filter(Boolean);
    // A requested PR change or observed PR feedback sends the PR to this gate's
    // own repair worker; the PR's own votes approve it again afterwards.
    const repair = stage.approval === 'pr' && a.state === 'revising';
    const target = !repair && (stage.approval === 'design' || stage.approval === 'pr') ? targetFor(stage, snapshot, context) : null;
    const kind = target ? 'ask' : 'run-stage';
    const ticket = ticketFor(snapshot, stage.id, kind, inputs, target);
    if (kind === 'ask') return { kind, subject, revision, directiveId: ticket.directiveId, stageId: stage.id, ticket,
      questionId: ticket.actionId, prompt: `Decide on the complete current ${stage.approval} target.`,
      choices: ['approve', 'change'], target: target!, response: { operation: 'decide', arguments: ['-File', '<decision.json>'], kinds: ['decision'] } };
    if (context?.delivery.mode === 'pr' && ['delivery', 'merge'].includes(stage.id)) {
      const operation = stage.id === 'delivery' ? 'create-pr' : 'merge-pr';
      ticket.effect = { schemaVersion: 2, effectId: ticket.actionId, subject, actionId: ticket.actionId, stageId: stage.id,
        attemptId: ticket.attemptId, operation, target: { repository: context.delivery.repository, prId: context.delivery.prId,
          ...(snapshot.prTarget ? { binding: snapshot.prTarget } : {}) },
        inputs: { head: snapshot.execution?.head ?? null, artifacts: inputs },
        reconciliation: { operation: 'read-exact-pr-target', repository: context.delivery.repository, prId: context.delivery.prId, sourceHead: snapshot.execution?.head ?? null } };
    }
    return { kind, subject, revision, directiveId: ticket.directiveId, stageId: stage.id, ticket, inputs,
      worker: stage.worker, bindings: stage.bindings, checks: stage.sensors.filter(c => !gateCheck(stage, c)),
      context, answers: a.answers, completedTasks: [...new Set([...(snapshot.plan.mode === 'legacy' ? snapshot.plan.completedTasks : []), ...(snapshot.completedTasks ?? [])])].sort((x, y) => x - y),
      ...(snapshot.rules ? { rules: rulesForStage(snapshot.rules, stage.id) } : {}),
      // A check that could not run stays on record; only a failure reaches the worker.
      advisories: Object.entries(snapshot.stages).flatMap(([stageId, attempt]) => (attempt.checkResults ?? []).flatMap((r, index) =>
        r.outcome === 'fail' && attempt.checks?.[index]
          ? [{ stageId, checkId: r.checkId, outcome: r.outcome, reason: r.reason, findings: r.findings, proof: attempt.checks[index] }] : [])),
      policy: snapshot.plan.mode === 'profile' ? snapshot.plan.compiled.policy : null,
      outputs: stage.produces.filter(o => !gateRecord(stage, o)).map(o => ({ ...o, relativePath: o.path, path: join(context!.artifactRoot, o.path) })),
      operation: ticket.effect?.operation ?? 'execute-stage', response: { operation: 'report', arguments: ['-File', '<outcome.json>'], kinds: ticket.effect ? ['effect-result'] : ['stage-result'] } };
  }
  // Only a committed close-out can establish completion.
  return { kind: 'error', subject, revision, code: 'ASDF_ENGINE_STATE', message: 'No runnable stage and no committed terminal delivery.' };
}
export function nextAction(context: WorkContext, plan: CompiledPlan, snapshot: WorkflowSnapshot): Directive {
  if (snapshot.plan.mode !== 'profile' || plan.graphHash !== snapshot.plan.compiled.graphHash
    || snapshot.subject.kind !== 'work' || snapshot.subject.key !== context.key) fail('ASDF_ENGINE_BINDING', 'context/plan/snapshot binding differs');
  return nextFromSnapshot(context, snapshot);
}
function admittedBinding(snapshot: WorkflowSnapshot, event: EngineEvent): StageAttempt {
  if (!sameValue(event.subject, snapshot.subject) || event.expectedRevision !== snapshot.revision
    || event.graphHash !== graphHash(snapshot.plan)) fail('ASDF_ENGINE_STALE', 'refresh the exact subject/revision/graph before reporting');
  const a = snapshot.stages[event.stageId];
  if (!a || a.attemptId !== event.attemptId || a.actionId !== event.actionId) fail('ASDF_ENGINE_STALE', 'this result is not for the current started stage attempt');
  return a;
}
// All IO/receipt validation happens in admission. The reducer receives the
// captured clock and normalized proof; it never observes current time itself.
export interface AdmittedEvent {
  event: EngineEvent; at: string; outputs?: ArtifactProof[]; sourceIdentity?: string; sourceHash?: string;
  answer?: string; approvalAt?: string; plan?: EnginePlan; resolvedWork?: string;
  approvedTarget?: import('./engineTypes.ts').DecisionTarget;
  prRepair?: boolean;
  intake?: import('./backlogIntake.ts').IntakeState;
  revisedArtifacts?: Record<string, ArtifactProof>;
  revisedIndexes?: Record<string, FileProof>;
  authority?: WorkflowSnapshot['authority'];
  execution?: WorkflowSnapshot['execution'];
  pr?: WorkflowSnapshot['pr'];
  children?: WorkflowSnapshot['children'];
  repositoryBinding?: WorkflowSnapshot['repositoryBinding'];
  hostCapture?: { runId: string; source: FileProof };
  legacyProjection?: Record<string, unknown>; feedback?: WorkflowSnapshot['pendingFeedback'];
  feedbackConsumption?: { feedbackId: string; source: FileProof };
  records?: { path: string; value: Record<string, unknown> }[];
  checkout?: { path: string; physicalPath: string; branch: string; head: string };
  localRelations?: WorkflowSnapshot['localRelations'];
  textRecords?: { path: string; text: string }[];
  taskEffect?: { id: string; value: NonNullable<WorkflowSnapshot['taskEffects']>[string] };
  localDesignDriver?: WorkflowSnapshot['localDesignDriver'];
  observationTime?: { scope: string; value: string };
  legacySignals?: import('./engineTypes.ts').MutationResult['legacySignals'];
  designPublication?: { stageId: string; target: import('./engineTypes.ts').DecisionTarget };
  designRevising?: boolean;
  sharedRecords?: { target: import('./rules.ts').RuleTarget; path: string; value: Record<string, unknown> }[];
  indexes?: Record<string, FileProof>;
  checks?: FileProof[];
  checkResults?: import('./sensors.ts').SensorResult[];
  rules?: import('./rules.ts').RuleResolution;
  checkRun?: { runId: string; proof: FileProof };
  sensorDecision?: { id: string; proof: FileProof };
  nativeConversation?: WorkflowSnapshot['nativeConversation'];
  nativeBoundary?: NonNullable<import('./engineTypes.ts').Question['nativeBoundary']>;
  terminalFailure?: { reason: string; captures: FileProof[] };
  prTarget?: WorkflowSnapshot['prTarget'];
  taskProgress?: { completed: number[]; remaining: number[] };
}
function reviseDesign(snapshot: WorkflowSnapshot): void {
  const design = stagesOf(snapshot.plan).find(s => s.id === 'hld-synthesis') ?? stagesOf(snapshot.plan).find(s => s.id === 'breakdown');
  if (design) snapshot.stages[design.id].state = 'revising';
  for (const id of ['design-review', 'design-approval']) {
    const before = snapshot.stages[id];
    if (before) snapshot.stages[id] = { ...emptyAttempt(), number: before.number,
      history: [...before.history, ...(before.attemptId ? [{ attemptId: before.attemptId, state: before.state, evidence: before.evidence }] : [])] };
  }
  delete snapshot.approvals['design-approval'];
  delete snapshot.approvals.breakdown;
  snapshot.state = 'active';
}
export function reduceEvent(context: WorkContext | null, before: WorkflowSnapshot, admitted: AdmittedEvent): WorkflowSnapshot {
  const { event, at } = admitted;
  const snapshot: WorkflowSnapshot = structuredClone(before);
  if (admitted.observationTime) (snapshot.observationTimes ??= {})[admitted.observationTime.scope] = admitted.observationTime.value;
  if (snapshot.state === 'completed' && !['display-update', 'watch-update', 'rule-operation', 'check-execution'].includes(event.kind)) fail('ASDF_ENGINE_TERMINAL', 'completed work requires a separate explicit revision/request');
  if (!sameValue(event.subject, snapshot.subject)) fail('ASDF_ENGINE_BINDING', 'event subject differs');
  if (event.expectedRevision !== snapshot.revision || event.graphHash !== graphHash(snapshot.plan)) fail('ASDF_ENGINE_STALE', 'refresh the current subject revision/graph');
  if (admitted.execution) snapshot.execution = admitted.execution;
  if (admitted.prTarget) snapshot.prTarget = admitted.prTarget;
  if (admitted.rules) snapshot.rules = admitted.rules;
  if (event.kind === 'intake-preview') {
    if (!admitted.intake || snapshot.plan.mode !== 'request') fail('ASDF_ENGINE_ADMISSION', 'a validated process-aware intake preview is required');
    snapshot.plan.intake = admitted.intake;
    snapshot.plan.title = admitted.intake.preview.title;
    snapshot.plan.tracking = 'ado';
    snapshot.plan.graphHash = hashContent(canonical(snapshot.plan));
    snapshot.stages['intake-confirmation'] = emptyAttempt();
    snapshot.state = 'active';
  } else if (event.kind === 'input-index') {
    if (!admitted.indexes || !Object.keys(admitted.indexes).length) fail('ASDF_ENGINE_ADMISSION', 'a validated accepted-input register is required');
    snapshot.indexes = { ...snapshot.indexes, ...admitted.indexes };
  } else if (event.kind === 'sensor-decision') {
    if (!admitted.sensorDecision) fail('ASDF_ENGINE_ADMISSION', 'the actual scoped human decision is required');
    (snapshot.sensorDecisions ??= {})[admitted.sensorDecision.id] = admitted.sensorDecision.proof;
  } else if (event.kind === 'check-execution') {
    if (!admitted.checkRun) fail('ASDF_ENGINE_ADMISSION', 'only the actual verification executor can admit a command run');
    (snapshot.checkRuns ??= {})[admitted.checkRun.runId] = admitted.checkRun.proof;
  } else if (event.kind === 'rules-refresh') {
    if (!admitted.rules) fail('ASDF_ENGINE_ADMISSION', 'an explicitly scoped guidance refresh is required');
  } else if (event.kind === 'rule-operation') {
    if (!admitted.records?.length && !admitted.sharedRecords?.length) fail('ASDF_ENGINE_ADMISSION', 'a source-bound scoped rule operation is required');
  } else if (event.kind === 'display-update') {
    if (!admitted.legacyProjection?.display) fail('ASDF_ENGINE_ADMISSION', 'validated registered display fields are required');
  } else if (event.kind === 'watch-update') {
    if (!admitted.records?.length) fail('ASDF_ENGINE_ADMISSION', 'a validated watch update is required');
  } else if (event.kind === 'design-operation') {
    if (!admitted.legacyProjection && !admitted.feedbackConsumption) fail('ASDF_ENGINE_ADMISSION', 'a validated typed design result is required');
    if (admitted.feedback) snapshot.feedbackMarkers[admitted.feedback.feedbackId] = {
      receipt: admitted.feedback.receipt, targetHash: admitted.feedback.targetHash, consumedAt: null,
    };
    if (admitted.feedbackConsumption) {
      const marker = snapshot.feedbackMarkers[admitted.feedbackConsumption.feedbackId];
      if (!marker) fail('ASDF_ENGINE_FEEDBACK', 'reconcile the exact original feedback before consumption');
      marker.consumedAt = at;
      snapshot.hostCaptures[`feedback:${admitted.feedbackConsumption.feedbackId}`] = admitted.feedbackConsumption.source;
      snapshot.blocker = null;
    }
    if (admitted.taskEffect) (snapshot.taskEffects ??= {})[admitted.taskEffect.id] = admitted.taskEffect.value;
    if (admitted.localDesignDriver) snapshot.localDesignDriver = admitted.localDesignDriver;
    if (admitted.legacyProjection?.stage === 'answers-received') snapshot.state = 'active';
    if (admitted.legacyProjection?.stage === 'awaiting-approval' || admitted.legacyProjection?.stage === 'awaiting-answers') snapshot.state = 'waiting';
    if (admitted.legacyProjection?.stage === 'approved') snapshot.state = 'active';
  } else if (event.kind === 'task-effect') {
    if (!admitted.taskEffect) fail('ASDF_ENGINE_ADMISSION', 'an actual scoped task result is required');
    (snapshot.taskEffects ??= {})[admitted.taskEffect.id] = admitted.taskEffect.value;
  } else if (event.kind === 'blocker-result') {
    snapshot.resumeState = snapshot.state === 'waiting' ? 'waiting' : 'active';
    snapshot.state = 'blocked'; snapshot.blocker = String((admitted.legacyProjection?.blocker as any)?.reason);
  } else if (event.kind === 'execution-record') {
    if (!admitted.records?.length && !admitted.textRecords?.length) fail('ASDF_ENGINE_ADMISSION', 'actual execution result records are required');
  } else if (event.kind === 'work-relation') {
    if (!admitted.legacyProjection) fail('ASDF_ENGINE_ADMISSION', 'a validated actual work relation result is required');
    if (admitted.localRelations) snapshot.localRelations = admitted.localRelations;
    if (admitted.authority) snapshot.authority = admitted.authority;
  } else if (event.kind === 'pause') {
    if (!['active', 'waiting', 'blocked'].includes(snapshot.state)) fail('ASDF_ENGINE_TRANSITION', 'this workflow cannot be paused again');
    snapshot.resumeState = snapshot.state === 'waiting' ? 'waiting' : 'active'; snapshot.state = 'paused'; snapshot.pauseReason = event.reason;
  } else if (event.kind === 'resume') {
    // The person's request resumes paused work and lifts a blocker; a failed
    // attempt behind the blocker still needs its own retry decision.
    if (snapshot.state !== 'paused' && snapshot.state !== 'blocked') fail('ASDF_ENGINE_TRANSITION', 'only paused or blocked work can resume');
    if (snapshot.state === 'blocked') snapshot.blocker = null;
    snapshot.state = snapshot.resumeState ?? 'active'; snapshot.resumeState = null; snapshot.pauseReason = null;
  } else if (event.kind === 'reopen') {
    // The person sends a stage back to run again. Its history and the work it
    // produced are kept; stages that depend on it run again after it, unless one
    // of them already changed Azure DevOps or git, which reopening would repeat.
    const stages = stagesOf(snapshot.plan), stage = stages.find(s => s.id === event.stageId);
    if (!stage) fail('ASDF_ENGINE_BINDING', 'name a stage of this work to reopen');
    if (stage.approval !== 'none') fail('ASDF_ENGINE_REOPEN', `${stage.id} is a decision point; answer it with change instead of reopening it`);
    if (['running', 'awaiting-input'].includes(snapshot.stages[stage.id]?.state)) fail('ASDF_ENGINE_REOPEN', `${stage.id} is still in progress; let it finish or retry it`);
    const affected = new Set([stage.id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const s of stages) if (!affected.has(s.id) && s.dependsOn.some(d => affected.has(d))) { affected.add(s.id); grew = true; }
    }
    const written = [...new Set(Object.values(snapshot.effects).filter(e => affected.has(e.stageId) && e.status !== 'not-applied').map(e => e.stageId))];
    if (written.length) fail('ASDF_ENGINE_REOPEN', `${written.join(', ')} already changed Azure DevOps or git; reopening ${stage.id} would repeat that, so it stays as it is`);
    for (const id of affected) {
      const prior = snapshot.stages[id];
      if (!prior || prior.state === 'pending') continue;
      snapshot.stages[id] = { ...emptyAttempt(), number: prior.number,
        history: [...prior.history, ...(prior.attemptId ? [{ attemptId: prior.attemptId, state: prior.state, evidence: prior.evidence }] : [])] };
      delete snapshot.approvals[id];
    }
    // The reopened stage's worker is told why it runs again.
    snapshot.stages[stage.id].answers.push({ questionId: event.eventId, answer: event.reason, at });
    if (admitted.taskProgress) snapshot.completedTasks = admitted.taskProgress.completed;
    if (snapshot.state !== 'paused') snapshot.state = 'active';
    snapshot.error = null; snapshot.blocker = null;
  } else if (event.kind === 'plan-revision' || event.kind === 'artifact-revision') {
    if (!admitted.plan) fail('ASDF_ENGINE_ADMISSION', 'compiled plan is required');
    // Adopting the person's edits never waits on a worker or a question: the
    // stages an edit touches are redone and the rest carry on.
    const adopting = event.kind === 'artifact-revision', changed = before.observedChanges;
    if (!adopting && Object.values(snapshot.stages).some(a => ['running', 'awaiting-input'].includes(a.state))) fail('ASDF_ENGINE_BUSY', 'reconcile the active attempt before adopting a route revision');
    const touches = (target?: { artifacts: { path: string }[] } | null) => !!target?.artifacts.some(x => changed.includes(x.path));
    const newStages = stagesOf(admitted.plan), oldStages = stagesOf(snapshot.plan);
    const priorApprovals = structuredClone(snapshot.approvals);
    const invalidated = new Set<string>();
    for (const s of newStages) {
      const a = snapshot.stages[s.id], old = oldStages.find(x => x.id === s.id);
      if (a && (a.inputs.some(x => changed.includes(x.path)
        || before.indexes?.[x.id] && changed.includes(before.indexes[x.id].path))
        || touches(snapshot.approvals[s.id]?.target)
        || ['awaiting-input', 'awaiting-approval'].includes(a.state) && touches(a.question?.target)
        || old && !sameValue({ consumes: old.consumes, produces: old.produces, worker: old.worker, sensors: old.sensors, bindings: installedBindings(old.bindings) },
          { consumes: s.consumes, produces: s.produces, worker: s.worker, sensors: s.sensors, bindings: installedBindings(s.bindings) })
        || s.dependsOn.some(id => invalidated.has(id)))) invalidated.add(s.id);
      if (invalidated.has(s.id)) {
        if (a.state === 'failed') continue;
        const effects = Object.values(snapshot.effects).filter(e => e.stageId === s.id);
        if (effects.some(e => ['prepared', 'uncertain'].includes(e.status))) fail('ASDF_ENGINE_EFFECT_PENDING', 'reconcile the in-flight provider action before changing what it depends on');
        // A confirmed provider action (a created or merged PR, an ADO item) is
        // never repeated; the stages after it are still redone.
        if (effects.some(e => e.status === 'confirmed')) continue;
        const covered = snapshot.approvals[s.id]?.target ?? (['awaiting-input', 'awaiting-approval'].includes(a.state) ? a.question?.target : null);
        if (adopting && snapshot.plan.mode === 'legacy' && s.approval !== 'none' && covered && touches(covered)) {
          // A pre-engine gate covers the documents themselves; ask again on them as edited.
          const edited = event.kind === 'artifact-revision' ? event.artifacts : [];
          const artifacts = covered.artifacts.map(p => edited.find(x => x.path === p.path) ?? p);
          const target = { hash: hashContent(canonical({ reopened: covered.hash, artifacts })), artifacts };
          const id = hashContent(canonical({ eventId: event.eventId, stageId: s.id, target }));
          if (a.attemptId) a.history.push({ attemptId: a.attemptId, state: a.state, evidence: a.evidence });
          snapshot.stages[s.id] = { ...emptyAttempt(), number: a.number + 1, history: a.history, state: 'awaiting-approval',
            attemptId: id, actionId: id, question: { id, prompt: 'Decide on the edited document.', choices: ['approve', 'change'], target } };
          delete snapshot.approvals[s.id];
          snapshot.state = 'waiting';
          continue;
        }
        if (a.attemptId) a.history.push({ attemptId: a.attemptId, state: a.state, evidence: a.evidence });
        snapshot.stages[s.id] = { ...emptyAttempt(), number: a.number, history: a.history };
        delete snapshot.approvals[s.id];
        for (const o of old?.produces ?? []) delete snapshot.artifacts[o.id];
      } else snapshot.stages[s.id] ??= emptyAttempt();
    }
    snapshot.plan = admitted.plan; snapshot.observedChanges = [];
    const activeArtifactIds = new Set(newStages.flatMap(s => s.produces.map(o => o.id)));
    if (admitted.plan.mode === 'profile') admitted.plan.compiled.externalInputs.forEach(i => activeArtifactIds.add(i.id));
    snapshot.indexes = Object.fromEntries(Object.entries({ ...snapshot.indexes, ...admitted.revisedIndexes }).filter(([id]) => activeArtifactIds.has(id)));
    if (snapshot.plan.mode === 'request' && snapshot.plan.selection) {
      for (const id of ['profile-choice', ...(snapshot.plan.selection.options.delivery === 'local' ? ['repository-choice'] : [])]) {
        const choosing = snapshot.stages[id];
        if (choosing && choosing.state === 'awaiting-approval') {
          choosing.state = 'completed';
          choosing.question = null;
        }
      }
    }
    for (const [id, proof] of Object.entries(admitted.revisedArtifacts ?? {})) {
      const producer = newStages.find(s => s.produces.some(o => o.id === id));
      if (producer && invalidated.has(producer.id)) continue;
      snapshot.artifacts[id] = proof;
      if (producer) snapshot.stages[producer.id].outputs = snapshot.stages[producer.id].outputs.map(o => o.id === id ? proof : o);
    }
    const candidate = { ...snapshot, artifacts: { ...before.artifacts, ...snapshot.artifacts, ...admitted.revisedArtifacts } };
    for (const [id, approval] of Object.entries(priorApprovals)) {
      const gate = newStages.find(s => s.id === id);
      if (gate && gate.approval === 'design' && targetFor(gate, candidate, context).hash === approval.target.hash) {
        snapshot.approvals[id] = approval;
        snapshot.stages[id] = before.stages[id];
        for (const output of gate.produces) if (before.artifacts[output.id]) snapshot.artifacts[output.id] = before.artifacts[output.id];
      }
    }
    if (snapshot.state === 'waiting' && !Object.values(snapshot.stages).some(a => ['awaiting-input', 'awaiting-approval'].includes(a.state))
      && !Object.values(snapshot.effects).some(e => ['prepared', 'uncertain'].includes(e.status))) snapshot.state = 'active';
  } else if (event.kind === 'repository-bind' || event.kind === 'workspace-binding' || event.kind === 'checkout-binding' || event.kind === 'worktree-reservation') {
    if (!admitted.repositoryBinding) fail('ASDF_ENGINE_ADMISSION', 'a verified selected repository is required');
    snapshot.repositoryBinding = admitted.repositoryBinding;
    if (snapshot.plan.mode === 'request') {
      snapshot.plan.workspacePath = admitted.repositoryBinding.repository.workspacePath;
      snapshot.plan.graphHash = hashContent(canonical(snapshot.plan));
      const choosing = snapshot.stages['repository-choice'];
      if (choosing?.state === 'awaiting-approval') { choosing.state = 'completed'; choosing.question = null; }
      if (snapshot.state === 'waiting' && !Object.values(snapshot.stages).some(a => ['awaiting-input', 'awaiting-approval'].includes(a.state))) snapshot.state = 'active';
    }
  } else if (event.kind === 'feedback-reconcile') {
    if (admitted.feedback) snapshot.feedbackMarkers[admitted.feedback.feedbackId] = {
      receipt: admitted.feedback.receipt, targetHash: admitted.feedback.targetHash, consumedAt: null,
    };
    snapshot.pendingFeedback = null; snapshot.state = 'active';
    reviseDesign(snapshot);
    snapshot.blocker = 'Resolve accepted design feedback before implementation.';
  } else if (event.kind === 'observation') {
    if (!admitted.sourceIdentity || !admitted.sourceHash) fail('ASDF_ENGINE_ADMISSION', 'source-bound observation is required');
    const previous = snapshot.observationIds[admitted.sourceIdentity];
    if (previous && previous !== admitted.sourceHash) fail('ASDF_ENGINE_SOURCE_CONFLICT', 'observation identity was reused with changed content');
    snapshot.observationIds[admitted.sourceIdentity] = admitted.sourceHash;
    snapshot.observationEvents[admitted.sourceIdentity] = event.eventId;
    if (admitted.hostCapture) snapshot.hostCaptures[admitted.hostCapture.runId] = admitted.hostCapture.source;
    if (admitted.pr) snapshot.pr = admitted.pr;
    if (admitted.prRepair && snapshot.stages['pr-review']?.state === 'awaiting-approval') {
      snapshot.stages['pr-review'].state = 'revising'; snapshot.state = 'active';
    }
    if (admitted.pr?.status === 'completed') {
      // Actual provider completion settles the known delivery, not a fabricated
      // human vote or permission to replay its merge operation.
      for (const id of ['pr-review', 'merge']) {
        const a = snapshot.stages[id];
        if (a && !['completed', 'skipped'].includes(a.state)) { a.state = 'skipped'; a.evidence.push(admitted.pr.source); a.question = null; }
      }
      snapshot.state = 'active';
    }
    if (admitted.feedback) snapshot.feedbackMarkers[admitted.feedback.feedbackId] = {
      receipt: admitted.feedback.receipt, targetHash: admitted.feedback.targetHash, consumedAt: null,
    };
    if (admitted.children) {
      snapshot.children = admitted.children;
      if (snapshot.plan.mode !== 'request' && snapshot.plan.executionMode === 'container'
        && (snapshot.stages.breakdown?.state === 'completed' || !snapshot.stages.breakdown)) snapshot.state = admitted.children.completed ? 'active' : 'waiting';
    }
    if (admitted.plan) {
      snapshot.plan = admitted.plan;
      for (const stage of stagesOf(admitted.plan)) snapshot.stages[stage.id] ??= emptyAttempt();
    }
    if (admitted.legacyProjection?.infrastructureError) {
      snapshot.error = { code: 'ASDF_ENGINE_OBSERVATION_INCOMPLETE', message: String(admitted.legacyProjection.infrastructureError) };
    } else {
      if (snapshot.error?.code === 'ASDF_ENGINE_OBSERVATION_INCOMPLETE') snapshot.error = null;
      if (admitted.authority && (!snapshot.authority || Date.parse(admitted.authority.observedAt) >= Date.parse(snapshot.authority.observedAt))) snapshot.authority = admitted.authority;
    }
    if (admitted.legacyProjection?.stage === 'paused') {
      snapshot.resumeState = snapshot.state === 'waiting' ? 'waiting' : 'active'; snapshot.state = 'paused'; snapshot.pauseReason = 'Current assignment does not permit execution.';
    }
  } else if (event.kind === 'native-conversation') {
    if (!admitted.nativeConversation) fail('ASDF_ENGINE_ADMISSION', 'selected conversation needs its actual observation');
    snapshot.nativeConversation = admitted.nativeConversation;
    for (const a of Object.values(snapshot.stages)) if (a.question) delete a.question.nativeBoundary;
    for (const [stageId, a] of Object.entries(snapshot.stages)) if (a.state === 'failed') recordFailedReply(snapshot, stageId, event.eventId);
  } else if (event.kind === 'native-question') {
    const a = admittedBinding(snapshot, event);
    if (!a.question || !admitted.nativeBoundary) fail('ASDF_ENGINE_ADMISSION', 'question presentation needs an admitted boundary');
    a.question.nativeBoundary = admitted.nativeBoundary;
  } else if (event.kind === 'dispatch-not-invoked') {
    const a = admittedBinding(snapshot, event);
    if (a.state !== 'running') fail('ASDF_ENGINE_TRANSITION', 'only this uninvoked running attempt can be recovered');
    a.evidence.push(event.source);
    a.state = 'revising'; snapshot.state = 'active'; snapshot.error = null; snapshot.blocker = null;
    for (const effect of Object.values(snapshot.effects)) if (effect.actionId === event.actionId) {
      if (effect.status !== 'prepared') fail('ASDF_ENGINE_EFFECT', 'an observed or uncertain effect cannot be declared uninvoked');
      effect.status = 'not-applied'; effect.source = event.source;
    }
  } else if (event.kind === 'start') {
    if (snapshot.state !== 'active') fail('ASDF_ENGINE_TRANSITION', 'start requires an active workflow');
    const directive = nextFromSnapshot(context, snapshot);
    if (!('ticket' in directive) || !sameValue(directive.ticket, event.ticket)) fail('ASDF_ENGINE_STALE', 'start only the exact emitted ticket');
    const a = snapshot.stages[event.stageId] ??= emptyAttempt();
    if (!['pending', 'revising', 'failed'].includes(a.state)) fail('ASDF_ENGINE_TRANSITION', 'the stage is already started');
    if (a.attemptId) a.history.push({ attemptId: a.attemptId, state: a.state, evidence: a.evidence });
    a.number++; a.attemptId = event.attemptId; a.actionId = event.actionId; a.inputs = event.ticket.inputs;
    delete a.retryQuestion;
    a.state = event.ticket.kind === 'ask' ? 'awaiting-approval' : 'running'; a.question = null;
    if (directive.kind === 'ask') {
      a.question = { id: directive.questionId, target: directive.target, prompt: directive.prompt, choices: directive.choices };
      snapshot.state = 'waiting';
    }
    if (event.ticket.effect) snapshot.effects[event.ticket.effect.effectId] = { ...event.ticket.effect, status: 'prepared', returnedId: null, source: null };
  } else {
    const a = admittedBinding(snapshot, event);
    if (snapshot.state === 'paused') fail('ASDF_ENGINE_TRANSITION', 'resume paused work before applying results');
    if (event.kind === 'terminal-return-failure') {
      if (a.state !== 'running' || !admitted.terminalFailure) fail('ASDF_ENGINE_TRANSITION', 'only an admitted final malformed return can fail this running attempt');
      a.evidence = [...a.evidence, ...admitted.terminalFailure.captures]
        .filter((p, index, all) => all.findIndex(other => sameValue(p, other)) === index);
      a.state = 'failed';
      snapshot.error = { code: 'ASDF_ENGINE_MALFORMED_TERMINAL_RETURN', message: admitted.terminalFailure.reason };
      snapshot.state = 'active'; snapshot.blocker = null;
      recordFailedReply(snapshot, event.stageId, event.eventId);
    } else if (event.kind === 'effect-result') {
      const e = snapshot.effects[event.effectId];
      if (!e || e.actionId !== event.actionId || e.attemptId !== event.attemptId || e.status === 'confirmed') fail('ASDF_ENGINE_EFFECT', 'effect is not the exact unresolved prepared operation');
      e.status = event.outcome; e.source = event.source; e.returnedId = event.returnedId;
      if (event.outcome === 'confirmed') {
        if (admitted.pr) snapshot.pr = admitted.pr;
        for (const output of admitted.outputs ?? []) snapshot.artifacts[output.id] = output;
        a.outputs = admitted.outputs ?? [];
        a.state = 'completed';
        if (snapshot.plan.mode === 'request' && snapshot.plan.intake && e.operation !== 'adopt-ado-work') {
          const i = snapshot.plan.intake, role = i.preview.recipe[i.step]?.role;
          // A new Feature's ID is its own; the work item is the ID the item steps return.
          if (role === 'feature') i.featureId = Number(event.returnedId);
          else if (e.operation === 'create-ado-work' || i.returnedId === null) i.returnedId = Number(event.returnedId);
          i.results.push(event.source); i.step++;
          a.state = 'revising'; snapshot.state = 'active';
        } else {
          if (snapshot.plan.mode === 'request') snapshot.plan.resolvedWork = admitted.resolvedWork ?? null;
          snapshot.state = snapshot.plan.mode === 'request' ? 'completed' : 'active';
        }
      } else if (event.outcome === 'uncertain' && snapshot.plan.mode === 'request' && snapshot.plan.intake && event.returnedId !== null) {
        const i = snapshot.plan.intake;
        if (i.preview.recipe[i.step]?.role === 'feature') i.featureId = Number(event.returnedId);
        else i.returnedId = Number(event.returnedId);
      } else if (event.outcome === 'not-applied') {
        // A write that did not happen is safe to make once more: the step runs again.
        a.state = 'revising'; snapshot.state = 'active'; snapshot.blocker = null;
      }
    } else if (event.kind === 'decision') {
      if (event.decision === 'retry') {
        if (a.state !== 'failed') fail('ASDF_ENGINE_TRANSITION', 'retry is only for an explicitly failed attempt');
        a.state = 'revising'; snapshot.state = 'active'; snapshot.blocker = null; snapshot.error = null;
      } else {
        if (!['awaiting-input', 'awaiting-approval'].includes(a.state) || !a.question) fail('ASDF_ENGINE_TRANSITION', 'no current recorded question awaits this decision');
        if (a.state === 'awaiting-input' && event.decision === 'approve') fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'an information answer cannot approve a technical stage');
        if (!a.question.choices.includes(event.decision) && event.decision !== 'answer') fail('ASDF_ENGINE_TRANSITION', 'decision is not allowed for this question');
        if (snapshot.plan.mode === 'request') {
          if (event.decision === 'cancel') { snapshot.plan.canceled = true; snapshot.state = 'completed'; }
          else if (event.decision === 'create' || event.decision === 'select') {
            if (!snapshot.plan.intake || event.stageId !== 'intake-confirmation') fail('ASDF_ENGINE_TRANSITION', 'choose the exact recorded intake preview');
            snapshot.plan.intake.authorized = true; snapshot.state = 'active';
          }
          else if (event.decision === 'local' || event.decision === 'ado') { snapshot.plan.tracking = event.decision; snapshot.state = 'active'; }
          else fail('ASDF_ENGINE_TRANSITION', 'use compile for an explicit profile selection');
          a.state = 'completed';
        } else if (event.decision === 'approve') {
          const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId);
          if (!stage || stage.approval === 'none') fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'this stage has no human approval gate');
          a.state = 'completed'; snapshot.state = 'active';
          snapshot.approvals[event.stageId] = { target: admitted.approvedTarget ?? a.question.target, questionId: a.question.id, source: event.source, at: admitted.approvalAt ?? at };
          for (const output of admitted.outputs ?? []) snapshot.artifacts[output.id] = output;
          if (snapshot.plan.executionMode === 'container' && event.stageId === 'breakdown') snapshot.state = snapshot.children?.completed ? 'active' : 'waiting';
        } else if (event.decision === 'answer') {
          if (a.state !== 'awaiting-input' || !admitted.answer) fail('ASDF_ENGINE_ADMISSION', 'an actual recorded information answer is required');
          a.answers.push({ questionId: a.question.id, answer: admitted.answer, source: event.source, at: admitted.approvalAt ?? at });
          a.evidence.push(event.source);
          a.state = a.outputs.length ? 'revising' : 'running'; snapshot.state = 'active';
        }
        else if (event.decision === 'change') {
          a.state = 'revising'; snapshot.state = 'active'; delete snapshot.approvals[event.stageId];
          const said = admitted.answer ? { questionId: a.question.id, answer: admitted.answer, source: event.source, at: admitted.approvalAt ?? at } : null;
          if (stagesOf(snapshot.plan).find(s => s.id === event.stageId)?.approval === 'pr') {
            // The open PR is repaired in place, never by reopening its delivery.
            if (said) a.answers.push(said);
          } else {
            const producer = stagesOf(snapshot.plan).find(s => s.produces.some(o => a.question!.target.artifacts.some(x => x.path === snapshot.artifacts[o.id]?.path)));
            if (producer) snapshot.stages[producer.id].state = 'revising';
            // The stage that rewrites the document gets the person's words with its next run.
            if (said) (producer ? snapshot.stages[producer.id] : a).answers.push(said);
          }
        }
      }
    } else if (event.kind === 'stage-result') {
      if (!['running', 'revising'].includes(a.state)) fail('ASDF_ENGINE_TRANSITION', 'only the exact running/revising attempt can report');
      if (a.state === 'revising' && !['failed', 'skip'].includes(event.outcome)) fail('ASDF_ENGINE_TRANSITION', 'start the revised attempt before reporting its completion');
      const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId)!;
      a.outputs = admitted.outputs ?? []; a.evidence = event.evidence;
      a.checks = admitted.checks ?? [];
      a.checkResults = admitted.checkResults ?? [];
      if (admitted.indexes) snapshot.indexes = { ...snapshot.indexes, ...admitted.indexes };
      for (const output of a.outputs) snapshot.artifacts[output.id] = output;
      if (['complete', 'ready-for-approval'].includes(event.outcome)) {
        for (const downstream of stagesOf(snapshot.plan)) {
          const prior = snapshot.stages[downstream.id];
          if (downstream.id === event.stageId || prior.state !== 'completed'
            || !prior.inputs.some(p => snapshot.artifacts[p.id]?.sha256 !== p.sha256)) continue;
          const approval = snapshot.approvals[downstream.id];
          if (approval && downstream.approval === 'design' && targetFor(downstream, snapshot, context).hash === approval.target.hash) continue;
          prior.history.push({ attemptId: prior.attemptId!, state: prior.state, evidence: prior.evidence });
          snapshot.stages[downstream.id] = { ...emptyAttempt(), number: prior.number, history: prior.history };
          delete snapshot.approvals[downstream.id];
        }
      }
      if (admitted.taskProgress) snapshot.completedTasks = admitted.taskProgress.completed;
      if (event.outcome === 'complete' && admitted.taskProgress?.remaining.length) {
        // Planned tasks remain: the stage runs again for them.
        a.state = 'pending'; snapshot.state = 'active';
      } else if (event.outcome === 'complete') {
        if (stage.approval !== 'none') fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'technical results cannot supply a human gate decision');
        a.state = 'completed'; snapshot.state = 'active';
        if (stage.id === 'close-out') snapshot.state = 'completed';
      } else if (event.outcome === 'ready-for-approval') {
        if (stage.approval === 'none') fail('ASDF_ENGINE_TRANSITION', 'this technical stage has no approval gate');
        const target = stage.approval === 'pr' ? targetFor(stage, snapshot, context)
          : { hash: hashContent(canonical({ subject: snapshot.subject, gate: stage.approval, artifacts: a.outputs })),
            artifacts: a.outputs.map(({ path, sha256 }) => ({ path, sha256 })) };
        a.question = { id: event.actionId, prompt: 'Decide on the complete current target.', choices: ['approve', 'change'], target };
        a.state = 'awaiting-approval'; snapshot.state = 'waiting';
      } else if (event.outcome === 'input-required') {
        a.state = 'awaiting-input'; a.question = event.question!; snapshot.state = 'waiting';
      } else if (event.outcome === 'skip') {
        if (stage.approval !== 'none') fail('ASDF_ENGINE_SKIP', 'a decision point is the person\'s; a worker does not skip it');
        if (!event.reason?.trim()) fail('ASDF_ENGINE_SKIP', 'say why this stage does not apply');
        a.state = 'skipped'; snapshot.state = 'active';
      } else {
        a.state = 'failed';
        a.evidence = [...a.evidence, event.failure!.source];
        if (event.failure!.kind === 'infrastructure') { snapshot.error = { code: 'ASDF_ENGINE_EXECUTION_FAILED', message: event.failure!.reason }; snapshot.state = 'active'; }
        else { snapshot.state = 'blocked'; snapshot.blocker = event.failure!.reason; }
        recordFailedReply(snapshot, event.stageId, event.eventId);
      }
    }
  }
  if (admitted.sourceIdentity && admitted.sourceHash) {
    snapshot.observationIds[admitted.sourceIdentity] = admitted.sourceHash;
    snapshot.observationEvents[admitted.sourceIdentity] = event.eventId;
  }
  if (admitted.designRevising || admitted.feedback && event.kind !== 'feedback-reconcile' && event.kind !== 'design-operation') reviseDesign(snapshot);
  if (event.kind === 'design-operation' && event.operation === 'receive' && admitted.feedback) reviseDesign(snapshot);
  if (admitted.designPublication) {
    const { stageId, target } = admitted.designPublication, a = snapshot.stages[stageId];
    const prior = snapshot.approvals[stageId];
    if (!prior || !sameValue(prior.target, target)) {
      const actionId = hashContent(canonical({ eventId: event.eventId, target }));
      a.state = 'awaiting-approval'; a.number++; a.attemptId = actionId; a.actionId = actionId;
      a.question = { id: actionId, prompt: 'Decide on the current published design.', choices: ['approve', 'change'], target };
      delete snapshot.approvals[stageId];
      snapshot.state = 'waiting';
    } else snapshot.state = 'active';
  }
  snapshot.revision++; snapshot.updatedAt = at;
  return snapshot;
}
