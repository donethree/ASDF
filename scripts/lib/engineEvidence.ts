import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { canonical, hashContent } from './harness.ts';
import { inside, physical, atomicJson, stat, uuid } from './localState.ts';
import { workArtifactPath, resolveWork, resolveWorkRepository, internalWorkStore, type WorkContext } from './work.ts';
import { workCodePath, workExecutionContext, requireBaseline, verifyWorkRepository, type WorkExecutionContext } from './execution.ts';
import { planTaskNumbers, runVerificationCommand } from './sdd.ts';
import { getItem, itemPath } from './itemStore.ts';
import { assertDesignCanAdvance, designRevisionBlocks } from './approval.ts';
import { inspectDesignFeedback } from './liveContinuation.ts';
import { admitDesignOperation } from './engineDesign.ts';
import { verifyCheckoutCandidate } from './sourceBranch.ts';
import { admitWorkRelation } from './engineRelations.ts';
import { admitWatchUpdate } from './engineWatch.ts';
import { validateWorkWorktreeLocation } from './worktreePaths.ts';
import { branchPrefix } from './settings.ts';
import { getConfig } from './settings.ts';
import { getLocalConfig } from './localConfig.ts';
import { dirname } from 'node:path';
import { admitExecutionRecord } from './engineExecution.ts';
import { admitTaskEffect } from './engineTaskEffects.ts';
import { getTransition, isMarkedComment, readyIfWaiting, governing as observedGoverning } from './signalRules.ts';
import { AsdfError, fail, git } from './util.ts';
import { capturedResultText } from './nativeOutput.ts';
import { bodyText, digest, parseProof, parseTarget, proofs, record, string, type ActionTicket, type ArtifactProof, type EngineEvent,
  type FileProof, type WorkflowSnapshot, type MutationResult, type DecisionTarget } from './engineTypes.ts';
import { parseDisplayPatch, parseCapturedUser } from './engineTypes.ts';
import { gateCheck, gateRecord, graphHash, nextFromSnapshot, sameValue, stagesOf, targetFor, type AdmittedEvent } from './engineTransitions.ts';
import { enginePath, type EngineLocation } from './engineStore.ts';
import { verificationPolicy, policyChecks, verificationSources, executeVerification, type VerificationPolicy, type VerificationSources } from './verification.ts';
import { DOCUMENT_SENSORS, TOOL_SENSORS, evaluateSensors, sensorDefinitionHash, validateEvidenceIndexes, validateInputIndex, decisionRegister, type SensorContext, type SensorInputs, type SensorResult } from './sensors.ts';
import { admitRuleOperation, admitRulesRefresh, resolveRules } from './rules.ts';
import { loadWorkflow, applyEngineEvent } from './engine.ts';
import { captureAdapterSource, adapterEvent } from './engineAdapters.ts';
import { readSnapshot, readTransition, transitions } from './engineStore.ts';
import { creationPreview, existingPreview, intakeRoots, parseProcess, validateItemObservation, parseItem, type IntakeState } from './backlogIntake.ts';
import { admitNativeConversation, admitNativeResponse } from './engineNativeChat.ts';
import { nativeTaskReturn, nativeStartAcknowledgement, parseHostReturn } from './controllerReturn.ts';
import type { Invocation } from './controller.ts';

// Only a real in-process execution supplies this admission capability. The
// committed journal makes its exact receipt reusable across later processes.
const actualTestRuns = new Map<string, FileProof>();

export function fingerprint(path: string): FileProof {
  return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}
export function verifyProof(location: EngineLocation, proof: FileProof): string {
  parseProof(proof);
  const path = isAbsolute(proof.path) ? proof.path : join(location.root, proof.path);
  const actual = physical(path, 'ASDF_ENGINE_EVIDENCE');
  if (!inside(location.root, actual)) fail('ASDF_ENGINE_EVIDENCE', 'proof must be a file inside this subject artifact root');
  if (fingerprint(actual).sha256 !== proof.sha256) fail('ASDF_ENGINE_EVIDENCE_STALE', `evidence content changed: ${proof.path}`);
  location.readSet?.set(actual, proof.sha256);
  return actual;
}
export function verifyArtifact(location: EngineLocation, snapshot: WorkflowSnapshot, proof: FileProof): string {
  const path = isAbsolute(proof.path) ? proof.path : resolve(location.root, proof.path);
  const external = snapshot.plan.mode === 'profile' ? snapshot.plan.compiled.externalInputs.find(p => p.path === path) : null;
  if (!external) return verifyProof(location, { path, sha256: proof.sha256 });
  const actual = physical(path, 'ASDF_ENGINE_INPUT_PATH'), root = physical(external.root, 'ASDF_ENGINE_INPUT_PATH');
  if (actual !== external.path || !inside(root, actual)) fail('ASDF_ENGINE_INPUT_PATH', 'declared external input changed its physical target/root');
  if (fingerprint(actual).sha256 !== proof.sha256 || proof.sha256 !== external.provenance.hash) fail('ASDF_ENGINE_EVIDENCE_STALE', 'declared external input content changed');
  location.readSet?.set(actual, proof.sha256);
  return actual;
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
function runCapture(location: EngineLocation, captured: Record<string, any>, ticket: ActionTicket, scope: string,
  head: string | null, base: string | null, outputs: FileProof[], result: Record<string, unknown>, taskNumber?: number): void {
  const v = record(proofValue(location, parseProof(captured.capture)), ['schemaVersion', 'kind', 'subject', 'stageId', 'attemptId',
    'actionId', 'runId', 'role', 'status', 'observedAt', 'scope', 'inputs', 'outputs', 'head', 'base', 'taskNumber', 'finalMessage', 'provenance'], 'captured host result');
  if (v.schemaVersion !== 2 || v.kind !== 'host-observation' || !sameValue(v.subject, ticket.subject)
    || v.stageId !== ticket.stageId || v.attemptId !== ticket.attemptId || v.actionId !== ticket.actionId
    || v.runId !== captured.runId || v.role !== 'reviewer' || v.status !== 'completed' || v.observedAt !== captured.observedAt
    || v.scope !== scope || v.head !== head || v.base !== base || !sameValue(v.inputs, ticket.inputs)
    || !sameValue(v.outputs, outputs) || v.taskNumber !== taskNumber) fail('ASDF_ENGINE_REVIEW_SOURCE', 'review/check receipt differs from the original captured host invocation/result');
  const message = record(v.finalMessage, ['id', 'text'], 'original host message');
  string(message.id, 'native result message ID'); bodyText(message.text, 'original result text');
  let original: unknown;
  try { original = JSON.parse(message.text); } catch { fail('ASDF_ENGINE_REVIEW_SOURCE', 'captured reviewer result must use its actual structured return contract'); }
  record(original, Object.keys(result), 'original reviewer result');
  if (!sameValue(original, result)) fail('ASDF_ENGINE_REVIEW_SOURCE', 'the receipt is not the actual captured reviewer/check result');
  if (v.provenance) {
    const p = record(v.provenance, ['route', 'runId', 'messageId', 'original'], 'returned result provenance');
    if (p.route !== 'returned-tool-result' || !['native', 'observer'].includes(p.runId) || !['native', 'observer'].includes(p.messageId)) fail('ASDF_ENGINE_REVIEW_SOURCE', 'unknown result capture route');
    const observed = proofValue(location, parseProof(p.original)) as any;
    if (observed.kind !== 'controller-host-return' || observed.result?.text !== message.text
      || (observed.result.nativeRunId ?? observed.observerId) !== v.runId
      || (observed.result.nativeMessageId ?? observed.observerId) !== message.id) fail('ASDF_ENGINE_REVIEW_SOURCE', 'result differs from original returned-tool capture');
  }
}
export function verifyFacts(location: EngineLocation, snapshot: WorkflowSnapshot): void {
  if (snapshot.plan.mode !== 'profile') return;
  for (const [name, fact] of Object.entries(snapshot.plan.compiled.facts)) {
    if (!fact || !fact.evidence.length) fail('ASDF_ENGINE_FACT_PROOF', `fact ${name} has no work-bound evidence`);
    for (const path of fact.evidence) {
      const proof = fingerprint(workArtifactPath(location.work!, path));
      location.readSet?.set(proof.path, proof.sha256);
      const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'workKey', 'fact', 'value', 'source'], 'fact receipt');
      if (v.schemaVersion !== 2 || v.kind !== 'fact' || v.workKey !== location.work!.key || v.fact !== name || v.value !== fact.value) fail('ASDF_ENGINE_FACT_PROOF', `fact ${name} is not bound to this work/value`);
      source(v.source, 'user');
    }
  }
}
function verifyExecution(work: WorkContext, baseline = true): WorkExecutionContext {
  const context = workExecutionContext(work);
  if (baseline) requireBaseline(context);
  return context;
}
function governing(work: WorkContext, snapshot: WorkflowSnapshot, suppliedLocation?: EngineLocation): void {
  const location: EngineLocation = suppliedLocation ?? { subject: { kind: 'work', key: work.key }, root: work.artifactRoot, work };
  verifyPublishedDesign(location);
  for (const approval of Object.values(snapshot.approvals)) {
    verifyProof(location, approval.source);
    for (const proof of approval.target.artifacts) verifyArtifact(location, snapshot, proof);
  }
  if (work.ref.kind === 'ado') {
    const state = getItem(work.legacyId!);
    assertDesignCanAdvance(state, 'implementing');
    const inspected = inspectDesignFeedback(work.legacyId!);
    if (inspected.repair) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile actual receipt-only feedback before advancement');
    if (snapshot.plan.mode === 'legacy' && state.route !== 'small' && (!state.hld?.approvedAt || !state.ado?.hldId)) fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'legacy governing approval evidence is missing');
  }
  if (snapshot.plan.mode === 'profile') {
    if (Object.values(snapshot.feedbackMarkers).some(m => m.consumedAt === null)) fail('ASDF_DESIGN_REVISION_PENDING', 'record actual feedback resolution before advancing');
    const policy = snapshot.plan.compiled.policy;
    for (const check of policy.eligibility.checks) {
      const fact = snapshot.plan.compiled.facts[check.fact];
      if (!fact || fact.value !== check.equals) fail('ASDF_ENGINE_INELIGIBLE', `current eligibility requires ${check.fact}=${check.equals}`);
    }
    if (policy.designApproval === 'required' && !snapshot.approvals['design-approval']) fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'the current complete design requires actual approval');
  }
}
function verifyPublishedDesign(location: EngineLocation): void {
  const work = location.work;
  if (!work) return;
  const hld = work.ref.kind === 'ado' ? getItem(work.legacyId!).hld : (internalWorkStore.readLocal(work.key) as any).hld;
  if (!hld?.manifest) return;
  const manifest = record(proofValue(location, parseProof(hld.manifest)), ['schemaVersion', 'kind', 'subject', 'version', 'artifacts'], 'published design manifest');
  if (![1, 2].includes(manifest.schemaVersion) || manifest.kind !== 'design-manifest' || !sameValue(manifest.subject, location.subject)
    || manifest.version !== hld.version) fail('ASDF_ENGINE_PUBLICATION', 'the actual published manifest no longer matches this design version');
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
function reviewReceipt(location: EngineLocation, proof: FileProof, ticket: ActionTicket, scope: string, outputs: FileProof[]): void {
  const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'subject', 'stageId', 'attemptId', 'actionId', 'scope',
    'inputs', 'outputs', 'head', 'base', 'verdict', 'findings', 'report', 'source', 'taskNumber'], 'review receipt');
  if (v.schemaVersion !== 2 || v.kind !== 'review' || v.scope !== scope || v.stageId !== ticket.stageId
    || v.attemptId !== ticket.attemptId || v.actionId !== ticket.actionId || !sameValue(v.subject, ticket.subject)
    || !sameValue(v.inputs, ticket.inputs) || !sameValue(v.outputs, outputs)
    || v.verdict !== 'pass' || !Array.isArray(v.findings) || v.findings.length) fail('ASDF_ENGINE_REVIEW_REQUIRED', 'an exact scoped review pass with no unresolved findings is required');
  const captured = source(v.source, 'reviewer');
  const reportPath = verifyProof(location, parseProof(v.report));
  if (scope === 'task' && (!Number.isSafeInteger(v.taskNumber) || v.taskNumber <= 0)) fail('ASDF_ENGINE_TASK_REQUIRED', 'task review must name its actual task number');
  if (scope === 'design') {
    const source = designReviewContext(location.work!, location);
    if (source.codeRoot && source.head) currentRange({ codeRoot: source.codeRoot, head: source.head }, v.head, v.base);
    else if (v.head !== null || v.base !== null) fail('ASDF_ENGINE_REVIEW_SOURCE', 'artifact-only design review must not fabricate Git identity');
  } else currentRange(verifyExecution(location.work!), v.head, v.base);
  runCapture(location, captured, ticket, scope, v.head, v.base, outputs,
    { verdict: v.verdict, findings: v.findings, report: readFileSync(reportPath, 'utf8') }, v.taskNumber);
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
function votesAndPolicies(value: Record<string, any>): boolean {
  if (!Array.isArray(value.reviewers) || !value.reviewers.length || !Array.isArray(value.policies)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'actual complete reviewer and policy snapshots are required');
  let approved = false, denied = false;
  for (const raw of value.reviewers) {
    const r = record(raw, ['id', 'vote', 'isRequired'], 'PR reviewer');
    string(r.id, 'provider reviewer ID');
    if (![-10, -5, 0, 5, 10].includes(r.vote) || typeof r.isRequired !== 'boolean') fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'invalid provider reviewer vote');
    if (r.vote < 0 || r.isRequired && r.vote < 5) denied = true;
    if (r.vote >= 5) approved = true;
  }
  for (const raw of value.policies) {
    const p = record(raw, ['id', 'status', 'required'], 'PR policy');
    string(p.id, 'provider policy ID');
    if (typeof p.required !== 'boolean' || !['approved', 'running', 'rejected', 'not-applicable'].includes(p.status)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'invalid provider policy snapshot');
    if (p.required && p.status !== 'approved') approved = false;
  }
  return approved && !denied;
}
function prTarget(work: WorkContext, snapshot: WorkflowSnapshot, context: WorkExecutionContext) {
  const stage = stagesOf(snapshot.plan).find(s => s.id === 'pr-review');
  if (!stage) fail('ASDF_ENGINE_EVIDENCE_STALE', 'this workflow has no PR review gate');
  return targetFor(stage, { ...snapshot, execution: context }, work);
}
// The one owner of which PR target real votes approve. Votes and policies are
// read from the PR's current head, so a head that moved (a repair) is approved
// there and merge then owes it a fresh test run. Changed reviewed artifacts
// still need their own revision.
function approvedPRTarget(work: WorkContext, snapshot: WorkflowSnapshot, context: WorkExecutionContext): DecisionTarget | undefined {
  const question = snapshot.stages['pr-review']?.question, current = prTarget(work, snapshot, context);
  if (question && sameValue(question.target, current)) return undefined;
  if (!question || !sameValue(question.target.artifacts, current.artifacts)) {
    fail('ASDF_ENGINE_EVIDENCE_STALE', 'the recorded PR question differs from the current reviewed content; reconcile that revision before approval');
  }
  return current;
}
export function admitEvent(location: EngineLocation, snapshot: WorkflowSnapshot, event: EngineEvent, at: string): AdmittedEvent {
  const admitted: AdmittedEvent = { event, at };
  if (event.kind === 'decision' && event.decision === 'approve' && snapshot.pendingFeedback) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile the original receipt-only feedback before approving');
  if (snapshot.observedChanges.length && ['start', 'decision', 'stage-result'].includes(event.kind)) {
    fail('ASDF_ENGINE_INPUT_STALE', 'adopt the exact changed artifact revision before completing/approving this action');
  }
  if (event.kind === 'plan-revision' || event.kind === 'resume' || event.kind === 'feedback-reconcile') return admitted;
  if (event.kind === 'native-conversation' || event.kind === 'native-question') {
    return { ...admitted, ...admitNativeConversation(location, snapshot, event, p => proofValue(location, p),
      (owner, p) => proofValue(owner, p)) };
  }
  if (event.kind === 'dispatch-not-invoked') {
    const path = enginePath(location, 'engine', 'controller', hashContent(event.actionId), 'dispatch.json');
    const observed = proofValue(location, event.source) as any;
    if (verifyProof(location, event.source) !== path || observed.schemaVersion !== 2 || observed.kind !== 'controller-dispatch'
      || observed.state !== 'not-invoked' || !sameValue(observed.subject, snapshot.subject)
      || observed.actionId !== event.actionId || observed.attemptId !== event.attemptId || observed.stageId !== event.stageId) {
      fail('ASDF_CONTROLLER_INVOCATION_UNCERTAIN', 'only the original provably not-invoked controller observation can recover this attempt');
    }
    return admitted;
  }
  if (event.kind === 'terminal-return-failure') {
    const path = (...parts: string[]) => enginePath(location, 'engine', 'controller', hashContent(event.actionId), ...parts);
    const original = proofValue(location, event.source) as any;
    const i = proofValue(location, fingerprint(path('invocation.json'))) as Invocation;
    const a = snapshot.stages[event.stageId], t = i.ticket;
    if (verifyProof(location, event.source) !== path(`${event.lane}.return.json`) || original.schemaVersion !== 2
      || original.kind !== 'controller-host-return' || !Number.isFinite(Date.parse(original.observedAt))
      || typeof original.observerId !== 'string' || !original.observerId
      || i.schemaVersion !== 2 || i.kind !== 'controller-invocation' || !sameValue(t.subject, snapshot.subject)
      || t.actionId !== event.actionId || t.attemptId !== event.attemptId || t.stageId !== event.stageId
      || t.graphHash !== event.graphHash || t.graphHash !== graphHash(snapshot.plan)
      || !sameValue(t.inputs, a?.inputs) || a?.state !== 'running' || a.actionId !== t.actionId
      || a.attemptId !== t.attemptId || t.effect || original.result?.completion === 'started') {
      fail('ASDF_ENGINE_EVIDENCE', 'malformed failure requires this exact original final worker/review capture and running invocation');
    }
    const captures = [event.source];
    if (event.lane !== 'worker') {
      const worker = fingerprint(path('worker.return.json')), captured = proofValue(location, worker) as any;
      const result = parseHostReturn(i, captured.result);
      if ('verdict' in result) fail('ASDF_ENGINE_EVIDENCE', 'a review-only worker cannot supply another worker review lane');
      const expected = event.lane === 'review-design-0' ? !i.responseContract && t.stageId === 'design-review'
        : event.lane === 'review-self-0' ? !i.responseContract && t.stageId === 'self-review'
        : t.stageId === 'implementation' && result.tasks?.includes(Number(event.lane.slice('review-task-'.length)));
      if (!expected || !['complete', 'ready-for-approval'].includes(result.outcome)) fail('ASDF_ENGINE_EVIDENCE', 'this review lane was not selected by the actual worker return');
      captures.push(worker);
    }
    if (original.terminal?.mode === 'native-sync') {
      const laneFile = path(event.lane === 'worker' ? 'invocation.json' : `${event.lane}.invocation.json`);
      const lane = proofValue(location, fingerprint(laneFile)) as any;
      if (original.original?.route !== 'postToolUse') fail('ASDF_ENGINE_EVIDENCE', 'native terminal failure needs its original host payload');
      const returned = nativeTaskReturn(lane, original.original.payload, fingerprint(laneFile),
        { subject: snapshot.subject, actionId: t.actionId, lane: event.lane });
      if (returned.text !== original.result?.text || nativeStartAcknowledgement(returned.text)) {
        fail('ASDF_ENGINE_EVIDENCE', 'a native start acknowledgement or rewritten reply cannot authorize terminal failure');
      }
    } else if (original.terminal?.mode === 'adapter-return' || !original.terminal && !original.original) {
      const dispatchPath = path(event.lane === 'worker' ? 'dispatch.json' : `${event.lane}.dispatch.json`);
      if (stat(dispatchPath)) {
        const dispatch = proofValue(location, fingerprint(dispatchPath)) as any;
        if (original.original || dispatch.state !== 'invoked' || dispatch.schemaVersion !== 2
          || dispatch.kind !== (event.lane === 'worker' ? 'controller-dispatch' : 'controller-review-dispatch')
          || !sameValue(dispatch.subject, snapshot.subject) || dispatch.actionId !== t.actionId
          || dispatch.attemptId !== t.attemptId || dispatch.stageId !== t.stageId
          || event.lane !== 'worker' && dispatch.lane !== event.lane) {
          fail('ASDF_ENGINE_EVIDENCE', 'a final adapter return must come from its original invoked lane, not an uncertain callback');
        }
      } else if (original.terminal || original.original || i.native || i.responseContract) {
        fail('ASDF_ENGINE_EVIDENCE', 'a final adapter return must come from its original invoked lane, not an uncertain callback');
      } else {
        location.absentPaths?.add(dispatchPath);
      }
      // Retained v2 adapter captures were written only after the awaited return.
      // Their native-hook counterparts carry original.route, never this fallback.
    } else fail('ASDF_ENGINE_EVIDENCE', 'the original capture has no established terminal delivery mode');
    let reason: string | undefined;
    try { parseHostReturn(i, original.result, event.lane); }
    catch (error) {
      if (!['ASDF_ENGINE_INVALID', 'ASDF_CONTROLLER_CAPTURE', 'ASDF_CONTROLLER_TASKS'].includes((error as any).code)) throw error;
      reason = (error as Error).message;
    }
    if (!reason) fail('ASDF_ENGINE_EVIDENCE', 'a valid declared terminal return cannot be relabeled malformed');
    admitted.terminalFailure = { reason: `The final ${event.lane} reply was retained but does not satisfy its return contract: ${reason}. Address this failure and explicitly retry the exact failed attempt.`, captures };
    return admitted;
  }
  const work = location.work, ticket = event.kind === 'start' ? event.ticket : ticketFromEvent(snapshot, event);
  if (work) {
    if (work.repository?.checkout && ['start', 'stage-result', 'effect-result', 'decision', 'observation', 'design-operation', 'work-relation', 'blocker-result'].includes(event.kind)) admitted.execution = verifyExecution(work, false);
    if (work.ref.kind === 'ado' && event.kind === 'design-operation') {
      if (!snapshot.authority?.assignedToMe || !snapshot.authority.eligible) fail('ASDF_ENGINE_ASSIGNMENT_REQUIRED', 'observe the actual current governing assignment/state before this typed design operation');
      verifyProof(location, snapshot.authority.source);
    }
    const externallyCompleted = event.kind === 'start' && event.stageId === 'close-out'
      && (snapshot.pr?.status === 'completed' || snapshot.plan.mode !== 'request' && snapshot.plan.executionMode === 'container' && snapshot.children?.completed);
    if (work.ref.kind === 'ado' && event.kind === 'start' && !externallyCompleted) {
      if (!snapshot.authority?.assignedToMe || !snapshot.authority.eligible) fail('ASDF_ENGINE_ASSIGNMENT_REQUIRED', 'observe the current complete governing assignment/state before execution');
      verifyProof(location, snapshot.authority.source);
    }
    const container = snapshot.plan.mode !== 'request' && snapshot.plan.executionMode === 'container';
    if (container && event.kind === 'start' && event.stageId === 'close-out') {
      if (!snapshot.children?.completed) fail('ASDF_ENGINE_CHILDREN_REQUIRED', 'observe every actual child delivery before container close-out');
      verifyProof(location, snapshot.children.source);
    }
    if (!container && !externallyCompleted && event.kind === 'start' && ['checkout', 'implementation', 'verification', 'self-review', 'delivery', 'close-out', 'merge', 'pr-review'].includes(event.stageId)) {
      if (event.stageId === 'checkout' && !work.repository?.checkout) {
        if (!work.repository) fail('ASDF_ENGINE_REPOSITORY', 'select the actual registered repository before checkout');
        verifyWorkRepository(work.repository, work.repository.workspacePath, work.repository.workspacePhysicalPath);
        const common = resolve(work.repository.workspacePath, git(work.repository.workspacePath, ['rev-parse', '--git-common-dir']).out.trim());
        captureGitMetadata(location, join(common, 'config'));
      } else verifyExecution(work, event.stageId !== 'checkout');
      verifyFacts(location, snapshot);
      if (event.stageId !== 'checkout') governing(work, snapshot, location);
      // A PR repair is what changes the code; its fresh test run is owed before
      // merge, not before the repair starts.
      if (['delivery', 'close-out', 'merge', 'pr-review'].includes(event.stageId)
        && !(event.stageId === 'pr-review' && ticket.kind === 'run-stage')) verifyDeliveredChange(location, snapshot);
    }
    if (event.kind === 'start' && event.stageId === 'planning') governing(work, snapshot, location);
    if (event.kind === 'start') {
      if (!snapshot.rules) admitted.rules = resolveRules(work, null, location.readSet, location.absentPaths);
      const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId);
      for (const binding of stage ? [stage.bindings.agent, ...stage.bindings.skills, ...stage.bindings.instructions] : []) {
        if (!binding.path) continue;
        const actual = physical(binding.path, 'ASDF_ENGINE_CONTEXT');
        if (!binding.authorizedRoot || !inside(physical(binding.authorizedRoot, 'ASDF_ENGINE_CONTEXT'), actual)
          || fingerprint(actual).sha256 !== binding.provenance.hash) fail('ASDF_ENGINE_CONTEXT', 'required worker instruction binding changed or escaped; compile its explicit revision');
        location.readSet?.set(actual, binding.provenance.hash);
      }
    }
    for (const p of ticket.inputs) {
      const actual = snapshot.artifacts[p.id];
      if (!actual || !sameValue(actual, p)) fail('ASDF_ENGINE_INPUT_STALE', 'recorded action inputs differ');
      verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 });
    }
  }
  if (event.kind === 'intake-preview') {
    if (work || snapshot.plan.mode !== 'request') fail('ASDF_INTAKE_REQUEST', 'intake preview needs one durable pre-work request');
    if (Object.values(snapshot.effects).some(e => ['prepared', 'uncertain', 'confirmed'].includes(e.status))) {
      fail('ASDF_ENGINE_EFFECT_PENDING', 'reconcile the exact started effect before changing intake');
    }
    const preview = admitIntakePreview(location, snapshot, event.source, true);
    const existingPath = preview.existing ? itemPath(preview.existing.id) : null;
    if (existingPath) {
      const actual = getItem(preview.existing!.id);
      if (actual.org !== preview.destination.org || actual.project !== preview.destination.project) fail('ASDF_ID_CLASH', 'selected numeric ID belongs to a different tracked scope');
      const proof = fingerprint(join(existingPath, 'state.json'));
      location.readSet?.set(proof.path, proof.sha256);
    }
    admitted.intake = { preview, source: event.source, authorized: false, step: 0,
      returnedId: preview.existing?.id ?? null, results: [], preexistingWork: existingPath !== null };
  } else if (event.kind === 'input-index') {
    if (!work) fail('ASDF_ENGINE_BINDING', 'input index needs an actual work context');
    admitted.indexes = validateInputIndex({ work, snapshot, ticket, base: '', readSet: location.readSet,
      readArtifact: p => verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 }) }, event.source);
    const ids = Object.keys(admitted.indexes);
    if (Object.values(snapshot.stages).some(a => ['running', 'awaiting-input', 'awaiting-approval'].includes(a.state) && a.inputs.some(p => ids.includes(p.id)))
      || Object.values(snapshot.approvals).some(a => a.target.artifacts.some(p => ids.some(id => snapshot.artifacts[id]?.path === p.path)))) fail('ASDF_ENGINE_BUSY', 'revise an already consumed/approved source through its explicit plan revision, rather than reshuffling the current scope');
    admitted.legacyProjection = { stage: work.lifecycle.stage };
  } else if (event.kind === 'sensor-decision') {
    const v = sensorDecisionValue(location, snapshot, event.source);
    admitted.sensorDecision = { id: event.source.sha256, proof: event.source };
    admitted.legacyProjection = { stage: work!.lifecycle.stage };
  } else if (event.kind === 'check-execution') {
    const v = proofValue(location, event.source) as any;
    if (v?.kind !== 'test-execution' || !sameValue(actualTestRuns.get(v.runId), event.source)
      || !sameValue(v.subject, event.subject) || v.stageId !== event.stageId || v.attemptId !== event.attemptId || v.actionId !== event.actionId) fail('ASDF_ENGINE_EXECUTOR_REQUIRED', 'only a real configured execution can record its original command outcome');
    admitted.execution = verifyExecution(work!);
    currentRange(admitted.execution, v.head, v.base);
    const policy = checkPolicy(admitted.execution, location.absentPaths ??= new Set());
    if (!sameValue(v.policy, policy)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'actual verification policy changed before result admission');
    location.readSet?.set(policy.source.path, policy.source.sha256);
    const actual = verificationSources(work!, policyChecks(policy).filter(c => v.scope === 'final' || c.id === 'test'));
    if (!sameValue(actual.files, v.sources) || !sameValue(actual.bindings, v.pathBindings) || !sameValue(actual.absentGitMetadata, v.absentGitMetadata)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'actual verification sources changed before result admission');
    captureVerifiedSources(location, actual);
    for (const run of v.runs) if (run.log) verifyProof(location, parseProof(run.log));
    verifyProof(location, parseProof(v.source));
    for (const input of v.inputs) {
      if (!sameValue(snapshot.artifacts[input.id], input)) fail('ASDF_ENGINE_INPUT_STALE', 'verification source inputs changed');
      verifyArtifact(location, snapshot, { path: input.path, sha256: input.sha256 });
    }
    admitted.checkRun = { runId: v.runId, proof: event.source };
    admitted.legacyProjection = { stage: work!.lifecycle.stage };
  } else if (event.kind === 'rules-refresh') {
    admitted.rules = admitRulesRefresh(location, snapshot, event.source, p => verifyProof(location, p));
    admitted.legacyProjection = { stage: work!.lifecycle.stage };
  } else if (event.kind === 'rule-operation') {
    Object.assign(admitted, admitRuleOperation(location, snapshot, event, at, p => verifyProof(location, p)));
    admitted.legacyProjection = { stage: work!.lifecycle.stage };
  } else if (event.kind === 'display-update') {
    const display = parseDisplayPatch(event.display);
    admitted.legacyProjection = { stage: work!.lifecycle.stage, display };
  } else if (event.kind === 'watch-update') {
    Object.assign(admitted, admitWatchUpdate(location, event, at, verifyProof));
  } else if (event.kind === 'design-operation') {
    Object.assign(admitted, admitDesignOperation(location, snapshot, event, at, proofValue, verifyProof,
      (l, p) => verifyArtifact(l, snapshot, p)));
  } else if (event.kind === 'stage-result') {
    const stage = stagesOf(snapshot.plan).find(s => s.id === event.stageId);
    if (!stage || !work) fail('ASDF_ENGINE_BINDING', 'stage result needs a real work stage');
    if (work.delivery.mode === 'pr' && ['delivery', 'merge'].includes(stage.id) && event.outcome === 'complete') {
      fail('ASDF_ENGINE_PROVIDER_PROOF_REQUIRED', 'report the exact prepared provider effect; structural artifacts do not prove PR creation or merge');
    }
    for (const p of event.evidence) verifyProof(location, p);
    if (event.failure) verifyProof(location, event.failure.source);
    const expected = stage.produces.filter(o => !gateRecord(stage, o));
    admitted.outputs = event.outputs.map(p => {
      const path = verifyProof(location, p), o = expected.find(o => workArtifactPath(work, o.path) === path);
      if (!o) fail('ASDF_ENGINE_OUTPUT', 'result contains an undeclared output path');
      return { ...p, path, id: o.id, type: o.type };
    });
    if (new Set(admitted.outputs.map(o => o.id)).size !== admitted.outputs.length) fail('ASDF_ENGINE_OUTPUT', 'duplicate output');
    if (['complete', 'ready-for-approval'].includes(event.outcome)) {
      if (expected.some(o => !admitted.outputs!.some(p => p.id === o.id))) fail('ASDF_ENGINE_OUTPUT', 'required output artifact is missing');
      for (const output of admitted.outputs) if (!readFileSync(output.path, 'utf8').trim()) fail('ASDF_ENGINE_OUTPUT', 'required output artifact is empty');
      if (snapshot.plan.mode !== 'request' && snapshot.plan.executionMode === 'container' && stage.id === 'close-out') {
        if (!snapshot.children?.completed) fail('ASDF_ENGINE_CHILDREN_REQUIRED', 'complete source-bound child observations are required');
        verifyProof(location, snapshot.children.source);
        verifyCloseoutEffects(location, snapshot);
        return admitted;
      }
      if (stage.id === 'close-out' && snapshot.pr?.status === 'completed') {
        verifyProof(location, snapshot.pr.source);
        verifyCloseoutEffects(location, snapshot);
        return admitted;
      }
      const sensorInputs: SensorInputs = { outputs: event.outputs, indexes: event.sensorInputs?.indexes ?? [],
        tests: event.evidence.filter(p => (proofValue(location, p) as any)?.kind === 'test-execution') };
      const base = sensorInputs.tests?.length ? String((proofValue(location, sensorInputs.tests[0]) as any).base) : admitted.execution?.head ?? '';
      const sensorContext: SensorContext = { work, snapshot, ticket, base, readSet: location.readSet,
        readArtifact: p => verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 }),
        verifyDecision: p => admitSensorDecision(location, p),
        verifyTests: (p, scope) => testReceipt(location, p, ticket, scope ?? (stage.id === 'verification' ? 'final' : 'task')) };
      const checksRun = captureSensorResults(sensorContext, stage, sensorInputs);
      try { admitted.indexes = validateEvidenceIndexes(sensorContext, stage, sensorInputs); }
      catch { admitted.indexes = {}; }
      admitted.checks = checksRun;
      admitted.checkResults = checksRun.map(p => (proofValue(location, p) as any).source).map(s => (proofValue(location, s.capture) as any).result as SensorResult);
      for (const proof of checksRun) verifyProof(location, proof);
      const checks = stage.sensors.filter(s => s.mode === 'blocking' && !gateCheck(stage, s));
      for (const check of checks) {
        if (check.id === 'identity') continue;
        if (check.id === 'checkout-baseline') { verifyExecution(work); continue; }
        if (check.id === 'approval-boundary') {
          if (stage.approval !== 'none') continue;
          governing(work, snapshot, location); continue;
        }
        const scope = check.id === 'task-review' ? 'task' : check.id === 'whole-change-review' ? 'self' : check.id === 'independent-design-review' ? 'design' : null;
        if (scope) {
          if (scope === 'self' && stage.id === 'delivery') {
            verifyDeliveredChange(location, snapshot, 'self-review');
            continue;
          }
          if (scope === 'task') {
            const implementation = JSON.parse(readFileSync(admitted.outputs.find(p => p.type === 'implementation')!.path, 'utf8'));
            if (!Array.isArray(implementation.tasks) || !implementation.tasks.length || implementation.tasks.some((n: unknown) => !Number.isSafeInteger(n) || Number(n) <= 0)
              || new Set(implementation.tasks).size !== implementation.tasks.length) fail('ASDF_ENGINE_TASK_REQUIRED', 'implementation must name distinct actual task numbers');
            if (snapshot.plan.mode === 'profile' && snapshot.plan.compiled.variant === 'full') {
              const planned = planTaskNumbers(work, snapshot.artifacts.plan.path);
              if (!sameValue([...implementation.tasks].sort((a: number, b: number) => a - b), [...planned].sort((a, b) => a - b))) fail('ASDF_ENGINE_TASK_REQUIRED', 'every actual approved-plan task needs completion evidence; omitted tasks cannot complete implementation');
            }
            for (const taskNumber of implementation.tasks) {
              const tests = event.evidence.find(p => { const v = proofValue(location, p) as any; return v?.kind === 'test-execution' && v.taskNumber === taskNumber; });
              const review = event.evidence.find(p => { const v = proofValue(location, p) as any; return v?.kind === 'review' && v.scope === 'task' && v.taskNumber === taskNumber; });
              if (!tests || !review) fail('ASDF_ENGINE_TASK_REQUIRED', `task ${taskNumber} needs its own actual test and review receipts`);
              testReceipt(location, tests, ticket, 'task');
              reviewReceipt(location, review, ticket, 'task', event.outputs);
            }
            continue;
          }
          const receipt = event.evidence.find(p => (proofValue(location, p) as any)?.kind === 'review' && (proofValue(location, p) as any)?.scope === scope);
          if (!receipt) fail('ASDF_ENGINE_REVIEW_REQUIRED', `actual ${scope} review evidence is missing`);
          reviewReceipt(location, receipt, ticket, scope, event.outputs);
        } else if (check.id === 'verification-floor') {
          if (stage.id === 'verification') {
            const tests = event.evidence.find(p => (proofValue(location, p) as any)?.kind === 'test-execution');
            if (!tests) fail('ASDF_ENGINE_TEST_REQUIRED', 'actual final-suite evidence is missing');
            testReceipt(location, tests, ticket, 'final');
          } else verifyDeliveredChange(location, snapshot, 'verification');
        } else if (check.id === 'pr-policy') fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'supply current real provider votes, policies and PR identity through observe');
        else {
          if (![...DOCUMENT_SENSORS, ...TOOL_SENSORS].includes(check.id)) fail('ASDF_ENGINE_EVIDENCE_UNAVAILABLE', `required deterministic sensor ${check.id} has no configured executor; no pass was inferred`);
          const receipt = checksRun.find(p => (proofValue(location, p) as any)?.kind === 'check'
            && (proofValue(location, p) as any)?.checkId === check.id);
          if (!receipt) fail('ASDF_ENGINE_EVIDENCE_UNAVAILABLE', `required check ${check.id} needs its actual source-bound receipt`);
          admitCheckReceipt(location, receipt, ticket, check.id,
            stage.bindings.sensors.find(s => s.name === check.id)!.provenance.hash, event.outputs);
        }
      }
      if (stage.id === 'delivery' || stage.id === 'close-out') {
        verifyDeliveredChange(location, snapshot);
        verifyExecution(work); governing(work, snapshot, location);
      }
    }
  } else if (event.kind === 'task-effect') {
    Object.assign(admitted, admitTaskEffect(location, snapshot, event.source, proofValue(location, event.source)));
  } else if (event.kind === 'blocker-result') {
    if (!work) fail('ASDF_ENGINE_BINDING', 'a blocker requires actual work');
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'reason', 'workItemId', 'commentId', 'postedAt', 'source'], 'actual blocker publication');
    const source = record(v.source, ['kind', 'id', 'observedAt', 'complete'], 'actual blocker result');
    if (v.schemaVersion !== 2 || v.kind !== 'blocker-publication' || !sameValue(v.subject, snapshot.subject)
      || source.kind !== (work.ref.kind === 'ado' ? 'provider-result' : 'host-result') || !source.id || source.complete !== true
      || !Number.isFinite(Date.parse(source.observedAt)) || !Number.isFinite(Date.parse(v.postedAt))
      || work.ref.kind === 'ado' && (!Number.isSafeInteger(v.workItemId) || v.workItemId <= 0 || !Number.isSafeInteger(v.commentId) || v.commentId <= 0)) fail('ASDF_ENGINE_EVIDENCE', 'record the actual blocker comment/target/cutoff');
    bodyText(v.reason, 'actual blocker reason');
    admitted.legacyProjection = { stage: 'blocked', reason: v.reason, blocker: { reason: v.reason, workItemId: v.workItemId ?? null, commentAt: v.postedAt } };
  } else if (event.kind === 'execution-record') {
    Object.assign(admitted, admitExecutionRecord(location, event, at, proofValue, verifyProof));
  } else if (event.kind === 'work-relation') {
    Object.assign(admitted, admitWorkRelation(location, snapshot, event, proofValue(location, event.source)));
  } else if (event.kind === 'worktree-reservation') {
    if (!work?.repository || work.ref.kind === 'ado' && getItem(work.legacyId!).kind === 'feature') fail('ASDF_ENGINE_REPOSITORY', 'select an actual implementation repository before reserving a worktree');
    const parent = work.ref.kind === 'ado' ? getConfig().worktreeRoot : getLocalConfig()?.worktreeRoot;
    if (!parent || dirname(event.path) !== parent || event.path.length > 13 || stat(event.path)) fail('ASDF_WORKTREE_PATH_TOO_LONG', 'reserve an unused short child of the configured worktree root');
    const root = validateWorkWorktreeLocation(work, event.path);
    const prefix = branchPrefix();
    if (!prefix) fail('ASDF_BRANCH_POLICY', 'configure an explicit user branch prefix');
    const branch = work.ref.kind === 'ado' ? getItem(work.legacyId!).repo.branch : `${prefix}/${work.ref.uuid}`;
    const existing = work.repository.checkout;
    if (existing && existing.codeRoot !== event.path) fail('ASDF_ENGINE_REPOSITORY', 'reconcile the recorded checkout before replacing its reservation');
    admitted.repositoryBinding = { repository: { ...work.repository, checkout: {
      codeRoot: event.path, physicalPath: root, branch, reason: 'Reserved location; not a created checkout', recordedAt: at, head: null,
    } }, source: null };
    admitted.legacyProjection = { stage: work.lifecycle.stage, repo: { worktreePath: event.path } };
  } else if (event.kind === 'checkout-binding') {
    if (!work?.repository) fail('ASDF_CHECKOUT_RECORD', 'select the actual repository before recording a checkout');
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'workKey', 'observed', 'fallback'], 'actual checkout observation');
    const actual = verifyCheckoutCandidate(work, event.path, event.reason);
    if (v.schemaVersion !== 2 || v.kind !== 'checkout-observation' || v.workKey !== work.key || !sameValue(v.observed, actual)) fail('ASDF_CHECKOUT_RECORD', 'checkout result differs from its actual Git observation');
    const repository = { ...work.repository, checkout: { codeRoot: actual.codeRoot, physicalPath: actual.physicalPath,
      branch: actual.branch, head: actual.head, reason: actual.reason, recordedAt: at } };
    admitted.repositoryBinding = { repository, source: event.source };
    admitted.checkout = { path: actual.codeRoot, physicalPath: actual.physicalPath, branch: actual.branch, head: actual.head };
    admitted.legacyProjection = { stage: work.lifecycle.stage, repo: { worktreePath: actual.codeRoot, branch: actual.branch,
      checkoutMode: actual.checkoutMode, sourceFallback: v.fallback ?? null,
      checkoutRecord: { reason: actual.reason, recordedAt: at, head: actual.head } } };
    if (v.fallback) {
      const f = record(v.fallback, ['reason', 'baseRef', 'baseCommit', 'previousBranch', 'previousHead', 'worktreePath'], 'actual source fallback');
      if (work.ref.kind !== 'ado' || actual.checkoutMode !== 'source' || f.reason !== event.reason
        || git(actual.codeRoot, ['rev-parse', '--verify', `refs/remotes/${f.baseRef}^{commit}`]).out.trim() !== f.baseCommit
        || !/^[0-9a-f]{40,64}$/.test(f.previousHead)) fail('ASDF_SOURCE_FALLBACK', 'fallback must retain its actual fetched base and previous checkout result');
    }
    const common = git(actual.codeRoot, ['rev-parse', '--git-common-dir']);
    const config = resolve(actual.codeRoot, common.out.trim(), 'config');
    captureGitMetadata(location, config);
  } else if (event.kind === 'workspace-binding') {
    if (!work || work.ref.kind !== 'ado') fail('ASDF_ENGINE_REPOSITORY', 'numeric item-repo binds an actual configured ADO workspace');
    const repository = resolveWorkRepository(event.workspacePath);
    if (repository.identity.provider !== 'ado') fail('ASDF_ENGINE_REPOSITORY', 'numeric work requires an ADO workspace');
    const state = getItem(work.legacyId!);
    if (state.repo?.worktreePath && state.repo.clonePath !== repository.workspacePath) fail('ASDF_ENGINE_REPOSITORY', 'reconcile the recorded checkout before changing its repository');
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'workKey', 'workspacePath'], 'workspace selection');
    if (v.schemaVersion !== 2 || v.kind !== 'workspace-selection' || v.workKey !== work.key || v.workspacePath !== event.workspacePath) fail('ASDF_ENGINE_REPOSITORY', 'use the actual typed workspace selection');
    admitted.repositoryBinding = { repository, source: event.source };
    const common = git(event.workspacePath, ['rev-parse', '--git-common-dir']);
    const config = resolve(event.workspacePath, common.out.trim(), 'config');
    captureGitMetadata(location, config);
    admitted.legacyProjection = { stage: work.lifecycle.stage, repo: { name: repository.identity.name, org: repository.identity.org,
      project: repository.identity.project, clonePath: repository.workspacePath } };
  } else if (event.kind === 'repository-bind') {
    const request = snapshot.plan.mode === 'request' ? snapshot.plan : null;
    if (request ? request.tracking !== 'local' || request.workspacePath !== null || request.resolvedWork !== null
      : !work || work.ref.kind !== 'local' || work.repository !== null) fail('ASDF_ENGINE_REPOSITORY', 'repository binding is only for unbound local work or its explicit intake request');
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'workspacePath', 'source'], 'repository selection');
    if (v.schemaVersion !== 2 || v.kind !== 'repository-selection' || !sameValue(v.subject, snapshot.subject)
      || v.workspacePath !== event.workspacePath) fail('ASDF_ENGINE_REPOSITORY', 'repository selection differs from its actual scoped request');
    source(v.source, 'user');
    admitted.repositoryBinding = { repository: resolveWorkRepository(event.workspacePath), source: event.source };
    if (request?.selection?.options.delivery === 'pr' && admitted.repositoryBinding.repository.identity.provider !== 'ado') {
      fail('ASDF_ENGINE_DELIVERY', 'selected PR delivery requires the registered ADO repository adapter');
    }
    const common = spawnSync('git', ['-C', event.workspacePath, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
    if (common.status !== 0) fail('ASDF_ENGINE_REPOSITORY', 'cannot verify selected repository Git metadata');
    const directory = resolve(event.workspacePath, common.stdout.trim());
    for (const name of ['config', 'HEAD', 'packed-refs']) {
      const path = join(directory, name);
      if (stat(path)) captureGitMetadata(location, path);
    }
  } else if (event.kind === 'decision') {
    if (snapshot.plan.mode === 'request' && snapshot.plan.intake && ['create', 'select'].includes(event.decision)) {
      const preview = admitIntakePreview(location, snapshot, snapshot.plan.intake.source, true);
      if (!sameValue(preview, snapshot.plan.intake.preview)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'intake preview changed before selection');
    }
    if (event.decision === 'approve') verifyPublishedDesign(location);
    if (event.stageId === 'pr-review' && event.decision === 'approve') {
      const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'questionId', 'targetHash', 'repository',
        'prId', 'head', 'status', 'mergeConflicts', 'build', 'reviewers', 'policies', 'threads', 'source'], 'PR approval');
      const question = snapshot.stages[event.stageId]?.question;
      if (v.schemaVersion !== 2 || v.kind !== 'pr-approval' || !sameValue(v.subject, snapshot.subject)
        || !question || question.id !== v.questionId || question.target.hash !== v.targetHash
        || work?.delivery.mode !== 'pr' || !sameValue(v.repository, work.delivery.repository) || v.prId !== work.delivery.prId
        || v.status !== 'active' || v.mergeConflicts !== false || !['succeeded', 'none'].includes(v.build)
        || !Array.isArray(v.reviewers) || !v.reviewers.length || !Array.isArray(v.policies)
        || !Array.isArray(v.threads) || v.threads.some((t: any) => t.status === 'active')) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'the current real PR votes/policies/build/threads are required; chat cannot supply a vote');
      const observed = record(v.source, ['kind', 'revision', 'observedAt', 'complete'], 'PR provider source');
      if (observed.kind !== 'provider-snapshot' || observed.complete !== true || observed.revision === undefined
        || !Number.isFinite(Date.parse(observed.observedAt))) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'PR reads are incomplete/unidentified');
      if (!votesAndPolicies(v)) fail('ASDF_ENGINE_PR_NOT_READY', 'actual required votes and policies are not ready');
      const execution = verifyExecution(work!);
      if (execution.head !== v.head) fail('ASDF_ENGINE_EVIDENCE_STALE', 'PR approval is not for current checkout HEAD');
      admitted.approvedTarget = approvedPRTarget(work!, snapshot, execution);
      for (const p of question.target.artifacts) verifyArtifact(location, snapshot, p);
      admitted.approvalAt = observed.observedAt;
      return admitted;
    }
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'questionId', 'targetHash', 'decision', 'answer', 'source'], 'human decision');
    if (v.schemaVersion !== 2 || v.kind !== 'human-decision' || !sameValue(v.subject, snapshot.subject) || v.decision !== event.decision) fail('ASDF_ENGINE_HUMAN_SOURCE', 'decision needs an actual matching human source observation');
    const s = source(v.source, 'user');
    const a = snapshot.stages[event.stageId];
    const nativeResponse = admitNativeResponse(location, snapshot, event.stageId, event.decision, s, p => proofValue(location, p));
    const question = event.decision === 'retry' ? nativeResponse : a?.question;
    if ((event.decision !== 'retry' || nativeResponse) && (!question || v.questionId !== question.id || v.targetHash !== question.target.hash)) fail('ASDF_ENGINE_TARGET_CHANGED', 'the answer is not for the current recorded question/content');
    if (a?.state === 'awaiting-input' && event.decision === 'approve') fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'use an information answer, not a nonexistent technical-stage approval');
    if (event.decision === 'retry' && nativeResponse) for (const p of nativeResponse.target.artifacts) verifyProof(location, p);
    else if (event.decision !== 'retry' && a?.question) for (const p of a.question.target.artifacts) verifyArtifact(location, snapshot, p);
    if (work?.ref.kind === 'ado' && ['approve', 'change'].includes(event.decision)) {
      const state = getItem(work.legacyId!);
      if (state.hld?.designDriver === 'shared' || !state.ado?.hldOwned && !(state.kind === 'feature' && state.ado?.hldId === state.id)) fail('ASDF_DESIGN_NOT_OWNED', 'shared designs need the owning provider decision');
      if (inspectDesignFeedback(work.legacyId!).repair || designRevisionBlocks(state)) fail('ASDF_DESIGN_REVISION_PENDING', 'pending feedback prevents approval');
    }
    if (event.decision === 'approve' && Object.values(snapshot.feedbackMarkers).some(m => m.consumedAt === null)) fail('ASDF_DESIGN_REVISION_PENDING', 'resolve the recorded local feedback before approval');
    if (event.stageId === 'pr-review' && event.decision === 'approve') fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'chat cannot supply PR votes/policies');
    admitted.approvalAt = s.observedAt; admitted.answer = bodyText(v.answer, 'recorded answer');
    if (event.decision === 'answer' && a?.question && !a.question.answerSchema && !a.question.choices.includes(admitted.answer)) fail('ASDF_ENGINE_ANSWER', 'the normalized answer is not one of the recorded choices');
  } else if (event.kind === 'pause') {
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'request', 'source'], 'human request');
    if (v.schemaVersion !== 2 || v.kind !== 'human-request' || v.request !== 'pause' || !sameValue(v.subject, snapshot.subject)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'pause needs the actual scoped request');
    source(v.source, 'user');
  } else if (event.kind === 'observation') {
    const raw = proofValue(location, event.source) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('ASDF_ENGINE_OBSERVATION', 'observation source must be a validated record');
    if (raw.kind === 'pr-target-binding') {
      const b = record(raw, ['schemaVersion', 'kind', 'subject', 'repository', 'repositoryId', 'sourceRefName', 'sourceHead',
        'targetRefName', 'targetHead', 'observedAt', 'connectionId', 'original'], 'actual PR source/target binding');
      if (!work || work.delivery.mode !== 'pr' || b.schemaVersion !== 2 || !sameValue(b.subject, snapshot.subject)
        || !sameValue(b.repository, work.delivery.repository) || !Number.isFinite(Date.parse(b.observedAt))
        || typeof b.repositoryId !== 'string' || !b.repositoryId || typeof b.connectionId !== 'string' || !b.connectionId
        || typeof b.targetRefName !== 'string' || !b.targetRefName.startsWith('refs/heads/')
        || !/^[0-9a-f]{40,64}$/.test(b.targetHead)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'actual repository/source/target observations are required before native PR delivery');
      const execution = verifyExecution(work);
      if (b.sourceHead !== execution.head || b.sourceRefName !== `refs/heads/${execution.branch}`
        || b.targetRefName === b.sourceRefName) fail('ASDF_ENGINE_EVIDENCE_STALE', 'actual native PR source differs from the selected checkout');
      const original = proofValue(location, parseProof(b.original)) as any;
      if (original.schemaVersion !== 2 || original.kind !== 'native-pr-target-source' || !sameValue(original.subject, snapshot.subject)
        || original.connection?.id !== b.connectionId || original.connection?.org !== work.delivery.repository.org
        || original.scope?.project !== work.delivery.repository.project) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'PR target binding lost its actual scoped source');
      const captures = [original.call.capture, ...(original.call.sources ?? [])].map((p: unknown) => {
        const proof = parseProof(p);
        return { path: verifyProof(location, proof), value: proofValue(location, proof) as any };
      });
      const values = captures.flatMap(({ path, value: c }) => {
        if (c.schemaVersion !== 2 || c.kind !== 'native-tool-capture' || !sameValue(c.subject, snapshot.subject)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'actual selected tool captures are required');
        let data: any = capturedResultText(path, c.payload);
        try { data = JSON.parse(data); } catch { /* non-JSON native source cannot establish structured target fields */ }
        const strings = (v: any): string[] => typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings)
          : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
        return strings(data);
      });
      if (![b.sourceRefName, b.sourceHead, b.targetRefName, b.targetHead].every(value => values.includes(value))
        || !values.some(value => value === b.repositoryId || value.includes(`/repositories/${b.repositoryId}`))) {
        fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'source/target refs, commits and repository identity must occur in original observations, not metadata');
      }
      if (snapshot.prTarget && work.delivery.prId && (snapshot.prTarget.targetRefName !== b.targetRefName
        || snapshot.prTarget.repositoryId !== b.repositoryId)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'an existing PR stays bound to its actual repository and target branch');
      return { ...admitted, execution, sourceIdentity: `native-pr-target:${event.source.sha256}`, sourceHash: event.source.sha256,
        prTarget: { connectionId: b.connectionId, repositoryId: b.repositoryId,
        sourceRefName: b.sourceRefName, sourceHead: b.sourceHead, targetRefName: b.targetRefName, targetHead: b.targetHead, source: event.source } };
    }
    if (raw.kind === 'host-session-observation') {
      const h = record(raw, ['schemaVersion', 'kind', 'subject', 'nativeSessionId', 'threadId', 'capture'], 'native session association');
      if (!work || h.schemaVersion !== 2 || !sameValue(h.subject, snapshot.subject) || !uuid(h.nativeSessionId)
        || !(h.threadId === null || uuid(h.threadId))) fail('ASDF_SESSION_MAPPING_INVALID', 'bind an actual canonical work and separately observed native identity');
      const capture = proofValue(location, parseProof(h.capture)) as any, payload = capture.payload;
      if (capture.schemaVersion !== 2 || capture.kind !== 'host-session-start' || capture.nativeSessionId !== h.nativeSessionId
        || (payload?.sessionId ?? payload?.session_id) !== h.nativeSessionId || !['startup', 'resume', 'new'].includes(payload?.source)
        || !payload?.cwd || !Number.isFinite(Date.parse(capture.observedAt))) fail('ASDF_SESSION_MAPPING_INVALID', 'association differs from the original captured sessionStart');
      admitted.sourceIdentity = `native-session:${capture.observerId}`; admitted.sourceHash = event.source.sha256;
      admitted.records = [{ path: workArtifactPath(work, 'session', 'host.json'), value: {
        schemaVersion: 2, kind: 'host-session', backend: 'copilot-cli', workKey: work.key,
        nativeSessionId: h.nativeSessionId, threadId: h.threadId,
        source: { kind: 'sessionStart', sessionId: h.nativeSessionId, source: payload.source,
          cwd: payload.cwd, timestamp: capture.observedAt, capture: h.capture },
      } }];
      admitted.legacyProjection = { stage: work.lifecycle.stage };
      return admitted;
    }
    if (raw.kind === 'host-observation') {
      const h = record(raw, ['schemaVersion', 'kind', 'subject', 'stageId', 'attemptId', 'actionId', 'runId', 'role', 'status',
        'observedAt', 'scope', 'inputs', 'outputs', 'head', 'base', 'taskNumber', 'finalMessage'], 'host observation');
      const a = snapshot.stages[h.stageId];
      if (h.schemaVersion !== 2 || !sameValue(h.subject, snapshot.subject) || !a || a.attemptId !== h.attemptId || a.actionId !== h.actionId
        || !['worker', 'reviewer'].includes(h.role) || !['running', 'completed', 'failed', 'awaiting-input'].includes(h.status)
        || !Number.isFinite(Date.parse(h.observedAt)) || !sameValue(h.inputs, a.inputs)) fail('ASDF_ENGINE_OBSERVATION', 'host observation differs from its exact started subject/stage/attempt');
      string(h.runId, 'native host run ID');
      for (const p of proofs(h.outputs)) verifyProof(location, p);
      let identity = h.status;
      if (h.finalMessage) {
        const message = record(h.finalMessage, ['id', 'text'], 'native host message');
        identity = string(message.id, 'native result message ID'); bodyText(message.text, 'original host result');
      } else if (h.status === 'completed') fail('ASDF_ENGINE_OBSERVATION', 'completed host observation needs its actual final result');
      admitted.sourceIdentity = `host:${h.runId}:${identity}`; admitted.sourceHash = event.source.sha256;
      admitted.hostCapture = { runId: h.runId, source: event.source };
      return admitted;
    }
    const v = record(raw, ['schemaVersion', 'kind', 'subject', 'provider', 'target', 'revision', 'observedAt', 'complete', 'signals'], 'provider observation');
    if (v.schemaVersion !== 2 || v.kind !== 'provider-observation' || v.provider !== 'ado' || !sameValue(v.subject, snapshot.subject)
      || !Number.isFinite(Date.parse(v.observedAt)) || typeof v.complete !== 'boolean' || v.revision === undefined) fail('ASDF_ENGINE_OBSERVATION', 'observation requires exact target/revision/time/completeness');
    if (!work || (work.ref.kind === 'ado' ? v.target?.org?.toLowerCase() !== work.ref.org || v.target?.id !== work.ref.id
      : work.delivery.mode !== 'pr' || !sameValue(v.target?.repository, work.delivery.repository) || v.target?.prId !== work.delivery.prId)) fail('ASDF_ENGINE_OBSERVATION', 'provider target differs from selected work/PR');
    admitted.sourceIdentity = canonical({ target: v.target, revision: v.revision }); admitted.sourceHash = event.source.sha256;
    if (!v.complete) return { ...admitted, legacyProjection: { stage: work.lifecycle.stage, infrastructureError: 'Required provider reads were incomplete; no business state was inferred.' } };
    const observationScope = canonical(v.target);
    const previousTime = snapshot.observationTimes?.[observationScope] ?? snapshot.authority?.observedAt;
    if (previousTime && Date.parse(v.observedAt) < Date.parse(previousTime)) return { ...admitted, legacyProjection: { stage: work.lifecycle.stage } };
    admitted.observationTime = { scope: observationScope, value: v.observedAt };
    const state = work.ref.kind === 'ado' ? getItem(work.legacyId!) : {
      stage: work.lifecycle.stage, resumeStage: work.lifecycle.resumeStage, ado: { prId: work.delivery.mode === 'pr' ? work.delivery.prId : null }, hld: {},
    };
    record(v.signals, ['workItem', 'parent', 'hld', 'pr', 'pbis', 'blocker'], 'signals');
    if (work.ref.kind === 'local' && ['workItem', 'parent', 'hld', 'pbis', 'blocker'].some(k => v.signals[k] !== undefined)) fail('ASDF_ENGINE_OBSERVATION', 'local PR observation cannot impersonate numeric work-item signals');
    const signals = structuredClone(v.signals);
    if (signals.pr) {
      const p = record(signals.pr, ['id', 'repository', 'head', 'status', 'reviewers', 'policies', 'build', 'threads', 'mergeConflicts', 'mergeCommit'], 'actual PR snapshot');
      if (work.delivery.mode !== 'pr' || p.id !== work.delivery.prId || !sameValue(p.repository, work.delivery.repository)
        || !['active', 'completed', 'abandoned'].includes(p.status) || !['succeeded', 'failed', 'pending', 'none'].includes(p.build)
        || typeof p.mergeConflicts !== 'boolean' || !Array.isArray(p.threads)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'PR observation must bind its real repository/ID/status');
      const context = verifyExecution(work, false);
      if (p.head !== context.head) fail('ASDF_ENGINE_EVIDENCE_STALE', 'PR source HEAD differs from actual checkout');
      if (p.status === 'completed' && (typeof p.mergeCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(p.mergeCommit))) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'completed PR observation needs its real merge commit');
      const threads = p.threads.map((raw: unknown) => {
        const t = record(raw, ['id', 'status', 'lastComment'], 'PR thread');
        if (!t.id || !['active', 'fixed', 'closed', 'byDesign', 'wontFix', 'unknown'].includes(t.status)) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'invalid actual thread');
        if (t.status === 'active' && !t.lastComment) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'read the actual last comment of active threads');
        if (t.lastComment) {
          const comment = record(t.lastComment, ['id', 'text', 'author'], 'PR comment');
          if (!comment.id) fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'actual comment ID is required');
          string(comment.text, 'actual comment text'); string(comment.author, 'actual comment author');
        }
        return { id: t.id, status: t.status, lastCommentIsAsdf: t.lastComment ? isMarkedComment(t.lastComment.text) : false };
      });
      const ready = p.status === 'active' && votesAndPolicies(p) && ['succeeded', 'none'].includes(p.build) && !p.mergeConflicts && !threads.some((t: any) => t.status === 'active');
      signals.pr = { status: p.status, approved: ready, build: p.build, threads, mergeConflicts: p.mergeConflicts };
      const gate = snapshot.stages['pr-review'];
      if (ready && gate?.state === 'awaiting-approval') {
        const current = prTarget(work, snapshot, context);
        admitted.approvedTarget = approvedPRTarget(work, snapshot, context);
        for (const proof of current.artifacts) verifyArtifact(location, snapshot, proof);
        admitted.event = { ...event, kind: 'decision', decision: 'approve', stageId: 'pr-review', attemptId: gate.attemptId!, actionId: gate.actionId!, source: event.source };
        admitted.approvalAt = v.observedAt;
      }
      if (p.status === 'completed') {
        admitted.pr = { id: p.id, repository: p.repository, sourceHead: p.head, status: 'completed', mergeCommit: p.mergeCommit, source: event.source };
        const effect = Object.values(snapshot.effects).find(e => e.operation === 'merge-pr' && ['prepared', 'uncertain'].includes(e.status));
        if (effect) {
          verifyDeliveredChange(location, snapshot);
          admitted.event = { ...event, kind: 'effect-result', stageId: effect.stageId, attemptId: effect.attemptId, actionId: effect.actionId,
            effectId: effect.effectId, outcome: 'confirmed', returnedId: p.id, source: event.source };
        } else if (snapshot.plan.mode === 'legacy') {
          admitted.plan = { ...snapshot.plan, graphHash: hashContent(canonical({ graph: snapshot.plan.graphHash, pr: admitted.pr })),
            stages: snapshot.plan.stages.filter(s => s.id === 'close-out').map(s => ({ ...s, dependsOn: [] })) };
        }
      }
    }
    if (v.signals.hld && (v.signals.hld.id !== state.ado?.hldId || !Array.isArray(v.signals.hld.comments)
      || v.signals.hld.comments.some((c: any) => !Number.isSafeInteger(c.id) || c.id <= 0))) fail('ASDF_ENGINE_OBSERVATION', 'design observation needs its real target/comment identities');
    let effectiveState = state;
    if (snapshot.pendingFeedback && work.ref.kind === 'ado') {
      const view = inspectDesignFeedback(work.legacyId!);
      const r = view.interaction;
      if (view.repair && r) {
        verifyProof(location, snapshot.pendingFeedback.receipt);
        admitted.feedback = snapshot.pendingFeedback;
        effectiveState = { ...state, hld: { ...state.hld, pendingFeedback: { feedbackId: r.interactionId, target: r.target,
          receivedAt: r.receivedAt, source: 'session', recordedAt: r.status === 'recorded' ? at : null, consumedAt: null, delegatedAt: null } } };
      }
    }
    const t = getTransition(effectiveState, signals, at);
    // PR feedback (a human thread, a failed build or a merge conflict) sends the
    // waiting PR gate to its repair worker, as the pr-feedback stage always did.
    // A lifecycle already recorded as pr-feedback still owes that repair.
    if (signals.pr?.status === 'active' && !signals.pr.approved && snapshot.stages['pr-review']?.state === 'awaiting-approval'
      && (t.stage === 'pr-feedback' || !t.stage && state.stage === 'pr-feedback')) admitted.prRepair = true;
    admitted.designRevising = t.stage === 'answers-received' && t.patch?.hld?.closedAt === null;
    admitted.legacySignals = { reason: t.reason, ...readyIfWaiting(effectiveState, t, signals) };
    if (v.signals.pbis !== undefined) {
      if (work.ref.kind !== 'ado' || state.kind !== 'feature' || !Array.isArray(v.signals.pbis) || !v.signals.pbis.length) fail('ASDF_ENGINE_CHILDREN_REQUIRED', 'child delivery observation needs this actual Feature and a complete nonempty child snapshot');
      const ids: number[] = [];
      let completed = true;
      for (const raw of v.signals.pbis) {
        const child = record(raw, ['id', 'parentId', 'stateCategory'], 'actual Feature child');
        if (!Number.isSafeInteger(child.id) || child.id <= 0 || child.parentId !== work.ref.id || ids.includes(child.id)
          || !['Proposed', 'InProgress', 'Resolved', 'Completed', 'Removed'].includes(child.stateCategory)) fail('ASDF_ENGINE_CHILDREN_REQUIRED', 'verify actual unique child identities/parent relations/categories');
        ids.push(child.id); completed &&= ['Completed', 'Removed'].includes(child.stateCategory);
      }
      const recordedIds = (state.ado?.pbis ?? []).map((child: any) => child.id);
      if (recordedIds.length && (ids.length !== recordedIds.length || recordedIds.some((id: number) => !ids.includes(id)))) {
        fail('ASDF_ENGINE_CHILDREN_REQUIRED', 'refresh every recorded actual child; a subset cannot confirm container readiness');
      }
      admitted.children = { source: event.source, ids, completed };
    }
    if (v.signals.workItem) {
      const own = record(v.signals.workItem, ['id', 'assignedToMe', 'stateCategory', 'parentId'], 'governing observation');
      if (work.ref.kind !== 'ado' || own.id !== work.ref.id || typeof own.assignedToMe !== 'boolean'
        || !['Proposed', 'InProgress', 'Resolved', 'Completed', 'Removed'].includes(own.stateCategory)) {
        fail('ASDF_ENGINE_OBSERVATION', 'governing reads require this exact work identity, assignment and state category');
      }
      if (state.kind === 'task' && own.parentId === undefined) fail('ASDF_ENGINE_OBSERVATION', 'read the actual governing Task parent identity, including null for a standalone Task');
      const governing = observedGoverning(state, signals);
      admitted.authority = { source: event.source, observedAt: v.observedAt, assignedToMe: own.assignedToMe,
        eligible: governing?.active ?? false };
    }
    // Legacy compatibility uses the shared ordering/meaning owner. New routes
    // require their content-bound gate; a legacy approved boolean cannot settle it.
    if (t.stage === 'approved' && snapshot.plan.mode !== 'legacy') fail('ASDF_ENGINE_TARGET_CHANGED', 'bind the provider decision to the current engine design manifest');
    admitted.legacyProjection = t.stage ? { stage: t.stage, reason: t.reason, ...t.patch } : { stage: state.stage };
    if (effectiveState !== state) admitted.legacyProjection = { ...admitted.legacyProjection, stage: 'answers-received',
      hld: { ...effectiveState.hld, ...(admitted.legacyProjection?.hld as object) } };
    const pending = t.patch?.hld?.pendingFeedback;
    if (pending) admitted.feedback = { receipt: event.source, feedbackId: pending.feedbackId, targetHash: hashContent(canonical(pending.target)) };
  } else if (event.kind === 'effect-result') {
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'effectId', 'operation', 'outcome', 'returnedId', 'result', 'source'], 'effect receipt');
    const e = snapshot.effects[event.effectId];
    if (v.schemaVersion !== 2 || v.kind !== 'effect-observation' || !e || v.effectId !== e.effectId
      || v.operation !== e.operation || !sameValue(v.subject, snapshot.subject) || v.outcome !== event.outcome
      || v.returnedId !== event.returnedId) fail('ASDF_ENGINE_EFFECT', 'use a real result/reconciliation for the exact prepared effect');
    record(v.source, ['kind', 'id', 'observedAt', 'complete'], 'effect source');
    if (!['provider-result', 'host-result', 'local-result'].includes(v.source.kind) || !v.source.id
      || v.source.complete !== true || !Number.isFinite(Date.parse(v.source.observedAt))) fail('ASDF_ENGINE_EFFECT', 'effect observation is incomplete or unidentified');
    if (snapshot.plan.mode === 'request' && snapshot.plan.intake) {
      admitIntakeResult(location, snapshot, event, v, admitted);
    } else if (event.outcome === 'confirmed' && e.operation === 'create-local-work') {
      const w = resolveWork(String(event.returnedId));
      if (w.ref.kind !== 'local' || w.title !== e.inputs.title || w.profile !== e.inputs.profile
        || w.delivery.mode !== e.inputs.delivery
        || e.inputs.workspacePath && w.repository?.workspacePath !== e.inputs.workspacePath) fail('ASDF_ENGINE_EFFECT', 'returned local identity differs from the exact creation request');
      admitted.resolvedWork = w.key;
    } else if (event.outcome === 'confirmed' && e.operation === 'create-ado-work') {
      const t = e.inputs.adoTarget as import('./engineTypes.ts').AdoCreationTarget | undefined;
      const r = record(v.result, ['org', 'project', 'id', 'kind', 'type', 'parentId', 'assignee', 'areaPath', 'iterationPath', 'assignedToMe'], 'created ADO work result');
      if (!t || v.source.kind !== 'provider-result' || r.id !== event.returnedId || !Number.isSafeInteger(r.id) || r.id <= 0
        || r.assignedToMe !== true || ['org', 'project', 'kind', 'type', 'parentId', 'assignee', 'areaPath', 'iterationPath'].some(k => r[k] !== (t as any)[k])) fail('ASDF_ENGINE_EFFECT', 'returned provider identity/fields differ from the exact authorized creation');
      const w = resolveWork(`ado:${t.org}:${r.id}`), state = getItem(r.id);
      if (w.title !== e.inputs.title || state.kind !== t.kind || state.type !== t.type || state.project !== t.project || state.ado.parentId !== t.parentId) fail('ASDF_ENGINE_EFFECT', 'the actual tracked result differs from its provider creation');
      admitted.resolvedWork = w.key;
    } else if (event.outcome === 'confirmed' && ['create-pr', 'merge-pr'].includes(e.operation)) {
      if (!work || work.delivery.mode !== 'pr' || v.source.kind !== 'provider-result') fail('ASDF_ENGINE_EFFECT', 'a genuine selected ADO PR provider result is required');
      const r = record(v.result, ['provider', 'repository', 'id', 'sourceHead', 'status', 'mergeCommit',
        'sourceRefName', 'targetRefName', 'targetHead'], 'PR effect result');
      const context = verifyExecution(work);
      verifyDeliveredChange(location, snapshot);
      if (r.provider !== 'ado' || !sameValue(r.repository, work.delivery.repository) || r.id !== event.returnedId
        || !Number.isSafeInteger(r.id) || r.id <= 0 || r.sourceHead !== context.head
        || r.sourceHead !== e.inputs.head || e.operation === 'create-pr' && (r.status !== 'active' || r.mergeCommit !== null)
        || e.operation === 'merge-pr' && (r.id !== work.delivery.prId || r.status !== 'completed'
          || typeof r.mergeCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(r.mergeCommit))) fail('ASDF_ENGINE_EFFECT', 'PR result differs from the prepared repository/HEAD/identity or lacks actual merge completion');
      const binding = e.target.binding as WorkflowSnapshot['prTarget'];
      if (binding) {
        verifyProof(location, binding.source);
        if (binding.sourceHead !== context.head || r.sourceRefName !== binding.sourceRefName
          || r.targetRefName !== binding.targetRefName || r.targetHead !== binding.targetHead) {
          fail('ASDF_ENGINE_EFFECT', 'native PR result differs from its exact observed source/target refs and commits');
        }
      }
      admitted.pr = { id: r.id, repository: r.repository, sourceHead: r.sourceHead, status: r.status, mergeCommit: r.mergeCommit, source: event.source };
    } else if (event.outcome === 'confirmed') fail('ASDF_ENGINE_PROVIDER_ADAPTER_REQUIRED', 'this external operation requires its strict returned-identity adapter; no success is inferred');
  }
  if (event.kind === 'start' && snapshot.plan.mode === 'request' && snapshot.plan.intake) {
    const preview = admitIntakePreview(location, snapshot, snapshot.plan.intake.source, true);
    if (!sameValue(preview, snapshot.plan.intake.preview)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'intake preview changed before action');
  }
  return admitted;
}

function admitIntakePreview(location: EngineLocation, snapshot: WorkflowSnapshot, proof: FileProof, requireRoot: boolean) {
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
export function prepareIntakeEnrollment(location: EngineLocation, snapshot: WorkflowSnapshot): import('./backlogIntake.ts').BacklogItem {
  if (snapshot.plan.mode !== 'request' || !snapshot.plan.intake) fail('ASDF_INTAKE_REQUEST', 'exact intake request required');
  const intake = snapshot.plan.intake, p = admitIntakePreview(location, snapshot, intake.source, false);
  if (!sameValue(p, intake.preview) || !intake.authorized || !intake.returnedId
    || p.recipe[intake.step]?.operation !== 'adopt-ado-work') fail('ASDF_ENGINE_EFFECT_PENDING', 'complete the exact provider recipe before enrollment');
  const candidate = p.existing ?? record(proofValue(location, intake.results.at(-1)!), ['schemaVersion', 'kind', 'subject', 'effectId',
    'operation', 'outcome', 'returnedId', 'result', 'source'], 'confirmed recipe result').result;
  for (const source of intake.results) verifyProof(location, source);
  const r = parseItem(candidate, p.destination);
  matchIntakeItem(p, r, intake.returnedId, p.existing?.parentId ?? p.parent?.id ?? null);
  return r;
}
export function matchIntakeItem(p: import('./backlogIntake.ts').IntakePreview, r: import('./backlogIntake.ts').BacklogItem,
  returnedId: unknown, parentId: number | null): void {
  if (r.id !== returnedId || r.type !== p.type || r.title !== p.title || r.assignee !== p.assignee || !r.assignedToMe
    || r.areaPath !== p.areaPath || r.iterationPath !== p.iterationPath || r.parentId !== parentId
    || Object.entries(p.fields).some(([k, v]) => !sameValue(r.fields[k], v))) {
    fail('ASDF_ENGINE_EFFECT', 'actual owner/fields/relation/ID differs from the authorized recipe step');
  }
}
function admitIntakeResult(location: EngineLocation, snapshot: WorkflowSnapshot,
  event: Extract<EngineEvent, { kind: 'effect-result' }>, value: Record<string, any>, admitted: AdmittedEvent): void {
  const intake = (snapshot.plan as Extract<typeof snapshot.plan, { mode: 'request' }>).intake!;
  const p = admitIntakePreview(location, snapshot, intake.source, false), e = snapshot.effects[event.effectId];
  if (!sameValue(p, intake.preview) || !intake.authorized || !sameValue(e.inputs.preview, intake.source)
    || e.operation !== p.recipe[intake.step]?.operation) fail('ASDF_ENGINE_EFFECT', 'effect is not the exact authorized recipe step');
  if (intake.returnedId !== null && event.returnedId !== intake.returnedId) fail('ASDF_ENGINE_EFFECT', 'reconciliation must use the exact previously returned provider ID');
  if (event.outcome !== 'confirmed') {
    if (event.returnedId !== null && (!Number.isSafeInteger(event.returnedId) || Number(event.returnedId) < 1)) {
      fail('ASDF_ENGINE_EFFECT', 'uncertain provider identities must be actual numeric IDs');
    }
    return;
  }
  const r = parseItem(value.result, p.destination);
  const step = p.recipe[intake.step];
  const parentId = step.operation === 'create-ado-work' ? step.parentId : p.existing?.parentId ?? p.parent?.id ?? null;
  matchIntakeItem(p, r, event.returnedId, parentId);
  if (step.operation === 'adopt-ado-work' ? value.source.kind !== 'local-result' : value.source.kind !== 'provider-result') fail('ASDF_ENGINE_EFFECT', 'recipe result needs its actual provider/local source');
  for (const source of intake.results) verifyProof(location, source);
  if (step.operation === 'adopt-ado-work') {
    const work = resolveWork(`ado:${r.org}:${r.id}`), state = getItem(r.id);
    if (state.project !== r.project || state.kind !== p.kind || state.type !== r.type || state.ado.parentId !== r.parentId
      || work.title !== r.title) fail('ASDF_ENGINE_EFFECT', 'confirmed provider selection differs from the enrolled identity');
    admitted.resolvedWork = work.key;
  }
}
function verifyCloseoutEffects(location: EngineLocation, snapshot: WorkflowSnapshot): void {
  const work = location.work;
  if (work?.ref.kind !== 'ado') return;
  const state = getItem(work.legacyId!);
  const required = new Set<number>([state.id, ...(state.ado?.implIds ?? []),
    ...(state.ado?.reviewId ? [state.ado.reviewId] : []),
    ...(state.ado?.hldOwned && state.ado.hldId !== state.id ? [state.ado.hldId] : [])]);
  let rootSettled = false;
  if (snapshot.authority) {
    const v = proofValue(location, snapshot.authority.source) as any;
    const own = v.kind === 'provider-observation' ? v.signals?.workItem : v.workItem;
    rootSettled = own?.id === state.id && (own.assignedToMe === false || ['Completed', 'Removed'].includes(own.stateCategory));
  }
  for (const id of required) {
    if (id === state.id && rootSettled) continue;
    const result = snapshot.taskEffects?.[String(id)];
    if (!result || result.transport !== 'ado' || result.assignedToMe && !['Completed', 'Removed'].includes(result.stateCategory)) {
      fail('ASDF_ENGINE_TASK_EFFECT_REQUIRED', `record the actual closure or unassigned observation for task/item ${id} through task-effect before close-out`);
    }
    verifyProof(location, result.source);
  }
}
const REPAIR_RUN = 'This change has commits made after it was verified or adopted (a repair); run the repository checks on the current HEAD (engine verify, scope final) before it continues.';
// The one owner of "the change being delivered was verified and reviewed".
// Stages that ran before this work was adopted are absent from its plan and are
// not demanded. Commits after that point (a PR repair) need a fresh final test
// run of the current HEAD; they never need redesign or another self-review.
export function verifyDeliveredChange(location: EngineLocation, snapshot: WorkflowSnapshot, only?: 'verification' | 'self-review'): void {
  const planned = new Set(stagesOf(snapshot.plan).map(s => s.id)), head = verifyExecution(location.work!).head;
  const fresh = freshFinalRun(location, snapshot, head);
  if (only !== 'self-review' && !fresh) {
    if (planned.has('verification')) {
      try { verifyCompletedEvidence(location, snapshot, 'verification'); }
      catch (error) {
        if (error instanceof AsdfError && error.code === 'ASDF_ENGINE_EVIDENCE_STALE') fail('ASDF_ENGINE_TEST_REQUIRED', REPAIR_RUN);
        throw error;
      }
    } else {
      const adopted = adoptedHead(location);
      if (adopted && adopted !== head) fail('ASDF_ENGINE_TEST_REQUIRED', REPAIR_RUN);
    }
  }
  if (only !== 'verification' && planned.has('self-review')) {
    if (!fresh) verifyCompletedEvidence(location, snapshot, 'self-review');
    else if (snapshot.stages['self-review']?.state !== 'completed') fail('ASDF_ENGINE_EVIDENCE_REQUIRED', 'completed self-review evidence is required');
  }
}
// Whether delivery needs a new final run of the current HEAD before it starts.
export function freshRunRequired(location: EngineLocation, snapshot: WorkflowSnapshot): boolean {
  const head = verifyExecution(location.work!, false).head, run = latestDeliveryRun(location, snapshot, head);
  if (run) return run.value.outcome === 'could-not-run';
  if (stagesOf(snapshot.plan).some(s => s.id === 'verification')) {
    const a = snapshot.stages.verification;
    const test = a?.state === 'completed' ? a.evidence.map(p => proofValue(location, p) as any).find(v => v?.kind === 'test-execution') : null;
    return !!test && test.head !== head;
  }
  const adopted = adoptedHead(location);
  return !!adopted && adopted !== head;
}
// The latest final run of this HEAD recorded by a delivery-side stage. The
// verification stage's own run is checked through that completed stage.
function latestDeliveryRun(location: EngineLocation, snapshot: WorkflowSnapshot, head: string) {
  const planned = new Set(stagesOf(snapshot.plan).map(s => s.id));
  for (const t of [...transitions(location)].reverse()) {
    const e = t.event as EngineEvent;
    if (t.status !== 'committed' || e.kind !== 'check-execution' || e.stageId === 'verification' || !planned.has(e.stageId)) continue;
    const value = proofValue(location, e.source) as any;
    if (value?.scope === 'final' && value.head === head) return { proof: e.source, value };
  }
  return null;
}
function freshFinalRun(location: EngineLocation, snapshot: WorkflowSnapshot, head: string): FileProof | null {
  const run = latestDeliveryRun(location, snapshot, head);
  if (!run) return null;
  const v = run.value;
  for (const input of v.inputs ?? []) {
    if (!sameValue(snapshot.artifacts[input.id], input)) fail('ASDF_ENGINE_INPUT_STALE', 'the fresh test run used inputs that have since changed');
  }
  testReceipt(location, run.proof, { schemaVersion: 2, eventId: 'revalidation', subject: snapshot.subject,
    expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan), directiveId: v.actionId, actionId: v.actionId,
    stageId: v.stageId, attemptId: v.attemptId, kind: 'run-stage', inputs: v.inputs, target: null, effect: null }, 'final');
  return run.proof;
}
// HEAD when the engine first started a stage of this workflow: for adopted
// legacy work, the change as it arrived.
function adoptedHead(location: EngineLocation): string | null {
  for (const t of transitions(location)) {
    if (t.status !== 'committed' || (t.event as EngineEvent).kind !== 'start') continue;
    const image = t.images.find(i => i.path.endsWith('workflow.json'));
    const head = image ? (JSON.parse(image.after) as WorkflowSnapshot).execution?.head : null;
    if (head) return head;
  }
  return null;
}
export function verifyCompletedEvidence(location: EngineLocation, snapshot: WorkflowSnapshot, stageId: string): void {
  const a = snapshot.stages[stageId];
  if (!a || a.state !== 'completed') fail('ASDF_ENGINE_EVIDENCE_REQUIRED', `completed ${stageId} evidence is required`);
  for (const p of a.inputs) verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 });
  for (const p of [...a.outputs, ...a.evidence, ...(a.checks ?? [])]) verifyProof(location, { path: p.path, sha256: p.sha256 });
  const ticket: ActionTicket = { schemaVersion: 2, eventId: 'revalidation', subject: snapshot.subject,
    expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan), directiveId: a.actionId!, actionId: a.actionId!,
    stageId, attemptId: a.attemptId!, kind: 'run-stage', inputs: a.inputs, target: null, effect: null };
  if (stageId === 'verification') {
    const test = a.evidence.find(p => (proofValue(location, p) as any)?.kind === 'test-execution');
    if (!test) fail('ASDF_ENGINE_TEST_REQUIRED', 'final verification has no actual test receipt');
    testReceipt(location, test, ticket, 'final');
  } else if (stageId === 'self-review') {
    const review = a.evidence.find(p => (proofValue(location, p) as any)?.kind === 'review');
    if (!review) fail('ASDF_ENGINE_REVIEW_REQUIRED', 'self-review has no actual review receipt');
    reviewReceipt(location, review, ticket, 'self', a.outputs.map(({ path, sha256 }) => ({ path, sha256 })));
  }
  const stage = stagesOf(snapshot.plan).find(s => s.id === stageId)!;
  for (const check of stage.sensors.filter(s => a.checks !== undefined && s.mode === 'blocking' && [...DOCUMENT_SENSORS, ...TOOL_SENSORS].includes(s.id))) {
    const proof = a.checks?.find(p => (proofValue(location, p) as any)?.checkId === check.id);
    if (!proof) fail('ASDF_ENGINE_CHECK_REQUIRED', 'completed stage is missing its actual deterministic check result');
    admitCheckReceipt(location, proof, ticket, check.id, stage.bindings.sensors.find(b => b.name === check.id)!.provenance.hash,
      a.outputs.map(({ path, sha256 }) => ({ path, sha256 })));
  }
}
// Strict normalized sensor seam for Task 6. A verdict without an observed
// executor, exact definition/inputs/outputs and covered evidence is not a pass.
export function admitCheckReceipt(location: EngineLocation, proof: FileProof, ticket: ActionTicket,
  checkId: string, definitionHash: string, outputs: FileProof[]): void {
  const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'subject', 'stageId', 'attemptId', 'actionId',
    'checkId', 'definitionHash', 'inputs', 'outputs', 'head', 'base', 'outcome', 'findings', 'coverage', 'source', 'reason', 'sensorInputs'], 'check receipt');
  if (v.schemaVersion !== 2 || v.kind !== 'check' || v.checkId !== checkId || v.definitionHash !== definitionHash
    || !sameValue(v.subject, ticket.subject) || v.stageId !== ticket.stageId || v.attemptId !== ticket.attemptId
    || v.actionId !== ticket.actionId || !sameValue(v.inputs, ticket.inputs) || !sameValue(v.outputs, outputs)
    || !(v.outcome === 'pass' || v.outcome === 'not-applicable' && TOOL_SENSORS.includes(checkId) && checkId !== 'test')
    || !Array.isArray(v.findings) || v.findings.length || !Array.isArray(v.coverage)) {
    fail('ASDF_ENGINE_CHECK_REQUIRED', `an exact executed ${checkId} receipt is required`);
  }
  const captured = record(v.source, ['kind', 'runId', 'capture'], 'sensor execution source');
  if (captured.kind !== 'sensor-run' || ![...DOCUMENT_SENSORS, ...TOOL_SENSORS].includes(checkId) || definitionHash !== sensorDefinitionHash(checkId)) {
    fail('ASDF_ENGINE_CHECK_REQUIRED', 'a reviewer assertion cannot substitute for deterministic sensor execution');
  }
  const raw = record(proofValue(location, parseProof(captured.capture)), ['schemaVersion', 'kind', 'runId', 'subject', 'stageId', 'attemptId', 'actionId', 'inputs', 'outputs', 'head', 'base', 'sensorInputs', 'result'], 'sensor capture');
  const stage = stagesOf(loadWorkflow(location.work!).snapshot.plan).find(s => s.id === ticket.stageId)!;
  if (raw.schemaVersion !== 2 || raw.kind !== 'sensor-capture' || raw.runId !== captured.runId
    || !sameValue(raw.subject, ticket.subject) || raw.stageId !== ticket.stageId || raw.attemptId !== ticket.attemptId || raw.actionId !== ticket.actionId
    || !sameValue(raw.inputs, ticket.inputs) || !sameValue(raw.outputs, outputs) || raw.head !== v.head || raw.base !== v.base || !sameValue(raw.sensorInputs, v.sensorInputs)) fail('ASDF_ENGINE_CHECK_REQUIRED', 'sensor receipt differs from its exact executor capture');
  const snapshot = loadWorkflow(location.work!).snapshot;
  const context: SensorContext = { work: location.work!, snapshot, ticket, base: v.base, readSet: location.readSet,
    readArtifact: p => verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 }),
    verifyDecision: p => admitSensorDecision(location, p),
    verifyTests: (p, scope) => testReceipt(location, p, ticket, scope ?? (stage.id === 'verification' ? 'final' : 'task')) };
  const actual = evaluateSensors(context, { ...stage, sensors: [{ id: checkId, mode: 'blocking' }] }, v.sensorInputs)[0];
  if (!sameValue(raw.result, actual) || !sameValue({ outcome: v.outcome, findings: v.findings, coverage: v.coverage, reason: v.reason },
    { outcome: actual.outcome, findings: actual.findings, coverage: actual.coverage, reason: actual.reason })) fail('ASDF_ENGINE_CHECK_REQUIRED', 'sensor result/input/target differs from the current actual deterministic evaluation');
  for (const raw of v.coverage) {
    const row = record(raw, ['criterion', 'evidence'], 'check coverage');
    string(row.criterion, 'covered criterion');
    for (const p of proofs(row.evidence)) verifyProof(location, p);
    if (!row.evidence.length) fail('ASDF_ENGINE_CHECK_REQUIRED', 'coverage must name actual observed evidence');
  }
  if (location.work!.repository?.checkout) currentRange(verifyExecution(location.work!, false), v.head, v.base);
}
function captureSensorResults(context: SensorContext, stage: import('./workflowTypes.ts').CompiledStage, inputs: SensorInputs): FileProof[] {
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
export function executeSensorEvidence(work: WorkContext, ticket: ActionTicket, inputs: SensorInputs, base: string): FileProof[] {
  const { snapshot, location } = loadWorkflow(work), stage = stagesOf(snapshot.plan).find(s => s.id === ticket.stageId);
  if (!stage) fail('ASDF_ENGINE_BINDING', 'sensor execution requires the exact active stage');
  return captureSensorResults({ work, snapshot, ticket, base,
    readArtifact: p => verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 }),
    verifyDecision: p => admitSensorDecision(location, p),
    verifyTests: (p, scope) => testReceipt(location, p, ticket, scope ?? (stage.id === 'verification' ? 'final' : 'task')) }, stage, inputs);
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
      return marker ? parseTarget((proofValue(location, marker.receipt) as any).target) : null;
    })()
    ?? (directive.kind === 'ask' ? directive.target : null);
  const candidates = readdirSync(directory).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).map(name => {
    const proof = fingerprint(enginePath(location, 'live-interactions', name));
    const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'feedbackId', 'workKey', 'target', 'receivedAt', 'status', 'consumedAt', 'source'], 'local feedback');
    if (v.schemaVersion !== 2 || v.kind !== 'local-design-feedback' || `${v.feedbackId}.json` !== name
      || v.workKey !== location.work!.key || !['pending', 'recorded'].includes(v.status)
      || !Number.isFinite(Date.parse(v.receivedAt)) || !(v.consumedAt === null || Number.isFinite(Date.parse(v.consumedAt)))) fail('ASDF_ENGINE_FEEDBACK', 'invalid local-keyed feedback receipt');
    source(v.source, 'user');
    return { v, proof, target: parseTarget(v.target) };
  }).filter(({ v, target: t }) => target && sameValue(t, target) && v.consumedAt === null && !snapshot.feedbackMarkers[v.feedbackId]?.consumedAt)
    .sort((a, b) => Date.parse(a.v.receivedAt) - Date.parse(b.v.receivedAt) || a.v.feedbackId.localeCompare(b.v.feedbackId));
  const current = candidates.at(-1);
  if (!current) return { pending: null, repair: false };
  const pending = { feedbackId: current.v.feedbackId, receipt: current.proof, targetHash: current.target.hash };
  return { pending, repair: snapshot.feedbackMarkers[current.v.feedbackId] === undefined };
}
