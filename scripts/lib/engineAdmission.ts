// Face-value admission. The engine takes a worker's report, the person's
// decision and a provider read as given, and derives only what the state
// machine needs from them. It refuses only what would harm the person: settling
// an external action it did not start, recording another PR's merge, creating
// a work item a second time, or moving a checkout that is already recorded.
import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { canonical, hashContent } from './harness.ts';
import { stat } from './localState.ts';
import { resolveWork, resolveWorkRepository, workArtifactPath, type WorkContext } from './work.ts';
import { workExecutionContext, type WorkExecutionContext } from './execution.ts';
import { getItem, itemPath } from './itemStore.ts';
import { inspectDesignFeedback } from './liveContinuation.ts';
import { admitDesignOperation } from './engineDesign.ts';
import { verifyCheckoutCandidate } from './sourceBranch.ts';
import { admitWorkRelation } from './engineRelations.ts';
import { admitWatchUpdate } from './engineWatch.ts';
import { admitExecutionRecord } from './engineExecution.ts';
import { admitTaskEffect } from './engineTaskEffects.ts';
import { validateWorkWorktreeLocation } from './worktreePaths.ts';
import { branchPrefix, getConfig } from './settings.ts';
import { getLocalConfig } from './localConfig.ts';
import { getTransition, isMarkedComment, readyIfWaiting, governing as observedGoverning } from './signalRules.ts';
import { fail } from './util.ts';
import { parseDisplayPatch, type ActionTicket, type AdoCreationTarget, type DecisionTarget, type EngineEvent, type FileProof,
  type WorkflowSnapshot } from './engineTypes.ts';
import { gateRecord, sameValue, stagesOf, targetFor, type AdmittedEvent } from './engineTransitions.ts';
import { enginePath, type EngineLocation } from './engineStore.ts';
import { validateEvidenceIndexes, type SensorContext, type SensorInputs, type SensorResult } from './sensors.ts';
import { admitRuleOperation, admitRulesRefresh, resolveRules } from './rules.ts';
import { admitNativeConversation } from './engineNativeChat.ts';
import { parseHostReturn } from './controllerReturn.ts';
import { planTaskNumbers } from './sdd.ts';
import type { Invocation } from './controller.ts';
import { admitIntakePreview, captureSensorResults, fingerprint, verifyArtifact, verifyProof } from './engineEvidence.ts';

// A cited JSON file, or null when it is absent or not JSON.
function read(location: EngineLocation, proof: { path: string } | null | undefined): any {
  if (!proof || typeof proof.path !== 'string') return null;
  try { return JSON.parse(readFileSync(verifyProof(location, proof as FileProof), 'utf8')); } catch { return null; }
}
// A JSON file the event cannot mean anything without.
function readJson(location: EngineLocation, proof: FileProof): any {
  const path = verifyProof(location, proof);
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { return fail('ASDF_ENGINE_EVIDENCE', `cannot read ${path}: ${(error as Error).message}`); }
}
function execution(work: WorkContext | null): WorkExecutionContext | undefined {
  if (!work?.repository?.checkout) return undefined;
  try { return workExecutionContext(work); } catch { return undefined; }
}
function ticketOf(snapshot: WorkflowSnapshot, event: EngineEvent): ActionTicket {
  const a = snapshot.stages[event.stageId];
  return { schemaVersion: 2, eventId: event.eventId, subject: event.subject, expectedRevision: event.expectedRevision,
    graphHash: event.graphHash, directiveId: event.actionId, stageId: event.stageId, attemptId: event.attemptId, actionId: event.actionId,
    kind: a?.question ? 'ask' : 'run-stage', inputs: a?.inputs ?? [], target: a?.question?.target ?? null, effect: null };
}
// The PR gate is approved for the change as it is now, at its current head.
function currentPRTarget(work: WorkContext, snapshot: WorkflowSnapshot, context: WorkExecutionContext | null | undefined): DecisionTarget | undefined {
  const stage = stagesOf(snapshot.plan).find(s => s.id === 'pr-review');
  if (!stage || !context) return undefined;
  const current = targetFor(stage, { ...snapshot, execution: context }, work);
  const question = snapshot.stages['pr-review']?.question;
  return question && sameValue(question.target, current) ? undefined : current;
}
function prReady(pr: any, threads: { status: string }[]): boolean {
  const reviewers: any[] = Array.isArray(pr.reviewers) ? pr.reviewers : [], policies: any[] = Array.isArray(pr.policies) ? pr.policies : [];
  const approved = reviewers.some(r => Number(r?.vote) >= 5);
  const denied = reviewers.some(r => Number(r?.vote) < 0 || r?.isRequired === true && !(Number(r.vote) >= 5));
  const policiesPass = policies.every(p => p?.required !== true || p.status === 'approved');
  // A read with no build result has not shown a passing build.
  return pr.status === 'active' && approved && !denied && policiesPass && ['succeeded', 'none'].includes(pr.build ?? 'unknown')
    && !pr.mergeConflicts && !threads.some(t => t.status === 'active');
}
// Advisory checks: run what applies to the stage's outputs and record the
// findings for the next worker. They never decide whether the stage completes.
function advise(location: EngineLocation, snapshot: WorkflowSnapshot, work: WorkContext, event: Extract<EngineEvent, { kind: 'stage-result' }>,
  admitted: AdmittedEvent): void {
  const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId)!;
  const inputs: SensorInputs = { outputs: (admitted.outputs ?? []).map(({ path, sha256 }) => ({ path, sha256 })),
    indexes: event.sensorInputs?.indexes ?? [], tests: event.evidence.filter(p => read(location, p)?.kind === 'test-execution') };
  const context: SensorContext = { work, snapshot, ticket: ticketOf(snapshot, event), base: admitted.execution?.head ?? '',
    readArtifact: p => verifyArtifact(location, snapshot, p), verifyDecision: () => {}, verifyTests: () => {} };
  try { admitted.indexes = validateEvidenceIndexes(context, stage, inputs); } catch { admitted.indexes = {}; }
  try {
    const pairs = captureSensorResults(context, stage, inputs)
      .map(proof => [proof, read(location, read(location, proof)?.source?.capture)?.result as SensorResult | undefined] as const)
      .filter((pair): pair is readonly [FileProof, SensorResult] => !!pair[1]);
    admitted.checks = pairs.map(([proof]) => proof); admitted.checkResults = pairs.map(([, result]) => result);
  } catch { admitted.checks = []; admitted.checkResults = []; }
}

// Implementation may run one plan task at a time. While the plan has tasks not
// yet reported done (by this result, earlier results or the task ledger), a
// complete result records progress and the stage runs again. A result that adds
// no newly done task is taken as final, so the stage never loops.
function doneTasks(work: WorkContext, snapshot: WorkflowSnapshot, reported: number[]): number[] {
  let ledger = '';
  try { ledger = readFileSync(workArtifactPath(work, 'sdd', 'ledger.md'), 'utf8'); } catch { /* no ledger yet */ }
  return [...new Set([...(snapshot.completedTasks ?? []), ...(snapshot.plan.mode === 'legacy' ? snapshot.plan.completedTasks : []), ...reported,
    ...[...ledger.matchAll(/^(?:- \S+ )?Task (\d+): complete\b/gm)].map(m => Number(m[1]))])].sort((x, y) => x - y);
}
function taskProgress(work: WorkContext, snapshot: WorkflowSnapshot, event: Extract<EngineEvent, { kind: 'stage-result' }>) {
  if (event.stageId !== 'implementation' || event.outcome !== 'complete') return undefined;
  let planned: number[];
  try { planned = planTaskNumbers(work, relative(work.artifactRoot, snapshot.artifacts.plan?.path ?? workArtifactPath(work, 'plan.md'))); }
  catch { return undefined; }
  const before = new Set(snapshot.completedTasks ?? []), completed = doneTasks(work, snapshot, event.tasks ?? []);
  return { completed, remaining: completed.some(n => !before.has(n)) ? planned.filter(n => !completed.includes(n)) : [] };
}
export function admitEvent(location: EngineLocation, snapshot: WorkflowSnapshot, event: EngineEvent, at: string): AdmittedEvent {
  const admitted: AdmittedEvent = { event, at }, work = location.work;
  if (['plan-revision', 'resume', 'feedback-reconcile', 'pause'].includes(event.kind)) return admitted;
  if (event.kind === 'reopen') {
    // Reopened implementation is told which plan tasks are already done.
    if (work && event.stageId === 'implementation') admitted.taskProgress = { completed: doneTasks(work, snapshot, []), remaining: [] };
    return admitted;
  }
  if (event.kind === 'native-conversation' || event.kind === 'native-question') {
    return { ...admitted, ...admitNativeConversation(location, snapshot, event, p => readJson(location, p), (owner, p) => readJson(owner, p)) };
  }
  if (event.kind === 'dispatch-not-invoked') {
    // A worker that may already have run is never started a second time.
    const dispatch = read(location, { path: enginePath(location, 'engine', 'controller', hashContent(event.actionId), 'dispatch.json') });
    if (dispatch?.state !== 'not-invoked') fail('ASDF_CONTROLLER_INVOCATION_UNCERTAIN', 'this worker may already have run; read its result instead of starting it again');
    return admitted;
  }
  if (event.kind === 'terminal-return-failure') {
    const invocation = read(location, { path: enginePath(location, 'engine', 'controller', hashContent(event.actionId), 'invocation.json') }) as Invocation | null;
    let reason = 'it does not match what the stage expects';
    if (invocation) try { parseHostReturn(invocation, read(location, event.source)?.result, event.lane); } catch (error) { reason = (error as Error).message; }
    admitted.terminalFailure = { reason: `The final ${event.lane} reply was kept but ${reason}. Fix it and retry the failed attempt.`, captures: [event.source] };
    return admitted;
  }
  admitted.execution = execution(work);

  if (event.kind === 'start') {
    if (work && event.stageId === 'checkout' && !work.repository) fail('ASDF_ENGINE_REPOSITORY', 'choose the repository for this work before checkout');
    // Rules are guidance; a broken rule pack never stops work.
    if (work && !snapshot.rules) try { admitted.rules = resolveRules(work, null); } catch { /* no rules this attempt */ }
    return admitted;
  }
  if (event.kind === 'intake-preview') {
    if (work || snapshot.plan.mode !== 'request') fail('ASDF_INTAKE_REQUEST', 'an intake preview belongs to a request that has no work yet');
    if (Object.values(snapshot.effects).some(e => ['prepared', 'uncertain', 'confirmed'].includes(e.status))) {
      fail('ASDF_ENGINE_EFFECT_PENDING', 'a work item for this request is already being created; reconcile it before changing the preview');
    }
    const preview = admitIntakePreview(location, snapshot, event.source, true);
    const existing = preview.existing ? itemPath(preview.existing.id) : null;
    if (existing) {
      const actual = getItem(preview.existing!.id);
      if (actual.org !== preview.destination.org || actual.project !== preview.destination.project) fail('ASDF_ID_CLASH', 'that numeric ID belongs to a work item in another project');
    }
    admitted.intake = { preview, source: event.source, authorized: false, step: 0,
      returnedId: preview.existing?.id ?? null, results: [], preexistingWork: existing !== null };
    return admitted;
  }
  if (event.kind === 'input-index') {
    const id = read(location, event.source)?.artifact?.id;
    if (!work || typeof id !== 'string') fail('ASDF_ENGINE_INVALID', 'an input index names the artifact it describes (artifact.id)');
    admitted.indexes = { [id]: event.source };
    admitted.legacyProjection = { stage: work.lifecycle.stage };
    return admitted;
  }
  if (event.kind === 'sensor-decision' || event.kind === 'check-execution' || event.kind === 'rules-refresh'
    || event.kind === 'rule-operation' || event.kind === 'display-update') {
    if (!work) fail('ASDF_ENGINE_BINDING', 'this record belongs to work');
    admitted.legacyProjection = { stage: work.lifecycle.stage };
    if (event.kind === 'sensor-decision') admitted.sensorDecision = { id: event.source.sha256, proof: event.source };
    else if (event.kind === 'check-execution') admitted.checkRun = { runId: String(read(location, event.source)?.runId ?? event.source.sha256), proof: event.source };
    else if (event.kind === 'rules-refresh') admitted.rules = admitRulesRefresh(location, snapshot, event.source, p => verifyProof(location, p));
    else if (event.kind === 'rule-operation') Object.assign(admitted, admitRuleOperation(location, snapshot, event, at, p => verifyProof(location, p)));
    else admitted.legacyProjection = { stage: work.lifecycle.stage, display: parseDisplayPatch(event.display) };
    return admitted;
  }
  if (event.kind === 'watch-update') return Object.assign(admitted, admitWatchUpdate(location, event, at, verifyProof));
  if (event.kind === 'design-operation') {
    return Object.assign(admitted, admitDesignOperation(location, snapshot, event, at, readJson, verifyProof, (l, p) => verifyArtifact(l, snapshot, p)));
  }
  if (event.kind === 'task-effect') return Object.assign(admitted, admitTaskEffect(location, snapshot, event.source, readJson(location, event.source)));
  if (event.kind === 'execution-record') return Object.assign(admitted, admitExecutionRecord(location, event, at, readJson, verifyProof));
  if (event.kind === 'work-relation') return Object.assign(admitted, admitWorkRelation(location, snapshot, event, readJson(location, event.source)));

  if (event.kind === 'stage-result') {
    const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId);
    if (!stage || !work) fail('ASDF_ENGINE_BINDING', 'a stage result belongs to a stage of this work');
    if (work.delivery.mode === 'pr' && ['delivery', 'merge'].includes(stage.id) && event.outcome === 'complete') {
      fail('ASDF_ENGINE_PROVIDER_PROOF_REQUIRED', `report the PR ${stage.id === 'delivery' ? 'creation' : 'merge'} as its effect result, so ASDF records the PR and never repeats it`);
    }
    // A stage's outputs are the files it declares, as they are now.
    admitted.outputs = stage.produces.filter(o => !gateRecord(stage, o)).flatMap(o => {
      const path = workArtifactPath(work, o.path);
      return stat(path) ? [{ ...fingerprint(path), id: o.id, type: o.type }] : [];
    });
    if (['complete', 'ready-for-approval'].includes(event.outcome) && stage.sensors.length) advise(location, snapshot, work, event, admitted);
    const progress = taskProgress(work, snapshot, event);
    if (progress) admitted.taskProgress = progress;
    return admitted;
  }
  if (event.kind === 'blocker-result') {
    if (!work) fail('ASDF_ENGINE_BINDING', 'a blocker belongs to work');
    const v = read(location, event.source) ?? {};
    const reason = typeof v.reason === 'string' && v.reason.trim() ? v.reason : 'Blocked.';
    admitted.legacyProjection = { stage: 'blocked', reason, blocker: { reason, workItemId: v.workItemId ?? null, commentAt: v.postedAt ?? at } };
    return admitted;
  }
  if (event.kind === 'worktree-reservation') {
    if (!work?.repository || work.ref.kind === 'ado' && getItem(work.legacyId!).kind === 'feature') fail('ASDF_ENGINE_REPOSITORY', 'select an actual implementation repository before reserving a worktree');
    const parent = work.ref.kind === 'ado' ? getConfig().worktreeRoot : getLocalConfig()?.worktreeRoot;
    if (!parent || dirname(event.path) !== parent || event.path.length > 13 || stat(event.path)) fail('ASDF_WORKTREE_PATH_TOO_LONG', 'reserve an unused short child of the configured worktree root');
    const root = validateWorkWorktreeLocation(work, event.path);
    const prefix = branchPrefix();
    if (!prefix) fail('ASDF_BRANCH_POLICY', 'configure an explicit user branch prefix');
    const branch = work.ref.kind === 'ado' ? getItem(work.legacyId!).repo.branch : `${prefix}/${work.ref.uuid}`;
    const existing = work.repository.checkout;
    if (existing && existing.codeRoot !== event.path) fail('ASDF_ENGINE_REPOSITORY', 'this work already has a checkout; reconcile it before reserving another');
    admitted.repositoryBinding = { repository: { ...work.repository, checkout: {
      codeRoot: event.path, physicalPath: root, branch, reason: 'Reserved location; not a created checkout', recordedAt: at, head: null,
    } }, source: null };
    admitted.legacyProjection = { stage: work.lifecycle.stage, repo: { worktreePath: event.path } };
    return admitted;
  }
  if (event.kind === 'checkout-binding') {
    if (!work?.repository) fail('ASDF_CHECKOUT_RECORD', 'choose the repository before recording a checkout');
    const v = read(location, event.source) ?? {};
    const actual = verifyCheckoutCandidate(work, event.path, event.reason);
    admitted.repositoryBinding = { repository: { ...work.repository, checkout: { codeRoot: actual.codeRoot, physicalPath: actual.physicalPath,
      branch: actual.branch, head: actual.head, reason: actual.reason, recordedAt: at } }, source: event.source };
    admitted.checkout = { path: actual.codeRoot, physicalPath: actual.physicalPath, branch: actual.branch, head: actual.head };
    admitted.legacyProjection = { stage: work.lifecycle.stage, repo: { worktreePath: actual.codeRoot, branch: actual.branch,
      checkoutMode: actual.checkoutMode, sourceFallback: v.fallback ?? null,
      checkoutRecord: { reason: actual.reason, recordedAt: at, head: actual.head } } };
    return admitted;
  }
  if (event.kind === 'workspace-binding') {
    if (!work || work.ref.kind !== 'ado') fail('ASDF_ENGINE_REPOSITORY', 'a workspace is bound to Azure DevOps work');
    const repository = resolveWorkRepository(event.workspacePath);
    if (repository.identity.provider !== 'ado') fail('ASDF_ENGINE_REPOSITORY', 'Azure DevOps work needs an Azure DevOps repository');
    const state = getItem(work.legacyId!);
    if (state.repo?.worktreePath && state.repo.clonePath !== repository.workspacePath) fail('ASDF_ENGINE_REPOSITORY', 'this work already has a checkout in another repository; finish or move it first');
    admitted.repositoryBinding = { repository, source: event.source };
    admitted.legacyProjection = { stage: work.lifecycle.stage, repo: { name: repository.identity.name, org: repository.identity.org,
      project: repository.identity.project, clonePath: repository.workspacePath } };
    return admitted;
  }
  if (event.kind === 'repository-bind') {
    const request = snapshot.plan.mode === 'request' ? snapshot.plan : null;
    if (request ? request.tracking !== 'local' || request.workspacePath !== null || request.resolvedWork !== null
      : !work || work.ref.kind !== 'local' || work.repository !== null) fail('ASDF_ENGINE_REPOSITORY', 'a repository is chosen once, for unbound local work or its request');
    admitted.repositoryBinding = { repository: resolveWorkRepository(event.workspacePath), source: event.source };
    if (request?.selection?.options.delivery === 'pr' && admitted.repositoryBinding.repository.identity.provider !== 'ado') {
      fail('ASDF_ENGINE_DELIVERY', 'PR delivery needs an Azure DevOps repository');
    }
    return admitted;
  }
  if (event.kind === 'decision') {
    const v = read(location, event.source);
    const observedAt = v?.source?.observedAt ?? v?.observedAt;
    admitted.approvalAt = typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt)) ? observedAt : at;
    const answer = event.answer ?? v?.answer;
    if (typeof answer === 'string' && answer.trim()) admitted.answer = answer;
    if (work && event.stageId === 'pr-review' && event.decision === 'approve') admitted.approvedTarget = currentPRTarget(work, snapshot, admitted.execution);
    return admitted;
  }
  if (event.kind === 'effect-result') return admitEffectResult(location, snapshot, event, admitted);
  if (event.kind === 'observation') return admitObservation(location, snapshot, event, admitted);
  return fail('ASDF_ENGINE_INVALID', `unknown event kind ${(event as EngineEvent).kind}`);
}

function admitEffectResult(location: EngineLocation, snapshot: WorkflowSnapshot, event: Extract<EngineEvent, { kind: 'effect-result' }>,
  admitted: AdmittedEvent): AdmittedEvent {
  const work = location.work, e = snapshot.effects[event.effectId];
  if (!e) fail('ASDF_ENGINE_EFFECT', 'this result is for an action ASDF did not start');
  const result = read(location, event.source)?.result ?? {};
  if (snapshot.plan.mode === 'request' && snapshot.plan.intake) {
    const intake = snapshot.plan.intake, feature = intake.preview.recipe[intake.step]?.role === 'feature';
    const known = feature ? intake.featureId ?? null : intake.returnedId;
    // An item that already returned an ID is that item; never a second create.
    if (known !== null && event.returnedId !== null && event.returnedId !== known) {
      fail('ASDF_ENGINE_EFFECT', `this ${feature ? 'Feature' : 'work item'} was already created as ${known}; reconcile that one`);
    }
    if (event.outcome === 'confirmed' && intake.preview.recipe[intake.step]?.operation === 'adopt-ado-work') {
      admitted.resolvedWork = resolveWork(`ado:${result.org ?? intake.preview.destination.org}:${result.id ?? event.returnedId}`).key;
    }
    return admitted;
  }
  if (event.outcome !== 'confirmed') return admitted;
  if (e.operation === 'create-local-work') admitted.resolvedWork = resolveWork(String(event.returnedId)).key;
  else if (e.operation === 'create-ado-work') {
    const org = result.org ?? (e.inputs.adoTarget as AdoCreationTarget | undefined)?.org;
    if (!org) fail('ASDF_ENGINE_EFFECT', 'the created work item needs its organization');
    admitted.resolvedWork = resolveWork(`ado:${org}:${result.id ?? event.returnedId}`).key;
  } else if (e.operation === 'create-pr' || e.operation === 'merge-pr') {
    if (!work || work.delivery.mode !== 'pr') fail('ASDF_ENGINE_DELIVERY', 'PR results belong to PR-delivered work');
    const id = Number(result.id ?? event.returnedId ?? work.delivery.prId);
    if (e.operation === 'merge-pr' && work.delivery.prId && id !== work.delivery.prId) {
      fail('ASDF_ENGINE_EFFECT', `the merge result is for PR ${id}, not this work's PR ${work.delivery.prId}`);
    }
    admitted.pr = { id, repository: result.repository ?? work.delivery.repository,
      sourceHead: String(result.sourceHead ?? e.inputs.head ?? admitted.execution?.head ?? ''),
      status: result.status === 'completed' || e.operation === 'merge-pr' && result.status === undefined ? 'completed' : 'active',
      mergeCommit: typeof result.mergeCommit === 'string' ? result.mergeCommit : null, source: event.source };
  }
  return admitted;
}

function admitObservation(location: EngineLocation, snapshot: WorkflowSnapshot, event: Extract<EngineEvent, { kind: 'observation' }>,
  admitted: AdmittedEvent): AdmittedEvent {
  const work = location.work, raw = readJson(location, event.source);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('ASDF_ENGINE_OBSERVATION', 'an observation is a JSON record');
  admitted.sourceHash = event.source.sha256;
  if (raw.kind === 'pr-target-binding') {
    if (!work || work.delivery.mode !== 'pr') fail('ASDF_ENGINE_DELIVERY', 'a PR target belongs to PR-delivered work');
    // An open PR keeps its repository and target branch.
    if (snapshot.prTarget && work.delivery.prId && (snapshot.prTarget.targetRefName !== raw.targetRefName
      || snapshot.prTarget.repositoryId !== raw.repositoryId)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'this PR already targets another repository or branch');
    admitted.sourceIdentity = `native-pr-target:${event.source.sha256}`;
    admitted.prTarget = { connectionId: raw.connectionId, repositoryId: raw.repositoryId, sourceRefName: raw.sourceRefName,
      sourceHead: raw.sourceHead, targetRefName: raw.targetRefName, targetHead: raw.targetHead, source: event.source };
    return admitted;
  }
  if (raw.kind === 'host-session-observation') {
    if (!work) fail('ASDF_SESSION_MAPPING_INVALID', 'a session belongs to work');
    const capture = read(location, raw.capture) ?? {}, payload = capture.payload ?? {};
    admitted.sourceIdentity = `native-session:${capture.observerId ?? event.source.sha256}`;
    admitted.records = [{ path: workArtifactPath(work, 'session', 'host.json'), value: {
      schemaVersion: 2, kind: 'host-session', backend: 'copilot-cli', workKey: work.key,
      nativeSessionId: raw.nativeSessionId, threadId: raw.threadId ?? null,
      source: { kind: 'sessionStart', sessionId: raw.nativeSessionId, source: payload.source ?? 'resume',
        cwd: payload.cwd ?? process.cwd(), timestamp: capture.observedAt ?? admitted.at, capture: raw.capture },
    } }];
    admitted.legacyProjection = { stage: work.lifecycle.stage };
    return admitted;
  }
  if (raw.kind === 'host-observation') {
    admitted.sourceIdentity = `host:${raw.runId}:${raw.finalMessage?.id ?? raw.status ?? event.source.sha256}`;
    admitted.hostCapture = { runId: String(raw.runId), source: event.source };
    return admitted;
  }
  if (!work) fail('ASDF_ENGINE_OBSERVATION', 'provider reads belong to work');
  const target = raw.target ?? {};
  // A read is only ever applied to the work item or PR it is for.
  if (work.ref.kind === 'ado' ? String(target.org ?? '').toLowerCase() !== work.ref.org || target.id !== work.ref.id
    : work.delivery.mode !== 'pr' || target.prId !== work.delivery.prId) fail('ASDF_ENGINE_OBSERVATION', 'this read is for another work item or PR');
  admitted.sourceIdentity = canonical({ target: raw.target, revision: raw.revision ?? raw.observedAt ?? event.source.sha256 });
  const unchanged = { ...admitted, legacyProjection: { stage: work.lifecycle.stage } };
  // An incomplete read, or one older than what is recorded, changes nothing.
  if (raw.complete === false) return unchanged;
  const observedAt: string = Number.isFinite(Date.parse(raw.observedAt)) ? raw.observedAt : admitted.at;
  const scope = canonical(raw.target), previous = snapshot.observationTimes?.[scope] ?? snapshot.authority?.observedAt;
  if (previous && Date.parse(observedAt) < Date.parse(previous)) return unchanged;
  admitted.observationTime = { scope, value: observedAt };
  const state = work.ref.kind === 'ado' ? getItem(work.legacyId!) : {
    stage: work.lifecycle.stage, resumeStage: work.lifecycle.resumeStage, ado: { prId: work.delivery.mode === 'pr' ? work.delivery.prId : null }, hld: {},
  };
  const signals = structuredClone(raw.signals ?? {});
  if (work.ref.kind === 'local') for (const key of ['workItem', 'parent', 'hld', 'pbis', 'blocker']) delete signals[key];
  if (signals.pr) {
    const p = signals.pr;
    if (work.delivery.mode !== 'pr' || p.id !== work.delivery.prId) fail('ASDF_ENGINE_OBSERVATION', 'this PR read is for another PR');
    const threads = (Array.isArray(p.threads) ? p.threads : []).map((t: any) => ({ id: t?.id, status: t?.status ?? 'unknown',
      lastCommentIsAsdf: t?.lastComment ? isMarkedComment(t.lastComment.text) : false }));
    const ready = prReady(p, threads);
    signals.pr = { status: p.status, approved: ready, build: p.build ?? 'unknown', threads, mergeConflicts: !!p.mergeConflicts };
    const gate = snapshot.stages['pr-review'];
    if (ready && gate?.state === 'awaiting-approval') {
      admitted.approvedTarget = currentPRTarget(work, snapshot, admitted.execution);
      admitted.event = { ...event, kind: 'decision', decision: 'approve', stageId: 'pr-review', attemptId: gate.attemptId!, actionId: gate.actionId!, source: event.source };
      admitted.approvalAt = observedAt;
    }
    if (p.status === 'completed') {
      admitted.pr = { id: p.id, repository: p.repository ?? work.delivery.repository, sourceHead: String(p.head ?? admitted.execution?.head ?? ''),
        status: 'completed', mergeCommit: typeof p.mergeCommit === 'string' ? p.mergeCommit : null, source: event.source };
      const effect = Object.values(snapshot.effects).find(e => e.operation === 'merge-pr' && ['prepared', 'uncertain'].includes(e.status));
      if (effect) {
        admitted.event = { ...event, kind: 'effect-result', stageId: effect.stageId, attemptId: effect.attemptId, actionId: effect.actionId,
          effectId: effect.effectId, outcome: 'confirmed', returnedId: p.id, source: event.source };
      } else if (snapshot.plan.mode === 'legacy') {
        admitted.plan = { ...snapshot.plan, graphHash: hashContent(canonical({ graph: snapshot.plan.graphHash, pr: admitted.pr })),
          stages: snapshot.plan.stages.filter(s => s.id === 'close-out').map(s => ({ ...s, dependsOn: [] })) };
      }
    }
  }
  let effectiveState: any = state;
  if (snapshot.pendingFeedback && work.ref.kind === 'ado') {
    const view = inspectDesignFeedback(work.legacyId!), r = view.interaction;
    if (view.repair && r) {
      admitted.feedback = snapshot.pendingFeedback;
      effectiveState = { ...state, hld: { ...state.hld, pendingFeedback: { feedbackId: r.interactionId, target: r.target,
        receivedAt: r.receivedAt, source: 'session', recordedAt: r.status === 'recorded' ? admitted.at : null, consumedAt: null, delegatedAt: null } } };
    }
  }
  const t = getTransition(effectiveState, signals, admitted.at);
  // PR feedback (a human thread, a failed build or a merge conflict) sends the
  // waiting PR gate to its repair worker. A lifecycle already recorded as
  // pr-feedback still owes that repair.
  if (signals.pr?.status === 'active' && !signals.pr.approved && snapshot.stages['pr-review']?.state === 'awaiting-approval'
    && (t.stage === 'pr-feedback' || !t.stage && state.stage === 'pr-feedback')) admitted.prRepair = true;
  admitted.designRevising = t.stage === 'answers-received' && t.patch?.hld?.closedAt === null;
  admitted.legacySignals = { reason: t.reason, ...readyIfWaiting(effectiveState, t, signals) };
  if (Array.isArray(raw.signals?.pbis) && work.ref.kind === 'ado') {
    const children = raw.signals.pbis.filter((c: any) => Number.isSafeInteger(c?.id) && c.id > 0);
    const ids: number[] = [...new Set<number>(children.map((c: any) => c.id))];
    // A partial read never closes a container: every recorded child must be in it.
    const recorded: number[] = (state.ado?.pbis ?? []).map((c: any) => c.id);
    admitted.children = { source: event.source, ids, completed: ids.length > 0 && recorded.every(id => ids.includes(id))
      && children.every((c: any) => ['Completed', 'Removed'].includes(c.stateCategory)) };
  }
  if (raw.signals?.workItem && work.ref.kind === 'ado') {
    admitted.authority = { source: event.source, observedAt, assignedToMe: raw.signals.workItem.assignedToMe !== false,
      eligible: observedGoverning(state, signals)?.active ?? false };
  }
  // A design approved in Azure DevOps is the person's decision on the open design gate.
  const designGate = snapshot.stages['design-approval'];
  if (t.stage === 'approved' && snapshot.plan.mode !== 'legacy' && admitted.event.kind === 'observation'
    && designGate?.state === 'awaiting-approval' && designGate.attemptId && designGate.actionId) {
    admitted.event = { ...event, kind: 'decision', decision: 'approve', stageId: 'design-approval', attemptId: designGate.attemptId,
      actionId: designGate.actionId, source: event.source };
    admitted.approvalAt = observedAt;
  }
  admitted.legacyProjection = t.stage ? { stage: t.stage, reason: t.reason, ...t.patch } : { stage: state.stage };
  if (admitted.children && admitted.legacyProjection && work.ref.kind === 'ado') admitted.legacyProjection.ado = { ...state.ado,
    pbis: admitted.children.ids.map(id => ({ id,
      waitsFor: raw.signals.pbis.find((c: { id: number }) => c.id === id)?.waitsFor ?? state.ado.pbis.find((c: { id: number }) => c.id === id)?.waitsFor ?? [] })) };
  if (effectiveState !== state) admitted.legacyProjection = { ...admitted.legacyProjection, stage: 'answers-received',
    hld: { ...effectiveState.hld, ...(admitted.legacyProjection?.hld as object) } };
  const pending = t.patch?.hld?.pendingFeedback;
  if (pending) admitted.feedback = { receipt: event.source, feedbackId: pending.feedbackId, targetHash: hashContent(canonical(pending.target)) };
  return admitted;
}
