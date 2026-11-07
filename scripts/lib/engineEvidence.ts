import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { canonical, hashContent } from './harness.ts';
import { inside, physical, atomicJson, stat } from './localState.ts';
import { workArtifactPath, resolveWork, resolveWorkRepository, internalWorkStore, type WorkContext } from './work.ts';
import { workCodePath, workExecutionContext, requireBaseline, type WorkExecutionContext } from './execution.ts';
import { planTaskNumbers, runVerificationCommand } from './sdd.ts';
import { getItem } from './itemStore.ts';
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
import { fail, git } from './util.ts';
import { bodyText, digest, parseProof, parseTarget, proofs, record, string, type ActionTicket, type ArtifactProof, type EngineEvent,
  type FileProof, type WorkflowSnapshot } from './engineTypes.ts';
import { parseDisplayPatch, parseCapturedUser } from './engineTypes.ts';
import { graphHash, nextFromSnapshot, sameValue, stagesOf, targetFor, type AdmittedEvent } from './engineTransitions.ts';
import { enginePath, type EngineLocation } from './engineStore.ts';

export function fingerprint(path: string): FileProof {
  return { path, sha256: hashContent(readFileSync(path, 'utf8')) };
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
  head: string, base: string, outputs: FileProof[], result: Record<string, unknown>, taskNumber?: number): void {
  const v = record(proofValue(location, parseProof(captured.capture)), ['schemaVersion', 'kind', 'subject', 'stageId', 'attemptId',
    'actionId', 'runId', 'role', 'status', 'observedAt', 'scope', 'inputs', 'outputs', 'head', 'base', 'taskNumber', 'finalMessage'], 'captured host result');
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
function currentRange(context: WorkExecutionContext, head: unknown, base: unknown): void {
  if (head !== context.head || typeof base !== 'string' || !/^[0-9a-f]{40,64}$/.test(base)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'receipt must bind the current checkout HEAD and exact range');
  // workCodePath reuses the repository/path owner; Git ancestry is checked
  // through taskDone at execution and again here for both provider modes.
  const r = spawnSync('git', ['-C', context.codeRoot, 'merge-base', '--is-ancestor', base, context.head], { encoding: 'utf8' });
  if (r.status !== 0) fail('ASDF_ENGINE_EVIDENCE_STALE', 'receipt base is not an ancestor of the current checkout HEAD');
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
  currentRange(verifyExecution(location.work!, scope !== 'design'), v.head, v.base);
  runCapture(location, captured, ticket, scope, v.head, v.base, outputs,
    { verdict: v.verdict, findings: v.findings, report: readFileSync(reportPath, 'utf8') }, v.taskNumber);
}
function testReceipt(location: EngineLocation, proof: FileProof, ticket: ActionTicket, scope: 'task' | 'final'): void {
  const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'runId', 'subject', 'stageId', 'attemptId', 'actionId', 'scope',
    'head', 'base', 'codeRoot', 'branch', 'taskNumber', 'policy', 'runs'], 'test receipt');
  const context = verifyExecution(location.work!);
  string(v.runId, 'actual test run identity');
  if (v.schemaVersion !== 2 || v.kind !== 'test-execution' || v.scope !== scope || !sameValue(v.subject, ticket.subject)
    || v.stageId !== ticket.stageId || v.attemptId !== ticket.attemptId || v.actionId !== ticket.actionId
    || v.codeRoot !== context.codeRoot || v.branch !== context.branch || !Number.isSafeInteger(v.taskNumber) || v.taskNumber <= 0
    || !Array.isArray(v.runs) || !v.runs.length) fail('ASDF_ENGINE_TEST_REQUIRED', 'actual task/final command receipts for this exact attempt are required');
  currentRange(context, v.head, v.base);
  const policy = checkPolicy(context);
  location.readSet?.set(policy.source.path, policy.source.sha256);
  if (!sameValue(v.policy, policy)) fail('ASDF_ENGINE_EVIDENCE_STALE', 'repository verification commands/configuration changed');
  if (scope === 'final' && !sameValue(v.runs.map((r: any) => r.command), policy.commands)) fail('ASDF_ENGINE_TEST_REQUIRED', 'final verification must run every applicable repository check');
  for (const raw of v.runs) {
    const r = record(raw, ['command', 'exitCode', 'recorded', 'log', 'knownFailure'], 'command receipt');
    if (!policy.commands.includes(r.command) || r.recorded !== true || !Number.isInteger(r.exitCode)) fail('ASDF_ENGINE_TEST_REQUIRED', 'test command was not an applicable completed repository check');
    const log = readFileSync(verifyProof(location, parseProof(r.log)), 'utf8');
    if (!log.startsWith(`$ ${r.command}\n`) || !log.includes(`Exit code: ${r.exitCode}\n`)) fail('ASDF_ENGINE_TEST_REQUIRED', 'the actual command/exit result is absent from its log');
    if (r.exitCode !== 0) {
      const baseline = requireBaseline(context);
      if (baseline.passed || typeof r.knownFailure !== 'string' || !r.knownFailure.trim()) fail('ASDF_ENGINE_TEST_REQUIRED', 'a new test failure cannot be accepted as a pass');
      const baselineLog = readFileSync(workArtifactPath(location.work!, String(baseline.log)), 'utf8');
      if (!baselineLog.includes(r.knownFailure) || !log.includes(r.knownFailure)) fail('ASDF_ENGINE_TEST_REQUIRED', 'known failure must match the actual baseline and current failure');
    }
  }
}
// Task 6 may extend this with source-bound non-Node repository policies. A
// missing policy is explicit, never permission to treat one focused test as final.
export function checkPolicy(context: WorkExecutionContext): { source: FileProof; commands: string[] } {
  const path = workCodePath(resolveWork(context.workKey), 'package.json').path;
  let v: any;
  try { v = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { fail('ASDF_ENGINE_CHECK_POLICY', `missing/invalid repository package.json policy: ${(error as Error).message}`); }
  if (!v.scripts || typeof v.scripts.test !== 'string' || !v.scripts.test.trim()) fail('ASDF_ENGINE_CHECK_POLICY', 'repository final-test policy is missing');
  const names = ['build', 'test', 'lint', 'typecheck'].filter(k => typeof v.scripts[k] === 'string' && v.scripts[k].trim());
  return { source: fingerprint(path), commands: names.map(k => k === 'test' ? 'npm test' : `npm run ${k}`) };
}
// Executes real existing SDD checks outside the short guard and publishes a
// strict result envelope. This creates test proof, never lifecycle advancement.
export function executeTestEvidence(work: WorkContext, ticket: ActionTicket, scope: 'task' | 'final', taskNumber: number, base: string): FileProof {
  if (!sameValue(ticket.subject, { kind: 'work', key: work.key }) || !['task', 'final'].includes(scope)
    || !Number.isSafeInteger(taskNumber) || taskNumber <= 0) fail('ASDF_ENGINE_BINDING', 'exact work/attempt/test scope is required');
  const context = verifyExecution(work), policy = checkPolicy(context), runs = [], runId = randomUUID();
  currentRange(context, context.head, base);
  for (const command of scope === 'final' ? policy.commands : policy.commands.filter(c => c === 'npm test')) {
    const copy = workArtifactPath(work, 'evidence', `${ticket.attemptId}-${scope}-${runId}-${runs.length}-test.log`);
    const r = runVerificationCommand(work, base, command, copy);
    runs.push({ command, exitCode: r.exitCode, recorded: r.recorded, log: fingerprint(copy) });
    if (r.exitCode !== 0 || !r.recorded) fail('ASDF_ENGINE_TEST_FAILED', `required command failed: ${command}; inspect ${copy}`);
  }
  const after = verifyExecution(work);
  if (after.head !== context.head) fail('ASDF_ENGINE_EVIDENCE_STALE', 'test commands changed checkout HEAD');
  const receipt = workArtifactPath(work, 'evidence', `${ticket.attemptId}-${scope}-${runId}-tests.json`);
  atomicJson(receipt, { schemaVersion: 2, kind: 'test-execution', runId, subject: ticket.subject, stageId: ticket.stageId,
    attemptId: ticket.attemptId, actionId: ticket.actionId, scope, head: context.head, base, codeRoot: context.codeRoot,
    branch: context.branch, taskNumber, policy, runs });
  return fingerprint(receipt);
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
function verifyPRTarget(work: WorkContext, snapshot: WorkflowSnapshot, context: WorkExecutionContext): void {
  const stage = stagesOf(snapshot.plan).find(s => s.id === 'pr-review');
  const question = snapshot.stages['pr-review']?.question;
  if (!stage || !question || !sameValue(question.target, targetFor(stage, { ...snapshot, execution: context }, work))) {
    fail('ASDF_ENGINE_EVIDENCE_STALE', 'the recorded PR question differs from the current content/HEAD target; reconcile that revision before approval');
  }
}
export function admitEvent(location: EngineLocation, snapshot: WorkflowSnapshot, event: EngineEvent, at: string): AdmittedEvent {
  const admitted: AdmittedEvent = { event, at };
  if (event.kind === 'decision' && event.decision === 'approve' && snapshot.pendingFeedback) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile the original receipt-only feedback before approving');
  if (snapshot.observedChanges.length && ['start', 'decision', 'stage-result'].includes(event.kind)) {
    fail('ASDF_ENGINE_INPUT_STALE', 'adopt the exact changed artifact revision before completing/approving this action');
  }
  if (event.kind === 'plan-revision' || event.kind === 'resume' || event.kind === 'feedback-reconcile') return admitted;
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
      verifyExecution(work, event.stageId !== 'checkout'); verifyFacts(location, snapshot);
      if (event.stageId !== 'checkout') governing(work, snapshot, location);
      if (['delivery', 'close-out', 'merge', 'pr-review'].includes(event.stageId)) {
        verifyCompletedEvidence(location, snapshot, 'verification'); verifyCompletedEvidence(location, snapshot, 'self-review');
      }
    }
    if (event.kind === 'start' && event.stageId === 'planning') governing(work, snapshot, location);
    if (event.kind === 'start') {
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
  if (event.kind === 'display-update') {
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
    const expected = stage.produces.filter(o => o.type !== 'approval');
    admitted.outputs = event.outputs.map(p => {
      const path = verifyProof(location, p), o = expected.find(o => workArtifactPath(work, o.path) === path);
      if (!o) fail('ASDF_ENGINE_OUTPUT', 'result contains an undeclared output path');
      return { ...p, path, id: o.id, type: o.type };
    });
    if (new Set(admitted.outputs.map(o => o.id)).size !== admitted.outputs.length) fail('ASDF_ENGINE_OUTPUT', 'duplicate output');
    if (['complete', 'ready-for-approval'].includes(event.outcome)) {
      if (expected.some(o => !admitted.outputs!.some(p => p.id === o.id))) fail('ASDF_ENGINE_OUTPUT', 'required output artifact is missing');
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
      const checks = stage.sensors.filter(s => s.mode === 'blocking');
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
            verifyCompletedEvidence(location, snapshot, 'self-review');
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
          } else verifyCompletedEvidence(location, snapshot, 'verification');
        } else if (check.id === 'pr-policy') fail('ASDF_ENGINE_PR_PROOF_REQUIRED', 'supply current real provider votes, policies and PR identity through observe');
        else {
          if (check.id !== 'acceptance') fail('ASDF_ENGINE_EVIDENCE_UNAVAILABLE', `required deterministic sensor ${check.id} needs its actual Task 6 executor/receipt adapter; a reviewer assertion is not sensor execution`);
          const receipt = event.evidence.find(p => (proofValue(location, p) as any)?.kind === 'check'
            && (proofValue(location, p) as any)?.checkId === check.id);
          if (!receipt) fail('ASDF_ENGINE_EVIDENCE_UNAVAILABLE', `required check ${check.id} needs its actual source-bound receipt`);
          admitCheckReceipt(location, receipt, ticket, check.id,
            stage.bindings.sensors.find(s => s.name === check.id)!.provenance.hash, event.outputs);
        }
      }
      if (stage.id === 'delivery' || stage.id === 'close-out') {
        verifyCompletedEvidence(location, snapshot, 'verification'); verifyCompletedEvidence(location, snapshot, 'self-review');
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
    location.readSet?.set(config, fingerprint(config).sha256);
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
    location.readSet?.set(config, fingerprint(config).sha256);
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
      if (stat(path)) location.readSet?.set(path, fingerprint(path).sha256);
    }
  } else if (event.kind === 'decision') {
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
      verifyPRTarget(work!, snapshot, execution);
      for (const p of question.target.artifacts) verifyArtifact(location, snapshot, p);
      admitted.approvalAt = observed.observedAt;
      return admitted;
    }
    const v = record(proofValue(location, event.source), ['schemaVersion', 'kind', 'subject', 'questionId', 'targetHash', 'decision', 'answer', 'source'], 'human decision');
    if (v.schemaVersion !== 2 || v.kind !== 'human-decision' || !sameValue(v.subject, snapshot.subject) || v.decision !== event.decision) fail('ASDF_ENGINE_HUMAN_SOURCE', 'decision needs an actual matching human source observation');
    const s = source(v.source, 'user');
    const a = snapshot.stages[event.stageId];
    if (event.decision !== 'retry' && (!a?.question || v.questionId !== a.question.id || v.targetHash !== a.question.target.hash)) fail('ASDF_ENGINE_TARGET_CHANGED', 'the answer is not for the current recorded question/content');
    if (a?.state === 'awaiting-input' && event.decision === 'approve') fail('ASDF_ENGINE_APPROVAL_REQUIRED', 'use an information answer, not a nonexistent technical-stage approval');
    if (a?.question) for (const p of a.question.target.artifacts) verifyArtifact(location, snapshot, p);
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
        verifyPRTarget(work, snapshot, context);
        for (const proof of gate.question!.target.artifacts) verifyArtifact(location, snapshot, proof);
        admitted.event = { ...event, kind: 'decision', decision: 'approve', stageId: 'pr-review', attemptId: gate.attemptId!, actionId: gate.actionId!, source: event.source };
        admitted.approvalAt = v.observedAt;
      }
      if (p.status === 'completed') {
        admitted.pr = { id: p.id, repository: p.repository, sourceHead: p.head, status: 'completed', mergeCommit: p.mergeCommit, source: event.source };
        const effect = Object.values(snapshot.effects).find(e => e.operation === 'merge-pr' && ['prepared', 'uncertain'].includes(e.status));
        if (effect) {
          verifyCompletedEvidence(location, snapshot, 'verification'); verifyCompletedEvidence(location, snapshot, 'self-review');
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
    if (event.outcome === 'confirmed' && e.operation === 'create-local-work') {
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
      const r = record(v.result, ['provider', 'repository', 'id', 'sourceHead', 'status', 'mergeCommit'], 'PR effect result');
      const context = verifyExecution(work);
      verifyCompletedEvidence(location, snapshot, 'verification'); verifyCompletedEvidence(location, snapshot, 'self-review');
      if (r.provider !== 'ado' || !sameValue(r.repository, work.delivery.repository) || r.id !== event.returnedId
        || !Number.isSafeInteger(r.id) || r.id <= 0 || r.sourceHead !== context.head
        || r.sourceHead !== e.inputs.head || e.operation === 'create-pr' && (r.status !== 'active' || r.mergeCommit !== null)
        || e.operation === 'merge-pr' && (r.id !== work.delivery.prId || r.status !== 'completed'
          || typeof r.mergeCommit !== 'string' || !/^[0-9a-f]{40,64}$/.test(r.mergeCommit))) fail('ASDF_ENGINE_EFFECT', 'PR result differs from the prepared repository/HEAD/identity or lacks actual merge completion');
      admitted.pr = { id: r.id, repository: r.repository, sourceHead: r.sourceHead, status: r.status, mergeCommit: r.mergeCommit, source: event.source };
    } else if (event.outcome === 'confirmed') fail('ASDF_ENGINE_PROVIDER_ADAPTER_REQUIRED', 'this external operation requires its strict returned-identity adapter; no success is inferred');
  }
  return admitted;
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
export function verifyCompletedEvidence(location: EngineLocation, snapshot: WorkflowSnapshot, stageId: string): void {
  const a = snapshot.stages[stageId];
  if (!a || a.state !== 'completed') fail('ASDF_ENGINE_EVIDENCE_REQUIRED', `completed ${stageId} evidence is required`);
  for (const p of a.inputs) verifyArtifact(location, snapshot, { path: p.path, sha256: p.sha256 });
  for (const p of [...a.outputs, ...a.evidence]) verifyProof(location, { path: p.path, sha256: p.sha256 });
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
}
// Strict normalized sensor seam for Task 6. A verdict without an observed
// executor, exact definition/inputs/outputs and covered evidence is not a pass.
export function admitCheckReceipt(location: EngineLocation, proof: FileProof, ticket: ActionTicket,
  checkId: string, definitionHash: string, outputs: FileProof[]): void {
  const v = record(proofValue(location, proof), ['schemaVersion', 'kind', 'subject', 'stageId', 'attemptId', 'actionId',
    'checkId', 'definitionHash', 'inputs', 'outputs', 'head', 'base', 'outcome', 'findings', 'coverage', 'source'], 'check receipt');
  if (v.schemaVersion !== 2 || v.kind !== 'check' || v.checkId !== checkId || v.definitionHash !== definitionHash
    || !sameValue(v.subject, ticket.subject) || v.stageId !== ticket.stageId || v.attemptId !== ticket.attemptId
    || v.actionId !== ticket.actionId || !sameValue(v.inputs, ticket.inputs) || !sameValue(v.outputs, outputs)
    || v.outcome !== 'pass' || !Array.isArray(v.findings) || v.findings.length || !Array.isArray(v.coverage) || !v.coverage.length) {
    fail('ASDF_ENGINE_CHECK_REQUIRED', `an exact executed ${checkId} receipt is required`);
  }
  const captured = source(v.source, 'reviewer');
  for (const raw of v.coverage) {
    const row = record(raw, ['criterion', 'evidence'], 'check coverage');
    string(row.criterion, 'covered criterion');
    for (const p of proofs(row.evidence)) verifyProof(location, p);
    if (!row.evidence.length) fail('ASDF_ENGINE_CHECK_REQUIRED', 'coverage must name actual observed evidence');
  }
  currentRange(verifyExecution(location.work!), v.head, v.base);
  runCapture(location, captured, ticket, `check:${checkId}`, v.head, v.base, outputs,
    { outcome: v.outcome, findings: v.findings, coverage: v.coverage });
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
