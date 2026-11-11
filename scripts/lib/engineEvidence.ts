import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { canonical, hashContent } from './harness.ts';
import { physical, atomicJson, stat } from './localState.ts';
import { workArtifactPath, resolveWorkRepository, type WorkContext } from './work.ts';
import { workExecutionContext, requireBaseline, type WorkExecutionContext } from './execution.ts';
import { inspectDesignFeedback } from './liveContinuation.ts';
import { fail, git } from './util.ts';
import { bodyText, parseProof, parseTarget, record, string, type ActionTicket, type EngineEvent,
  type FileProof, type WorkflowSnapshot, type MutationResult } from './engineTypes.ts';
import { parseCapturedUser } from './engineTypes.ts';
import { graphHash, nextFromSnapshot, sameValue, stagesOf } from './engineTransitions.ts';
import { enginePath, type EngineLocation } from './engineStore.ts';
import { verificationPolicy, policyChecks, verificationSources, executeVerification, type VerificationPolicy, type VerificationSources } from './verification.ts';
import { DOCUMENT_SENSORS, TOOL_SENSORS, evaluateSensors, sensorDefinitionHash, decisionRegister, type SensorContext, type SensorInputs } from './sensors.ts';
import { loadWorkflow, applyEngineEvent } from './engine.ts';
import { captureAdapterSource, adapterEvent } from './engineAdapters.ts';
import { readSnapshot, readTransition, transitions } from './engineStore.ts';
import { creationPreview, existingPreview, intakeRoots, parseProcess, validateItemObservation } from './backlogIntake.ts';

// Only a real in-process execution supplies this admission capability. The
// committed journal makes its exact receipt reusable across later processes.
const actualTestRuns = new Map<string, FileProof>();

export function fingerprint(path: string): FileProof {
  return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}
// Face value: a cited file is read as it is now. Its recorded hash is history,
// not something re-proved before the engine will move.
export function verifyProof(location: EngineLocation, proof: FileProof): string {
  const path = isAbsolute(proof.path) ? proof.path : join(location.root, proof.path);
  return stat(path) ? physical(path, 'ASDF_ENGINE_EVIDENCE') : path;
}
export function verifyArtifact(location: EngineLocation, _snapshot: WorkflowSnapshot, proof: FileProof): string {
  const path = isAbsolute(proof.path) ? proof.path : resolve(location.root, proof.path);
  return stat(path) ? physical(path, 'ASDF_ENGINE_INPUT_PATH') : path;
}
function proofValue(location: EngineLocation, proof: FileProof): unknown {
  const path = verifyProof(location, proof);
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { fail('ASDF_ENGINE_EVIDENCE', `receipt is not valid JSON: ${path}: ${(error as Error).message}`); }
}
function source(value: unknown, role: 'user' | 'reviewer' | 'process' | 'provider'): Record<string, any> {
  if (role === 'user') {
    return parseCapturedUser(value);
  }
  const v = record(value, ['kind', 'runId', 'role', 'status', 'observedAt', 'capture'], 'run source');
  if (v.kind !== 'host-run' || v.role !== role || v.status !== 'completed' || !Number.isFinite(Date.parse(v.observedAt))) fail('ASDF_ENGINE_REVIEW_SOURCE', `use an actual completed ${role} observation`);
  string(v.runId, 'actual run ID'); parseProof(v.capture); return v;
}
// The one owner of the content a plan's instruction or check binding requires.
// ASDF's own built-in files and checks follow the installed ASDF, so an update
// never strands work already in progress; team, harness and capability
// bindings stay pinned to the content the plan was built with.
export function bindingHash(binding: { name: string; kind: string; path?: string; provenance: { kind: string; hash: string } }): string {
  if (binding.provenance.kind !== 'builtin') return binding.provenance.hash;
  if (binding.path) return fingerprint(binding.path).sha256;
  if (binding.kind === 'sensor' && [...DOCUMENT_SENSORS, ...TOOL_SENSORS].includes(binding.name)) return sensorDefinitionHash(binding.name);
  return binding.provenance.hash;
}
function verifyExecution(work: WorkContext, baseline = true): WorkExecutionContext {
  const context = workExecutionContext(work);
  if (baseline) requireBaseline(context);
  return context;
}
function currentRange(context: Pick<WorkExecutionContext, 'head' | 'codeRoot'>, head: unknown, base: unknown): void {
  if (head !== context.head || typeof base !== 'string' || !/^[0-9a-f]{40,64}$/.test(base)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'receipt must bind the current checkout HEAD and exact range');
  // workCodePath reuses the repository/path owner; Git ancestry is checked
  // through taskDone at execution and again here for both provider modes.
  const r = spawnSync('git', ['-C', context.codeRoot, 'merge-base', '--is-ancestor', base, context.head], { encoding: 'utf8' });
  if (r.status !== 0) fail('ASDF_ENGINE_EVIDENCE_STALE', 'receipt base is not an ancestor of the current checkout HEAD');
}
export function designReviewContext(work: WorkContext, location?: EngineLocation): { head: string | null; codeRoot: string | null } {
  if (!work.repository) return { head: null, codeRoot: null };
  const actual = resolveWorkRepository(work.repository.workspacePath);
  if (!sameValue(actual.identity, work.repository.identity) || actual.workspacePhysicalPath !== work.repository.workspacePhysicalPath) fail('ASDF_ENGINE_SOURCE', 'registered design source identity changed');
  const root = actual.workspacePath, head = git(root, ['rev-parse', '--verify', 'HEAD']).out.trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) fail('ASDF_ENGINE_SOURCE', 'actual registered design source commit is unavailable');
  if (location) {
    const directory = resolve(root, git(root, ['rev-parse', '--git-dir']).out.trim());
    const common = resolve(root, git(root, ['rev-parse', '--git-common-dir']).out.trim());
    const ref = git(root, ['symbolic-ref', '--quiet', 'HEAD']).out.trim();
    for (const path of [join(directory, 'HEAD'), join(common, 'config'), join(common, 'packed-refs'), ...(ref ? [join(common, ref)] : [])]) {
      if (stat(path)) captureGitMetadata(location, path);
    }
  }
  return { head, codeRoot: root };
}
function testReceipt(location: EngineLocation, proof: FileProof, ticket: ActionTicket, scope: 'task' | 'final'): void {
  const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'runId', 'subject', 'stageId', 'attemptId', 'actionId', 'scope',
    'head', 'base', 'codeRoot', 'branch', 'taskNumber', 'policy', 'runs', 'sources', 'outcome', 'source', 'inputs', 'reason', 'pathBindings', 'absentGitMetadata'], 'test receipt');
  const context = verifyExecution(location.work!);
  string(v.runId, 'actual test run identity');
  if (v.schemaVersion !== 2 || v.kind !== 'test-execution' || v.scope !== scope || !sameValue(v.subject, ticket.subject)
    || v.stageId !== ticket.stageId || v.attemptId !== ticket.attemptId || v.actionId !== ticket.actionId
    || v.codeRoot !== context.codeRoot || v.branch !== context.branch || !Number.isSafeInteger(v.taskNumber) || v.taskNumber <= 0
    || !Array.isArray(v.runs) || !v.runs.length) fail('ASDF_ENGINE_TEST_REQUIRED', 'actual task/final command receipts for this exact attempt are required');
  currentRange(context, v.head, v.base);
  if (v.source === undefined) {
    const historical = transitions(location).find(t => t.status === 'committed' && (t.event as any).kind === 'stage-result'
      && (t.event as any).evidence?.some((p: FileProof) => sameValue(p, proof))
      && (t.event as any).stageId === ticket.stageId && (t.event as any).attemptId === ticket.attemptId && (t.event as any).actionId === ticket.actionId);
    if (!historical || git(context.codeRoot, ['status', '--porcelain']).out.trim()) fail('ASDF_ENGINE_TEST_REQUIRED', 'unregistered legacy evidence or changed worktree requires a real current verification run');
    const after = JSON.parse(historical.images.find(i => i.path.endsWith('workflow.json'))!.after) as WorkflowSnapshot;
    if (!sameValue(after.stages[ticket.stageId]?.inputs, ticket.inputs)) fail('ASDF_ENGINE_TEST_REQUIRED', 'legacy verification belongs to another admitted input scope');
    const policy = checkPolicy(context, location.absentPaths ??= new Set());
    if (!sameValue(policy, v.policy) || scope === 'final' && !sameValue(v.runs.map((r: any) => r.command), policy.commands)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'legacy verification policy changed; execute its actual current checks');
    location.readSet?.set(policy.source.path, policy.source.sha256);
    captureVerifiedSources(location, verificationSources(location.work!, policyChecks(policy)));
    for (const raw of v.runs) {
      const run = record(raw, ['command', 'exitCode', 'recorded', 'log', 'knownFailure'], 'historically admitted command');
      if (!policy.commands.includes(run.command)) fail('ASDF_ENGINE_TEST_REQUIRED', 'legacy command was not an admitted applicable check');
      admitCommandResult(location, context, run);
    }
    return;
  }
  const runTransition = readTransition(location, `check-execution-${v.runId}`);
  const journalSource = runTransition?.status === 'committed' && (runTransition.event as EngineEvent).kind === 'check-execution'
    ? (runTransition.event as Extract<EngineEvent, { kind: 'check-execution' }>).source : undefined;
  const executed = actualTestRuns.get(v.runId) ?? (sameValue(journalSource, readSnapshot(location)?.checkRuns?.[v.runId]) ? journalSource : undefined);
  if (!executed || !sameValue(executed, proof)) fail('ASDF_ENGINE_TEST_REQUIRED', 'matching receipt fields/logs are not proof that this command run actually executed through its owner');
  for (const transition of transitions(location).reverse()) {
    const event = transition.event as EngineEvent;
    if (transition.status !== 'committed' || event.kind !== 'check-execution' || event.stageId !== ticket.stageId
      || event.attemptId !== ticket.attemptId || event.actionId !== ticket.actionId) continue;
    const newer = proofValue(location, event.source) as Record<string, unknown>;
    if (newer.scope !== v.scope || newer.taskNumber !== v.taskNumber) continue;
    if (!sameValue(event.source, proof)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'a more recent actual verification superseded this run; use or rerun the latest exact task/scope result');
    break;
  }
  if (!sameValue(v.inputs, ticket.inputs)) fail('ASDF_ENGINE_TEST_REQUIRED', 'verification input hashes differ from the exact action');
  const policy = checkPolicy(context, location.absentPaths ??= new Set());
  location.readSet?.set(policy.source.path, policy.source.sha256);
  if (!sameValue(v.policy, policy)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'repository verification commands/configuration changed');
  const checks = policyChecks(policy).filter(c => scope === 'final' || c.id === 'test');
  const capture = record(proofValue(location, parseProof(v.source)), ['schemaVersion', 'kind', 'result'], 'verification capture');
  const { source: capturedSource, ...result } = v;
  if (capture.schemaVersion !== 2 || capture.kind !== 'verification-capture' || !sameValue(capture.result, result)) fail('ASDF_ENGINE_TEST_REQUIRED', 'receipt differs from its actual process adapter result');
  const sources = verificationSources(location.work!, checks);
  if (!sameValue(sources.files, v.sources) || !sameValue(sources.bindings, v.pathBindings) || !sameValue(sources.absentGitMetadata, v.absentGitMetadata)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'verification sources changed after execution');
  captureVerifiedSources(location, sources);
  if (!sameValue(v.runs.map((r: any) => r.id), checks.map(c => c.id))) fail('ASDF_ENGINE_TEST_REQUIRED', 'verification must account for every configured applicable check');
  for (const raw of v.runs) {
    const r = record(raw, ['id', 'command', 'exitCode', 'recorded', 'log', 'knownFailure', 'outcome', 'reason', 'process'], 'command receipt');
    const check = checks.find(c => c.id === r.id)!;
    if (check.notApplicable) {
      if (r.outcome !== 'not-applicable' || r.reason !== check.notApplicable || r.command !== undefined || r.log !== undefined) fail('ASDF_ENGINE_TEST_REQUIRED', 'not-applicable must match its exact configured reason');
      continue;
    }
    if (!policy.commands.includes(r.command)) fail('ASDF_ENGINE_TEST_REQUIRED', 'test command was not an applicable repository check');
    if (r.knownFailure !== undefined && r.knownFailure !== check.knownFailure) fail('ASDF_ENGINE_TEST_REQUIRED', 'known failure differs from the captured configured policy');
    if (r.outcome !== 'pass' && r.exitCode === 0 || r.outcome === 'could-not-run' || r.process?.timedOut || r.process?.overflow || r.process?.launchError
      || r.process?.exitCode !== r.exitCode) fail('ASDF_ENGINE_TEST_REQUIRED', 'malformed, timed-out or unavailable checks cannot become verified success');
    admitCommandResult(location, context, r);
  }
}
function admitCommandResult(location: EngineLocation, context: WorkExecutionContext, run: Record<string, any>): void {
  if (run.recorded !== true || !Number.isInteger(run.exitCode)) fail('ASDF_ENGINE_TEST_REQUIRED', 'actual completed command/exit evidence is required');
  const log = readFileSync(verifyProof(location, parseProof(run.log)), 'utf8');
  if (!log.startsWith(`$ ${run.command}\n`) || !log.includes(`Exit code: ${run.exitCode}\n`)) fail('ASDF_ENGINE_TEST_REQUIRED', 'the actual command/exit result is absent from its log');
  if (run.exitCode !== 0) {
    const baseline = requireBaseline(context);
    if (baseline.passed || typeof run.knownFailure !== 'string' || !run.knownFailure.trim()) fail('ASDF_ENGINE_TEST_REQUIRED', 'a new test failure cannot be accepted as a pass');
    const baselineLog = readFileSync(workArtifactPath(location.work!, String(baseline.log)), 'utf8');
    if (!baselineLog.includes(run.knownFailure) || !log.includes(run.knownFailure)) fail('ASDF_ENGINE_TEST_REQUIRED', 'known failure must match the actual baseline and current failure');
  }
}
export const admitTestReceipt = testReceipt;
function captureVerifiedSources(location: EngineLocation, sources: VerificationSources): void {
  for (const p of sources.files) location.readSet?.set(p.path, p.sha256);
  for (const path of sources.absentGitMetadata) (location.absentPaths ??= new Set()).add(path);
  for (const p of sources.bindings) (location.pathBindings ??= new Map()).set(p.path, p.physicalPath);
}
function captureGitMetadata(location: EngineLocation, path: string): void {
  const actual = physical(path, 'ASDF_ENGINE_EVIDENCE_STALE');
  location.readSet?.set(actual, fingerprint(actual).sha256);
  (location.pathBindings ??= new Map()).set(path, actual);
}
export function checkPolicy(context: WorkExecutionContext, absent?: Set<string>): VerificationPolicy {
  return verificationPolicy(context, absent);
}
export function executeTestEvidence(work: WorkContext, ticket: ActionTicket, scope: 'task' | 'final', taskNumber: number, base: string): FileProof {
  const snapshot = loadWorkflow(work).snapshot;
  if (graphHash(snapshot.plan) !== ticket.graphHash || !stagesOf(snapshot.plan).some(s => s.id === ticket.stageId)) fail('ASDF_ENGINE_BINDING', 'verification must bind the actual selected graph/stage');
  const attempt = snapshot.stages[ticket.stageId];
  if (attempt?.attemptId && (attempt.attemptId !== ticket.attemptId || attempt.actionId !== ticket.actionId)) fail('ASDF_ENGINE_BINDING', 'verification ticket names a superseded stage attempt');
  for (const input of ticket.inputs) {
    if (!sameValue(snapshot.artifacts[input.id], input)) fail('ASDF_ENGINE_INPUT_STALE', 'verification ticket contains unregistered input sources');
    verifyArtifact(loadWorkflow(work).location, snapshot, { path: input.path, sha256: input.sha256 });
  }
  const proof = executeVerification(work, ticket, scope, taskNumber, base), value = JSON.parse(readFileSync(proof.path, 'utf8'));
  if (value.kind === 'verification-unavailable') return proof;
  actualTestRuns.set(value.runId, proof);
  try {
    applyEngineEvent(work, adapterEvent(work, 'check-execution', { source: proof, stageId: ticket.stageId, attemptId: ticket.attemptId, actionId: ticket.actionId }, `check-execution-${value.runId}`));
  } finally { actualTestRuns.delete(value.runId); }
  return proof;
}
function ticketFromEvent(snapshot: WorkflowSnapshot, event: EngineEvent): ActionTicket {
  const a = snapshot.stages[event.stageId];
  return { schemaVersion: 2, eventId: event.eventId, subject: event.subject, expectedRevision: event.expectedRevision,
    graphHash: event.graphHash, directiveId: event.actionId, stageId: event.stageId, attemptId: event.attemptId, actionId: event.actionId,
    kind: a?.question ? 'ask' : 'run-stage', inputs: a?.inputs ?? [], target: a?.question?.target ?? null, effect: null };
}

export function admitIntakePreview(location: EngineLocation, snapshot: WorkflowSnapshot, proof: FileProof, requireRoot: boolean) {
  const value = record(proofValue(location, proof), ['schemaVersion', 'kind', 'subject', 'process', 'items', 'identity', 'draft'], 'intake preview source');
  if (value.schemaVersion !== 2 || value.kind !== 'intake-preview' || !sameValue(value.subject, snapshot.subject)) {
    fail('ASDF_INTAKE_REQUEST', 'preview must be bound to this exact request');
  }
  const process = parseProcess(proofValue(location, parseProof(value.process)));
  const selected = value.draft?.existing ?? value.draft?.parent;
  if (selected) {
    const items = validateItemObservation(proofValue(location, parseProof(value.items)), process);
    if (!items.some(i => sameValue(i, selected))) fail('ASDF_INTAKE_SCOPE', 'parent/selection differs from the actual source-bound item read');
  } else if (value.items !== undefined) fail('ASDF_INTAKE_INVALID', 'unexpected item read for a parentless creation');
  // Identity is creation-only. Ordinary selection/history must not acquire a
  // global current-user lookup or an eager unrelated provider prerequisite.
  let identity: unknown;
  if (!value.draft?.existing && value.identity !== undefined) {
    const observation = proofValue(location, parseProof(value.identity)) as import('./backlogIntake.ts').CurrentUserObservation;
    const capture = observation?.source?.capture;
    identity = { observation, capture: capture === undefined ? undefined : proofValue(location, parseProof(capture)) };
  }
  const preview = value.draft?.existing
    ? (record(value.draft, ['existing'], 'existing selection'), existingPreview(process, value.draft.existing))
    : creationPreview(process, value.draft, identity);
  if (requireRoot && !intakeRoots().destinations.some(d => d.id === preview.destination.id)) {
    fail('ASDF_INTAKE_STALE', 'configured destination changed; choose a current root before mutation');
  }
  const selection = snapshot.plan.mode === 'request' ? snapshot.plan.selection : null;
  if (preview.kind === 'task' && !(preview.existing?.parentId ?? preview.parent?.id)
    && selection?.profile !== 'express' && selection?.options.variant !== 'small') {
    fail('ASDF_INTAKE_PARENT', 'complex tracked Tasks/Bugs need their actual governing parent; local work does not');
  }
  return preview;
}
export function captureSensorResults(context: SensorContext, stage: import('./workflowTypes.ts').CompiledStage, inputs: SensorInputs): FileProof[] {
  const head = context.work.repository?.checkout ? workExecutionContext(context.work).head : null;
  return evaluateSensors(context, stage, inputs).map(result => {
    const runId = randomUUID();
    const capture = captureAdapterSource(context.work, { schemaVersion: 2, kind: 'sensor-capture', runId, subject: context.ticket.subject,
      stageId: context.ticket.stageId, attemptId: context.ticket.attemptId, actionId: context.ticket.actionId, inputs: context.ticket.inputs,
      outputs: inputs.outputs, head, base: context.base, sensorInputs: inputs, result });
    const path = workArtifactPath(context.work, 'evidence', `sensor-${runId}.json`);
    atomicJson(path, { ...result, kind: 'check', subject: context.ticket.subject, stageId: context.ticket.stageId, attemptId: context.ticket.attemptId,
      actionId: context.ticket.actionId, inputs: context.ticket.inputs, outputs: inputs.outputs, head, base: context.base, sensorInputs: inputs,
      source: { kind: 'sensor-run', runId, capture } });
    return fingerprint(path);
  });
}
function sensorDecisionValue(location: EngineLocation, snapshot: WorkflowSnapshot, proof: FileProof): Record<string, any> {
  const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'subject', 'stageId', 'requirementId', 'status', 'reason', 'artifactHash', 'register', 'designTargetHash', 'source'], 'scoped sensor decision');
  if (!location.work || v.schemaVersion !== 2 || v.kind !== 'sensor-exclusion' || !sameValue(v.subject, snapshot.subject)
    || !['not-applicable', 'deferred'].includes(v.status) || !stagesOf(snapshot.plan).some(s => s.id === v.stageId)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'use the exact recorded work/stage/criterion exclusion');
  source(v.source, 'user'); bodyText(v.reason, 'explicit exclusion reason');
  const register = decisionRegister({ work: location.work, snapshot, ticket: ticketFromEvent(snapshot, {
    subject: snapshot.subject, stageId: v.stageId, eventId: 'scope-decision', expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan),
    attemptId: 'scope', actionId: 'scope', schemaVersion: 2, kind: 'sensor-decision', source: proof,
  }), base: '', readSet: location.readSet, readArtifact: p => verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 }) }, parseProof(v.register));
  if (register.artifact.sha256 !== v.artifactHash || !register.entities.some(e => e.kind === 'requirement' && e.id === v.requirementId)) fail('ASDF_ENGINE_TARGET_CHANGED', 'decision is not for an actual requirement in that exact source register');
  if (v.status === 'deferred' && snapshot.plan.mode === 'profile' && snapshot.plan.compiled.policy.designApproval === 'required'
    && (!snapshot.approvals['design-approval'] || v.designTargetHash !== snapshot.approvals['design-approval'].target.hash)) fail('ASDF_ENGINE_TARGET_CHANGED', 'deferring approved scope requires the explicit decision for its current complete design target');
  return v;
}
export function recordSensorDecision(work: WorkContext, proof: FileProof): MutationResult {
  return applyEngineEvent(work, adapterEvent(work, 'sensor-decision', { source: proof }, `sensor-decision-${proof.sha256}`));
}
export function registerInputIndex(work: WorkContext, proof: FileProof): MutationResult {
  return applyEngineEvent(work, adapterEvent(work, 'input-index', { source: proof }, `input-index-${proof.sha256}`));
}
export function admitSensorDecision(location: EngineLocation, proof: FileProof): void {
  const snapshot = readSnapshot(location), transition = readTransition(location, `sensor-decision-${proof.sha256}`);
  if (!snapshot || !sameValue(snapshot.sensorDecisions?.[proof.sha256], proof) || transition?.status !== 'committed'
    || (transition.event as EngineEvent).kind !== 'sensor-decision' || !sameValue((transition.event as any).source, proof)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'a worker-written exclusion is not an adopted human scope decision');
  sensorDecisionValue(location, snapshot, proof);
}
export function legacyFeedback(location: EngineLocation, snapshot?: WorkflowSnapshot): WorkflowSnapshot['pendingFeedback'] {
  if (location.work?.ref.kind !== 'ado') return null;
  const view = inspectDesignFeedback(location.work.legacyId!);
  if (!view.repair || !view.interaction) return null;
  if (snapshot?.feedbackMarkers[view.interaction.interactionId]?.consumedAt) return null;
  const path = workArtifactPath(location.work, 'live-interactions', `${view.interaction.interactionId}.json`);
  return { receipt: fingerprint(path), feedbackId: view.interaction.interactionId,
    targetHash: hashContent(canonical(view.interaction.target)) };
}
export function inspectLocalDesignFeedback(location: EngineLocation, snapshot: WorkflowSnapshot): {
  pending: WorkflowSnapshot['pendingFeedback']; repair: boolean;
} {
  if (location.work?.ref.kind !== 'local') return { pending: null, repair: false };
  const directory = enginePath(location, 'live-interactions');
  if (!stat(directory)) return { pending: null, repair: false };
  const directive = nextFromSnapshot(location.work, { ...snapshot, pendingFeedback: null });
  const target = snapshot.approvals['design-approval']?.target
    ?? snapshot.stages['design-approval']?.question?.target
    ?? (() => {
      const marker = Object.values(snapshot.feedbackMarkers).at(-1);
      try { return marker ? parseTarget((proofValue(location, marker.receipt) as any).target) : null; } catch { return null; }
    })()
    ?? (directive.kind === 'ask' ? directive.target : null);
  // A feedback file that cannot be read is left alone, not a reason to stop the work.
  const candidates = readdirSync(directory).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).flatMap(name => {
    try {
      const proof = fingerprint(enginePath(location, 'live-interactions', name));
      const v = proofValue(location, proof) as any;
      if (v?.kind !== 'local-design-feedback' || `${v.feedbackId}.json` !== name || v.workKey !== location.work!.key
        || !['pending', 'recorded'].includes(v.status) || !Number.isFinite(Date.parse(v.receivedAt))) return [];
      return [{ v, proof, target: parseTarget(v.target) }];
    } catch { return []; }
  }).filter(({ v, target: t }) => target && sameValue(t, target) && !v.consumedAt && !snapshot.feedbackMarkers[v.feedbackId]?.consumedAt)
    .sort((a, b) => Date.parse(a.v.receivedAt) - Date.parse(b.v.receivedAt) || a.v.feedbackId.localeCompare(b.v.feedbackId));
  const current = candidates.at(-1);
  if (!current) return { pending: null, repair: false };
  const pending = { feedbackId: current.v.feedbackId, receipt: current.proof, targetHash: current.target.hash };
  return { pending, repair: snapshot.feedbackMarkers[current.v.feedbackId] === undefined };
}
