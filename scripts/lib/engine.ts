import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, hashContent, parseStageDefinition, readDefinition } from './harness.ts';
import { compilePlan } from './profiles.ts';
import { getItem } from './itemStore.ts';
import { contextPath, settingsPath } from './settings.ts';
import { stat } from './localState.ts';
import { workExecutionContext } from './execution.ts';
import { resolveWork, refreshWork, resolveWorkRepository, workArtifactPath, type WorkContext } from './work.ts';
import { AsdfError, fail, parseJson } from './util.ts';
import { designTarget } from './approval.ts';
import { inspectDesignFeedback } from './liveContinuation.ts';
import { fingerprint, inspectLocalDesignFeedback, legacyFeedback, executeTestEvidence } from './engineEvidence.ts';
import { admitEvent } from './engineAdmission.ts';
import { commitTransition, enginePath, guarded, image, jsonBytes, preparedTransitions, projectionPath, readBytes,
  readSnapshot, readTransition, recoverPrepared, requestLocation, snapshotPath, workflowConflict, workLocation, writeCompiledPlan, textImage, type EngineLocation, type EngineStorageIO, type FileImage } from './engineStore.ts';
import { emptyAttempt, gateRecord, graphHash, initialSnapshot, nextFromSnapshot, reduceEvent, sameValue, stagesOf } from './engineTransitions.ts';
import { bodyText, integer, invalid, parseEvent, parseSelection, parseSubject, record, string, type ActionTicket,
  type EngineEvent, type EnginePlan, type MutationResult, type Selection, type WorkflowSnapshot, type DecisionTarget, type FileProof } from './engineTypes.ts';
import type { CompiledStage } from './workflowTypes.ts';
import { resolveRules } from './rules.ts';
import { jsonInput, wantsHelp } from './cliInput.ts';
import { expectedFor, groupHelp, helpFor } from './commandCatalog.ts';
export { nextAction, reduceEvent } from './engineTransitions.ts';
export type { Directive, EngineEvent, WorkflowSnapshot, ActionTicket } from './engineTypes.ts';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
function defaultPlan(work: WorkContext): EnginePlan {
  return work.ref.kind === 'local' && work.profile && ['tracked', 'new'].includes(work.lifecycle.stage)
    ? compiled({ profile: work.profile, options: { delivery: work.delivery.mode } }, work) : legacyPlan(work);
}
function compiled(selection: Selection, work: WorkContext): EnginePlan {
  if (selection.options.delivery !== work.delivery.mode) fail('ASDF_ENGINE_DELIVERY', 'selected delivery differs from the actual work delivery record');
  const item = work.ref.kind === 'ado' ? getItem(work.legacyId!) : null, container = item?.kind === 'feature';
  // Unless a recorded fact says otherwise, the work-item type decides breakdown:
  // an ADO Feature delivers through child items, anything else is one deliverable.
  const facts = selection.options.facts?.breakdownRequired ? selection.options.facts : { ...selection.options.facts,
    breakdownRequired: { value: container, evidence: [item ? `work-item-type:${item.type ?? item.kind}` : 'local-work'] } };
  const plan = compilePlan(selection.profile, { ...selection.options, facts });
  if (container && (selection.profile === 'express' || plan.stages.find(s => s.id === 'breakdown')?.decision.value !== 'true')) fail('ASDF_ENGINE_CONTAINER', 'an ADO Feature container requires evidence-backed breakdown and child deliveries, never parent implementation');
  return { mode: 'profile', selection, compiled: plan, ...(container ? { executionMode: 'container' } : {}) };
}
function legacyPlan(work: WorkContext, override?: Record<string, any>): EnginePlan {
  const state = override ?? (work.ref.kind === 'ado' ? getItem(work.legacyId!) : null);
  const actualStage = state?.stage ?? work.lifecycle.stage;
  const stage = ['paused', 'blocked'].includes(actualStage) ? work.lifecycle.resumeStage ?? actualStage : actualStage;
  const small = state?.route === 'small' || work.ref.kind === 'local' && work.profile === 'express';
  // Only remaining historical work is represented. Excluded historical stages
  // are not completed nodes/approvals, nor a retroactive Feature compilation.
  const design = ['new', 'answers-received', 'awaiting-answers', 'awaiting-approval', 'tracked'].includes(stage);
  let ids: string[];
  if (stage === 'done') ids = [];
  else if (stage === 'merged') ids = ['close-out'];
  else if (stage === 'self-review') ids = ['self-review', 'delivery', 'pr-review', 'merge', 'close-out'];
  else if (['pr-open', 'pr-feedback', 'pr-ready', 'merging'].includes(stage)) ids = ['pr-review', 'merge', 'close-out'];
  else if (state?.kind === 'feature') ids = ['approved', 'awaiting-pbis', 'pbis-done'].includes(stage) ? ['close-out'] : ['breakdown', 'close-out'];
  else ids = [...(stage === 'approved' ? ['planning'] : design && !small
    ? stage === 'awaiting-approval' ? ['design-approval', 'planning'] : ['hld-synthesis', 'design-review', 'design-approval', 'planning'] : []),
    'checkout', 'implementation', 'verification', 'self-review', 'delivery', 'pr-review', 'merge', 'close-out'];
  if (work.delivery.mode === 'local') ids = ids.filter(id => !['pr-review', 'merge'].includes(id));
  const completedTasks: number[] = [];
  const ledger = readBytes(workArtifactPath(work, 'sdd', 'ledger.md')) ?? '';
  for (const match of ledger.matchAll(/^(?:- \d{4}-\d\d-\d\dT\S+ )?Task (\d+): complete \(commits [0-9a-f]+\.\.[0-9a-f]+, tests: .+ → (?:pass|known baseline failure: .+)\)\r?$/gm)) completedTasks.push(Number(match[1]));
  const stages = ids.map((id, index): CompiledStage => {
    const path = join(ROOT, 'workflows', 'stages', `${id}.json`), definition = parseStageDefinition(readDefinition(path));
    const provenance = { kind: 'builtin' as const, source: 'legacy-remaining-route', path, hash: hashContent(readFileSync(path, 'utf8')) };
    const bind = (name: string, kind: 'agent' | 'skill' | 'instruction' | 'sensor', file?: string) => {
      const path = file ? join(ROOT, file) : kind === 'skill' && name.startsWith('asdf:') ? join(ROOT, 'skills', name.slice(5), 'SKILL.md') : null;
      return { name, kind, resolution: path ? 'instruction-file' as const : 'declared-check' as const, execution: 'not-executed' as const,
        provenance: path ? { ...provenance, path, source: path, hash: fingerprint(path).sha256 } : provenance,
        ...(path ? { path, authorizedRoot: ROOT } : {}) };
    };
    return { ...definition, dependsOn: index ? [ids[index - 1]] : [], consumes: [], selection: 'selected',
      decision: { value: 'true', missingFacts: [], evidence: [], reason: 'Existing legacy lifecycle determines only remaining work.' },
      provenance, bindings: { agent: bind(definition.worker.agent, 'agent', definition.worker.instructionsFiles[0]),
        skills: definition.worker.skills.map(x => bind(x, 'skill')), instructions: definition.worker.instructionsFiles.map(x => bind(x, 'instruction', x)),
        sensors: definition.sensors.map(x => bind(x.id, 'sensor')) } };
  });
  return { mode: 'legacy', graphHash: hashContent(canonical({ work: work.key, stage, route: state?.route, hld: state?.hld, stages, completedTasks })),
    stages, originalLifecycle: work.lifecycle, completedTasks, ...(state?.kind === 'feature' ? { executionMode: 'container' as const } : {}) };
}
function baseSnapshot(location: EngineLocation): WorkflowSnapshot {
  if (!location.work) fail('ASDF_ENGINE_REQUEST_NOT_FOUND', 'open this bounded request before reading it');
  const snapshot = initialSnapshot(location.subject, defaultPlan(location.work));
  if (location.work.lifecycle.stage === 'done') snapshot.state = 'completed';
  else if (location.work.lifecycle.stage === 'paused') {
    snapshot.state = 'paused'; snapshot.pauseReason = 'Historical work is paused.';
    snapshot.resumeState = ['awaiting-answers', 'awaiting-approval', 'awaiting-pbis'].includes(location.work.lifecycle.resumeStage ?? '') ? 'waiting' : 'active';
  }
  else if (location.work.lifecycle.stage === 'blocked') { snapshot.state = 'blocked'; snapshot.blocker = 'Historical blocker remains unresolved.'; }
  // Work recorded mid-repair (pr-feedback) resumes with its PR repair worker.
  const item = location.work.ref.kind === 'ado' ? getItem(location.work.legacyId!) : null;
  const recorded = item?.stage ?? location.work.lifecycle.stage;
  const resumed = ['paused', 'blocked'].includes(recorded) ? item ? item.resumeStage : location.work.lifecycle.resumeStage : recorded;
  if (resumed === 'pr-feedback' && snapshot.stages['pr-review']?.state === 'pending') snapshot.stages['pr-review'].state = 'revising';
  if (location.work.ref.kind === 'ado') {
    const state = getItem(location.work.legacyId!);
    const effectiveStage = ['paused', 'blocked'].includes(state.stage) ? state.resumeStage : state.stage;
    if (['awaiting-answers', 'awaiting-approval'].includes(effectiveStage)) {
      const id = effectiveStage === 'awaiting-approval' ? state.kind === 'feature' ? 'breakdown' : 'design-approval' : 'hld-synthesis';
      if (snapshot.stages[id]) {
        const a = snapshot.stages[id], target = designTarget(state);
        const stem = state.kind === 'feature' ? 'breakdown' : 'hld';
        const artifacts = [`${stem}.md`, `${stem}.v${state.hld?.version}.md`].flatMap(name => {
          const path = workArtifactPath(location.work!, name); return readBytes(path) === null ? [] : [fingerprint(path)];
        });
        a.state = effectiveStage === 'awaiting-approval' ? 'awaiting-approval' : 'awaiting-input'; a.number = 1;
        a.attemptId = hashContent(canonical({ work: location.work.key, target })); a.actionId = a.attemptId;
        a.question = { id: a.actionId, prompt: 'The existing design question remains open.',
          choices: effectiveStage === 'awaiting-approval' ? ['approve', 'change'] : [],
          ...(effectiveStage === 'awaiting-answers' ? { answerSchema: { kind: 'text' as const } } : {}),
          target: { hash: hashContent(canonical({ target, artifacts })), artifacts } };
        if (!['paused', 'blocked'].includes(snapshot.state)) snapshot.state = 'waiting';
      }
    }
  }
  return snapshot;
}
function syncLegacyProjection(snapshot: WorkflowSnapshot, work: WorkContext, extra: Record<string, unknown> | undefined): void {
  if (snapshot.plan.mode !== 'legacy' || !extra?.stage || extra.stage === work.lifecycle.stage || work.ref.kind !== 'ado') return;
  const before = getItem(work.legacyId!);
  const state = { ...before, stage: extra.stage, hld: { ...before.hld, ...(extra.hld as object) },
    ado: { ...before.ado, ...(extra.ado as object) } };
  // A new label for the same remaining stages keeps the plan and its identity,
  // so tickets and running workers stay valid; only a changed stage list is a
  // new plan.
  const rebuilt = legacyPlan(work, state);
  if (!sameValue(stagesOf(rebuilt).map(s => s.id), stagesOf(snapshot.plan).map(s => s.id))) snapshot.plan = rebuilt;
  for (const stage of stagesOf(snapshot.plan)) snapshot.stages[stage.id] ??= emptyAttempt();
  if (extra.stage === 'awaiting-approval') {
    const a = snapshot.stages['design-approval'] ?? snapshot.stages.breakdown;
    if (a) {
      const stem = state.kind === 'feature' ? 'breakdown' : 'hld';
      const target = designTarget(state), artifacts = extra.artifacts as import('./engineTypes.ts').FileProof[] | undefined
        ?? [`${stem}.v${state.hld.version}.md`, `${stem}.md`].flatMap(name => {
        const path = workArtifactPath(work, name);
        return readBytes(path) === null ? [] : [fingerprint(path)];
      });
      a.state = 'awaiting-approval'; a.number = Math.max(1, a.number);
      a.attemptId = hashContent(canonical({ work: work.key, target, artifacts })); a.actionId = a.attemptId;
      a.question = { id: a.actionId, prompt: 'Decide on the current published design.', choices: ['approve', 'change'],
        target: { hash: hashContent(canonical({ target, artifacts })), artifacts } };
      snapshot.state = 'waiting';
    }
  } else if (extra.stage === 'awaiting-answers' && snapshot.stages['hld-synthesis']) {
    const a = snapshot.stages['hld-synthesis'];
    a.state = 'awaiting-input'; snapshot.state = 'waiting';
    if (extra.question) {
      a.question = extra.question as import('./engineTypes.ts').Question;
      a.number = Math.max(1, a.number);
      a.attemptId = hashContent(canonical({ work: work.key, question: a.question })); a.actionId = a.attemptId;
    }
  } else if (extra.stage === 'answers-received' && snapshot.stages['hld-synthesis']) {
    snapshot.stages['hld-synthesis'].state = 'revising';
  } else if (!['paused', 'blocked'].includes(String(extra.stage))) {
    snapshot.state = 'active'; snapshot.pauseReason = null; snapshot.resumeState = null;
  }
}
export function loadWorkflow(work: WorkContext, options: { previewRules?: boolean } = {}): { snapshot: WorkflowSnapshot; location: EngineLocation } {
  const location = workLocation(work);
  return { location, snapshot: load(location, options.previewRules ?? false) };
}
function load(location: EngineLocation, previewRules = false): WorkflowSnapshot {
  const pending = preparedTransitions(location);
  let snapshot = readSnapshot(location);
  if (!snapshot && pending.length) {
    const path = snapshotPath(location);
    const after = pending[0].images.find(i => i.path === path);
    if (!after) fail('ASDF_ENGINE_JOURNAL', 'prepared transition has no workflow after-image');
    snapshot = JSON.parse(after.after) as WorkflowSnapshot;
  }
  snapshot ??= baseSnapshot(location);
  snapshot.pendingRecovery = pending[0]?.transitionId ?? null;
  snapshot.pendingFeedback = snapshot.state === 'completed' ? null : effectiveFeedback(location, snapshot);
  if (!pending.length) {
    const conflict = workflowConflict(location);
    if (conflict) snapshot.error = { code: 'ASDF_ENGINE_AUTHORITY_CONFLICT', message: conflict };
  }
  snapshot.observedChanges = [];
  if (location.work) {
    // Documents ASDF recorded, and documents an approval or open question
    // covers (including ones written before the engine), are the person's to
    // edit; an edit reopens what covered them and redoes the stages after.
    const covered = [...Object.values(snapshot.artifacts), ...Object.values(snapshot.approvals).flatMap(a => a.target.artifacts),
      ...Object.values(snapshot.stages).flatMap(a => ['awaiting-input', 'awaiting-approval'].includes(a.state) && a.question ? a.question.target.artifacts : [])];
    for (const proof of covered) {
      if (snapshot.observedChanges.includes(proof.path)) continue;
      const path = isAbsolute(proof.path) ? proof.path : join(location.root, proof.path);
      if (!stat(path) || fingerprint(path).sha256 !== proof.sha256) snapshot.observedChanges.push(proof.path);
    }
  }
  if (previewRules && location.work && !snapshot.rules && !pending.length) {
    const directive = nextFromSnapshot(location.work, snapshot);
    if (directive.kind === 'run-stage' || directive.kind === 'ask') snapshot.rules = resolveRules(location.work, null);
  }
  return snapshot;
}
function gateImages(location: EngineLocation, snapshot: WorkflowSnapshot, event: EngineEvent, at: string, approved?: DecisionTarget): FileImage[] {
  if (event.kind !== 'decision' || event.decision !== 'approve' || !location.work) return [];
  const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId);
  if (!stage) fail('ASDF_ENGINE_BINDING', 'approval stage is missing');
  const question = snapshot.stages[event.stageId].question!;
  return stage.produces.filter(o => gateRecord(stage, o)).map(o => image(enginePath(location, o.path),
    { schemaVersion: 2, kind: 'approval', subject: event.subject, stageId: event.stageId, attemptId: event.attemptId,
      target: approved ?? question.target, questionId: question.id, source: event.source, approvedAt: at }));
}
function projectedLifecycle(snapshot: WorkflowSnapshot, context: WorkContext): string {
  if (snapshot.state === 'completed') return 'done';
  if (snapshot.pr?.status === 'completed') return 'merged';
  if (snapshot.state === 'paused') return 'paused';
  if (snapshot.state === 'blocked') return 'blocked';
  if (snapshot.plan.mode !== 'request' && snapshot.plan.executionMode === 'container'
    && (snapshot.stages.breakdown?.state === 'completed' || !snapshot.stages.breakdown)) {
    if (snapshot.children) return snapshot.children.completed ? 'pbis-done' : 'awaiting-pbis';
    return snapshot.plan.mode === 'legacy' ? context.lifecycle.stage : 'awaiting-pbis';
  }
  const current = stagesOf(snapshot.plan).find(s => !['completed', 'skipped'].includes(snapshot.stages[s.id].state));
  if (!current) return context.lifecycle.stage;
  if (snapshot.state === 'waiting') return current.approval === 'pr' ? 'pr-open'
    : snapshot.stages[current.id].state === 'awaiting-approval' ? 'awaiting-approval' : 'awaiting-answers';
  if (snapshot.approvals['design-approval'] && current.id === 'planning') return 'approved';
  if (current.id === 'self-review' || current.id === 'delivery') return 'self-review';
  if (current.id === 'pr-review') return 'pr-open';
  // Autocomplete is set and the PR has not completed yet.
  if (current.id === 'merge') return Object.values(snapshot.effects).some(e => e.operation === 'merge-pr' && e.status === 'uncertain') ? 'merging' : 'pr-ready';
  if (['checkout', 'implementation', 'verification'].includes(current.id)) return 'implementing';
  if (snapshot.plan.mode === 'legacy') return context.lifecycle.stage;
  return 'new';
}
function projection(location: EngineLocation, before: WorkflowSnapshot, after: WorkflowSnapshot, extra?: Record<string, unknown>): unknown | null {
  if (!location.work) return null;
  const file = projectionPath(location)!;
  const p = parseJson(readFileSync(file, 'utf8'));
  const stage = String(extra?.stage ?? projectedLifecycle(after, location.work));
  if (location.work.ref.kind === 'local') {
    p.lifecycle = { stage, resumeStage: stage === 'paused' || stage === 'blocked' ? p.lifecycle.resumeStage ?? p.lifecycle.stage : null };
    if (after.plan.mode === 'profile') p.profile = after.plan.compiled.profile;
    if (after.repositoryBinding) p.repository = after.repositoryBinding.repository;
    if (extra?.display) Object.assign(p, extra.display);
    if (extra?.relations) p.relations = extra.relations;
    if (extra?.hld) p.hld = { ...p.hld, ...(extra.hld as object) };
    if (p.hld && after.approvals['design-approval']) p.hld = { ...p.hld,
      approvedAt: after.approvals['design-approval'].at, approvedBy: 'source-bound engine decision' };
    if (after.pr && p.delivery.mode === 'pr') p.delivery.prId = after.pr.id;
    if (after.state === 'completed' && before.state !== 'completed' && p.delivery.mode === 'local') {
      let packet = after.execution;
      if (!packet) try { packet = workExecutionContext(location.work); } catch { packet = null; }
      p.delivery = { ...p.delivery, deliveryOutcome: 'reviewed-local-branch',
        branch: packet?.branch ?? p.repository?.checkout?.branch ?? null, head: packet?.head ?? p.repository?.checkout?.head ?? null,
        evidence: ['verification', 'self-review'].flatMap(id => after.stages[id]?.evidence ?? []).map(x => x.path) };
    }
  } else {
    p.stage = stage;
    p.resumeStage = stage === 'paused' || stage === 'blocked' ? p.resumeStage ?? location.work.lifecycle.stage : null;
    p.stats ??= {}; p.stats.stageEnteredAt ??= {};
    if (after.blocker) p.blocker = { ...p.blocker, reason: after.blocker };
    if (extra?.reason) p.lastReason = extra.reason;
    if (extra?.blocker) p.blocker = extra.blocker;
    else if (!['blocked', 'paused'].includes(stage)) p.blocker = { workItemId: null, commentAt: null, reason: null };
    if (stage !== location.work.lifecycle.stage || extra?.countQuestionRound) {
      p.stats.stageEnteredAt[stage] = after.updatedAt;
      if (stage === 'awaiting-answers') p.stats.questionRounds = Number(p.stats.questionRounds ?? 0) + 1;
      if (stage === 'pr-feedback') p.stats.prRounds = Number(p.stats.prRounds ?? 0) + 1;
    }
    if (extra?.hld) p.hld = { ...p.hld, ...(extra.hld as object) };
    if (extra?.repo) p.repo = { ...p.repo, ...(extra.repo as object) };
    if (extra?.ado) p.ado = { ...p.ado, ...(extra.ado as object) };
    if (extra?.display) Object.assign(p, extra.display);
    if (after.plan.mode === 'profile') p.profile = after.plan.compiled.profile;
    if (after.pr) p.ado.prId = after.pr.id;
    if (after.children) p.ado.pbis = after.children.ids.map(id => ({ id, waitsFor: p.ado.pbis?.find((child: any) => child.id === id)?.waitsFor ?? [] }));
    const approval = after.approvals['design-approval'];
    if (approval && !before.approvals['design-approval']) p.hld = { ...p.hld, approvedAt: approval.at, approvedBy: 'source-bound engine decision' };
  }
  return p;
}
function committedEvent(location: EngineLocation, event: { eventId: string }): MutationResult | null {
  const previous = readTransition(location, event.eventId);
  if (!previous) return null;
  if (previous.payloadHash !== hashContent(canonical(event))) fail('ASDF_ENGINE_EVENT_CONFLICT', 'this event ID already has a different payload');
  return previous.status === 'committed' ? previous.result : null;
}
function binding(snapshot: WorkflowSnapshot, kind: EngineEvent['kind'], eventId: string, stageId = 'workflow'): EngineEvent {
  const a = snapshot.stages[stageId];
  return { schemaVersion: 2, subject: snapshot.subject, expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan),
    eventId, stageId, attemptId: a?.attemptId ?? 'workflow', actionId: a?.actionId ?? 'workflow', kind } as EngineEvent;
}
// A single admitted mutation owner for the new engine. Task 5's compatibility
// adapters call here; storage helpers do not make lifecycle decisions.
export function applyEngineEvent(work: WorkContext | null, input: EngineEvent, options: {
  requestId?: string; at?: string; storage?: EngineStorageIO; observeCommitted?: (result: MutationResult) => void; expectedLifecycle?: string;
} = {}): MutationResult {
  const event = parseEvent(input), location = work ? workLocation(work) : requestLocation(options.requestId!);
  let replay = committedEvent(location, event);
  if (replay) { assertRecordedLifecycle(location, event.eventId, options.expectedLifecycle); return replay; }
  if (preparedTransitions(location).length) {
    guarded(location, () => recoverPrepared(location, options.storage));
    replay = committedEvent(location, event);
    if (replay) { assertRecordedLifecycle(location, event.eventId, options.expectedLifecycle); return replay; }
  }
  if (location.work) location.work = refreshWork(location.work);
  const current = load(location, false), at = options.at ?? new Date().toISOString();
  if (current.error?.code === 'ASDF_ENGINE_AUTHORITY_CONFLICT') fail(current.error.code, current.error.message);
  if (!Number.isFinite(Date.parse(at))) invalid('captured clock must be a valid timestamp');
  location.readSet = new Map();
  location.absentPaths = new Set();
  location.pathBindings = new Map();
  const admitted = admitEvent(location, current, event, at);
  for (const path of [settingsPath(), join(contextPath(), 'local.config.json'), join(contextPath(), 'asdf.config.json')]) {
    if (stat(path)) location.readSet.set(path, fingerprint(path).sha256);
  }
  if (admitted.sourceIdentity && current.observationIds[admitted.sourceIdentity]) {
    if (current.observationIds[admitted.sourceIdentity] !== admitted.sourceHash) fail('ASDF_ENGINE_SOURCE_CONFLICT', 'the provider observation identity has different content');
    const prior = readTransition(location, current.observationEvents[admitted.sourceIdentity]);
    if (!prior || prior.status !== 'committed') fail('ASDF_ENGINE_JOURNAL', 'observation deduplication has no committed result');
    assertRecordedLifecycle(location, prior.eventId, options.expectedLifecycle);
    return prior.result;
  }
  if (event.kind === 'decision' && event.decision !== 'retry' && event.expectedRevision < current.revision) {
    const a = current.stages[event.stageId];
    if (a?.attemptId !== event.attemptId || a.actionId !== event.actionId || !a.question) fail('ASDF_ENGINE_STALE', 'that question has since been replaced; answer the current one');
    admitted.event = { ...event, expectedRevision: current.revision, graphHash: graphHash(current.plan) };
  }
  // A report for the attempt that is still current applies whatever else was
  // recorded meanwhile; only a replaced attempt is stale.
  if ((event.kind === 'stage-result' || event.kind === 'terminal-return-failure' || event.kind === 'effect-result') && event.expectedRevision < current.revision) {
    const a = current.stages[event.stageId];
    if (!a || a.attemptId !== event.attemptId || a.actionId !== event.actionId) fail('ASDF_ENGINE_STALE', 'this result is for an attempt that has since been replaced');
    admitted.event = { ...event, expectedRevision: current.revision, graphHash: graphHash(current.plan) };
  }
  if (event.kind === 'plan-revision' || event.kind === 'artifact-revision') {
    if (event.kind === 'artifact-revision') {
      // Adopt exactly the documents that changed, as they are now; the plan stays.
      if (!current.observedChanges.length) fail('ASDF_ENGINE_TRANSITION', 'no recorded document changed since ASDF recorded it');
      const external = current.plan.mode === 'profile' ? current.plan.compiled.externalInputs.map(i => i.path) : [];
      if (current.observedChanges.some(p => external.includes(p))) fail('ASDF_ENGINE_TRANSITION', 'a selected external input changed; select its new version with engine compile');
      const now = current.observedChanges.map(path => {
        if (!stat(path)) fail('ASDF_ENGINE_INPUT_REQUIRED', `${path} was deleted; restore it to continue`);
        return fingerprint(path);
      });
      const byPath = (a: FileProof, b: FileProof) => a.path.localeCompare(b.path);
      if (!sameValue([...now].sort(byPath), [...event.artifacts].map(p => ({ path: p.path, sha256: p.sha256 })).sort(byPath))) {
        fail('ASDF_ENGINE_STALE', 'adopt exactly the documents that changed, as they are now');
      }
      for (const p of now) location.readSet.set(p.path, p.sha256);
      admitted.plan = current.plan;
    } else {
      if (!work) validateRequestSelection(location, event.selection);
      admitted.plan = work ? compiled(event.selection, refreshWork(work)) : current.plan.mode === 'request'
        ? { ...current.plan, selection: event.selection, graphHash: hashContent(canonical(event.selection)) } : invalid('missing request plan');
    }
    admitted.revisedArtifacts = Object.fromEntries(Object.entries(current.artifacts)
      .filter(([, p]) => current.observedChanges.includes(p.path)).map(([id, p]) => [id, { ...p, ...fingerprint(p.path) }]));
    if (admitted.plan.mode === 'profile') for (const external of admitted.plan.compiled.externalInputs) admitted.revisedArtifacts[external.id] = {
      ...fingerprint(external.path), id: external.id, type: external.type,
    };
    admitted.revisedIndexes = {};
  }
  if (event.kind === 'resume' && location.work?.repository?.checkout) {
    try { admitted.execution = workExecutionContext(location.work); } catch { /* the next stage reads its checkout itself */ }
  }
  if (event.kind === 'resume' && location.work?.ref.kind === 'ado') {
    admitted.legacyProjection = { stage: location.work.lifecycle.resumeStage ?? 'tracked' };
  }
  if (event.kind === 'feedback-reconcile') {
    const view = effectiveFeedback(location, current);
    if (!view || !sameValue(view.receipt, event.receipt)) fail('ASDF_DESIGN_REVISION_PENDING', 'no matching receipt-only feedback remains');
    admitted.feedback = view;
  }
  const effectiveEvent = admitted.event;
  const gates = gateImages(location, current, effectiveEvent, admitted.approvalAt ?? at, admitted.approvedTarget);
  if (effectiveEvent.kind === 'effect-result' && admitted.pr) {
    const stage = stagesOf(current.plan).find(s => s.id === effectiveEvent.stageId)!;
    for (const output of stage.produces) gates.push(image(enginePath(location, output.path), {
      schemaVersion: 2, kind: 'provider-effect', effectId: effectiveEvent.effectId, operation: current.effects[effectiveEvent.effectId].operation,
      result: admitted.pr, source: effectiveEvent.source,
    }));
  }
  if (gates.length) admitted.outputs = gates.map(i => ({ ...fingerprintBytes(i.path, i.after), id: stagesOf(current.plan)
    .find(s => s.id === effectiveEvent.stageId)!.produces.find(o => enginePath(location, o.path) === i.path)!.id,
    type: stagesOf(current.plan).find(s => s.id === effectiveEvent.stageId)!.produces.find(o => enginePath(location, o.path) === i.path)!.type }));
  const records = [...(admitted.records ?? []).map(r => image(r.path, r.value)), ...(admitted.textRecords ?? []).map(r => textImage(r.path, r.text)),
    ...(admitted.sharedRecords ?? []).map(r => ({ ...image(r.path, r.value), sharedTarget: r.target }))];
  location.sharedTargets = admitted.sharedRecords?.map(r => r.target);
  let result: MutationResult;
  result = guarded(location, () => {
    recoverPrepared(location, options.storage);
    replay = committedEvent(location, event); if (replay) { assertRecordedLifecycle(location, event.eventId, options.expectedLifecycle); return replay; }
    const fresh = load(location, false);
    // The one concurrency floor: nothing else was recorded for this work while
    // the event was being read, and no file it writes changed meanwhile.
    if (fresh.revision !== current.revision || !sameValue(fresh, current)) fail('ASDF_ENGINE_STALE', 'something else was recorded for this work meanwhile; read the next step again');
    for (const gate of gates) if (readBytes(gate.path) !== gate.before) fail('ASDF_ENGINE_STALE', 'approval artifact changed during admission');
    for (const record of records) if (readBytes(record.path) !== record.before) fail('ASDF_ENGINE_STALE', 'typed receipt/watch changed during admission');
    const after = reduceEvent(location.work, fresh, admitted);
    let extra = admitted.legacyProjection;
    if (event.kind === 'feedback-reconcile' && location.work?.ref.kind === 'ado') {
      const inspected = inspectDesignFeedback(location.work.legacyId!);
      if (!inspected.repair || !inspected.interaction) fail('ASDF_DESIGN_REVISION_PENDING', 'feedback target changed before reconciliation');
      const r = inspected.interaction;
      extra = { stage: 'answers-received', hld: { pendingFeedback: { feedbackId: r.interactionId, target: r.target,
        receivedAt: r.receivedAt, source: 'session', recordedAt: r.status === 'recorded' ? at : null, consumedAt: null, delegatedAt: null } } };
    } else if (event.kind === 'feedback-reconcile' && location.work?.ref.kind === 'local') {
      extra = { stage: 'answers-received' };
    }
    if (location.work) syncLegacyProjection(after, location.work, extra);
    const projected = projection(location, fresh, after, extra);
    if (options.expectedLifecycle && ((projected as any)?.stage ?? (projected as any)?.lifecycle?.stage) !== options.expectedLifecycle) {
      fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'the supplied typed event does not produce the requested legacy stage; report its actual source/result instead');
    }
    const images = [image(snapshotPath(location), after),
      ...(projected ? [image(projectionPath(location)!, projected)] : []), ...gates,
      ...records,
      ...Object.values(after.effects).filter(e => !sameValue(fresh.effects[e.effectId], e)).map(e =>
        image(enginePath(location, 'engine', 'effects', `${hashContent(e.effectId)}.json`), e))];
    const output: Omit<MutationResult, 'transitionId'> = { operationApplied: true, revision: after.revision };
    if (admitted.legacySignals) output.legacySignals = admitted.legacySignals;
    if (admitted.checks && admitted.checkResults) output.checks = admitted.checks.map((proof, index) => ({
      proof, result: admitted.checkResults![index], mode: stagesOf(after.plan).find(s => s.id === event.stageId)!.sensors.find(s => s.id === admitted.checkResults![index].checkId)!.mode,
    }));
    if (event.kind === 'start') output.ticket = { ...event.ticket, expectedRevision: after.revision };
    return commitTransition(location, event, fresh.revision, images, output, at, options.storage);
  });
  {
    try {
      if (options.observeCommitted) options.observeCommitted(result);
      else nativeWrite(enginePath(location, 'engine', 'status.json'), jsonBytes({ schemaVersion: 2, subject: location.subject,
        revision: result.revision, transitionId: result.transitionId }));
    }
    catch (error) { throw Object.assign(new AsdfError('ASDF_ENGINE_OBSERVATION_FAILED', (error as Error).message),
      { operationApplied: true, result }); }
  }
  return result;
}
function assertRecordedLifecycle(location: EngineLocation, eventId: string, expected?: string): void {
  if (!expected) return;
  const row = readTransition(location, eventId), path = projectionPath(location);
  const bytes = row?.images.find(i => i.path === path)?.after;
  const p = bytes ? JSON.parse(bytes) : null;
  if ((p?.stage ?? p?.lifecycle?.stage) !== expected) fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'that recorded event belongs to another lifecycle result');
}
const fingerprintBytes = (path: string, bytes: string) => ({ path, sha256: hashContent(bytes) });
function effectiveFeedback(location: EngineLocation, snapshot: WorkflowSnapshot): WorkflowSnapshot['pendingFeedback'] {
  const legacy = legacyFeedback(location, snapshot);
  if (legacy) return legacy;
  const local = inspectLocalDesignFeedback(location, snapshot);
  return local.repair ? local.pending : null;
}
function openWork(input: unknown): MutationResult {
  const v = record(input, ['eventId', 'work', 'selection', 'request'], 'open');
  string(v.eventId, 'open event ID');
  if (v.work !== undefined && v.request !== undefined) invalid('open exactly one work or pre-work request');
  if (v.work === undefined) return openRequest(v);
  const work = resolveWork(string(v.work, 'work key')), location = workLocation(work);
  const prior = committedEvent(location, v as { eventId: string });
  if (prior) return prior;
  if (preparedTransitions(location).length) {
    guarded(location, () => recoverPrepared(location));
    const recovered = committedEvent(location, v as { eventId: string }); if (recovered) return recovered;
  }
  const already = readSnapshot(location);
  if (already && ['tracked', 'new'].includes(work.lifecycle.stage) && v.selection !== undefined && !Object.keys(already.approvals).length && !Object.keys(already.effects).length
    && Object.values(already.stages).every(a => a.state === 'pending')) {
    return applyEngineEvent(work, { ...binding(already, 'plan-revision', v.eventId), selection: parseSelection(v.selection) } as EngineEvent);
  }
  const projectionBefore = readBytes(projectionPath(location)!);
  const p = v.selection === undefined ? defaultPlan(work) : compiled(parseSelection(v.selection), work);
  if (v.selection !== undefined && !['tracked', 'new'].includes(work.lifecycle.stage)) fail('ASDF_ENGINE_LEGACY_ADOPTION', 'preserve in-progress legacy work; use an explicit reconciled plan revision rather than retrofitting it');
  const snapshot = v.selection === undefined ? baseSnapshot(location) : initialSnapshot(location.subject, p);
  for (const external of p.mode === 'profile' ? p.compiled.externalInputs : []) snapshot.artifacts[external.id] = {
    ...fingerprint(external.path), id: external.id, type: external.type,
  };
  location.readSet = new Map();
  const capturedAt = new Date().toISOString();
  snapshot.revision = 1; snapshot.updatedAt = capturedAt;
  return guarded(location, () => {
    recoverPrepared(location);
    const replay = committedEvent(location, v as { eventId: string }); if (replay) return replay;
    const existing = readSnapshot(location);
    if (existing) fail('ASDF_ENGINE_ALREADY_OPEN', 'work is already open; use next or an explicit compile revision');
    if (readBytes(projectionPath(location)!) !== projectionBefore) fail('ASDF_ENGINE_STALE', 'this work was changed while it was being opened; open it again');
    const projected = projection(location, initialSnapshot(location.subject, p), snapshot);
    return commitTransition(location, v as { eventId: string }, 0, [image(enginePath(location, 'workflow.json'), snapshot),
      ...(projected ? [image(projectionPath(location)!, projected)] : [])],
    { operationApplied: true, revision: 1 }, capturedAt);
  });
}
function validateRequestSelection(_location: EngineLocation, selection: Selection): void {
  compilePlan(selection.profile, selection.options);
}
function requestId(eventId: string): string {
  const h = hashContent(eventId);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export function requestIdFor(eventId: string): string { return requestId(eventId); }
function openRequest(v: Record<string, any>): MutationResult {
  const r = record(v.request, ['title', 'tracking', 'workspacePath', 'selection', 'adoTarget', 'entry'], 'intake request');
  const title = string(r.title, 'request title');
  if (r.entry !== undefined && typeof r.entry !== 'string') invalid('entry is the person\'s own words as text');
  if (![undefined, null, 'local', 'ado'].includes(r.tracking)) invalid('tracking is local, ado, or null');
  const id = requestId(v.eventId), location = requestLocation(id);
  const prior = committedEvent(location, v as { eventId: string });
  if (prior) {
    const current = readSnapshot(location)!;
    return current.plan.mode === 'request' && (current.plan.resolvedWork || current.plan.canceled)
      ? { ...prior, revision: current.revision, directive: nextFromSnapshot(null, current) } : prior;
  }
  if (preparedTransitions(location).length) {
    guarded(location, () => recoverPrepared(location));
    const recovered = committedEvent(location, v as { eventId: string });
    if (recovered) return recovered;
  }
  let adoTarget = null;
  if (r.adoTarget !== undefined) {
    const t = record(r.adoTarget, ['org', 'project', 'kind', 'type', 'parentId', 'assignee', 'areaPath', 'iterationPath'], 'ADO creation target');
    for (const key of ['org', 'project', 'type', 'assignee', 'areaPath', 'iterationPath']) string(t[key], key);
    if (!['parent', 'task', 'feature'].includes(t.kind) || !(t.parentId === null || Number.isSafeInteger(t.parentId) && t.parentId > 0)) invalid('ADO creation needs a supported kind and exact parent identity');
    adoTarget = t as import('./engineTypes.ts').AdoCreationTarget;
  }
  const plan: EnginePlan = { mode: 'request', graphHash: hashContent(canonical(r)), title, tracking: r.tracking ?? null,
    workspacePath: r.workspacePath ?? null, selection: r.selection === undefined ? null : parseSelection(r.selection), adoTarget,
    resolvedWork: null, canceled: false, ...(typeof r.entry === 'string' && r.entry.trim() ? { entry: r.entry } : {}) };
  location.readSet = new Map();
  if (plan.selection) validateRequestSelection(location, plan.selection);
  if (r.workspacePath !== undefined) {
    const repository = resolveWorkRepository(r.workspacePath);
    if (plan.tracking === 'local' && plan.selection?.options.delivery === 'pr' && repository.identity.provider !== 'ado') {
      fail('ASDF_ENGINE_DELIVERY', 'selected PR delivery requires the registered ADO repository adapter');
    }
    plan.workspacePath = repository.workspacePath;
  }
  return guarded(location, () => {
    recoverPrepared(location);
    const replay = committedEvent(location, v as { eventId: string });
    if (replay) {
      const current = readSnapshot(location)!;
      return current.plan.mode === 'request' && (current.plan.resolvedWork || current.plan.canceled)
        ? { ...replay, revision: current.revision, directive: nextFromSnapshot(null, current) } : replay;
    }
    for (const [path, hash] of location.readSet!) if (fingerprint(path).sha256 !== hash) fail('ASDF_ENGINE_EVIDENCE_STALE', 'request selection inputs changed before opening');
    const snapshot = initialSnapshot({ kind: 'request', id }, plan); snapshot.revision = 1; snapshot.updatedAt = new Date().toISOString();
    return commitTransition(location, v as { eventId: string }, 0, [image(snapshotPath(location), snapshot)],
      { operationApplied: true, revision: 1, directive: nextFromSnapshot(null, snapshot) }, snapshot.updatedAt);
  });
}
function start(ticketValue: unknown): MutationResult {
  const ticket = record(ticketValue, ['schemaVersion', 'eventId', 'subject', 'expectedRevision', 'graphHash', 'directiveId', 'actionId', 'stageId', 'attemptId', 'kind',
    'inputs', 'target', 'effect', 'rulesHash'], 'action ticket') as ActionTicket;
  const subject = parseSubject(ticket.subject);
  const event: EngineEvent = { schemaVersion: 2, eventId: ticket.eventId, subject, expectedRevision: ticket.expectedRevision,
    graphHash: ticket.graphHash, stageId: ticket.stageId, actionId: ticket.actionId, attemptId: ticket.attemptId, kind: 'start', ticket };
  const location = subject.kind === 'work' ? workLocation(resolveWork(subject.key)) : requestLocation(subject.id);
  const old = readTransition(location, event.eventId);
  const result = applyEngineEvent(location.work, event, { requestId: subject.kind === 'request' ? subject.id : undefined });
  if (old) return { ...result, directive: { kind: 'reconcile', subject, revision: result.revision,
    operation: 'observe-started-action', id: ticket.actionId, arguments: ['-File', '<actual-result.json>'],
    reason: 'This exact action was already prepared; do not dispatch it again.' } };
  return result;
}
function readInput(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { invalid(`cannot read JSON input ${file}: ${(error as Error).message}`); }
}
export const ENGINE_HELP = `ASDF deterministic engine
  open -File <open.json>
  next|status|recover|resume|adopt (-Work <key> | -Request <uuid>)
  start -File <emitted-ticket.json>
  report|decide|observe -File <event.json>
  pause -Work <key> -File <pause.json>
  reopen -Work <key> -File <{stageId,reason}>
  compile -File <selection.json>
  verify -File <verification.json>
Queries never write or dispatch. Engine resume resumes paused or blocked workflow, not a conversation.
Adopt takes recorded documents as you edited them, reopens the approvals or questions that covered them and redoes only the stages after them.
Reopen sends a stage back to run again at the person's request, keeping its work and history; stages after it run again too, unless one already changed Azure DevOps or git.
Implementation reports its finished plan task numbers (tasks); while plan tasks remain, a complete result records progress and implementation runs again.
Open: {eventId,work,selection?:{profile,options}} OR {eventId,request:{title,tracking?:null|"local"|"ado",workspacePath?,selection?,adoTarget?}}.
adoTarget: {org,project,kind:"parent"|"task"|"feature",type,parentId:number|null,assignee,areaPath,iterationPath}.
Compile: {eventId,work?,request?,expectedRevision?,selection?:{profile,options}}. No expectedRevision means derived cache only; an explicit revision adopts the plan through the owner.
Exactly feature|bugfix|refactor|express. Options: delivery,variant?,facts?,externalInputs?,harness?,workSelection?,capabilities?. definitionRoot is not public.
Every event: {schemaVersion:2,eventId,subject:{kind:"work",key}|{kind:"request",id},expectedRevision,graphHash,stageId,attemptId,actionId,kind,...}.
Report stage-result: {outcome:"complete"|"ready-for-approval"|"input-required"|"failed"|"skip",outputs:[{path,sha256}],evidence:[{path,sha256}],sensorInputs?:{indexes:[{path,sha256}]},question?:{id,prompt,choices,target:{hash,artifacts},answerSchema?:{kind:"text"}},failure?:{kind:"infrastructure"|"check"|"business",reason,source:{path,sha256}},reason?,tasks?:[number]}.
Report effect-result: {effectId,outcome:"confirmed"|"uncertain"|"not-applied",returnedId:string|number|null,source:{path,sha256}}.
Report terminal-return-failure: {lane:"worker"|"review-design-0"|"review-self-0"|"review-task-N",source:{path,sha256}}. Only the original definitely final malformed controller capture can fail its exact running attempt; start acknowledgements and uncertain throws cannot.
Decide decision: {decision:"approve"|"change"|"answer"|"retry"|"cancel"|"local"|"ado"|"create"|"select",source:{path,sha256}}.
Observe observation: {source:{path,sha256}}. Provider envelopes require identity,revision,observedAt,complete and actual scoped signals; host observations bind their real run/stage/attempt and captured result.
Observe repository-bind: {workspacePath,source:{path,sha256}} for unbound local work or its exact intake request; selected PR delivery requires a registered ADO repository and never creates a checkout.
Pause JSON: {schemaVersion:2,eventId,expectedRevision,reason,source:{path,sha256}}.
Unknown fields fail. Worker booleans, baseline/diff/ledger summaries and missing/stale proof cannot approve or deliver work.
Sources and exact receipt schemas: README.md, Deterministic engine protocol. Missing provider/sensor adapters fail explicitly.`;
export function runEngine(args: string[]): { exitCode: number; output: string } {
  try {
    if (!args.length || args.length === 1 && ['--help', 'help'].includes(args[0])) return { exitCode: 0, output: `${groupHelp('engine')}\n\n${ENGINE_HELP}` };
    if (wantsHelp(args)) return { exitCode: 0, output: helpFor('engine', args[0]) ?? `${groupHelp('engine')}\n\n${ENGINE_HELP}` };
    const operation = args[0];
    if (!['open', 'next', 'start', 'report', 'decide', 'observe', 'pause', 'resume', 'reopen', 'adopt', 'recover', 'compile', 'status', 'verify'].includes(operation)) invalid(`unknown engine operation ${operation}`);
    const p: Record<string, string> = {};
    for (let i = 1; i < args.length; i += 2) {
      const flag = args[i].replace(/^-/, '').toLowerCase();
      if (!args[i].startsWith('-') || !['file', 'work', 'request', 'json'].includes(flag) || p[flag] !== undefined || args[i + 1] === undefined) invalid('use exact -Json/-File/-Work/-Request arguments without duplicates');
      p[flag] = args[i + 1];
    }
    if (p.json !== undefined && p.file !== undefined) invalid('give the input once, with -Json or -File');
    const hasInput = p.json !== undefined || p.file !== undefined;
    const readInput = (_file?: string) => jsonInput({ json: p.json, file: p.file }, `engine ${operation}`);
    const query = ['next', 'status', 'resume', 'adopt', 'recover'].includes(operation);
    const pause = operation === 'pause' || operation === 'reopen';
    if (query ? hasInput || (p.work === undefined) === (p.request === undefined)
      : pause ? !p.work || !hasInput || p.request !== undefined
      : !hasInput || p.work !== undefined || p.request !== undefined) invalid('incompatible operation arguments; see engine --help');
    const location = query || pause ? p.work ? workLocation(resolveWork(p.work)) : requestLocation(p.request) : null;
    let value: unknown;
    if (operation === 'open') value = openWork(readInput(p.file));
    else if (operation === 'start') value = start(readInput(p.file));
    else if (operation === 'verify') {
      const v = record(readInput(p.file), ['schemaVersion', 'work', 'ticket', 'scope', 'taskNumber', 'base'], 'verification request');
      if (v.schemaVersion !== 2 || !['task', 'final'].includes(v.scope)) invalid('verification requires version 2 and task/final scope');
      const ticket = record(v.ticket, ['schemaVersion', 'eventId', 'subject', 'expectedRevision', 'graphHash', 'directiveId', 'actionId', 'stageId', 'attemptId', 'kind', 'inputs', 'target', 'effect', 'rulesHash'], 'verification ticket') as ActionTicket;
      const work = resolveWork(v.work), proof = executeTestEvidence(work, ticket, v.scope, v.taskNumber, v.base);
      value = { proof, outcome: (readInput(proof.path) as any).outcome, revision: loadWorkflow(work).snapshot.revision };
    }
    else if (['report', 'decide', 'observe'].includes(operation)) {
      const event = parseEvent(readInput(p.file));
      if (operation === 'report' ? !['stage-result', 'effect-result', 'design-operation', 'work-relation', 'blocker-result', 'task-effect', 'rule-operation', 'input-index', 'native-conversation', 'native-question', 'dispatch-not-invoked', 'terminal-return-failure'].includes(event.kind) : operation === 'decide' ? !['decision', 'rule-operation', 'rules-refresh', 'sensor-decision'].includes(event.kind) : !['intake-preview', 'observation', 'repository-bind', 'design-operation', 'feedback-reconcile', 'work-relation', 'task-effect'].includes(event.kind)) invalid('event kind is incompatible with this operation');
      if (event.kind === 'rule-operation' && (operation === 'decide' ? event.operation !== 'approve' && event.operation !== 'revoke' : event.operation === 'approve' || event.operation === 'revoke')) invalid('rule candidates/promotions use report; explicit adoption/revocation uses decide');
      value = applyEngineEvent(event.subject.kind === 'work' ? resolveWork(event.subject.key) : null, event,
        { requestId: event.subject.kind === 'request' ? event.subject.id : undefined });
    } else if (operation === 'next' || operation === 'status') {
      const snapshot = load(location!, operation === 'next');
      const directive = nextFromSnapshot(location!.work, snapshot);
      value = operation === 'next' ? directive : { subject: snapshot.subject, revision: snapshot.revision, state: snapshot.state,
        lifecycle: location!.work?.lifecycle ?? null, planMode: snapshot.plan.mode, graphHash: graphHash(snapshot.plan),
        stages: snapshot.stages, checks: stagesOf(snapshot.plan).map(s => ({ stageId: s.id, checks: s.sensors })),
        incompleteTransition: snapshot.pendingRecovery, guidancePreview: snapshot.rules ? 'pinned' : 'not-requested', directive };
    } else if (operation === 'recover') {
      value = guarded(location!, () => recoverPrepared(location!));
      if (!value) {
        const snapshot = load(location!);
        if (snapshot.pendingFeedback) {
          const event = { ...binding(snapshot, 'feedback-reconcile', `feedback-${snapshot.pendingFeedback.feedbackId}`), receipt: snapshot.pendingFeedback.receipt } as EngineEvent;
          value = applyEngineEvent(location!.work, event, { requestId: p.request });
        } else value = { operationApplied: false, revision: snapshot.revision, directive: nextFromSnapshot(location!.work, snapshot) };
      }
    } else if (operation === 'resume') {
      const snapshot = load(location!);
      value = applyEngineEvent(location!.work, binding(snapshot, 'resume', `resume-${hashContent(canonical({ subject: snapshot.subject, revision: snapshot.revision }))}`), { requestId: p.request });
    } else if (operation === 'adopt') {
      const snapshot = load(location!);
      const artifacts = snapshot.observedChanges.map(path => stat(path) ? fingerprint(path) : { path, sha256: '0'.repeat(64) });
      value = applyEngineEvent(location!.work, { ...binding(snapshot, 'artifact-revision',
        `adopt-${hashContent(canonical({ subject: snapshot.subject, revision: snapshot.revision, artifacts }))}`), artifacts } as EngineEvent, { requestId: p.request });
    } else if (operation === 'pause') {
      const input = record(readInput(p.file), ['schemaVersion', 'eventId', 'expectedRevision', 'reason', 'source'], 'pause request');
      const snapshot = load(location!);
      value = applyEngineEvent(location!.work, { ...binding(snapshot, 'pause', input.eventId), ...input } as EngineEvent);
    } else if (operation === 'reopen') {
      const input = record(readInput(p.file), ['stageId', 'reason'], 'reopen request');
      const snapshot = load(location!), stageId = string(input.stageId, 'stage to reopen');
      const eventId = `reopen-${hashContent(canonical({ subject: snapshot.subject, revision: snapshot.revision, stageId }))}`;
      value = applyEngineEvent(location!.work, { ...binding(snapshot, 'reopen', eventId, stageId), reason: bodyText(input.reason, 'reason') } as EngineEvent);
    } else if (operation === 'compile') {
      const v = record(readInput(p.file), ['eventId', 'work', 'request', 'expectedRevision', 'selection'], 'compile');
      string(v.eventId, 'compile event ID');
      const selection = v.selection === undefined ? null : parseSelection(v.selection);
      if ((v.work === undefined) === (v.request === undefined)) invalid('compile needs exactly one work/request');
      const selected = v.work ? workLocation(resolveWork(v.work)) : requestLocation(v.request);
      const snapshot = readSnapshot(selected);
      if (v.expectedRevision === undefined) {
        if (!selected.work) invalid('open the exact request before applying its selected profile');
        const plan = selection ? compiled(selection, selected.work) : snapshot?.plan ?? defaultPlan(selected.work);
        value = guarded(selected, () => {
          return materialize(selected, selection ? plan : readSnapshot(selected)?.plan ?? plan);
        });
      } else {
        if (!snapshot) invalid('open the exact work before applying a plan revision');
        integer(v.expectedRevision, 'explicit compile revision');
        if (!selection) invalid('existing workflows require an explicit selection for a plan revision');
        const e = { ...binding(snapshot, 'plan-revision', v.eventId), expectedRevision: v.expectedRevision, selection } as EngineEvent;
        value = applyEngineEvent(selected.work, e, { requestId: v.request });
      }
    }
    return { exitCode: 0, output: JSON.stringify(value) };
  } catch (error) {
    const code = error instanceof AsdfError ? error.code : 'ASDF_ENGINE_INTERNAL';
    const expected = /INVALID|ARGUMENT/.test(code) && args[0] ? expectedFor('engine', args[0]) : undefined;
    return { exitCode: 1, output: JSON.stringify({ error: code,
      message: error instanceof Error ? error.message : String(error), ...(expected ? { expected } : {}),
      ...((error as any)?.operationApplied ? { operationApplied: true, result: (error as any).result } : {}) }) };
  }
}
function materialize(location: EngineLocation, plan: EnginePlan): { plan: EnginePlan; operationApplied: false } {
  // Derived cache only. Deleting it cannot change the authoritative workflow.
  writeCompiledPlan(location, plan);
  return { plan, operationApplied: false };
}
import { atomicText as nativeWrite } from './localState.ts';
