// One bounded action per invocation. Routing and admission stay in the engine;
// the host executes the selected instructions and returns its actual result.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runEngine, loadWorkflow } from './engine.ts';
import { fingerprint, verifyProof, verifyArtifact, designReviewContext } from './engineEvidence.ts';
import { requestLocation, workLocation, readSnapshot, readTransition, enginePath } from './engineStore.ts';
import { atomicJson, atomicText, withDirectoryGuard } from './localState.ts';
import { contextPath, getSettings } from './settings.ts';
import { workExecutionContext } from './execution.ts';
import { resolveWork } from './work.ts';
import { adoptIntake, executeLocalIntake, intakeRoots } from './backlogIntake.ts';
import { canonical, hashContent } from './harness.ts';
import { AsdfError, fail } from './util.ts';
import { record, parseSubject, parseProof, string, type ActionTicket, type Directive,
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
import { selectedConversation, publishConversationIndex, promptPayload, retainPrompt, retainSelectedPrompt, retainSelectionEntry,
  conversationIndexMatches, originalConversationEntry, retainFormResponse, originalPromptText, formAction } from './engineNativeChat.ts';
import { parseHostReturn, nativeTaskReturn, backgroundAgentId, hasFinalResult } from './controllerReturn.ts';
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
  latestJson(path, value);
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
    if (!binding.path || !existsSync(binding.path)) continue;
    const p = fingerprint(binding.path);
    contents.push({ kind: binding.kind, name: binding.name, ...p, text: readFileSync(p.path, 'utf8') });
  }
  if (d.context) {
    const snapshot = loadWorkflow(resolveWork(d.context.key)).snapshot;
    for (const input of d.inputs) {
      const path = verifyArtifact(l, snapshot, input);
      if (!existsSync(path)) continue;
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
  // Run the worker with what this session has: its named agent when declared,
  // otherwise the session's instruction executor with the agent file as context.
  const agents = Array.isArray(capabilities?.agents) ? capabilities.agents : [];
  const declared = Array.isArray(capabilities?.skills) ? capabilities.skills : [];
  const named = bindings.agent.resolution === 'host-capability' && agents.includes(bindings.agent.name) ? bindings.agent.name : null;
  const agent = named ?? capabilities?.instructionExecutor ?? agents[0] ?? 'general-purpose';
  const skills = bindings.skills.filter(s => s.resolution === 'host-capability' && declared.includes(s.name)).map(s => s.name);
  return { agentType: agent, skills, terminal: 'synchronous' as const };
}
function customizedEffect(bindings: RunDirective['bindings']) {
  return !!bindings && [bindings.agent, ...bindings.skills, ...bindings.instructions].some(b => b.provenance.kind !== 'builtin');
}
function effectExecutor(d: RunDirective, host: ControllerHost, skills = true) {
  const bindings = d.bindings;
  const execute = customizedEffect(bindings) ? host.effects?.[bindings!.agent.name] : host.effect;
  if (typeof execute !== 'function') fail('ASDF_CONTROLLER_CAPABILITY', `selected effect worker ${bindings?.agent.name ?? d.ticket.effect!.operation} has no actual executor`);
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
  if (native) nativeExecutor(bindings, native);
  else workerExecutor(d, host ?? {});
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
export function prepareController(subject: Subject, base?: string, host?: ControllerHost, native?: NativeCapabilities): any {
  let d: Directive = engine('next', subject);
  if (d.kind === 'blocked' && d.adopt?.length) {
    // The person edited recorded documents; adopting them reopens the
    // approvals that covered them.
    engine('adopt', subject);
    d = engine('next', subject);
  }
  if (d.kind === 'wait' && d.question) {
    presentQuestion(subject, d);
    return { status: 'question', directive: engine('next', subject) };
  }
  if (d.kind !== 'run-stage' && d.kind !== 'ask') return { status: d.kind, directive: d };
  if (d.kind === 'run-stage') preflight(d, host, native);
  // Load before start so unreadable context never leaves an unobserved worker.
  const context = d.kind === 'run-stage' ? loadContext(d) : [];
  const review = undefined;
  if (d.kind === 'run-stage' && d.context) for (const output of d.outputs.filter(o => o.id === 'scope')) {
    const l = location(subject), outputPath = enginePath(l, output.path);
    if (!existsSync(outputPath)) continue;
    const bytes = readFileSync(outputPath), proof = fingerprint(outputPath);
    const history = enginePath(l, 'evidence', 'history', `${output.id}-${proof.sha256}.bytes`);
    if (!existsSync(history)) {
      mkdirSync(dirname(history), { recursive: true });
      writeFileSync(history, bytes, { flag: 'wx' });
    }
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
function retainStart(i: Invocation, lane: string, value: HostReturn, original?: unknown) {
  const path = pathFor(i.ticket.subject, i.ticket.actionId, `${lane}.start-${randomUUID()}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'controller-start-return', observedAt: new Date().toISOString(),
    result: value, ...(original ? { original: { route: 'postToolUse', payload: original } } : {}) });
  return path;
}
function nonterminalResult(i: Invocation, lane: string, value: HostReturn, original?: unknown): never {
  const path = retainStart(i, lane, value, original);
  fail('ASDF_CONTROLLER_CAPTURE', `a start acknowledgement is nonterminal; original observation retained at ${path}`);
}
function agentIndex(agentId: string) {
  return /^[A-Za-z0-9][\w-]{0,127}$/.test(agentId) ? join(contextPath(), 'host-captures', 'agents', `${agentId}.json`) : null;
}
// A worker the host moved to the background is finished by its read_agent reply.
function captureAgentReply(v: ReturnType<typeof toolPayload>, input: unknown): { proof: FileProof } | null {
  if (!getSettings() || v.agentId || v.parentAgentId) return null;
  let args = v.toolArgs;
  if (typeof args === 'string') try { args = JSON.parse(args); } catch { return null; }
  const index = typeof args?.agent_id === 'string' ? agentIndex(args.agent_id) : null;
  const text = v.toolResult?.textResultForLlm;
  if (!index || !existsSync(index) || !hasFinalResult(text)) return null;
  const { subject: raw, actionId, lane } = JSON.parse(readFileSync(index, 'utf8'));
  const subject = parseSubject(raw), laneName = String(lane ?? 'worker');
  if (!existsSync(pathFor(subject, actionId, 'invocation.json'))) return null;
  const i = saved(subject, actionId), attempt = readSnapshot(location(subject))?.stages[i.ticket.stageId];
  if (attempt?.state !== 'running' || attempt.actionId !== actionId) return null;
  const prior = pathFor(subject, actionId, `${laneName}.return.json`);
  if (existsSync(prior)) return { proof: fingerprint(prior) };
  return { proof: hostResult(subject, actionId, laneName, { text }, 'native-sync', input) };
}
function reportMalformed(i: Invocation, capture: FileProof, lane: string) {
  const path = pathFor(i.ticket.subject, i.ticket.actionId, 'report.json');
  const prior = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  const event = prior?.kind === 'terminal-return-failure' && prior.lane === lane && canonical(prior.source) === canonical(capture) ? prior
    : { ...bind(i.ticket, 'terminal-return-failure', { source: capture, lane }, `malformed-${capture.sha256.slice(0, 16)}`),
      expectedRevision: readSnapshot(location(i.ticket.subject))!.revision };
  latestJson(path, event);
  const mutation = engine('report', i.ticket.subject, event);
  return { status: 'reported', stageId: i.ticket.stageId, mutation, capture,
    failure: { kind: 'malformed-terminal-return', lane, source: capture },
    directive: nextController(i.ticket.subject) };
}
// The latest report for an action; earlier ones stay beside it.
function latestJson(path: string, value: unknown) {
  if (existsSync(path)) {
    const prior = readFileSync(path, 'utf8');
    if (canonical(JSON.parse(prior)) === canonical(value)) return;
    const history = path.replace(/\.json$/, `-${hashContent(prior).slice(0, 16)}.json`);
    if (!existsSync(history)) atomicText(history, prior);
  }
  atomicJson(path, value);
}
function capturedReturn(i: Invocation, proof: FileProof, lane = 'worker') {
  const roots = [location(i.ticket.subject).root, i.execution?.codeRoot].filter((r): r is string => typeof r === 'string');
  try { return { result: parseHostReturn(i, decodeReturn(i.ticket.subject, proof).result, lane, roots) }; }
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
export async function completeController(invocation: Invocation, worker: FileProof, _host?: ControllerHost): Promise<any> {
  const t = invocation.ticket, parsed = capturedReturn(invocation, worker);
  if (parsed.failure) return parsed.failure;
  const returned = parsed.result!;
  // The worker's report is taken as given: its outcome, outputs and evidence.
  if ('verdict' in returned) {
    const outputs = invocation.directive.outputs.filter(o => o.type === 'review').map(o => {
      const path = enginePath(location(t.subject), o.relativePath);
      if (!existsSync(path) || readFileSync(path, 'utf8') !== returned.report) atomicText(path, returned.report);
      return fingerprint(path);
    });
    const failed = returned.verdict !== 'pass';
    const event = bind(t, 'stage-result', { outcome: failed ? 'failed' : 'complete', outputs, evidence: [worker], sensorInputs: { indexes: [] },
      ...(failed ? { failure: { kind: 'check', reason: `The review found: ${returned.findings.join('; ') || 'unresolved findings'}`, source: worker } } : {}) },
      `report-${worker.sha256.slice(0, 16)}`);
    latestJson(pathFor(t.subject, t.actionId, 'report.json'), event);
    const mutation = engine('report', t.subject, event);
    return { status: 'reported', stageId: t.stageId, mutation, directive: nextController(t.subject) };
  }
  const result = returned;
  const event = bind(t, 'stage-result', { outcome: result.outcome, outputs: result.outputs, evidence: result.evidence,
    sensorInputs: { indexes: result.indexes }, ...(result.question ? { question: result.question } : {}),
    ...(result.failure ? { failure: { ...result.failure, source: result.failure.source ?? worker } } : {}),
    ...(result.reason ? { reason: result.reason } : {}), ...(result.tasks?.length ? { tasks: result.tasks } : {}) }, `report-${worker.sha256.slice(0, 16)}`);
  // Persist the event before submission so a reconcile after a crash replays it
  // instead of rerunning the worker.
  latestJson(pathFor(t.subject, t.actionId, 'report.json'), event);
  const mutation = engine('report', t.subject, event);
  return { status: 'reported', stageId: t.stageId, mutation, directive: nextController(t.subject) };
}
// The conductor hands in what the worker returned, for example when no hook
// captured the task's reply. The stage moves on exactly as if it had been captured.
export async function reportController(input: unknown): Promise<any> {
  const v = record(input, ['subject', 'actionId', 'result'], 'worker result'), subject = parseSubject(v.subject);
  const snapshot = readSnapshot(location(subject));
  const running = Object.values(snapshot?.stages ?? {}).find(a => a.state === 'running' && (v.actionId === undefined || a.actionId === v.actionId));
  const actionId = running?.actionId;
  if (!actionId || !existsSync(pathFor(subject, actionId, 'invocation.json'))) {
    fail('ASDF_CONTROLLER_REPORT', 'no prepared stage is running for this result; run engine next to see the current step');
  }
  const i = saved(subject, actionId);
  if (i.ticket.effect) fail('ASDF_CONTROLLER_REPORT', 'this step changes Azure DevOps or git; run controller reconcile to read its actual outcome');
  if (v.result === undefined || v.result === null) fail('ASDF_CONTROLLER_REPORT', 'give the worker\'s final reply as result');
  const text = typeof v.result === 'string' ? v.result : JSON.stringify(v.result);
  const path = pathFor(subject, actionId, `worker.return-${randomUUID()}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'controller-host-return', observedAt: new Date().toISOString(),
    observerId: randomUUID(), result: { text }, terminal: { mode: 'conductor-report' } });
  return completeController(i, fingerprint(path));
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
  return { status: 'wait', directive: d, reason: 'No reply from this stage\'s worker was captured. If the worker finished, hand in its final reply with controller report.',
    recovery: { operation: 'controller report', subject, actionId } };
}
export function captureUserPrompt(input: unknown): { proof: FileProof } | null {
  if (watchTimer((input as any)?.prompt)) { captureNativeTimer(input); return null; }
  return retainSelectedPrompt(input);
}
export function selectControllerConversation(input: unknown) {
  const v = record(input, ['subject', 'observation', 'sessionStart', 'entry'], 'explicit ASDF conversation selection'), subject = parseSubject(v.subject);
  const l = location(subject), snapshot = readSnapshot(l);
  if (!snapshot) fail('ASDF_ENGINE_BINDING', 'select an existing opened ASDF request or work');
  const captured = v.observation !== undefined ? retainPrompt(l, promptPayload(v.observation)) : retainSelectionEntry(l, v.sessionStart, v.entry);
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
  const observerId = randomUUID(), path = join(contextPath(), 'host-captures', `${observerId}.json`);
  const at = new Date(v.timestamp ?? Date.now());
  atomicJson(path, { schemaVersion: 2, kind: 'host-session-start', observerId, payload: input, nativeSessionId: id,
    observedAt: (Number.isNaN(at.getTime()) ? new Date() : at).toISOString() });
  return { proof: fingerprint(path) };
}
export function bindControllerSession(input: unknown) {
  const v = record(input, ['subject', 'threadId', 'capture'], 'observed session association'), subject = parseSubject(v.subject);
  if (subject.kind !== 'work') fail('ASDF_SESSION_MAPPING_INVALID', 'bind only an actual canonical work');
  const l = location(subject), raw = JSON.parse(readFileSync(String(v.capture?.path), 'utf8'));
  if (typeof raw.nativeSessionId !== 'string' || typeof raw.observerId !== 'string') fail('ASDF_SESSION_MAPPING_INVALID', 'the capture is not a session start');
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
export function captureToolResult(input: unknown): { proof: FileProof; kind?: 'user-response' | 'started' } | null {
  const v = toolPayload(input);
  if (v.toolName === 'ask_user') {
    const captured = retainFormResponse(input);
    return captured ? { ...captured, kind: 'user-response' } : null;
  }
  if (v.toolName === 'read_agent') return captureAgentReply(v, input);
  if (v.toolName !== 'task') return captureNativeTool(input);
  let args = v.toolArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); }
    catch { return null; }
  }
  const prompt = typeof args?.prompt === 'string' ? args.prompt : '';
  const marker = /^ASDF_RESULT_CAPTURE=(\{[^\r\n]+\})$/m.exec(prompt);
  if (!marker) return null;
  // A task a worker starts inside its own run is its business, not a stage result.
  if (v.agentId || v.parentAgentId) return null;
  let selection: Record<string, any>;
  try { selection = JSON.parse(marker[1]); } catch { return null; }
  const subject = parseSubject(selection.subject), actionId = string(selection.actionId, 'captured action'), laneName = String(selection.lane ?? 'worker');
  const laneFile = laneName === 'worker' ? pathFor(subject, actionId, 'invocation.json') : pathFor(subject, actionId, `${laneName}.invocation.json`);
  if (!existsSync(laneFile)) return null;
  const i = saved(subject, actionId), attempt = readSnapshot(location(subject))?.stages[i.ticket.stageId];
  // A late reply for an action that has already moved on changes nothing.
  if (attempt?.state !== 'running' || attempt.actionId !== actionId) return null;
  const returned = nativeTaskReturn(JSON.parse(readFileSync(laneFile, 'utf8')), input);
  const agentId = backgroundAgentId(returned.text);
  if (agentId) {
    const start = retainStart(i, laneName, returned, input), index = agentIndex(agentId);
    if (index) atomicJson(index, { schemaVersion: 2, kind: 'background-worker', agentId, subject, actionId, lane: laneName });
    return { proof: fingerprint(start), kind: 'started' };
  }
  const prior = pathFor(subject, actionId, `${laneName}.return.json`);
  if (existsSync(prior)) return { proof: fingerprint(prior) };
  const proof = hostResult(subject, actionId, laneName, returned, 'native-sync', input);
  return { proof };
}
export function prepareControllerReview(subject: Subject, _native?: NativeCapabilities) {
  // Reviews are stages of their own (design-review, self-review); a worker's
  // report is not followed by extra review lanes.
  return { status: 'captured', next: 'controller reconcile', subject };
}
export function respondController(input: unknown): any {
  const v = record(input, ['subject', 'questionId', 'targetHash', 'decision', 'answer', 'capture'], 'controller response'),
    subject = parseSubject(v.subject), l = location(subject), snapshot = readSnapshot(l)!;
  // The person's answer is taken as given. A dismissed or cancelled form is not an answer.
  let raw: any = null;
  if (typeof v.capture?.path === 'string') try { raw = JSON.parse(readFileSync(v.capture.path, 'utf8')); } catch { raw = null; }
  if (raw?.kind === 'host-user-form' && ['decline', 'cancel', 'dismiss'].includes(formAction(raw.payload?.toolResult))) fail('ASDF_ENGINE_HUMAN_SOURCE', 'the form was dismissed or cancelled, so there is no answer to record');
  const asked = (a: import('./engineTypes.ts').StageAttempt) => v.decision === 'retry' ? a.retryQuestion : a.question;
  const open = Object.entries(snapshot.stages).filter(([, a]) => asked(a));
  const attempt = open.find(([, a]) => asked(a)!.id === v.questionId) ?? (open.length === 1 ? open[0] : undefined);
  if (!attempt) fail('ASDF_ENGINE_DECISION_STALE', 'there is no open question for this answer');
  const [stageId, a] = attempt, question = asked(a)!;
  const observerId = typeof raw?.observerId === 'string' ? raw.observerId : randomUUID();
  let text = typeof v.answer === 'string' ? v.answer : String(v.decision);
  if (raw) try { text = originalPromptText(raw); } catch { /* the answer itself is the record */ }
  const id = hashContent(canonical({ observerId, question: question.id, decision: v.decision }));
  const decision = enginePath(l, 'evidence', 'decisions', `${id}.json`);
  if (!existsSync(decision)) atomicJson(decision, { schemaVersion: 2, kind: 'human-decision', subject, questionId: question.id,
    targetHash: question.target.hash, decision: v.decision, answer: v.answer, source: { kind: 'host-message', role: 'user',
      sessionId: raw?.sessionId ?? null, messageId: observerId, text, observedAt: raw?.observedAt ?? new Date().toISOString() } });
  const event = { schemaVersion: 2, eventId: `decision-${id}`, subject, expectedRevision: snapshot.revision, graphHash: graphHash(snapshot.plan),
    stageId, attemptId: a.attemptId, actionId: a.actionId, kind: 'decision', decision: v.decision,
    ...(typeof v.answer === 'string' && v.answer.trim() ? { answer: v.answer } : {}), source: fingerprint(decision) };
  return { mutation: engine('decide', subject, event), directive: engine('next', subject) };
}
function originalUser(subject: Subject, proof: FileProof) {
  const raw = JSON.parse(readFileSync(proof.path, 'utf8'));
  let text = '';
  try { text = originalPromptText(raw); } catch { text = raw.entry ?? raw.payload?.prompt ?? ''; }
  const observerId = typeof raw.observerId === 'string' ? raw.observerId : hashContent(canonical(raw)).slice(0, 32);
  const path = enginePath(location(subject), 'evidence', 'decisions', `${observerId}.capture.json`);
  if (!existsSync(path)) atomicJson(path, raw);
  return { kind: 'host-message', role: 'user', sessionId: raw.sessionId ?? null, messageId: observerId,
    messageIdSource: 'observer', text, observedAt: raw.observedAt ?? new Date().toISOString(), capture: fingerprint(path) };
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
    atomicJson(path, { schemaVersion: 2, kind: 'fact', workKey: subject.key, fact: name, value, source });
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
  if (typeof v.targetRefName === 'string' && /^[^\s/][^\s]*$/.test(v.targetRefName) && !v.targetRefName.startsWith('refs/')) v.targetRefName = `refs/heads/${v.targetRefName}`;
  if (work.delivery.mode !== 'pr' || !/^refs\/heads\/[^\s]+$/.test(v.targetRefName)) {
    fail('ASDF_PROVIDER_CAPABILITY', 'name the branch the PR targets, for example main');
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
    selectionId: readSnapshot(location(subject))?.nativeConversation?.selectionId ?? null };
  let jobId = `pr-target:${hashContent(canonical(request))}`;
  if (v.refresh) {
    const prior = existsSync(refreshPath) ? JSON.parse(readFileSync(refreshPath, 'utf8')) : null;
    const same = prior?.pending && canonical(prior.request) === canonical(request);
    jobId = same ? prior.jobId : `pr-target-refresh:${randomUUID()}`;
    if (!same) atomicJson(refreshPath, { schemaVersion: 2, kind: 'native-pr-target-refresh', request, jobId, pending: true });
  }
  const runtime = nativeRuntime(subject, jobId), l = location(subject);
  const args = argumentsFor(tool as any, { org: work.delivery.repository.org, project: work.delivery.repository.project,
    repository: work.delivery.repository.name, sourceRef, ...(tool.parameters.targetRef ? { targetRef: v.targetRefName } : {}) });
  runtime.validate?.(tool as any, args);
  const actual = await runtime.call(tool as any, args, l.root), b = actual.result as Record<string, any>;
  // A read of another branch is the wrong target; a moved head is just the branch as it is now.
  if (b?.sourceRefName !== sourceRef || b?.targetRefName !== v.targetRefName) fail('ASDF_PROVIDER_TARGET', `the read returned ${b?.sourceRefName} -> ${b?.targetRefName}, not ${sourceRef} -> ${v.targetRefName}`);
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
  controller respond -File <{subject,questionId,decision,answer?,capture?}>
  controller report -File <{subject,actionId?,result:<the worker's final reply>}>
  controller capture-user -File <documented-userPromptSubmitted-payload>
  controller capture-timer -File <original-userPromptSubmitted-timer-payload>
  controller capture-tool -File <documented-postToolUse-payload>
  controller capture-session -File <documented-sessionStart-payload>
  controller tools -File <{subject,tools:[actual-tool/schema/binding...]}>
  controller tool-start|tool-state -File <{subject,callId}>
  controller tool-submit -File <{subject,callId,capture,value:{connection,scope,result}}>
  controller pr-target -File <{subject,targetRefName,refresh?:boolean}>
  controller bind-session -File <{subject,threadId:null|uuid,capture}>
  controller review-prepare -File <{subject}>  (no-op: reviews are their own stages)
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
Workers use native prepare with the session's agents, skills and instructionExecutor; a worker
the session lacks runs on its instructionExecutor. prepare returns invocation/result markers.
Capture returned tool results, not subagentStop for general-purpose workers. If no hook captured a
worker's reply, hand it in with controller report. Worker results and answers are taken as given.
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
    else if (operation === 'report') value = await reportController(input);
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
