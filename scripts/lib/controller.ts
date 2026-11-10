// One bounded action per invocation. Routing and admission stay in the engine;
// the host executes the selected instructions and returns its actual result.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runEngine, loadWorkflow } from './engine.ts';
import { fingerprint, verifyProof, verifyArtifact, designReviewContext, admitTestReceipt, freshRunRequired } from './engineEvidence.ts';
import { requestLocation, workLocation, readSnapshot, readTransition, enginePath } from './engineStore.ts';
import { atomicJson, atomicText, withDirectoryGuard } from './localState.ts';
import { contextPath } from './settings.ts';
import { requireBaseline, workExecutionContext } from './execution.ts';
import { resolveWork } from './work.ts';
import { adoptIntake, executeLocalIntake, intakeRoots } from './backlogIntake.ts';
import { canonical, hashContent } from './harness.ts';
import { AsdfError, fail } from './util.ts';
import { record, parseSubject, parseProof, proofs, string, bodyText, type ActionTicket, type Directive,
  type EngineEvent, type FileProof, type Subject } from './engineTypes.ts';
import type { WorkExecutionContext } from './execution.ts';
import type { ResolvedBinding } from './workflowTypes.ts';
import { intakeBridge, providerEffectBridge, preflightProviderEffect, argumentsFor, type McpRuntime } from './providerBridge.ts';
import { FACT_NAMES } from './harness.ts';
import { handoffSession, type SessionHost } from './sessionResume.ts';
import { prepareLocalPRWait, readLocalPRWatch, localPRWatchActions, enterLocalPRCheck, finishLocalPRCheck,
  validateLocalPRResume, type LocalPRTarget } from './localPRWatch.ts';
import type { LiveKey } from './liveWatch.ts';
import { findRepoSkills } from './repoSkills.ts';
import { graphHash } from './engineTransitions.ts';
import { DOCUMENT_SENSORS, TOOL_SENSORS } from './sensors.ts';
import { verificationPolicy } from './verification.ts';
import { selectedConversation, publishConversationIndex, promptPayload, retainPrompt, retainSelectedPrompt, retainSelectionEntry,
  conversationIndexMatches, originalConversationEntry, retainFormResponse, originalPromptText, formAction } from './engineNativeChat.ts';
import { parseHostReturn, nativeTaskReturn, parseTerminalReturn as terminalReturn, nativeStartAcknowledgement } from './controllerReturn.ts';
import { registerNativeTools, nativeRuntime, nativeTools, nativeJob, nativeNeeded, captureNativeTool,
  startNativeTool, nativeToolState, submitNativeTool } from './nativeTools.ts';
import { nativeSchedule, nativeRefresh, captureNativeTimer } from './nativeScheduler.ts';
import { watchTimer } from './watchTimer.ts';
import { hookPayload, toolPayload } from './nativeHookInput.ts';

type RunDirective = Extract<Directive, { kind: 'run-stage' }>;
export interface Invocation {
  schemaVersion: 2; kind: 'controller-invocation'; directive: RunDirective; ticket: ActionTicket;
  cli: { executable: string; script: string };
  context: { kind: string; name: string; path: string; sha256: string; text: string }[];
  execution: WorkExecutionContext | null; base: string | null;
  responseContract?: { kind: 'stage' } | { kind: 'review'; scope: 'design' | 'self'; head: string | null; base: string | null };
  native?: { agentType: string; skills: string[]; terminal: 'synchronous' };
  sessionId?: string;
  review?: { binding: ResolvedBinding; context: Invocation['context']; native?: Invocation['native'] };
}
export interface NativeCapabilities {
  agents: string[]; skills: string[]; instructionExecutor?: string; terminal: 'synchronous';
}
export interface HostReturn {
  text: string; nativeRunId?: string; nativeMessageId?: string; completion?: 'terminal' | 'started';
}
export interface StageReturn {
  outcome: 'complete' | 'ready-for-approval' | 'input-required' | 'failed' | 'skip';
  outputs: FileProof[]; evidence: FileProof[]; indexes: FileProof[]; tasks?: number[];
  question?: Extract<EngineEvent, { kind: 'stage-result' }>['question'];
  failure?: Extract<EngineEvent, { kind: 'stage-result' }>['failure']; reason?: string;
}
export interface ReviewReturn { verdict: 'pass' | 'fail'; findings: string[]; report: string }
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
function nativeExecutor(bindings: NonNullable<RunDirective['bindings']>, capabilities: NativeCapabilities) {
  record(capabilities, ['agents', 'skills', 'instructionExecutor', 'terminal'], 'actual native capabilities');
  if (!Array.isArray(capabilities.agents) || !Array.isArray(capabilities.skills) || capabilities.terminal !== 'synchronous') {
    fail('ASDF_CONTROLLER_CAPABILITY', 'declare actual synchronous terminal capture capability; background completion is not established');
  }
  const agent = bindings.agent.resolution === 'host-capability' ? bindings.agent.name : capabilities.instructionExecutor;
  if (!agent || !capabilities.agents.includes(agent)) fail('ASDF_CONTROLLER_CAPABILITY', `selected worker ${bindings.agent.name} has no actual native executor`);
  const skills = bindings.skills.filter(s => s.resolution === 'host-capability').map(s => s.name);
  for (const skill of skills) if (!capabilities.skills.includes(skill)) fail('ASDF_CONTROLLER_CAPABILITY', `selected skill ${skill} is unavailable`);
  return { agentType: agent, skills, terminal: 'synchronous' as const };
}
function reviewSelection(native?: NativeCapabilities): NonNullable<Invocation['review']> {
  const path = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'skills', 'requesting-code-review', 'SKILL.md');
  const p = fingerprint(path), binding: ResolvedBinding = { name: 'asdf:requesting-code-review', kind: 'agent',
    resolution: 'instruction-file', execution: 'not-executed', path,
    provenance: { kind: 'builtin', source: path, hash: p.sha256 } };
  return { binding, context: [{ kind: 'review-skill', name: binding.name, ...p, text: readFileSync(path, 'utf8') }],
    ...(native ? { native: nativeExecutor({ agent: binding, skills: [], instructions: [], sensors: [] }, native) } : {}) };
}
function customizedEffect(bindings: RunDirective['bindings']) {
  return !!bindings && [bindings.agent, ...bindings.skills, ...bindings.instructions].some(b => b.provenance.kind !== 'builtin');
}
function effectExecutor(d: RunDirective, host: ControllerHost, skills = true) {
  const bindings = d.bindings;
  const execute = customizedEffect(bindings) ? host.effects?.[bindings!.agent.name] : host.effect;
  if (typeof execute !== 'function') fail('ASDF_CONTROLLER_CAPABILITY', `selected effect worker ${bindings?.agent.name ?? d.ticket.effect!.operation} has no actual executor`);
  const supported = d.ticket.effect!.operation === 'create-pr' ? ['verification-floor', 'whole-change-review']
    : d.ticket.effect!.operation === 'merge-pr' ? ['pr-policy'] : [];
  const unsupported = d.checks.find(c => c.mode === 'blocking' && !supported.includes(c.id));
  if (unsupported) fail('ASDF_CONTROLLER_CAPABILITY', `strict selected check ${unsupported.id} has no admitted executor`);
  if (skills) for (const skill of bindings?.skills.filter(s => s.resolution === 'host-capability') ?? []) {
    if (typeof host.skills?.[skill.name] !== 'function') fail('ASDF_CONTROLLER_CAPABILITY', `selected skill ${skill.name} is unavailable`);
  }
  return execute;
}
function workerExecutor(d: RunDirective, host: ControllerHost) {
  const bindings = d.bindings;
  if (!bindings) fail('ASDF_CONTROLLER_CAPABILITY', 'this operation is not a selected worker');
  const execute = bindings.agent.resolution === 'host-capability' ? host.workers?.[bindings.agent.name] : host.executeInstructions;
  if (typeof execute !== 'function') fail('ASDF_CONTROLLER_CAPABILITY', `selected worker ${bindings.agent.name} has no actual host executor`);
  for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) {
    if (typeof host.skills?.[skill.name] !== 'function') fail('ASDF_CONTROLLER_CAPABILITY', `selected skill ${skill.name} is unavailable`);
  }
  return execute;
}
function preflight(d: RunDirective, host?: ControllerHost, native?: NativeCapabilities) {
  const bindings = d.bindings, effect = d.ticket.effect;
  if (effect && ['create-local-work', 'adopt-ado-work'].includes(effect.operation)) return;
  if (effect) {
    if (native) fail('ASDF_CONTROLLER_CAPABILITY', 'native effect transport requires its actual selected provider route; a task is not a replacement');
    effectExecutor(d, host ?? {});
    return;
  }
  if (!bindings) fail('ASDF_CONTROLLER_CAPABILITY', 'the selected action has no executable binding');
  if (native) {
    nativeExecutor(bindings, native);
    if (d.stageId === 'implementation') reviewSelection(native);
  } else {
    workerExecutor(d, host ?? {});
    if (d.stageId === 'implementation' && typeof host?.review !== 'function') {
      fail('ASDF_CONTROLLER_CAPABILITY', 'implementation requires its actual independent task-review executor before start');
    }
  }
  const supported = ['identity', 'checkout-baseline', 'approval-boundary', 'task-review', 'whole-change-review',
      'independent-design-review', 'verification-floor', ...DOCUMENT_SENSORS, ...TOOL_SENSORS];
  const unsupported = d.checks.find(c => c.mode === 'blocking' && !supported.includes(c.id));
  if (unsupported) fail('ASDF_CONTROLLER_CAPABILITY', `strict selected check ${unsupported.id} has no admitted executor`);
  if (['implementation', 'verification'].includes(d.stageId) && d.context) {
    verificationPolicy(workExecutionContext(resolveWork(d.context.key)));
  }
}
function presentQuestion(subject: Subject, d: Directive) {
  const l = location(subject), s = readSnapshot(l), selected = s?.nativeConversation;
  const a = s && Object.entries(s.stages).find(([, a]) => ['awaiting-input', 'awaiting-approval'].includes(a.state) && a.question);
  if (selected && a && a[1].question!.nativeBoundary?.selectionId !== selected.selectionId) {
    const [stageId, attempt] = a, q = attempt.question!;
    engine('report', subject, { schemaVersion: 2, eventId: `native-question-${hashContent(canonical({ subject, selection: selected.selectionId, question: q.id, target: q.target.hash }))}`,
      subject, expectedRevision: s!.revision, graphHash: graphHash(s!.plan), stageId,
      attemptId: attempt.attemptId, actionId: attempt.actionId, kind: 'native-question', questionId: q.id, targetHash: q.target.hash });
  }
  return d;
}
function nextController(subject: Subject) {
  promoteRequestConversation(subject);
  const d: Directive = engine('next', subject);
  if (d.kind === 'wait' && d.question) {
    presentQuestion(subject, d);
    return engine('next', subject);
  }
  return d;
}
function promoteRequestConversation(subject: Subject) {
  if (subject.kind !== 'request') return;
  const owner = location(subject), request = readSnapshot(owner);
  if (request?.plan.mode !== 'request' || !request.plan.resolvedWork || !request.nativeConversation
    || !conversationIndexMatches(subject, request.nativeConversation)) return;
  const workSubject: Subject = { kind: 'work', key: request.plan.resolvedWork }, work = location(workSubject);
  const snapshot = readSnapshot(work);
  if (!snapshot) return;
  const source = enginePath(work, 'engine', 'native-associations', `${hashContent(canonical({ subject,
    selectionId: request.nativeConversation.selectionId }))}.json`);
  if (snapshot.nativeConversation && snapshot.nativeConversation.source.path !== source) return;
  immutableJson(source, { schemaVersion: 2, kind: 'native-work-association', subject: workSubject,
    requestId: subject.id, requestSelectionId: request.nativeConversation.selectionId });
  const eventPath = source.replace(/\.json$/, '.event.json');
  const event = existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8'))
    : { schemaVersion: 2, eventId: `native-association-${fingerprint(source).sha256}`, subject: workSubject,
      expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan), stageId: 'workflow',
      attemptId: 'workflow', actionId: 'workflow', kind: 'native-conversation', source: fingerprint(source) };
  immutableJson(eventPath, event);
  try { engine('report', workSubject, event); }
  catch (error) { throw Object.assign(error as Error, { ownerSubject: workSubject }); }
  publishConversationIndex(work);
  presentQuestion(workSubject, engine('next', workSubject));
}
// A repair made after verification is re-tested before delivery continues, by
// the same verification owner as any other final run.
function freshDeliveryRun(subject: Subject, d: Extract<Directive, { kind: 'run-stage' }>): boolean {
  if (!d.context || !['delivery', 'merge', 'close-out'].includes(d.stageId)) return false;
  const work = resolveWork(d.context.key);
  if (!work.repository?.checkout) return false;
  const { location: l, snapshot: s } = loadWorkflow(work);
  if (!freshRunRequired(l, s)) return false;
  const base = String(requireBaseline(workExecutionContext(work)).head);
  engine('verify', subject, { schemaVersion: 2, work: work.key, ticket: d.ticket, scope: 'final', taskNumber: 1, base });
  return true;
}
export function prepareController(subject: Subject, base?: string, host?: ControllerHost, native?: NativeCapabilities): any {
  let d: Directive = engine('next', subject);
  if (d.kind === 'wait' && d.question) {
    presentQuestion(subject, d);
    return { status: 'question', directive: engine('next', subject) };
  }
  if (d.kind !== 'run-stage' && d.kind !== 'ask') return { status: d.kind, directive: d };
  if (d.kind === 'run-stage') preflight(d, host, native);
  if (d.kind === 'run-stage' && freshDeliveryRun(subject, d)) {
    d = engine('next', subject);
    if (d.kind !== 'run-stage') return { status: d.kind, directive: d };
  }
  // Load before start so unreadable context never leaves an unobserved worker.
  const context = d.kind === 'run-stage' ? loadContext(d) : [];
  const review = d.kind === 'run-stage' && !d.ticket.effect && d.stageId === 'implementation' ? reviewSelection(native) : undefined;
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
  const work = d.kind === 'run-stage' && d.context ? resolveWork(d.context.key) : null;
  const execution = work?.repository?.checkout ? workExecutionContext(work) : null;
  const reviewSource = work && d.kind === 'run-stage' && d.stageId === 'design-review' ? designReviewContext(work) : null;
  if (d.kind === 'ask') {
    const started = engine('start', subject, d.ticket);
    if (started.directive?.kind === 'reconcile') return { status: 'reconcile', directive: started.directive };
    presentQuestion(subject, d);
    return { status: 'question', directive: d, ticket: started.ticket,
      ...(d.stageId === 'tracking-choice' ? { roots: intakeRoots() } : {}) };
  }
  for (const path of execution ? [...execution.instructions.root, ...execution.instructions.scoped] : []) {
    context.push({ kind: execution!.instructions.scoped.includes(path) ? 'repository-scoped-candidate' : 'repository-instruction',
      name: path, ...fingerprint(path), text: readFileSync(path, 'utf8') });
  }
  const invocation: Invocation = { schemaVersion: 2, kind: 'controller-invocation', directive: d, ticket: d.ticket,
    cli: { executable: process.execPath, script: join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'asdf.js') },
    context, execution, base: base ?? execution?.head ?? reviewSource?.head ?? null,
    responseContract: ['design-review', 'self-review'].includes(d.stageId)
      ? { kind: 'review', scope: d.stageId === 'design-review' ? 'design' : 'self',
        head: reviewSource?.head ?? execution?.head ?? null, base: base ?? execution?.head ?? reviewSource?.head ?? null }
      : { kind: 'stage' }, ...(native && d.bindings ? { native: nativeExecutor(d.bindings, native) } : {}),
    ...(readSnapshot(location(subject))?.nativeConversation ? { sessionId: readSnapshot(location(subject))!.nativeConversation!.sessionId } : {}),
    ...(review ? { review } : {}) };
  const path = pathFor(subject, d.ticket.actionId, 'invocation.json');
  // This short guard ends before any skill, worker, check or provider invocation.
  return withDirectoryGuard(pathFor(subject, d.ticket.actionId, '.prepare-guard'), () => {
    const current: Directive = engine('next', subject);
    if (current.kind !== 'run-stage' || canonical(current.ticket) !== canonical(d.ticket)) {
      return { status: current.kind, directive: current };
    }
    const dispatchPath = pathFor(subject, d.ticket.actionId, 'dispatch.json');
    if (existsSync(dispatchPath) && JSON.parse(readFileSync(dispatchPath, 'utf8')).state !== 'not-invoked') {
      fail('ASDF_CONTROLLER_INVOCATION_UNCERTAIN', 'an existing invocation may have executed; reconcile its actual result');
    }
    if (existsSync(path)) {
      const history = pathFor(subject, d.ticket.actionId, `invocation-${fingerprint(path).sha256}.json`);
      if (!existsSync(history)) atomicJson(history, JSON.parse(readFileSync(path, 'utf8')));
    }
    atomicJson(path, invocation);
    const dispatch = { schemaVersion: 2, kind: 'controller-dispatch', subject,
      actionId: d.ticket.actionId, stageId: d.stageId, attemptId: d.ticket.attemptId,
      state: 'not-invoked', observedAt: new Date().toISOString() };
    atomicJson(dispatchPath, dispatch);
    const started = engine('start', subject, d.ticket);
    if (started.directive?.kind === 'reconcile') return { status: 'reconcile', directive: started.directive };
    invocation.ticket = started.ticket;
    atomicJson(path, invocation);
    if (native) atomicJson(dispatchPath, { ...dispatch, state: 'external-unknown' });
    return { status: 'prepared', invocation, proof: fingerprint(path), invocationFile: path,
      invocationMarker: `ASDF_INVOCATION=${JSON.stringify(fingerprint(path))}`,
      captureMarker: `ASDF_RESULT_CAPTURE=${JSON.stringify({ subject, actionId: d.ticket.actionId, lane: 'worker' })}` };
  });
}
function hostResult(subject: Subject, actionId: string, lane: string, value: HostReturn,
  mode: 'adapter-return' | 'native-sync' = 'adapter-return', original?: unknown): FileProof {
  const path = pathFor(subject, actionId, `${lane}.return.json`);
  if (existsSync(path)) fail('ASDF_CONTROLLER_REPLAY', 'a captured result already exists; reconcile it instead of executing again');
  atomicJson(path, { schemaVersion: 2, kind: 'controller-host-return', observedAt: new Date().toISOString(),
    observerId: randomUUID(), result: value, terminal: { mode },
    ...(original ? { original: { route: 'postToolUse', payload: original } } : {}) });
  return fingerprint(path);
}
function nonterminalResult(i: Invocation, lane: string, value: HostReturn, original?: unknown): never {
  const path = pathFor(i.ticket.subject, i.ticket.actionId, `${lane}.start-${randomUUID()}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'controller-start-return', observedAt: new Date().toISOString(),
    result: value, ...(original ? { original: { route: 'postToolUse', payload: original } } : {}) });
  fail('ASDF_CONTROLLER_CAPTURE', `a start acknowledgement is nonterminal; original observation retained at ${path}`);
}
function reportMalformed(i: Invocation, capture: FileProof, lane: string) {
  const path = pathFor(i.ticket.subject, i.ticket.actionId, 'report.json');
  const event = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8'))
    : { ...bind(i.ticket, 'terminal-return-failure', { source: capture, lane }, 'malformed-terminal'),
      expectedRevision: readSnapshot(location(i.ticket.subject))!.revision };
  if (event.kind !== 'terminal-return-failure' || event.lane !== lane || canonical(event.source) !== canonical(capture)) {
    fail('ASDF_CONTROLLER_REPLAY', 'an earlier report already has another meaning; preserve its original event');
  }
  immutableJson(path, event);
  const mutation = engine('report', i.ticket.subject, event);
  return { status: 'reported', stageId: i.ticket.stageId, mutation, capture,
    failure: { kind: 'malformed-terminal-return', lane, source: capture },
    directive: nextController(i.ticket.subject) };
}
function capturedReturn(i: Invocation, proof: FileProof, lane = 'worker') {
  try { return { result: parseHostReturn(i, decodeReturn(i.ticket.subject, proof).result, lane) }; }
  catch (error) {
    if (!['ASDF_ENGINE_INVALID', 'ASDF_CONTROLLER_CAPTURE', 'ASDF_CONTROLLER_TASKS'].includes((error as any).code)) throw error;
    return { failure: reportMalformed(i, proof, lane) };
  }
}
function decodeReturn(subject: Subject, proof: FileProof) {
  const raw = JSON.parse(readFileSync(verifyProof(location(subject), proof), 'utf8'));
  if (raw.schemaVersion !== 2 || raw.kind !== 'controller-host-return') fail('ASDF_CONTROLLER_CAPTURE', 'use the actual captured return');
  return raw as { observedAt: string; observerId: string; result: HostReturn };
}
function reviewReceipt(invocation: Invocation, scope: 'design' | 'task' | 'self', outputs: FileProof[], proof: FileProof, taskNumber?: number) {
  const t = invocation.ticket, observed = decodeReturn(t.subject, proof), result = terminalReturn(invocation, observed.result.text, 'review') as ReviewReturn;
  const lane = `review-${scope}-${taskNumber ?? 0}`;
  const report = pathFor(t.subject, t.actionId, `${lane}.md`);
  atomicText(report, bodyText(result.report, 'original reviewer report'));
  const work = resolveWork((t.subject as { key: string }).key);
  const range = scope === 'design' ? designReviewContext(work) : workExecutionContext(work);
  const head = range.head, base = head === null ? null : invocation.base;
  const nativeLane = pathFor(t.subject, t.actionId, `${lane}.invocation.json`);
  const callbackLane = pathFor(t.subject, t.actionId, `${lane}.dispatch.json`);
  const selected = existsSync(nativeLane) ? JSON.parse(readFileSync(nativeLane, 'utf8'))
    : existsSync(callbackLane) ? JSON.parse(readFileSync(callbackLane, 'utf8')).request
    : invocation.responseContract?.kind === 'review' ? invocation.responseContract : null;
  if (selected && (selected.head !== head || (head === null ? null : selected.base) !== base
    || selected.scope && selected.scope !== scope || selected.taskNumber !== taskNumber
    || selected.inputs && canonical(selected.inputs) !== canonical(t.inputs)
    || selected.outputs && canonical(selected.outputs) !== canonical(outputs))) {
    fail('ASDF_CONTROLLER_CONTEXT', 'the actual reviewer return is not for the current exact captured scope/range/outputs');
  }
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
  const t = invocation.ticket, parsed = capturedReturn(invocation, worker);
  if (parsed.failure) return parsed.failure;
  const returned = parsed.result!;
  if ('verdict' in returned) {
    const outputs = invocation.directive.outputs.filter(o => o.type === 'review').map(o => {
      const path = enginePath(location(t.subject), o.relativePath);
      if (existsSync(path) && readFileSync(path, 'utf8') !== returned.report) {
        const original = fingerprint(path), history = enginePath(location(t.subject), 'evidence', 'history', `${o.id}-${original.sha256}.bytes`);
        if (!existsSync(history)) {
          mkdirSync(dirname(history), { recursive: true });
          writeFileSync(history, readFileSync(path), { flag: 'wx' });
        }
        if (fingerprint(history).sha256 !== original.sha256) fail('ASDF_CONTROLLER_HISTORY', 'retained original review bytes differ');
        const envelope = history.replace(/\.bytes$/, '.json');
        if (!existsSync(envelope)) atomicJson(envelope, { schemaVersion: 2, kind: 'artifact-history', subject: t.subject,
          original, preserved: fingerprint(history), observedAt: new Date().toISOString() });
      }
      if (!existsSync(path) || readFileSync(path, 'utf8') !== returned.report) atomicText(path, returned.report);
      return fingerprint(path);
    });
    const scope = t.stageId === 'design-review' ? 'design' : 'self';
    const receipt = reviewReceipt(invocation, scope, outputs, worker);
    const event = bind(t, 'stage-result', { outcome: returned.verdict === 'pass' ? 'complete' : 'failed',
      outputs, evidence: [receipt], sensorInputs: { indexes: [] },
      ...(returned.verdict === 'fail' ? { failure: { kind: 'check', reason: 'The selected review has unresolved findings.', source: receipt } } : {}) }, 'report');
    immutableJson(pathFor(t.subject, t.actionId, 'report.json'), event);
    const mutation = engine('report', t.subject, event);
    return { status: 'reported', stageId: t.stageId, mutation, directive: nextController(t.subject) };
  }
  const result = returned;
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
    const reviews: { scope: 'design' | 'task' | 'self'; taskNumber?: number }[] =
      !invocation.responseContract && t.stageId === 'design-review' ? [{ scope: 'design' }]
        : !invocation.responseContract && t.stageId === 'self-review' ? [{ scope: 'self' }]
        : t.stageId === 'implementation' ? (tasks ?? []).map(taskNumber => ({ scope: 'task', taskNumber })) : [];
    for (const r of reviews) {
      const lane = `review-${r.scope}-${r.taskNumber ?? 0}`, cache = pathFor(t.subject, t.actionId, `${lane}.return.json`);
      if (!existsSync(cache)) {
        if (!host?.review || r.scope !== 'design' && (!invocation.execution || !invocation.base)) fail('ASDF_CONTROLLER_CAPABILITY', 'a real selected review result is required; capture it before completing this stage');
        const dispatched = pathFor(t.subject, t.actionId, `${lane}.dispatch.json`);
        if (existsSync(dispatched)) fail('ASDF_CONTROLLER_INVOCATION_UNCERTAIN', 'this reviewer was already invoked; observe its actual terminal result rather than dispatching again');
        const work = resolveWork((t.subject as { key: string }).key);
        const range = r.scope === 'design' ? designReviewContext(work) : workExecutionContext(work);
        const request = { ...r, head: range.head, base: range.head === null ? null : invocation.base, outputs: result.outputs };
        atomicJson(dispatched, { schemaVersion: 2, kind: 'controller-review-dispatch', subject: t.subject,
          actionId: t.actionId, attemptId: t.attemptId, stageId: t.stageId, lane, state: 'invoked', request,
          observedAt: new Date().toISOString() });
        const returned = await host.review({ ...invocation, context: [...invocation.context,
          ...(invocation.review?.context ?? reviewSelection().context)] }, request);
        if (returned?.completion === 'started') nonterminalResult(invocation, lane, returned);
        hostResult(t.subject, t.actionId, lane, returned);
      }
      const parsedReview = capturedReturn(invocation, fingerprint(cache), lane);
      if (parsedReview.failure) return parsedReview.failure;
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
  return { status: 'reported', stageId: t.stageId, mutation, directive: nextController(t.subject) };
}
async function dispatch(invocation: Invocation, host: ControllerHost): Promise<HostReturn> {
  const execute = workerExecutor(invocation.directive, host), bindings = invocation.directive.bindings!;
  markInvoked(invocation);
  for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) await host.skills![skill.name](invocation);
  return execute(invocation);
}
async function dispatchEffect(i: Invocation, host: ControllerHost, reconcile: boolean) {
  const execute = effectExecutor(i.directive, host, !reconcile), bindings = i.directive.bindings;
  if (!reconcile && bindings) {
    markInvoked(i);
    for (const skill of bindings.skills.filter(s => s.resolution === 'host-capability')) await host.skills![skill.name](i);
  }
  if (!reconcile && !bindings) markInvoked(i);
  return execute(i, reconcile);
}
function markInvoked(i: Invocation) {
  const path = pathFor(i.ticket.subject, i.ticket.actionId, 'dispatch.json');
  const prior = JSON.parse(readFileSync(path, 'utf8'));
  if (prior.state !== 'not-invoked') fail('ASDF_CONTROLLER_INVOCATION_UNCERTAIN', 'this invocation may already have executed; reconcile before dispatch');
  atomicJson(path, { ...prior, state: 'invoked', observedAt: new Date().toISOString() });
}
export function recoverNotInvoked(subject: Subject, actionId: string) {
  const i = saved(subject, actionId), l = location(subject), s = readSnapshot(l)!;
  const path = pathFor(subject, actionId, 'dispatch.json');
  if (!existsSync(path) || JSON.parse(readFileSync(path, 'utf8')).state !== 'not-invoked') {
    fail('ASDF_CONTROLLER_INVOCATION_UNCERTAIN', 'there is no proof that this invocation did not execute; reconcile its actual outcome');
  }
  const eventPath = pathFor(subject, actionId, 'not-invoked.event.json');
  const event = existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8'))
    : { ...bind(i.ticket, 'dispatch-not-invoked', { source: fingerprint(path) }, 'not-invoked'), expectedRevision: s.revision };
  immutableJson(eventPath, event);
  return { mutation: engine('report', subject, event), directive: engine('next', subject) };
}
export async function runController(subject: Subject, host: ControllerHost = {}, base?: string): Promise<any> {
  promoteRequestConversation(subject);
  if (!host.effect && host.provider) {
    const d: Directive = engine('next', subject);
    if (d.kind === 'run-stage' && d.ticket.effect && !customizedEffect(d.bindings)
      && !['create-local-work', 'adopt-ado-work'].includes(d.ticket.effect.operation)) {
      await preflightProviderEffect(d.ticket.effect, host.provider);
    }
    host = { ...host, effect: (i, reconcile) => providerEffectBridge(i, reconcile, host.provider!) };
  }
  const prepared = prepareController(subject, base, host);
  if (prepared.status !== 'prepared') return prepared;
  const i = prepared.invocation as Invocation, t = i.ticket;
  if (t.effect) {
    if (t.effect.operation === 'create-local-work' || t.effect.operation === 'adopt-ado-work') {
      markInvoked(i);
      const result = t.effect.operation === 'create-local-work' ? executeLocalIntake((subject as { id: string }).id)
        : adoptIntake((subject as { id: string }).id);
      promoteRequestConversation(subject);
      return { status: 'reported', ...result, directive: engine('next', subject) };
    }
    const proof = await dispatchEffect(i, host, false);
    return reportEffect(i, proof);
  }
  const returned = await dispatch(i, host);
  if (returned?.completion === 'started') nonterminalResult(i, 'worker', returned);
  const capture = hostResult(subject, t.actionId, 'worker', returned);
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
  promoteRequestConversation(subject);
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
      if (previous.kind === 'terminal-return-failure') return reportMalformed(i, previous.source, previous.lane);
      const mutation = engine('report', subject, previous);
      return { status: 'reported', mutation, directive: engine('next', subject) };
    }
  }
  const dispatch = pathFor(subject, actionId, 'dispatch.json');
  if (existsSync(dispatch) && JSON.parse(readFileSync(dispatch, 'utf8')).state === 'not-invoked') {
    return { status: 'not-invoked', directive: d, recovery: { operation: 'controller recover-not-invoked', subject, actionId } };
  }
  if (effect) {
    if (effect.operation === 'create-local-work' || effect.operation === 'adopt-ado-work') {
      const result = effect.operation === 'create-local-work' ? executeLocalIntake((subject as { id: string }).id)
        : adoptIntake((subject as { id: string }).id);
      promoteRequestConversation(subject);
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
  return { status: 'wait', directive: d, reason: 'No captured terminal result. Observe this exact invocation; an uncertain invocation cannot be dispatched again.' };
}
export function captureUserPrompt(input: unknown): { proof: FileProof } | null {
  if (watchTimer((input as any)?.prompt)) { captureNativeTimer(input); return null; }
  return retainSelectedPrompt(input);
}
export function selectControllerConversation(input: unknown) {
  const v = record(input, ['subject', 'observation', 'sessionStart', 'entry'], 'explicit ASDF conversation selection'), subject = parseSubject(v.subject);
  const l = location(subject), snapshot = readSnapshot(l);
  if (!snapshot) fail('ASDF_ENGINE_BINDING', 'select an existing opened ASDF request or work');
  if (v.observation !== undefined && (v.sessionStart !== undefined || v.entry !== undefined)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'use one actual observation route, not mixed sources');
  if (v.observation?.agentId || v.observation?.parentAgentId) fail('ASDF_ENGINE_HUMAN_SOURCE', 'only the actual parent conversation user observation can select ASDF work');
  const captured = v.observation === undefined ? retainSelectionEntry(l, v.sessionStart, v.entry) : retainPrompt(l, promptPayload(v.observation));
  const raw = JSON.parse(readFileSync(captured.proof.path, 'utf8'));
  const event = { schemaVersion: 2, eventId: `native-selection-${raw.observerId}`, subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow',
    kind: 'native-conversation', source: captured.proof };
  const eventPath = enginePath(l, 'engine', 'native-selections', `${raw.observerId}.json`);
  const originalEvent = existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')) : event;
  immutableJson(eventPath, originalEvent);
  const mutation = engine('report', subject, originalEvent);
  publishConversationIndex(l);
  const directive = engine('next', subject);
  presentQuestion(subject, directive);
  return { mutation, capture: captured.proof, directive: engine('next', subject) };
}
export function captureSessionStart(input: unknown): { proof: FileProof } {
  const v = hookPayload(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'source', 'initialPrompt', 'initial_prompt', 'hook_event_name'], 'documented sessionStart payload');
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
export function captureToolResult(input: unknown): { proof: FileProof; kind?: 'user-response' } | null {
  const v = toolPayload(input);
  if (v.toolName === 'ask_user') {
    const captured = retainFormResponse(input);
    return captured ? { ...captured, kind: 'user-response' } : null;
  }
  if (v.toolName !== 'task') return captureNativeTool(input);
  let args = v.toolArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); }
    catch { return null; }
  }
  const prompt = typeof args?.prompt === 'string' ? args.prompt : '';
  const marker = /^ASDF_RESULT_CAPTURE=(\{[^\r\n]+\})$/m.exec(prompt);
  if (!marker) return null;
  const selection = record(JSON.parse(marker[1]), ['subject', 'actionId', 'lane'], 'result capture selection');
  const subject = parseSubject(selection.subject), actionId = string(selection.actionId, 'captured action');
  if (!/^(worker|review-(design|self)-0|review-task-[1-9]\d*)$/.test(selection.lane)) fail('ASDF_CONTROLLER_CAPTURE', 'unknown result lane');
  const i = saved(subject, actionId), snapshot = readSnapshot(location(subject))!;
  const attempt = snapshot.stages[i.ticket.stageId];
  if (attempt?.state !== 'running' || attempt.actionId !== actionId || attempt.attemptId !== i.ticket.attemptId) fail('ASDF_CONTROLLER_CAPTURE', 'the exact selected invocation is no longer running');
  const laneFile = selection.lane === 'worker' ? pathFor(subject, actionId, 'invocation.json')
    : pathFor(subject, actionId, `${selection.lane}.invocation.json`);
  if (!existsSync(laneFile)) fail('ASDF_CONTROLLER_CAPTURE', 'prepare this exact selected review lane before capturing it');
  const lane = JSON.parse(readFileSync(laneFile, 'utf8'));
  const returned = nativeTaskReturn(lane, input, fingerprint(laneFile), { subject, actionId, lane: selection.lane });
  if (nativeStartAcknowledgement(returned.text)) {
    nonterminalResult(i, selection.lane, returned, input);
  }
  const proof = hostResult(subject, actionId, selection.lane, returned, 'native-sync', input);
  return { proof };
}
export function prepareControllerReview(subject: Subject, native?: NativeCapabilities) {
  const snapshot = readSnapshot(location(subject))!, a = Object.entries(snapshot.stages).find(([, a]) => a.state === 'running');
  if (!a?.[1].actionId) fail('ASDF_CONTROLLER_CAPTURE', 'no running selected stage');
  const i = saved(subject, a[1].actionId);
  const worker = fingerprint(pathFor(subject, i.ticket.actionId, 'worker.return.json'));
  const result = terminalReturn(i, decodeReturn(subject, worker).result.text);
  if ('verdict' in result) return { status: 'captured', next: 'controller reconcile', subject };
  const lanes = i.ticket.stageId === 'implementation' ? (result.tasks ?? []).map(n => `review-task-${n}`)
    : i.ticket.stageId === 'design-review' ? ['review-design-0'] : i.ticket.stageId === 'self-review' ? ['review-self-0'] : [];
  const lane = lanes.find(lane => !existsSync(pathFor(subject, i.ticket.actionId, `${lane}.return.json`)));
  if (!lane) return { status: 'captured', next: 'controller reconcile', subject };
  if (existsSync(pathFor(subject, i.ticket.actionId, `${lane}.dispatch.json`))
    || existsSync(pathFor(subject, i.ticket.actionId, `${lane}.invocation.json`))) {
    return { status: 'awaiting-terminal', lane, subject,
      reason: 'The selected reviewer may already be running; capture its actual terminal return without another dispatch.' };
  }
  if (!native) fail('ASDF_CONTROLLER_CAPABILITY', 'declare the actual selected native reviewer executor before requesting this lane');
  const selected = i.review ?? reviewSelection(native);
  if (!selected.binding.path || fingerprint(selected.binding.path).sha256 !== selected.binding.provenance.hash) fail('ASDF_CONTROLLER_CONTEXT', 'selected review instructions changed; preserve the invocation rather than substituting them');
  const bindings: NonNullable<RunDirective['bindings']> = { agent: selected.binding, skills: [], instructions: [], sensors: [] };
  const scope = lane.startsWith('review-design-') ? 'design' : lane.startsWith('review-self-') ? 'self' : 'task';
  const work = resolveWork((subject as { key: string }).key);
  const range = scope === 'design' ? designReviewContext(work) : workExecutionContext(work);
  const path = pathFor(subject, i.ticket.actionId, `${lane}.invocation.json`);
  const review = { schemaVersion: 2, kind: 'controller-review-invocation', subject, actionId: i.ticket.actionId,
    scope, ...(scope === 'task' ? { taskNumber: Number(lane.slice('review-task-'.length)) } : {}), inputs: i.ticket.inputs, outputs: result.outputs,
    head: range.head, base: range.head === null ? null : i.base, context: [...i.context, ...selected.context], native: nativeExecutor(bindings, native),
    responseContract: { kind: 'review' },
    ...(readSnapshot(location(subject))?.nativeConversation ? { sessionId: readSnapshot(location(subject))!.nativeConversation!.sessionId } : {}) };
  immutableJson(path, review);
  return { status: 'review-needed', invocation: review, invocationFile: path, outputs: result.outputs, lane,
    invocationMarker: `ASDF_INVOCATION=${JSON.stringify(fingerprint(path))}`,
    captureMarker: `ASDF_RESULT_CAPTURE=${JSON.stringify({ subject, actionId: i.ticket.actionId, lane })}`,
    returnSchema: { verdict: 'pass|fail', findings: ['unresolved finding'], report: 'original review Markdown' } };
}
export function respondController(input: unknown): any {
  const v = record(input, ['subject', 'questionId', 'targetHash', 'decision', 'answer', 'capture'], 'controller response'),
    subject = parseSubject(v.subject), l = location(subject), snapshot = readSnapshot(l)!;
  const capture = parseProof(v.capture), raw = JSON.parse(readFileSync(capture.path, 'utf8'));
  if (fingerprint(capture.path).sha256 !== capture.sha256 || raw.schemaVersion !== 2
    || !['host-user-prompt', 'host-user-form'].includes(raw.kind)
    || raw.messageIdSource !== 'observer') fail('ASDF_CONTROLLER_CAPTURE', 'use the original observed user response capture');
  if (raw.kind === 'host-user-form' && formAction(raw.payload?.toolResult) !== 'accept') fail('ASDF_ENGINE_HUMAN_SOURCE', 'a dismissed or unknown form result supplies no workflow decision');
  const text = originalPromptText(raw);
  const eventPath = enginePath(l, 'evidence', 'decisions', `${raw.observerId}.event.json`);
  if (existsSync(eventPath)) {
    const event = JSON.parse(readFileSync(eventPath, 'utf8'));
    const decision = JSON.parse(readFileSync(verifyProof(l, event.source), 'utf8'));
    if (decision.questionId !== v.questionId || decision.targetHash !== v.targetHash || decision.decision !== v.decision
      || decision.answer !== v.answer || decision.source.text !== text || decision.source.sessionId !== raw.sessionId) {
      fail('ASDF_CONTROLLER_REPLAY', 'this original captured message is already bound to another decision; its evidence was preserved');
    }
    return { mutation: engine('decide', subject, event), directive: engine('next', subject) };
  }
  const attempt = Object.entries(snapshot.stages).find(([, a]) => (v.decision === 'retry' ? a.retryQuestion : a.question)?.id === v.questionId);
  const question = attempt && (v.decision === 'retry' ? attempt[1].retryQuestion : attempt[1].question);
  if (!question || question.target.hash !== v.targetHash) fail('ASDF_ENGINE_DECISION_STALE', 'answer the exact recorded current target');
  const original = enginePath(l, 'evidence', 'decisions', `${raw.observerId}.capture.json`);
  immutableJson(original, raw);
  const decision = enginePath(l, 'evidence', 'decisions', `${raw.observerId}.json`);
  immutableJson(decision, { schemaVersion: 2, kind: 'human-decision', subject, questionId: v.questionId, targetHash: v.targetHash,
    decision: v.decision, answer: v.answer, source: { kind: 'host-message', role: 'user', sessionId: raw.sessionId,
      messageId: raw.observerId, messageIdSource: 'observer', text, observedAt: raw.observedAt,
      capture: fingerprint(original) } });
  const [stageId, a] = attempt!;
  const event = { schemaVersion: 2, eventId: `decision-${raw.observerId}`, subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan),
    stageId, attemptId: a.attemptId, actionId: a.actionId, kind: 'decision', decision: v.decision, source: fingerprint(decision) };
  immutableJson(eventPath, event);
  return { mutation: engine('decide', subject, event), directive: engine('next', subject) };
}
function originalUser(subject: Subject, proof: FileProof) {
  const raw = JSON.parse(readFileSync(proof.path, 'utf8'));
  const text = raw.kind === 'native-selection-entry' ? raw.entry : raw.payload?.prompt;
  if (fingerprint(proof.path).sha256 !== proof.sha256 || raw.schemaVersion !== 2 || !['host-user-prompt', 'native-selection-entry'].includes(raw.kind)
    || raw.messageIdSource !== 'observer' || !raw.observerId || !raw.sessionId || !text) fail('ASDF_CONTROLLER_CAPTURE', 'use an original observed prompt, never a worker decision summary');
  const path = enginePath(location(subject), 'evidence', 'decisions', `${raw.observerId}.capture.json`);
  atomicJson(path, raw);
  return { kind: 'host-message', role: 'user', sessionId: raw.sessionId, messageId: raw.observerId,
    messageIdSource: 'observer', text, observedAt: raw.observedAt, capture: fingerprint(path) };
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
  promoteRequestConversation(subject);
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
  const selected = selectedConversation(sessionId);
  if (!selected) return [];
  const root = enginePath(selected.location, 'engine', 'native-prompts');
  const captures = (existsSync(root) ? readdirSync(root) : []).filter(n => /^[0-9a-f-]+\.json$/.test(n)).flatMap(name => {
    const registry = JSON.parse(readFileSync(join(root, name), 'utf8'));
    const path = registry.original.path, raw = JSON.parse(readFileSync(path, 'utf8'));
    return ['host-user-prompt', 'host-user-form', 'native-selection-entry'].includes(raw.kind) && raw.sessionId === sessionId
      ? [{ kind: raw.kind, observerId: raw.observerId, messageIdSource: 'observer', observedAt: raw.observedAt,
        text: originalPromptText(raw), ...(raw.kind === 'host-user-form' ? { action: raw.action } : {}), proof: fingerprint(path) }] : [];
  });
  const origin = originalConversationEntry(selected.location, selected.selected,
    (owner, p) => JSON.parse(readFileSync(verifyProof(owner, p), 'utf8')));
  if (origin.raw.sessionId === sessionId && !captures.some(c => c.observerId === origin.raw.observerId)) {
    const raw = origin.raw;
    captures.unshift({ kind: raw.kind, observerId: raw.observerId, messageIdSource: 'observer', observedAt: raw.observedAt,
      text: raw.kind === 'native-selection-entry' ? raw.entry : raw.payload.prompt, proof: origin.proof });
  }
  return captures;
}
export async function liveController(input: unknown, host: ControllerHost) {
  const v = record(input, ['workKey', 'threadId', 'rootWorkKey', 'operation', 'key'], 'local PR continuation');
  const work = resolveWork(v.workKey);
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the existing numeric live adapters for ADO work');
  let watch = v.operation === 'prepare' ? prepareLocalPRWait(work, v.threadId, v.rootWorkKey) : readLocalPRWatch(work);
  if (!watch) fail('ASDF_LIVE_STALE', 'prepare this actual PR wait first');
  let scheduling: 'available' | 'unavailable' = 'unavailable';
  if (loadWorkflow(work).snapshot.nativeConversation) {
    try {
      const bindings = nativeTools({ kind: 'work', key: work.key });
      if (['schedule-list', 'schedule-create', 'schedule-stop'].every(op => bindings.filter(b => b.operation === op).length === 1)) scheduling = 'available';
    } catch (e) { if ((e as any).code !== 'ASDF_PROVIDER_CAPABILITY') throw e; }
  }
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
    watch = finishLocalPRCheck(resolveWork(work.key), key, fingerprint(proof), undefined, scheduling === 'unavailable');
  } else if (v.operation !== 'prepare') fail('ASDF_LIVE_INVALID', 'choose bounded prepare or check');
  return { watch, ...localPRWatchActions(resolveWork(work.key), { watchId: watch.watchId, generation: watch.generation }, { scheduling }),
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
async function nativeIntake(input: any) {
  const subject: Subject = { kind: 'request', id: input.requestId };
  const jobId = `intake:${hashContent(canonical(input))}`, path = nativeJob(subject, jobId);
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')).result;
  const result = await intakeBridge(input, nativeRuntime(subject, jobId));
  atomicJson(path, { schemaVersion: 2, kind: 'native-job-result', subject, jobId, result });
  return result;
}
async function nativeEffect(subject: Subject, reconcile: boolean, base?: string) {
  const l = location(subject);
  let d: Directive = engine('next', subject), s = readSnapshot(l)!;
  let effect = d.kind === 'run-stage' ? d.ticket.effect : d.kind === 'reconcile' ? s.effects[d.id] : null;
  if (!effect || ['create-local-work', 'adopt-ado-work'].includes(effect.operation)) {
    return reconcile ? reconcileController(subject) : runController(subject, {}, base);
  }
  if (subject.kind === 'work' && d.kind === 'run-stage' && ['create-pr', 'merge-pr'].includes(effect.operation)) {
    await preflightProviderEffect(effect, nativeRuntime(subject, `pr-capability:${effect.effectId}`));
    const marker = pathFor(subject, effect.actionId, `pr-preflight-${hashContent(s.nativeConversation!.selectionId)}.json`);
    if (!existsSync(marker)) {
      await nativePRTarget({ subject, targetRefName: s.prTarget!.targetRefName, refresh: true });
      d = engine('next', subject); s = readSnapshot(l)!;
      if (d.kind !== 'run-stage' || !d.ticket.effect) return { status: d.kind, directive: d };
      effect = d.ticket.effect;
      immutableJson(marker, { schemaVersion: 2, kind: 'native-pr-preflight', subject, actionId: effect.actionId,
        selectionId: s.nativeConversation!.selectionId, binding: s.prTarget, observedRevision: s.revision });
    }
  }
  const jobId = `${reconcile ? 'reconcile' : 'effect'}:${effect.effectId}${reconcile ? `:${s.revision}` : ''}`;
  const runtime = nativeRuntime(subject, jobId, effect), resultPath = nativeJob(subject, jobId);
  if (existsSync(resultPath)) return JSON.parse(readFileSync(resultPath, 'utf8')).result;
  let i: Invocation;
  if (d.kind === 'run-stage') {
    await preflightProviderEffect(effect, runtime, true);
    const prepared = prepareController(subject, base, { effect: async () => { throw new Error('native host executes the prepared tool, not this callback'); } });
    if (prepared.status !== 'prepared') return prepared;
    i = prepared.invocation;
    markInvoked(i);
  } else {
    i = saved(subject, effect.actionId);
    const dispatch = JSON.parse(readFileSync(pathFor(subject, effect.actionId, 'dispatch.json'), 'utf8'));
    if (dispatch.state === 'not-invoked') return { status: 'not-invoked',
      recovery: { operation: 'controller recover-not-invoked', subject, actionId: effect.actionId } };
    if (!reconcile && existsSync(pathFor(subject, effect.actionId, 'report.json'))) return { status: 'reconcile', directive: d };
  }
  const proof = await providerEffectBridge(i, reconcile, runtime);
  // This is a fresh observation after original ID retention, never a rewritten
  // persisted report. The original invocation and exact effect stay unchanged.
  i = { ...i, ticket: { ...i.ticket, expectedRevision: readSnapshot(l)!.revision } };
  let result;
  if (reconcile) {
    const value = JSON.parse(readFileSync(verifyProof(l, proof), 'utf8'));
    result = { status: 'reported', mutation: engine('report', subject, bind(i.ticket, 'effect-result',
      { effectId: effect.effectId, outcome: value.outcome, returnedId: value.returnedId, source: proof }, `reconcile-${proof.sha256}`)),
      directive: engine('next', subject) };
  } else result = reportEffect(i, proof);
  atomicJson(resultPath, { schemaVersion: 2, kind: 'native-job-result', subject, jobId, result });
  return result;
}
async function nativePRTarget(input: unknown) {
  const v = record(input, ['subject', 'targetRefName', 'refresh'], 'actual native PR target selection'), subject = parseSubject(v.subject);
  if (subject.kind !== 'work') fail('ASDF_WORK_REFERENCE', 'PR delivery belongs to actual selected work');
  const work = resolveWork(subject.key), execution = workExecutionContext(work);
  if (work.delivery.mode !== 'pr' || !/^refs\/heads\/[^\s]+$/.test(v.targetRefName)) {
    fail('ASDF_PROVIDER_CAPABILITY', 'supply the actual selected PR target ref; no default branch is inferred');
  }
  const candidates = nativeTools(subject).filter(t => t.operation === 'pr-target');
  if (candidates.length !== 1) fail('ASDF_PROVIDER_CAPABILITY', 'actual source/target/repository read capability is unavailable');
  const tool = candidates[0], sourceRef = `refs/heads/${execution.branch}`;
  if (!tool.parameters.targetRef && !tool.reads?.some(r => Object.values(r.arguments).includes(v.targetRefName))) {
    fail('ASDF_PROVIDER_CAPABILITY', 'the discovered read recipe does not include this exact target branch');
  }
  if (v.refresh !== undefined && typeof v.refresh !== 'boolean') fail('ASDF_CONTROLLER_ARGUMENT', 'refresh is a boolean, not approval or a caller timestamp');
  const refreshPath = pathFor(subject, 'native-pr-target-refresh', 'pending.json');
  const request = { subject, head: execution.head, targetRefName: v.targetRefName,
    selectionId: readSnapshot(location(subject))!.nativeConversation!.selectionId };
  let jobId = `pr-target:${hashContent(canonical(request))}`;
  if (v.refresh) {
    const prior = existsSync(refreshPath) ? JSON.parse(readFileSync(refreshPath, 'utf8')) : null;
    if (prior?.pending && canonical(prior.request) !== canonical(request)) fail('ASDF_NATIVE_PENDING', 'finish the exact pending target read before changing its selection');
    jobId = prior?.pending ? prior.jobId : `pr-target-refresh:${randomUUID()}`;
    if (!prior?.pending) atomicJson(refreshPath, { schemaVersion: 2, kind: 'native-pr-target-refresh', request, jobId, pending: true });
  }
  const runtime = nativeRuntime(subject, jobId), l = location(subject);
  const args = argumentsFor(tool as any, { org: work.delivery.repository.org, project: work.delivery.repository.project,
    repository: work.delivery.repository.name, sourceRef, ...(tool.parameters.targetRef ? { targetRef: v.targetRefName } : {}) });
  runtime.validate?.(tool as any, args);
  const actual = await runtime.call(tool as any, args, l.root), b = record(actual.result,
    ['repository', 'repositoryId', 'sourceRefName', 'sourceHead', 'targetRefName', 'targetHead'], 'actual native PR refs');
  if (b.sourceRefName !== sourceRef || b.sourceHead !== execution.head || b.targetRefName !== v.targetRefName) fail('ASDF_ENGINE_EVIDENCE_STALE', 'source/target observations differ from the actual selected request');
  const original = pathFor(subject, jobId, 'pr-target.original.json');
  immutableJson(original, { schemaVersion: 2, kind: 'native-pr-target-source', subject, call: actual.original,
    connection: actual.connection, scope: actual.scope });
  const source = pathFor(subject, jobId, 'pr-target.json');
  immutableJson(source, { schemaVersion: 2, kind: 'pr-target-binding', subject, ...b,
    observedAt: actual.observedAt, connectionId: actual.connection.id, original: fingerprint(original) });
  const eventPath = pathFor(subject, jobId, 'pr-target.event.json'), s = readSnapshot(l)!;
  const event = existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')) : {
    schemaVersion: 2, eventId: `pr-target-${fingerprint(source).sha256}`, subject, expectedRevision: s.revision,
    graphHash: graphHash(s.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow',
    kind: 'observation', source: fingerprint(source) };
  immutableJson(eventPath, event);
  const result = { mutation: engine('observe', subject, event), binding: b, directive: engine('next', subject) };
  if (v.refresh) atomicJson(refreshPath, { schemaVersion: 2, kind: 'native-pr-target-refresh', request, jobId, pending: false,
    original: fingerprint(original), observation: fingerprint(source) });
  return result;
}
export const CONTROLLER_HELP = `ASDF bounded controller
  controller roots -File <{}>
  controller prepare -File <{subject,base?,native?}> [-Adapter <absolute-module>]
  controller run|reconcile -File <{subject,base?}> [-Adapter <absolute-module>]
  controller select-session -File <{subject,observation:<actual-userPromptSubmitted-payload>}>
  controller select-session -File <{subject,sessionStart:<original-bootstrap-payload>,entry:<whole-user-entry>}>
  controller recover-not-invoked -File <{subject,actionId}>
  controller respond -File <{subject,questionId,targetHash,decision,answer,capture}>
  controller capture-user -File <documented-userPromptSubmitted-payload>
  controller capture-timer -File <original-userPromptSubmitted-timer-payload>
  controller capture-tool -File <documented-postToolUse-payload>
  controller capture-session -File <documented-sessionStart-payload>
  controller tools -File <{subject,tools:[actual-tool/schema/binding...]}>
  controller tool-start|tool-state -File <{subject,callId}>
  controller tool-submit -File <{subject,callId,capture,value:{connection,scope,result}}>
  controller pr-target -File <{subject,targetRefName,refresh?:boolean}>
  controller bind-session -File <{subject,threadId:null|uuid,capture}>
  controller review-prepare -File <{subject,native:<actual-capabilities>}>
  controller intake -File <{requestId,operation:"browse"|"preview",scope,levelId,...}> [-Adapter <module>]
  controller classify -File <{subject:{kind:"work",key},values:{fact:boolean},capture}>
  controller enroll -File <{requestId,workKey,values:{fact:boolean},capture}>
  controller user-captures -File <{sessionId}>
  controller session-handoff -File <{selection}> [-Adapter <actual-native-host-module>]
  controller live -File <{workKey,operation:"prepare"|"check",threadId?,rootWorkKey?,key?}> [-Adapter <module>]
  controller schedule -File <{workKey,operation:"prepare"|"inventory"|"reconcile"|"register"|"bind"|"observations"|"check"|"suspend"|"stop",threadId?,rootWorkKey?,key?,timer?:original-timer-proof}>
  controller refresh -File <{subject}> [-Adapter <actual-observation-module>]
Adapter modules export default ControllerHost. run performs exactly one engine-selected action.
No Adapter is needed for native provider/scheduler calls: register the actually discovered schemas,
follow tool-needed with tool-start, invoke those exact host arguments, retain the original postToolUse
capture, then tool-submit the actual typed provider projection and continue the same operation.
tool-state exposes original captures and returned IDs. An invoked write missing its result is uncertain, not retryable;
a failed or lost read is simply prepared again. Supporting reads need no tool-submit.
PR run preflights fresh actual source/target reads; autocomplete is not proof of merge.
schedule uses actual complete inventories and IDs; missing capabilities mean manual continuation.
Workers still use native prepare with actual agents, skills,
instructionExecutor (for instruction-file bindings), and terminal:"synchronous".
prepare checks the selected executor before start and returns exact invocation/result markers.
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
    else if (operation === 'capture-timer') value = captureNativeTimer(input);
    else if (operation === 'capture-session') value = captureSessionStart(input);
    else if (operation === 'bind-session') value = bindControllerSession(input);
    else if (operation === 'capture-tool') value = captureToolResult(input);
    else if (operation === 'tools') value = registerNativeTools(input);
    else if (operation === 'tool-start') value = startNativeTool(input);
    else if (operation === 'tool-state') value = nativeToolState(input);
    else if (operation === 'tool-submit') value = submitNativeTool(input);
    else if (operation === 'schedule') value = await nativeSchedule(input);
    else if (operation === 'pr-target') value = await nativePRTarget(input);
    else if (operation === 'select-session') value = selectControllerConversation(input);
    else if (operation === 'recover-not-invoked') {
      record(input, ['subject', 'actionId'], 'uninvoked recovery');
      value = recoverNotInvoked(parseSubject(input.subject), string(input.actionId, 'selected action'));
    }
    else if (operation === 'intake') {
      value = host.provider ? await intakeBridge(input, host.provider) : await nativeIntake(input);
    }
    else if (operation === 'classify') value = classifyController(input);
    else if (operation === 'enroll') value = enrollController(input);
    else if (operation === 'user-captures') {
      record(input, ['sessionId'], 'capture selection'); value = userCaptures(string(input.sessionId, 'actual native session identity'));
    }
    else if (operation === 'session-handoff') {
      record(input, ['selection'], 'native selection'); value = await handoffSession(input.selection, host.session ?? { kind: 'in-session' });
    }
    else if (operation === 'live') value = p['-Adapter'] ? await liveController(input, host) : await nativeSchedule(input);
    else if (operation === 'respond') value = respondController(input);
    else {
      record(input, ['subject', 'base', ...(['prepare', 'review-prepare'].includes(operation) ? ['native'] : [])], 'controller request');
      const subject = parseSubject(input.subject);
      if (operation === 'prepare') value = prepareController(subject, input.base, host, input.native);
      else if (operation === 'refresh') {
        if (p['-Adapter']) value = await refreshController(subject, host);
        else {
          if (subject.kind !== 'work') fail('ASDF_WORK_REFERENCE', 'refresh only the selected actual work');
          const bindings = nativeTools(subject).filter(t => ['observation', 'read-pr'].includes(t.operation));
          if (bindings.length !== 1) fail('ASDF_CONTROLLER_CAPABILITY', 'actual selected-work provider observation capability is unavailable');
          const work = resolveWork(subject.key), revision = loadWorkflow(work).snapshot.revision;
          value = await nativeRefresh(work, bindings[0], `refresh:${revision}`);
        }
      }
      else if (operation === 'review-prepare') value = prepareControllerReview(subject, input.native);
      else if (operation === 'run') value = p['-Adapter'] ? await runController(subject, host, input.base) : await nativeEffect(subject, false, input.base);
      else if (operation === 'reconcile') {
        const d = engine('next', subject);
        value = !p['-Adapter'] && d.kind === 'reconcile' && d.operation !== 'recover'
          ? await nativeEffect(subject, true) : await reconcileController(subject, host);
      }
      else fail('ASDF_CONTROLLER_ARGUMENT', 'unknown bounded controller operation');
    }
    return { exitCode: 0, output: JSON.stringify(value) };
  } catch (error) {
    const pending = nativeNeeded(error);
    if (pending) return { exitCode: 0, output: JSON.stringify(pending) };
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
