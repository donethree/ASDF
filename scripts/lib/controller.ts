// One bounded action per invocation. Routing and admission stay in the engine;
// the host executes the selected instructions and returns its actual result.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runEngine, loadWorkflow } from './engine.ts';
import { fingerprint, verifyProof, verifyArtifact, designReviewContext, admitTestReceipt } from './engineEvidence.ts';
import { requestLocation, workLocation, readSnapshot, readTransition, enginePath } from './engineStore.ts';
import { atomicJson, atomicText } from './localState.ts';
import { contextPath } from './settings.ts';
import { workExecutionContext } from './execution.ts';
import { resolveWork } from './work.ts';
import { adoptIntake, executeLocalIntake, intakeRoots } from './backlogIntake.ts';
import { canonical, hashContent } from './harness.ts';
import { AsdfError, fail } from './util.ts';
import { record, parseSubject, parseProof, proofs, string, bodyText, type ActionTicket, type Directive,
  type EngineEvent, type FileProof, type Subject } from './engineTypes.ts';
import type { WorkExecutionContext } from './execution.ts';
import type { ResolvedBinding } from './workflowTypes.ts';
import { intakeBridge, providerEffectBridge, type McpRuntime } from './providerBridge.ts';
import { FACT_NAMES } from './harness.ts';
import { handoffSession, type SessionHost } from './sessionResume.ts';
import { prepareLocalPRWait, readLocalPRWatch, localPRWatchActions, enterLocalPRCheck, finishLocalPRCheck,
  validateLocalPRResume, type LocalPRTarget } from './localPRWatch.ts';
import type { LiveKey } from './liveWatch.ts';
import { findRepoSkills } from './repoSkills.ts';
import { graphHash } from './engineTransitions.ts';

type RunDirective = Extract<Directive, { kind: 'run-stage' }>;
export interface Invocation {
  schemaVersion: 2; kind: 'controller-invocation'; directive: RunDirective; ticket: ActionTicket;
  cli: { executable: string; script: string };
  context: { kind: string; name: string; path: string; sha256: string; text: string }[];
  execution: WorkExecutionContext | null; base: string | null;
}
export interface HostReturn {
  text: string; nativeRunId?: string; nativeMessageId?: string;
}
export interface StageReturn {
  outcome: 'complete' | 'ready-for-approval' | 'input-required' | 'failed' | 'skip';
  outputs: FileProof[]; evidence: FileProof[]; indexes: FileProof[]; tasks?: number[];
  question?: Extract<EngineEvent, { kind: 'stage-result' }>['question'];
  failure?: Extract<EngineEvent, { kind: 'stage-result' }>['failure']; reason?: string;
}
export interface ControllerHost {
  provider?: McpRuntime;
  session?: SessionHost;
  observation?: (subject: Subject) => Promise<{ original: unknown; observation: unknown; nativeCallId?: string }>;
  readPR?: (workKey: string, key: LiveKey, target: LocalPRTarget) => Promise<{ engineObservation: unknown; watchObservation: unknown }>;
  executeInstructions?: (invocation: Invocation) => Promise<HostReturn>;
  workers?: Record<string, (invocation: Invocation) => Promise<HostReturn>>;
  skills?: Record<string, (invocation: Invocation) => Promise<void>>;
  review?: (invocation: Invocation, request: { scope: 'design' | 'task' | 'self'; taskNumber?: number;
    head: string | null; base: string | null; outputs: FileProof[] }) => Promise<HostReturn>;
  effect?: (invocation: Invocation, reconcile: boolean) => Promise<FileProof>;
  effects?: Record<string, (invocation: Invocation, reconcile: boolean) => Promise<FileProof>>;
}
function location(subject: Subject) {
  return subject.kind === 'work' ? workLocation(resolveWork(subject.key)) : requestLocation(subject.id);
}
function flags(subject: Subject): string[] { return subject.kind === 'work' ? ['-Work', subject.key] : ['-Request', subject.id]; }
function engine(operation: string, subject: Subject, input?: unknown): any {
  const file = input === undefined ? null : enginePath(location(subject), 'engine', 'controller', `command-${randomUUID()}.json`);
  if (file) atomicJson(file, input);
  const r = runEngine([operation, ...(file ? ['-File', file] : flags(subject))]);
  const value = JSON.parse(r.output);
  if (r.exitCode) throw Object.assign(new AsdfError(value.error, value.message), value);
  return value;
}
function bind(ticket: ActionTicket, kind: EngineEvent['kind'], fields: object, suffix: string): EngineEvent {
  const { subject, expectedRevision, graphHash, stageId, attemptId, actionId } = ticket;
  return { schemaVersion: 2, eventId: `${actionId}:${suffix}`, subject, expectedRevision, graphHash, stageId, attemptId,
    actionId, kind, ...fields } as EngineEvent;
}
function pathFor(subject: Subject, actionId: string, name: string) {
  return enginePath(location(subject), 'engine', 'controller', hashContent(actionId), name);
}
function immutableJson(path: string, value: unknown) {
  if (existsSync(path)) {
    if (canonical(JSON.parse(readFileSync(path, 'utf8'))) !== canonical(value)) fail('ASDF_CONTROLLER_REPLAY', 'retained source/result already has another meaning; preserve it and capture the actual new decision');
  } else atomicJson(path, value);
}
function saved(subject: Subject, actionId: string): Invocation {
  const value = JSON.parse(readFileSync(pathFor(subject, actionId, 'invocation.json'), 'utf8')) as Invocation;
  if (value.kind !== 'controller-invocation' || value.schemaVersion !== 2 || canonical(value.ticket.subject) !== canonical(subject)
    || value.ticket.actionId !== actionId) fail('ASDF_CONTROLLER_CAPTURE', 'invocation identity differs');
  return value;
}
function loadContext(d: RunDirective): Invocation['context'] {
  const l = location(d.subject), contents: Invocation['context'] = [];
  for (const binding of d.bindings ? [d.bindings.agent, ...d.bindings.skills, ...d.bindings.instructions] : []) {
    if (!binding.path) continue;
    const p = fingerprint(binding.path);
    if (p.sha256 !== binding.provenance.hash) fail('ASDF_ENGINE_CONTEXT', 'selected instructions changed');
    contents.push({ kind: binding.kind, name: binding.name, ...p, text: readFileSync(p.path, 'utf8') });
  }
  if (d.context) {
    const snapshot = loadWorkflow(resolveWork(d.context.key)).snapshot;
    for (const input of d.inputs) {
      const path = verifyArtifact(l, snapshot, input);
      contents.push({ kind: 'input', name: input.id, ...input, path, text: readFileSync(path, 'utf8') });
    }
    const workspace = d.context.repository?.workspacePath;
    if (workspace) {
      for (const name of ['README.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', join('.github', 'copilot-instructions.md')]) {
        const path = join(workspace, name);
        if (existsSync(path)) contents.push({ kind: 'repository-instruction', name, ...fingerprint(path), text: readFileSync(path, 'utf8') });
      }
      for (const lane of ['worktree', 'build', 'test', 'review'] as const) for (const skill of findRepoSkills(workspace, lane)) {
        const path = skill.path;
        contents.push({ kind: `repository-${lane}`, name: skill.name, ...fingerprint(path), text: readFileSync(path, 'utf8') });
      }
    }
  }
  for (const rule of d.rules?.rules ?? []) {
    contents.push({ kind: 'rule', name: rule.id, ...rule.source, text: rule.text });
  }
  return contents;
}
export function prepareController(subject: Subject, base?: string): any {
  const d: Directive = engine('next', subject);
  if (d.kind !== 'run-stage' && d.kind !== 'ask') return { status: d.kind, directive: d };
  // Load before start so unreadable context never leaves an unobserved worker.
  const context = d.kind === 'run-stage' ? loadContext(d) : [];
  if (d.kind === 'run-stage' && d.context) for (const output of d.outputs.filter(o => o.id === 'scope')) {
    const l = location(subject), outputPath = enginePath(l, output.path);
    if (!existsSync(outputPath)) continue;
    const bytes = readFileSync(outputPath), proof = fingerprint(outputPath);
    const history = enginePath(l, 'evidence', 'history', `${output.id}-${proof.sha256}.bytes`);
    if (!existsSync(history)) {
      mkdirSync(dirname(history), { recursive: true });
      writeFileSync(history, bytes, { flag: 'wx' });
    }
    if (fingerprint(history).sha256 !== proof.sha256) fail('ASDF_CONTROLLER_HISTORY', 'retained provider snapshot bytes differ');
    const envelope = history.replace(/\.bytes$/, '.json');
    if (!existsSync(envelope)) atomicJson(envelope, { schemaVersion: 2, kind: 'artifact-history', subject,
      original: proof, preserved: fingerprint(history), observedAt: new Date().toISOString() });
    context.push({ kind: 'historical-provider-snapshot', name: output.id, ...fingerprint(history), text: bytes.toString('utf8') });
  }
  const started = engine('start', subject, d.ticket);
  if (started.directive?.kind === 'reconcile') return { status: 'reconcile', directive: started.directive };
  if (d.kind === 'ask') return { status: 'question', directive: d, ticket: started.ticket,
    ...(d.stageId === 'tracking-choice' ? { roots: intakeRoots() } : {}) };
  const work = d.context ? resolveWork(d.context.key) : null;
  const execution = work?.repository?.checkout ? workExecutionContext(work) : null;
  const reviewSource = work && d.stageId === 'design-review' ? designReviewContext(work) : null;
  for (const path of execution ? [...execution.instructions.root, ...execution.instructions.scoped] : []) {
    context.push({ kind: execution!.instructions.scoped.includes(path) ? 'repository-scoped-candidate' : 'repository-instruction',
      name: path, ...fingerprint(path), text: readFileSync(path, 'utf8') });
  }
  const invocation: Invocation = { schemaVersion: 2, kind: 'controller-invocation', directive: d, ticket: started.ticket,
    cli: { executable: process.execPath, script: join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'asdf.js') },
    context, execution, base: base ?? execution?.head ?? reviewSource?.head ?? null };
  const path = pathFor(subject, d.ticket.actionId, 'invocation.json');
  atomicJson(path, invocation);
  return { status: 'prepared', invocation, proof: fingerprint(path), invocationFile: path,
    captureMarker: `ASDF_RESULT_CAPTURE=${JSON.stringify({ subject, actionId: d.ticket.actionId, lane: 'worker' })}` };
}
function hostResult(subject: Subject, actionId: string, lane: string, value: HostReturn): FileProof {
  const v = record(value, ['text', 'nativeRunId', 'nativeMessageId'], 'host returned result');
  bodyText(v.text, 'actual returned text');
  if (v.nativeRunId !== undefined) string(v.nativeRunId, 'native run identity');
  if (v.nativeMessageId !== undefined) string(v.nativeMessageId, 'native message identity');
  const path = pathFor(subject, actionId, `${lane}.return.json`);
  if (existsSync(path)) fail('ASDF_CONTROLLER_REPLAY', 'a captured result already exists; reconcile it instead of executing again');
  atomicJson(path, { schemaVersion: 2, kind: 'controller-host-return', observedAt: new Date().toISOString(),
    observerId: randomUUID(), result: value });
  return fingerprint(path);
}
function decodeReturn(subject: Subject, proof: FileProof) {
  const raw = JSON.parse(readFileSync(verifyProof(location(subject), proof), 'utf8'));
  if (raw.schemaVersion !== 2 || raw.kind !== 'controller-host-return') fail('ASDF_CONTROLLER_CAPTURE', 'use the actual captured return');
  return raw as { observedAt: string; observerId: string; result: HostReturn };
}
function reviewReceipt(invocation: Invocation, scope: 'design' | 'task' | 'self', outputs: FileProof[], proof: FileProof, taskNumber?: number) {
  const t = invocation.ticket, observed = decodeReturn(t.subject, proof), result = JSON.parse(observed.result.text);
  record(result, ['verdict', 'findings', 'report'], 'selected reviewer return');
  if (!Array.isArray(result.findings)) fail('ASDF_CONTROLLER_CAPTURE', 'review findings must be an array');
  const lane = `review-${scope}-${taskNumber ?? 0}`;
  const report = pathFor(t.subject, t.actionId, `${lane}.md`);
  atomicText(report, bodyText(result.report, 'original reviewer report'));
  const work = resolveWork((t.subject as { key: string }).key);
  const range = scope === 'design' ? designReviewContext(work) : workExecutionContext(work);
  const head = range.head, base = head === null ? null : invocation.base;
  if (head !== null && !base) fail('ASDF_CONTROLLER_CONTEXT', 'source review needs an actual commit range');
  const runId = observed.result.nativeRunId ?? observed.observerId;
  const capture = pathFor(t.subject, t.actionId, `${lane}.capture.json`);
  const provenance = { route: 'returned-tool-result', runId: observed.result.nativeRunId ? 'native' : 'observer',
    messageId: observed.result.nativeMessageId ? 'native' : 'observer', original: proof };
  atomicJson(capture, { schemaVersion: 2, kind: 'host-observation', subject: t.subject, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, runId, role: 'reviewer', status: 'completed', observedAt: observed.observedAt, scope,
    inputs: t.inputs, outputs, head, base, ...(taskNumber ? { taskNumber } : {}),
    finalMessage: { id: observed.result.nativeMessageId ?? observed.observerId, text: observed.result.text }, provenance });
  const path = pathFor(t.subject, t.actionId, `${lane}.receipt.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'review', subject: t.subject, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, scope, inputs: t.inputs, outputs, head, base, verdict: result.verdict, findings: result.findings,
    report: fingerprint(report), source: { kind: 'host-run', runId, role: 'reviewer', status: 'completed',
      observedAt: observed.observedAt, capture: fingerprint(capture) }, ...(taskNumber ? { taskNumber } : {}) });
  return fingerprint(path);
}
export async function completeController(invocation: Invocation, worker: FileProof, host?: ControllerHost): Promise<any> {
  const t = invocation.ticket, result = JSON.parse(decodeReturn(t.subject, worker).result.text) as StageReturn;
  record(result, ['outcome', 'outputs', 'evidence', 'indexes', 'tasks', 'question', 'failure', 'reason'], 'selected stage return');
  proofs(result.outputs); proofs(result.evidence); proofs(result.indexes);
  for (const proof of result.evidence) {
    const text = readFileSync(verifyProof(location(t.subject), proof), 'utf8');
    let value: any;
    try { value = JSON.parse(text); } catch { continue; }
    if (['human-decision', 'approval', 'pr-approval', 'rule-decision', 'review'].includes(value?.kind)) {
      fail('ASDF_CONTROLLER_WORKER_AUTHORITY', 'stage workers return domain evidence; human and reviewer receipts come from their original capture paths');
    }
  }
  const evidence = [...result.evidence];
  if (result.outcome === 'complete' || result.outcome === 'ready-for-approval') {
    const tasks = t.stageId === 'implementation' ? result.tasks : t.stageId === 'verification' ? [1] : [];
    if (t.stageId === 'implementation' && (!tasks?.length || tasks.some(n => !Number.isSafeInteger(n) || n < 1))) fail('ASDF_CONTROLLER_TASKS', 'selected implementation must return actual task numbers');
    for (const taskNumber of tasks ?? []) {
      const lane = `verify-${taskNumber}`, cache = pathFor(t.subject, t.actionId, `${lane}.json`);
      if (!existsSync(cache)) {
        if (!invocation.base || t.subject.kind !== 'work') fail('ASDF_CONTROLLER_CONTEXT', 'verification needs a work and actual baseline');
        const run = engine('verify', t.subject, { schemaVersion: 2, work: t.subject.key, ticket: t,
          scope: t.stageId === 'implementation' ? 'task' : 'final', taskNumber, base: invocation.base });
        atomicJson(cache, run);
      }
      const run = JSON.parse(readFileSync(cache, 'utf8'));
      evidence.push(parseProof(run.proof));
      if (run.outcome === 'fail' || run.outcome === 'could-not-run') {
        try {
          // The existing owner alone decides the narrow known-baseline case.
          admitTestReceipt(location(t.subject), run.proof, t, t.stageId === 'implementation' ? 'task' : 'final');
        } catch (error) {
          if ((error as any).code !== 'ASDF_ENGINE_TEST_REQUIRED' && run.outcome !== 'could-not-run') throw error;
          const event = bind(t, 'stage-result', { outcome: 'failed', outputs: result.outputs, evidence,
            failure: { kind: run.outcome === 'could-not-run' ? 'infrastructure' : 'check',
              reason: (error as Error).message, source: run.proof } }, 'required-check-failed');
          immutableJson(pathFor(t.subject, t.actionId, 'report.json'), event);
          return { status: 'reported', stageId: t.stageId, mutation: engine('report', t.subject, event), directive: engine('next', t.subject) };
        }
      }
    }
    const reviews: { scope: 'design' | 'task' | 'self'; taskNumber?: number }[] = t.stageId === 'design-review' ? [{ scope: 'design' }]
      : t.stageId === 'self-review' ? [{ scope: 'self' }]
      : t.stageId === 'implementation' ? (tasks ?? []).map(taskNumber => ({ scope: 'task', taskNumber })) : [];
    for (const r of reviews) {
      const lane = `review-${r.scope}-${r.taskNumber ?? 0}`, cache = pathFor(t.subject, t.actionId, `${lane}.return.json`);
      if (!existsSync(cache)) {
        if (!host?.review || r.scope !== 'design' && (!invocation.execution || !invocation.base)) fail('ASDF_CONTROLLER_CAPABILITY', 'a real selected review result is required; capture it before completing this stage');
        const work = resolveWork((t.subject as { key: string }).key);
        const range = r.scope === 'design' ? designReviewContext(work) : workExecutionContext(work);
        hostResult(t.subject, t.actionId, lane, await host.review(invocation, { ...r, head: range.head,
          base: range.head === null ? null : invocation.base, outputs: result.outputs }));
      }
      evidence.push(reviewReceipt(invocation, r.scope, result.outputs, fingerprint(cache), r.taskNumber));
    }
  }
  const event = bind(t, 'stage-result', { outcome: result.outcome, outputs: result.outputs, evidence,
    sensorInputs: { indexes: result.indexes }, ...(result.question ? { question: result.question } : {}),
    ...(result.failure ? { failure: result.failure } : {}), ...(result.reason ? { reason: result.reason } : {}) }, 'report');
  // Persist the exact event before submission: post-commit observation failure
  // cannot make a retry recompute identities or rerun a worker/check.
  immutableJson(pathFor(t.subject, t.actionId, 'report.json'), event);
  const mutation = engine('report', t.subject, event);
  return { status: 'reported', stageId: t.stageId, mutation, directive: engine('next', t.subject) };
}
async function dispatch(invocation: Invocation, host: ControllerHost): Promise<HostReturn> {
  const bindings = invocation.directive.bindings;
  if (!bindings) fail('ASDF_CONTROLLER_CAPABILITY', 'this operation is not a selected worker');
  for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) {
    if (!host.skills?.[skill.name]) fail('ASDF_CONTROLLER_CAPABILITY', `selected skill ${skill.name} is unavailable`);
  }
  const agent: ResolvedBinding = bindings.agent;
  const execute = agent.resolution === 'host-capability' ? host.workers?.[agent.name] : host.executeInstructions;
  if (!execute) fail('ASDF_CONTROLLER_CAPABILITY', `selected worker ${agent.name} has no actual host executor`);
  for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) await host.skills![skill.name](invocation);
  return execute(invocation);
}
async function dispatchEffect(i: Invocation, host: ControllerHost, reconcile: boolean) {
  const bindings = i.directive.bindings;
  const customized = bindings && [bindings.agent, ...bindings.skills, ...bindings.instructions].some(b => b.provenance.kind !== 'builtin');
  const execute = customized ? host.effects?.[bindings!.agent.name] : host.effect;
  if (!execute) fail('ASDF_CONTROLLER_CAPABILITY', `actual selected effect worker ${bindings?.agent.name ?? i.ticket.effect!.operation} is unavailable; no built-in replacement was executed`);
  const supported = i.ticket.effect!.operation === 'create-pr' ? ['verification-floor', 'whole-change-review']
    : i.ticket.effect!.operation === 'merge-pr' ? ['pr-policy'] : [];
  const unsupported = i.directive.checks.find(c => c.mode === 'blocking' && !supported.includes(c.id));
  if (unsupported) fail('ASDF_CONTROLLER_CAPABILITY', `strict effect check ${unsupported.id} has no admitted executor; use an explicit checked stage rather than bypassing it`);
  if (!reconcile && bindings) {
    for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) {
      if (!host.skills?.[skill.name]) fail('ASDF_CONTROLLER_CAPABILITY', `selected skill ${skill.name} is unavailable`);
    }
    for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) await host.skills![skill.name](i);
  }
  return execute(i, reconcile);
}
export async function runController(subject: Subject, host: ControllerHost = {}, base?: string): Promise<any> {
  if (!host.effect && host.provider) host = { ...host, effect: (i, reconcile) => providerEffectBridge(i, reconcile, host.provider!) };
  const prepared = prepareController(subject, base);
  if (prepared.status !== 'prepared') return prepared;
  const i = prepared.invocation as Invocation, t = i.ticket;
  if (t.effect) {
    if (t.effect.operation === 'create-local-work' || t.effect.operation === 'adopt-ado-work') {
      const result = t.effect.operation === 'create-local-work' ? executeLocalIntake((subject as { id: string }).id)
        : adoptIntake((subject as { id: string }).id);
      return { status: 'reported', ...result, directive: engine('next', subject) };
    }
    const proof = await dispatchEffect(i, host, false);
    return reportEffect(i, proof);
  }
  const capture = hostResult(subject, t.actionId, 'worker', await dispatch(i, host));
  return completeController(i, capture, host);
}
function reportEffect(i: Invocation, proof: FileProof) {
  const value = JSON.parse(readFileSync(verifyProof(location(i.ticket.subject), proof), 'utf8'));
  const event = bind(i.ticket, 'effect-result', {
    effectId: i.ticket.effect!.effectId, outcome: value.outcome, returnedId: value.returnedId, source: proof }, 'effect-report');
  immutableJson(pathFor(i.ticket.subject, i.ticket.actionId, 'report.json'), event);
  const result = engine('report', i.ticket.subject, event);
  return { status: 'reported', mutation: result, ...(value.result?.failure ? { diagnostic: value.result.failure } : {}),
    directive: engine('next', i.ticket.subject) };
}
export async function reconcileController(subject: Subject, host: ControllerHost = {}): Promise<any> {
  if (!host.effect && host.provider) host = { ...host, effect: (i, reconcile) => providerEffectBridge(i, reconcile, host.provider!) };
  let d: Directive = engine('next', subject);
  if (d.kind === 'reconcile' && d.operation === 'recover') {
    const recovered = engine('recover', subject);
    return { status: 'recovered', recovered, directive: engine('next', subject) };
  }
  if (['paused', 'blocked', 'done', 'error'].includes(d.kind)) return { status: d.kind, directive: d };
  const l = location(subject), snapshot = readSnapshot(l);
  if (!snapshot) return { status: d.kind, directive: d };
  const running = Object.values(snapshot.stages).find(a => a.state === 'running');
  const effect = d.kind === 'reconcile' ? snapshot.effects[d.id] : null;
  const actionId = effect?.actionId ?? running?.actionId;
  if (!actionId) return { status: d.kind, directive: d };
  const i = saved(subject, actionId), report = pathFor(subject, actionId, 'report.json');
  if (existsSync(report)) {
    const previous = JSON.parse(readFileSync(report, 'utf8')), committed = readTransition(l, previous.eventId)?.status === 'committed';
    if (!effect || !committed) {
      const mutation = engine('report', subject, previous);
      return { status: 'reported', mutation, directive: engine('next', subject) };
    }
  }
  if (effect) {
    if (effect.operation === 'create-local-work' || effect.operation === 'adopt-ado-work') {
      const result = effect.operation === 'create-local-work' ? executeLocalIntake((subject as { id: string }).id)
        : adoptIntake((subject as { id: string }).id);
      return { status: 'reported', ...result, directive: engine('next', subject) };
    }
    if (host.effect || host.effects) {
      const proof = await dispatchEffect(i, host, true);
      // A reconcile result is a new observation at the current revision, not a
      // conflicting reuse of an earlier uncertain result's event identity.
      i.ticket.expectedRevision = snapshot.revision;
      i.ticket.eventId = randomUUID();
      const value = JSON.parse(readFileSync(verifyProof(l, proof), 'utf8'));
      const mutation = engine('report', subject, { ...bind(i.ticket, 'effect-result',
        { effectId: effect.effectId, outcome: value.outcome, returnedId: value.returnedId, source: proof }, `reconcile-${proof.sha256}`) });
      return { status: 'reported', mutation, directive: engine('next', subject) };
    }
    return { status: 'reconcile', directive: d };
  }
  const capture = pathFor(subject, actionId, 'worker.return.json');
  if (existsSync(capture)) return completeController(i, fingerprint(capture), host);
  return { status: 'wait', directive: d, reason: 'No captured terminal result. Observe or explicitly stop this exact invocation before another dispatch.' };
}
export function captureUserPrompt(input: unknown): { proof: FileProof } {
  const v = record(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'prompt', 'hook_event_name', 'agentId', 'agentType', 'parentAgentId'], 'documented user-prompt payload');
  const sessionId = string(v.sessionId ?? v.session_id, 'observed native session identity');
  bodyText(v.prompt, 'original user prompt');
  const observedAt = typeof v.timestamp === 'number' ? new Date(v.timestamp).toISOString() : new Date(v.timestamp).toISOString();
  const observerId = randomUUID(), path = join(contextPath(), 'host-captures', `${observerId}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'host-user-prompt', observerId, messageIdSource: 'observer',
    sessionId, observedAt, payload: input });
  return { proof: fingerprint(path) };
}
export function captureSessionStart(input: unknown): { proof: FileProof } {
  const v = record(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'source', 'initialPrompt', 'initial_prompt', 'hook_event_name'], 'documented sessionStart payload');
  const id = string(v.sessionId ?? v.session_id, 'actual native session ID');
  if (v.sessionId && v.session_id && v.sessionId !== v.session_id || !['startup', 'resume', 'new'].includes(v.source)) fail('ASDF_SESSION_MAPPING_INVALID', 'actual sessionStart identity/source required');
  const observerId = randomUUID(), path = join(contextPath(), 'host-captures', `${observerId}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'host-session-start', observerId, payload: input, nativeSessionId: id,
    observedAt: new Date(v.timestamp).toISOString() });
  return { proof: fingerprint(path) };
}
export function bindControllerSession(input: unknown) {
  const v = record(input, ['subject', 'threadId', 'capture'], 'observed session association'), subject = parseSubject(v.subject);
  if (subject.kind !== 'work') fail('ASDF_SESSION_MAPPING_INVALID', 'bind only an actual canonical work');
  const l = location(subject), rawProof = parseProof(v.capture), raw = JSON.parse(readFileSync(rawProof.path, 'utf8'));
  if (fingerprint(rawProof.path).sha256 !== rawProof.sha256 || raw.kind !== 'host-session-start') fail('ASDF_SESSION_MAPPING_INVALID', 'use the actual retained sessionStart capture');
  const copied = enginePath(l, 'evidence', 'sessions', `${raw.observerId}.json`);
  atomicJson(copied, raw);
  const source = enginePath(l, 'evidence', 'sessions', `${raw.observerId}.association.json`);
  atomicJson(source, { schemaVersion: 2, kind: 'host-session-observation', subject, nativeSessionId: raw.nativeSessionId,
    threadId: v.threadId ?? null, capture: fingerprint(copied) });
  const snapshot = loadWorkflow(l.work!).snapshot;
  const t = { schemaVersion: 2, eventId: `host-session-${raw.observerId}`, subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan),
    stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow' } as ActionTicket;
  return engine('observe', subject, { ...bind(t, 'observation', { source: fingerprint(source) }, `session-${raw.observerId}`) });
}
export function captureToolResult(input: unknown): { proof: FileProof } | null {
  const v = record(input, ['sessionId', 'timestamp', 'cwd', 'toolName', 'toolArgs', 'toolResult',
    'agentId', 'agentType', 'parentAgentId'], 'documented postToolUse payload');
  if (v.toolName !== 'task') return null;
  const prompt = typeof v.toolArgs?.prompt === 'string' ? v.toolArgs.prompt : '';
  const marker = /^ASDF_RESULT_CAPTURE=(\{[^\r\n]+\})$/m.exec(prompt);
  if (!marker) return null;
  const selection = record(JSON.parse(marker[1]), ['subject', 'actionId', 'lane'], 'result capture selection');
  const subject = parseSubject(selection.subject), actionId = string(selection.actionId, 'captured action');
  if (!/^(worker|review-(design|self)-0|review-task-[1-9]\d*)$/.test(selection.lane)) fail('ASDF_CONTROLLER_CAPTURE', 'unknown result lane');
  const i = saved(subject, actionId), snapshot = readSnapshot(location(subject))!;
  const attempt = snapshot.stages[i.ticket.stageId];
  if (attempt?.state !== 'running' || attempt.actionId !== actionId || attempt.attemptId !== i.ticket.attemptId) fail('ASDF_CONTROLLER_CAPTURE', 'the exact selected invocation is no longer running');
  if (v.toolResult?.resultType !== 'success') fail('ASDF_CONTROLLER_CAPTURE', 'a successful returned tool result is required');
  const proof = hostResult(subject, actionId, selection.lane, { text: bodyText(v.toolResult.textResultForLlm, 'actual returned tool text') });
  const observed = JSON.parse(readFileSync(proof.path, 'utf8'));
  atomicJson(proof.path, { ...observed, original: { route: 'postToolUse', payload: input } });
  return { proof: fingerprint(proof.path) };
}
export function prepareControllerReview(subject: Subject) {
  const snapshot = readSnapshot(location(subject))!, a = Object.entries(snapshot.stages).find(([, a]) => a.state === 'running');
  if (!a?.[1].actionId) fail('ASDF_CONTROLLER_CAPTURE', 'no running selected stage');
  const i = saved(subject, a[1].actionId);
  const worker = fingerprint(pathFor(subject, i.ticket.actionId, 'worker.return.json'));
  const result = JSON.parse(decodeReturn(subject, worker).result.text) as StageReturn;
  const lanes = i.ticket.stageId === 'implementation' ? (result.tasks ?? []).map(n => `review-task-${n}`)
    : i.ticket.stageId === 'design-review' ? ['review-design-0'] : i.ticket.stageId === 'self-review' ? ['review-self-0'] : [];
  const lane = lanes.find(lane => !existsSync(pathFor(subject, i.ticket.actionId, `${lane}.return.json`)));
  if (!lane) return { status: 'captured', next: 'controller reconcile', subject };
  return { status: 'review-needed', invocation: i, outputs: result.outputs, lane,
    captureMarker: `ASDF_RESULT_CAPTURE=${JSON.stringify({ subject, actionId: i.ticket.actionId, lane })}`,
    returnSchema: { verdict: 'pass|fail', findings: ['unresolved finding'], report: 'original review Markdown' } };
}
export function respondController(input: unknown): any {
  const v = record(input, ['subject', 'questionId', 'targetHash', 'decision', 'answer', 'capture'], 'controller response'),
    subject = parseSubject(v.subject), l = location(subject), snapshot = readSnapshot(l)!;
  const capture = parseProof(v.capture), raw = JSON.parse(readFileSync(capture.path, 'utf8'));
  if (fingerprint(capture.path).sha256 !== capture.sha256 || raw.schemaVersion !== 2 || raw.kind !== 'host-user-prompt'
    || raw.messageIdSource !== 'observer') fail('ASDF_CONTROLLER_CAPTURE', 'use the original observed user-prompt capture');
  const eventPath = enginePath(l, 'evidence', 'decisions', `${raw.observerId}.event.json`);
  if (existsSync(eventPath)) {
    const event = JSON.parse(readFileSync(eventPath, 'utf8'));
    const decision = JSON.parse(readFileSync(verifyProof(l, event.source), 'utf8'));
    if (decision.questionId !== v.questionId || decision.targetHash !== v.targetHash || decision.decision !== v.decision
      || decision.answer !== v.answer || decision.source.text !== raw.payload.prompt || decision.source.sessionId !== raw.sessionId) {
      fail('ASDF_CONTROLLER_REPLAY', 'this original captured message is already bound to another decision; its evidence was preserved');
    }
    return { mutation: engine('decide', subject, event), directive: engine('next', subject) };
  }
  const attempt = Object.entries(snapshot.stages).find(([, a]) => a.question?.id === v.questionId);
  if (!attempt || attempt[1].question!.target.hash !== v.targetHash) fail('ASDF_ENGINE_DECISION_STALE', 'answer the exact recorded current target');
  const original = enginePath(l, 'evidence', 'decisions', `${raw.observerId}.capture.json`);
  immutableJson(original, raw);
  const decision = enginePath(l, 'evidence', 'decisions', `${raw.observerId}.json`);
  immutableJson(decision, { schemaVersion: 2, kind: 'human-decision', subject, questionId: v.questionId, targetHash: v.targetHash,
    decision: v.decision, answer: v.answer, source: { kind: 'host-message', role: 'user', sessionId: raw.sessionId,
      messageId: raw.observerId, messageIdSource: 'observer', text: raw.payload.prompt, observedAt: raw.observedAt,
      capture: fingerprint(original) } });
  const [stageId, a] = attempt;
  const event = { schemaVersion: 2, eventId: `decision-${raw.observerId}`, subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan),
    stageId, attemptId: a.attemptId, actionId: a.actionId, kind: 'decision', decision: v.decision, source: fingerprint(decision) };
  immutableJson(eventPath, event);
  return { mutation: engine('decide', subject, event), directive: engine('next', subject) };
}
function originalUser(subject: Subject, proof: FileProof) {
  const raw = JSON.parse(readFileSync(proof.path, 'utf8'));
  if (fingerprint(proof.path).sha256 !== proof.sha256 || raw.schemaVersion !== 2 || raw.kind !== 'host-user-prompt'
    || raw.messageIdSource !== 'observer' || !raw.observerId || !raw.sessionId || !raw.payload?.prompt) fail('ASDF_CONTROLLER_CAPTURE', 'use an original observed prompt, never a worker decision summary');
  const path = enginePath(location(subject), 'evidence', 'decisions', `${raw.observerId}.capture.json`);
  atomicJson(path, raw);
  return { kind: 'host-message', role: 'user', sessionId: raw.sessionId, messageId: raw.observerId,
    messageIdSource: 'observer', text: raw.payload.prompt, observedAt: raw.observedAt, capture: fingerprint(path) };
}
function freshFacts(subject: Subject, valuesInput: unknown, capture: FileProof) {
  if (subject.kind !== 'work') fail('ASDF_ENGINE_FACT_PROOF', 'facts require the actual existing canonical work');
  resolveWork(subject.key);
  const values = record(valuesInput, FACT_NAMES, 'fact values'), source = originalUser(subject, capture);
  const facts: NonNullable<import('./engineTypes.ts').Selection['options']['facts']> = {};
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== 'boolean') fail('ASDF_ENGINE_FACT_PROOF', 'classification values must be recorded booleans');
    const path = enginePath(location(subject), 'evidence', 'facts',
      `${name}-${hashContent(canonical({ subject, value, capture: source.capture }))}.json`);
    const body = { schemaVersion: 2, kind: 'fact', workKey: subject.key, fact: name, value, source };
    if (existsSync(path) && canonical(JSON.parse(readFileSync(path, 'utf8'))) !== canonical(body)) fail('ASDF_ENGINE_FACT_PROOF', 'existing canonical fact evidence changed');
    if (!existsSync(path)) atomicJson(path, body);
    (facts as Record<string, unknown>)[name] = { value, evidence: [path] };
  }
  return facts;
}
export function enrollController(input: unknown) {
  const v = record(input, ['requestId', 'workKey', 'values', 'capture'], 'canonical enrollment recovery');
  const subject = parseSubject({ kind: 'request', id: v.requestId }), l = location(subject), snapshot = readSnapshot(l);
  if (!snapshot || snapshot.plan.mode !== 'request') fail('ASDF_INTAKE_REQUEST', 'open this exact bounded request');
  const factsForWork = (work: import('./work.ts').WorkContext) => {
    if (work.key !== v.workKey) fail('ASDF_ENGINE_FACT_PROOF', 'supplied facts belong to another canonical identity');
    return freshFacts({ kind: 'work', key: work.key }, v.values, parseProof(v.capture));
  };
  const result = snapshot.plan.tracking === 'local' ? executeLocalIntake(v.requestId, factsForWork) : adoptIntake(v.requestId, factsForWork);
  return { status: 'reported', ...result, directive: engine('next', subject) };
}
export function classifyController(input: unknown) {
  const v = record(input, ['subject', 'values', 'capture'], 'canonical work classification'), subject = parseSubject(v.subject);
  if (subject.kind !== 'work') fail('ASDF_ENGINE_FACT_PROOF', 'classification requires the actual canonical work key after creation');
  const work = resolveWork(subject.key), snapshot = loadWorkflow(work).snapshot;
  if (snapshot.plan.mode !== 'profile') fail('ASDF_ENGINE_LEGACY_ADOPTION', 'legacy work keeps its route until an explicit selected plan revision');
  const selection = structuredClone(snapshot.plan.selection);
  selection.options.facts = { ...selection.options.facts, ...freshFacts(subject, v.values, parseProof(v.capture)) };
  return { mutation: engine('compile', subject, { eventId: randomUUID(), work: work.key, expectedRevision: snapshot.revision, selection }),
    directive: engine('next', subject) };
}
export function userCaptures(sessionId: string) {
  const root = join(contextPath(), 'host-captures');
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(n => /^[0-9a-f-]+\.json$/.test(n)).flatMap(name => {
    const path = join(root, name), raw = JSON.parse(readFileSync(path, 'utf8'));
    return raw.kind === 'host-user-prompt' && raw.sessionId === sessionId
      ? [{ observerId: raw.observerId, messageIdSource: 'observer', observedAt: raw.observedAt, text: raw.payload.prompt, proof: fingerprint(path) }] : [];
  });
}
export async function liveController(input: unknown, host: ControllerHost) {
  const v = record(input, ['workKey', 'threadId', 'rootWorkKey', 'operation', 'key'], 'local PR continuation');
  const work = resolveWork(v.workKey);
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the existing numeric live adapters for ADO work');
  let watch = v.operation === 'prepare' ? prepareLocalPRWait(work, v.threadId, v.rootWorkKey) : readLocalPRWatch(work);
  if (!watch) fail('ASDF_LIVE_STALE', 'prepare this actual PR wait first');
  const key = v.key ?? { watchId: watch.watchId, generation: watch.generation };
  if (v.operation === 'check') {
    watch = enterLocalPRCheck(work, key);
    if (!host.readPR) {
      finishLocalPRCheck(work, key, null, undefined, true);
      return { continuation: 'manual-only', reason: 'Actual PR read/scheduling capabilities are unavailable; continue manually.', mergeAuthorized: false };
    }
    const actual = await host.readPR(work.key, key, watch.target);
    const proof = pathFor({ kind: 'work', key: work.key }, `${key.watchId}:${key.generation}`, 'pr-read.json');
    atomicJson(proof, actual.watchObservation);
    validateLocalPRResume(work, key, fingerprint(proof));
    const snapshot = loadWorkflow(work).snapshot;
    const source = proof.replace(/\.json$/, '.engine.json');
    atomicJson(source, actual.engineObservation);
    const t = { schemaVersion: 2, eventId: randomUUID(), subject: snapshot.subject, expectedRevision: snapshot.revision,
      graphHash: graphHash(snapshot.plan),
      stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow' } as ActionTicket;
    engine('observe', snapshot.subject, bind(t, 'observation', { source: fingerprint(source) }, `live-${fingerprint(source).sha256}`));
    watch = finishLocalPRCheck(resolveWork(work.key), key, fingerprint(proof), undefined, true);
  } else if (v.operation !== 'prepare') fail('ASDF_LIVE_INVALID', 'choose bounded prepare or check');
  return { watch, ...localPRWatchActions(resolveWork(work.key), { watchId: watch.watchId, generation: watch.generation }, { scheduling: 'unavailable' }),
    directive: engine('next', { kind: 'work', key: work.key }) };
}
export async function refreshController(subject: Subject, host: ControllerHost) {
  if (!host.observation) fail('ASDF_CONTROLLER_CAPABILITY', 'actual selected-work/provider observation capability is unavailable; no assignment, approval or PR state was inferred');
  const l = location(subject), returned = await host.observation(subject), observerId = randomUUID();
  record(returned, ['original', 'observation', 'nativeCallId'], 'original provider return');
  const original = enginePath(l, 'engine', 'controller', 'observations', `${observerId}.original.json`);
  atomicJson(original, { schemaVersion: 2, kind: 'controller-provider-return', observerId,
    callId: returned.nativeCallId ?? observerId, callIdSource: returned.nativeCallId ? 'native' : 'observer', result: returned.original });
  const source = original.replace('.original.json', '.observation.json');
  atomicJson(source, returned.observation);
  immutableJson(original.replace('.original.json', '.normalization.json'), { schemaVersion: 2, kind: 'provider-normalization',
    original: fingerprint(original), observation: fingerprint(source) });
  const snapshot = readSnapshot(l)!;
  const event = { schemaVersion: 2, eventId: `provider-${observerId}`, subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow',
    kind: 'observation', source: fingerprint(source) };
  return { mutation: engine('observe', subject, event), directive: engine('next', subject) };
}
export const CONTROLLER_HELP = `ASDF bounded controller
  controller roots -File <{}>
  controller prepare|run|reconcile -File <{subject,base?}> [-Adapter <absolute-module>]
  controller respond -File <{subject,questionId,targetHash,decision,answer,capture}>
  controller capture-user -File <documented-userPromptSubmitted-payload>
  controller capture-tool -File <documented-postToolUse-payload>
  controller capture-session -File <documented-sessionStart-payload>
  controller bind-session -File <{subject,threadId:null|uuid,capture}>
  controller review-prepare -File <{subject}>
  controller intake -File <{requestId,operation:"browse"|"preview",scope,levelId,...}> -Adapter <module>
  controller classify -File <{subject:{kind:"work",key},values:{fact:boolean},capture}>
  controller enroll -File <{requestId,workKey,values:{fact:boolean},capture}>
  controller user-captures -File <{sessionId}>
  controller session-handoff -File <{selection}> [-Adapter <actual-native-host-module>]
  controller live -File <{workKey,operation:"prepare"|"check",threadId?,rootWorkKey?,key?}> [-Adapter <module>]
  controller refresh -File <{subject}> -Adapter <actual-observation-module>
Adapter modules export default ControllerHost. run performs exactly one engine-selected action.
No adapter means no worker/provider execution. prepare returns selected context and records start.
Capture returned tool results, not subagentStop for general-purpose workers. Observer IDs are not native IDs.
Use engine next/open/observe/compile for intake facts and exact route selection; engine --help has schemas.`;
export async function runControllerCli(args: string[]) {
  let selectedSubject: Subject | null = null;
  try {
    if (!args.length || args[0] === '--help') return { exitCode: 0, output: CONTROLLER_HELP };
    const [operation, ...tail] = args, p: Record<string, string> = {};
    for (let n = 0; n < tail.length; n += 2) {
      if (!['-File', '-Adapter'].includes(tail[n]) || p[tail[n]] || !tail[n + 1]) fail('ASDF_CONTROLLER_ARGUMENT', 'use exact -File and optional -Adapter');
      p[tail[n]] = tail[n + 1];
    }
    if (!p['-File']) fail('ASDF_CONTROLLER_ARGUMENT', 'a JSON input file is required');
    const input = JSON.parse(readFileSync(p['-File'], 'utf8'));
    if (input.subject !== undefined) selectedSubject = parseSubject(input.subject);
    else if (input.requestId !== undefined) selectedSubject = parseSubject({ kind: 'request', id: input.requestId });
    let host: ControllerHost = {};
    if (p['-Adapter']) {
      if (!isAbsolute(p['-Adapter'])) fail('ASDF_CONTROLLER_ARGUMENT', 'adapter path must be absolute');
      host = (await import(pathToFileURL(p['-Adapter']).href)).default;
      if (!host || typeof host !== 'object') fail('ASDF_CONTROLLER_CAPABILITY', 'adapter must export default ControllerHost');
    }
    let value;
    if (operation === 'roots') { record(input, [], 'roots query'); value = intakeRoots(); }
    else if (operation === 'capture-user') value = captureUserPrompt(input);
    else if (operation === 'capture-session') value = captureSessionStart(input);
    else if (operation === 'bind-session') value = bindControllerSession(input);
    else if (operation === 'capture-tool') value = captureToolResult(input);
    else if (operation === 'intake') {
      if (!host.provider) fail('ASDF_PROVIDER_CAPABILITY', 'actual discovered MCP runtime is unavailable; local work remains available');
      value = await intakeBridge(input, host.provider);
    }
    else if (operation === 'classify') value = classifyController(input);
    else if (operation === 'enroll') value = enrollController(input);
    else if (operation === 'user-captures') {
      record(input, ['sessionId'], 'capture selection'); value = userCaptures(string(input.sessionId, 'actual native session identity'));
    }
    else if (operation === 'session-handoff') {
      record(input, ['selection'], 'native selection'); value = await handoffSession(input.selection, host.session ?? { kind: 'in-session' });
    }
    else if (operation === 'live') value = await liveController(input, host);
    else if (operation === 'respond') value = respondController(input);
    else {
      record(input, ['subject', 'base'], 'controller request');
      const subject = parseSubject(input.subject);
      if (operation === 'prepare') value = prepareController(subject, input.base);
      else if (operation === 'refresh') value = await refreshController(subject, host);
      else if (operation === 'review-prepare') value = prepareControllerReview(subject);
      else if (operation === 'run') value = await runController(subject, host, input.base);
      else if (operation === 'reconcile') value = await reconcileController(subject, host);
      else fail('ASDF_CONTROLLER_ARGUMENT', 'unknown bounded controller operation');
    }
    return { exitCode: 0, output: JSON.stringify(value) };
  } catch (error) {
    const e = error as any;
    const applied = e.operationApplied === true;
    // Inspect owner state, never repeat an applied approval/create/dispatch.
    let recovery;
    if (applied && e.result) {
      let ownerObservation;
      try { ownerObservation = e.ownerSubject || selectedSubject ? engine('status', e.ownerSubject ?? selectedSubject!) : null; }
      catch (readError) { ownerObservation = { error: (readError as any).code, message: (readError as Error).message }; }
      recovery = { operation: 'controller reconcile', committedRevision: e.result.revision, ownerObservation };
    }
    return { exitCode: 1, output: JSON.stringify({ error: e.code ?? e.error ?? 'ASDF_CONTROLLER_INTERNAL', message: e.message,
      ...(applied ? { operationApplied: true, result: e.result, recovery } : {}) }) };
  }
}
