// One bounded action per invocation. Routing and admission stay in the engine;
// the host executes the selected instructions and returns its actual result.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runEngine, loadWorkflow, requestIdFor } from './engine.ts';
import { fingerprint, verifyProof, verifyArtifact, designReviewContext, executeTestEvidence, checkPolicy } from './engineEvidence.ts';
import { requestLocation, workLocation, readSnapshot, readTransition, enginePath } from './engineStore.ts';
import { atomicJson, atomicText, withDirectoryGuard } from './localState.ts';
import { contextPath, getSettings, getConfig } from './settings.ts';
import { workExecutionContext } from './execution.ts';
import { resolveWork, workArtifactPath } from './work.ts';
import { adoptIntake, executeLocalIntake, directPreview, teamDestination, breakdownChildren, type StartAdo } from './backlogIntake.ts';
import { canonical, hashContent } from './harness.ts';
import { AsdfError, fail, git, isObject } from './util.ts';
import { record, parseSubject, parseProof, string, bodyText, type ActionTicket, type Directive,
  type EngineEvent, type FileProof, type Subject } from './engineTypes.ts';
import type { WorkExecutionContext } from './execution.ts';
import type { ResolvedBinding } from './workflowTypes.ts';
import { FACT_NAMES } from './harness.ts';
import { handoffSession, type SessionHost } from './sessionResume.ts';
import { prepareLocalPRWait, readLocalPRWatch, bindLocalPRSchedule, stopLocalPRWatch } from './localPRWatch.ts';
import { readLiveWatch } from './liveWatch.ts';
import { prepareLiveWait, bindLiveSchedule, stopLiveWatch } from './liveContinuation.ts';
import { findRepoSkills } from './repoSkills.ts';
import { graphHash, sameValue, stagesOf } from './engineTransitions.ts';
import { checkRepoRules, diffBase } from './repoRules.ts';
import { selectedConversation, publishConversationIndex, promptPayload, retainPrompt, retainSelectedPrompt, retainSelectionEntry,
  conversationIndexMatches, originalConversationEntry, retainFormResponse, originalPromptText, formAction } from './engineNativeChat.ts';
import { parseHostReturn, nativeTaskReturn, backgroundAgentId, hasFinalResult } from './controllerReturn.ts';
import { timerPrompt, watchTimer } from './watchTimer.ts';
import { hookPayload, toolPayload } from './nativeHookInput.ts';
import { writeFor, lookupFor, writeResult, matchesWrite, readsFor, type AdoWrite } from './adoDirect.ts';
import { readIntakeCache, updateIntakeCache, featureRows, teamKey } from './intakeCache.ts';
import { itemPath, getItem } from './itemStore.ts';
import { designTarget } from './approval.ts';
import { isMarkedComment } from './signalRules.ts';
import { setItemRepo } from './items.ts';
import { nextFor, helpFor, groupHelp, expectedFor, fieldsOf, ENTRY, type Next } from './commandCatalog.ts';
import { jsonInput, wantsHelp } from './cliInput.ts';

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
  session?: SessionHost;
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
  // Reopen names its work and takes its input from the file.
  const r = runEngine([operation, ...(file ? ['-File', file, ...(operation === 'reopen' ? flags(subject) : [])] : flags(subject))]);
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
const DIRECT_WRITES = ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'];
function preflight(d: RunDirective, host?: ControllerHost, native?: NativeCapabilities) {
  const bindings = d.bindings, effect = d.ticket.effect;
  if (effect && ['create-local-work', 'adopt-ado-work'].includes(effect.operation)) return;
  if (effect) {
    // The agent makes this Azure DevOps call itself and reports what it returned.
    if (DIRECT_WRITES.includes(effect.operation) && !host?.effect && !host?.effects) return;
    if (native) fail('ASDF_CONTROLLER_CAPABILITY', 'this step changes Azure DevOps or git; run it with controller run');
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
  const d: Directive = engine('next', subject);
  if (d.kind === 'wait' && d.question) {
    presentQuestion(subject, d);
    return { status: 'question', directive: engine('next', subject) };
  }
  // Verification is ASDF's own step; controller verify runs it, never a worker.
  if (d.kind === 'run-stage' && d.stageId === 'verification' && !d.ticket.effect) return { status: 'run-stage', directive: d };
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
    return { status: 'question', directive: d, ticket: started.ticket };
  }
  for (const path of execution ? [...execution.instructions.root, ...execution.instructions.scoped] : []) {
    context.push({ kind: execution!.instructions.scoped.includes(path) ? 'repository-scoped-candidate' : 'repository-instruction',
      name: path, ...fingerprint(path), text: readFileSync(path, 'utf8') });
  }
  const feedback = d.stageId === 'pr-review' ? prFeedback(subject, d.ticket.actionId) : null;
  if (feedback) context.push(feedback);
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
export async function reportController(input: unknown, native?: NativeCapabilities): Promise<any> {
  const v = record(input, fieldsOf('report').filter(f => f !== 'native'), 'worker result'), subject = parseSubject(v.subject);
  const snapshot = readSnapshot(location(subject));
  const running = Object.values(snapshot?.stages ?? {}).find(a => a.state === 'running' && (v.actionId === undefined || a.actionId === v.actionId));
  const actionId = running?.actionId;
  if (!actionId || !existsSync(pathFor(subject, actionId, 'invocation.json'))) {
    // A result for a step that already moved on changes nothing.
    if (v.actionId !== undefined && Object.values(snapshot?.effects ?? {}).some(e => e.actionId === v.actionId && e.status === 'confirmed')) {
      return settle(subject, native);
    }
    fail('ASDF_CONTROLLER_REPORT', 'no prepared stage is running for this result; run engine next to see the current step');
  }
  const i = saved(subject, actionId);
  if (i.ticket.effect) {
    if (!DIRECT_WRITES.includes(i.ticket.effect.operation)) fail('ASDF_CONTROLLER_REPORT', 'this step is ASDF\'s own; run controller reconcile to finish it');
    const captured = pathFor(subject, actionId, 'write.return.json');
    if (v.result === undefined || v.result === null) {
      if (!existsSync(captured)) fail('ASDF_CONTROLLER_REPORT', 'give what the call returned as result, for example {"outcome":"confirmed","id":<id>}');
      return reportWrite(subject, i, JSON.parse(readFileSync(captured, 'utf8')).result, native);
    }
    // Kept first, so an interrupted report is finished by reconcile, not redone.
    if (!existsSync(captured)) atomicJson(captured, { schemaVersion: 2, kind: 'write-return', observedAt: new Date().toISOString(), result: v.result });
    return reportWrite(subject, i, v.result, native);
  }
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
  if (verifying(engine('next', subject)) && !workerVerifying(subject)) {
    const verification = guardedVerify(subject);
    return verification === 'busy' ? { status: 'wait', directive: engine('next', subject) }
      : { status: 'reported', stageId: 'verification', verification, directive: engine('next', subject) };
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
  // ASDF's own verification has no worker to reconcile; controller verify finishes it.
  if (!effect && verifying(d) && !existsSync(pathFor(subject, actionId, 'invocation.json'))) return { status: 'wait', directive: d };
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
    if (DIRECT_WRITES.includes(effect.operation)) {
      const captured = pathFor(subject, actionId, 'write.return.json');
      if (existsSync(captured) && effect.status === 'prepared') return reportWrite(subject, i, JSON.parse(readFileSync(captured, 'utf8')).result);
      return lookupReply(subject, i);
    }
    return { status: 'reconcile', directive: d };
  }
  const capture = pathFor(subject, actionId, 'worker.return.json');
  if (existsSync(capture)) return completeController(i, fingerprint(capture), host);
  return { status: 'wait', directive: d, reason: 'No reply from this stage\'s worker was captured. If the worker finished, hand in its final reply with controller report.',
    recovery: { operation: 'controller report', subject, actionId } };
}
export function captureUserPrompt(input: unknown): { proof: FileProof } | null {
  // A timer is ASDF's own prompt, not the person's words.
  if (watchTimer((input as any)?.prompt)) return null;
  return retainSelectedPrompt(input);
}
export function selectControllerConversation(input: unknown) {
  const v = record(input, fieldsOf('select-session'), 'explicit ASDF conversation selection'), subject = parseSubject(v.subject);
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
export function captureToolResult(input: unknown): { proof: FileProof; kind?: 'user-response' | 'started' | 'write'; next?: Next } | null {
  const v = toolPayload(input);
  if (v.toolName === 'ask_user') {
    const captured = retainFormResponse(input);
    return captured ? { ...captured, kind: 'user-response' } : null;
  }
  if (v.toolName === 'read_agent') return captureAgentReply(v, input);
  if (v.toolName !== 'task') return captureWriteReply(v, input);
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
  const v = record(input, fieldsOf('respond').filter(f => f !== 'native'), 'controller response'),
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
// Direct flow. `start` takes every intake answer at once; `settle` then runs
// every step that needs neither the person nor a worker (local creation,
// enrollment, the work's intake record, opening a question) and stops at the
// first thing that does: a question, an Azure DevOps call, a worker or a wait.
// Every reply names its exact next command.
function reply(subject: Subject, status: string, directive: Directive | null, extra: Record<string, unknown> = {}) {
  const next = 'next' in extra ? extra.next : nextFor(subject, directive);
  return { status, subject, ...(subject.kind === 'work' ? { workKey: subject.key } : {}), ...extra, directive, next: next ?? null };
}
function workerNext(subject: Subject, prepared: any): Next {
  return { command: 'task', input: { agent_type: prepared.invocation?.native?.agentType ?? 'general-purpose',
    prompt: `<the stage instructions>\n${prepared.invocationMarker}\n${prepared.captureMarker}` },
  say: `Run the worker with the task tool; keep the two ASDF_ lines in its prompt. When it returns, run ${ENTRY} controller reconcile -Json ${JSON.stringify(JSON.stringify({ subject }))}.` };
}
type RequestPlan = Extract<import('./engineTypes.ts').EnginePlan, { mode: 'request' }>;
export async function settle(start: Subject, native?: NativeCapabilities): Promise<any> {
  let subject = start, origin: RequestPlan | null = null;
  const notes: string[] = [];
  for (let step = 0; step < 16; step++) {
    const d: Directive = nextController(subject);
    if (d.kind === 'done' && subject.kind === 'request' && d.outcome === 'request-resolved') {
      const plan = readSnapshot(location(subject))?.plan;
      origin = plan?.mode === 'request' ? plan : null;
      subject = { kind: 'work', key: d.workKey! };
      const note = bindWorkspace(subject, origin);
      if (note) notes.push(note);
      if (origin?.containerWorkKey) {
        const intake = engine('next', subject) as Directive;
        if (intake.kind === 'run-stage' && intake.stageId === 'intake') completeWorkIntake(subject, intake, origin);
        subject = { kind: 'work', key: origin.containerWorkKey }; origin = null;
      }
      continue;
    }
    const extra = notes.length ? { notes } : {};
    if (d.kind === 'create-children') return createChildrenController(subject, undefined, native);
    if (d.kind === 'ask') {
      const prepared = prepareController(subject);
      if (prepared.status === 'question') return reply(subject, 'question', engine('next', subject), extra);
      return reply(subject, prepared.status, prepared.directive, extra);
    }
    if (d.kind === 'run-stage' && d.ticket.effect) {
      const op = d.ticket.effect.operation;
      if (op === 'create-local-work' || op === 'adopt-ado-work') { await runController(subject); continue; }
      if (DIRECT_WRITES.includes(op)) return { ...issueWrite(subject), ...extra };
      return reply(subject, 'run-stage', d, extra);
    }
    // Work that start created has its request recorded already; other work's
    // intake stage keeps its worker.
    if (d.kind === 'run-stage' && subject.kind === 'work' && d.stageId === 'intake' && origin) { completeWorkIntake(subject, d, origin); continue; }
    if (d.kind === 'run-stage' && native) {
      const prepared = prepareController(subject, undefined, undefined, native);
      return prepared.status === 'prepared' ? { ...prepared, subject, ...extra, next: workerNext(subject, prepared) }
        : reply(subject, prepared.status, prepared.directive, extra);
    }
    if (d.kind === 'reconcile' && d.operation === 'observe-effect') {
      const effect = readSnapshot(location(subject))!.effects[d.id!];
      if (effect && ['create-local-work', 'adopt-ado-work'].includes(effect.operation)) { await reconcileController(subject); continue; }
      if (effect && DIRECT_WRITES.includes(effect.operation)) return { ...(await reconcileController(subject)), ...extra };
    }
    return reply(subject, d.kind, d, extra);
  }
  fail('ASDF_CONTROLLER_LOOP', 'the work kept moving without a stop; run engine status to see where it stands');
}
// The work's own intake stage records what the person asked for; start already
// has every answer, so it completes without a worker.
function completeWorkIntake(subject: Subject, d: RunDirective, origin: RequestPlan | null) {
  const work = resolveWork((subject as { key: string }).key), started = engine('start', subject, d.ticket);
  const t: ActionTicket = started.ticket ?? d.ticket, intake = origin?.intake;
  const scope = intake?.preview.fields['System.Description'] ?? origin?.description ?? work.title;
  const acceptanceCriteria = intake?.preview.fields['Microsoft.VSTS.Common.AcceptanceCriteria'] ?? origin?.acceptanceCriteria;
  const value = { schemaVersion: 2, kind: 'scoped-request', workKey: work.key, title: work.title, scope,
    ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
    ...(origin?.entry ? { entry: origin.entry } : {}), tracking: work.ref.kind, profile: work.profile, delivery: work.delivery.mode,
    ...(work.ref.kind === 'ado' ? { ado: { org: work.ref.org, id: work.ref.id, ...(intake ? { type: intake.preview.type,
      parentId: intake.featureId ?? intake.preview.parent?.id ?? intake.preview.existing?.parentId ?? null } : {}) } } : {}),
    recordedAt: new Date().toISOString() };
  const outputs = d.outputs.map(o => {
    if (!existsSync(o.path)) atomicJson(o.path, value);
    return fingerprint(o.path);
  });
  const s = readSnapshot(location(subject))!;
  engine('report', subject, { ...bind(t, 'stage-result', { outcome: 'complete', outputs, evidence: [], sensorInputs: { indexes: [] } },
    'intake-recorded'), expectedRevision: s.revision });
}
// Verification is ASDF's own step, not a worker's: it runs the build and test
// commands recorded for the work, so no worker prompt can add checks or drop
// them. A passing run at the same clean HEAD is reused. A check that cannot run
// is tried once more and then noted, and the PR's own builds decide. A real
// failure goes back to implementation with its output, at most twice before
// the person decides.
const REPAIR_ROUNDS = 2;
type Verified = { outcome: 'pass' | 'not-verified' | 'fail'; summary: string; notes: string[] };
function verifying(d: Directive): boolean {
  return d.kind === 'run-stage' && d.stageId === 'verification' && !d.ticket.effect
    || d.kind === 'wait' && d.stageId === 'verification' && !d.question;
}
// A worker started before verification became ASDF's own step finishes on its own.
function workerVerifying(subject: Subject): boolean {
  const a = readSnapshot(location(subject))?.stages.verification;
  return a?.state === 'running' && !!a.actionId && existsSync(pathFor(subject, a.actionId, 'invocation.json'));
}
function guardedVerify(subject: Subject): Verified | null | 'busy' {
  try { return withDirectoryGuard(enginePath(location(subject), 'engine', 'controller', '.verify-guard'), () => verifyNow(subject)); }
  catch (error) {
    if ((error as AsdfError).code === 'ASDF_LOCK_BUSY') return 'busy';
    throw error;
  }
}
export async function verifyController(subject: Subject, native?: NativeCapabilities): Promise<any> {
  if (subject.kind !== 'work') fail('ASDF_CONTROLLER_ARGUMENT', 'verification belongs to work; give its work subject');
  const d: Directive = engine('next', subject);
  if (!verifying(d)) return settle(subject, native);
  if (workerVerifying(subject)) return reply(subject, 'wait', d, { next: { command: `${ENTRY} controller reconcile -Json`, input: { subject },
    say: 'A worker is verifying this work; reconcile when it returns.' } });
  const verified = guardedVerify(subject);
  if (verified === 'busy') return reply(subject, 'wait', d, { reason: 'Another command is running this verification; run this again when it finishes.' });
  return { ...(await settle(subject, native)), ...(verified ? { verification: verified } : {}) };
}
function verifyNow(subject: Subject): Verified | null {
  const d: Directive = engine('next', subject);
  if (subject.kind !== 'work' || !verifying(d) || workerVerifying(subject)) return null;
  if (d.kind === 'run-stage' && engine('start', subject, d.ticket).directive?.kind === 'reconcile') return null;
  const work = resolveWork(subject.key), l = location(subject), s = readSnapshot(l)!, a = s.stages.verification;
  const ticket: ActionTicket = { schemaVersion: 2, eventId: `${a.actionId}:verify`, subject, expectedRevision: s.revision, graphHash: graphHash(s.plan),
    directiveId: a.actionId!, stageId: 'verification', attemptId: a.attemptId!, actionId: a.actionId!, kind: 'run-stage', inputs: a.inputs, target: null, effect: null };
  const read = (p: FileProof) => JSON.parse(readFileSync(p.path, 'utf8'));
  const baseline = (() => { try { return read({ path: workArtifactPath(work, 'baseline.json'), sha256: '' }); } catch { return null; } })();
  const notes: string[] = [], receipts: FileProof[] = [];
  let context: WorkExecutionContext | null = null, receipt: any = null, reused: string | null = null, base: string | null = null, clean = false;
  let rules: ReturnType<typeof checkRepoRules> = { base: null, findings: [], blocking: [] };
  try { context = workExecutionContext(work); } catch (error) { notes.push(`Not verified locally: ${(error as Error).message}. The PR's own builds decide.`); }
  // A failure the baseline at checkout already had, or a configured known failure, is not new.
  const preexisting = (r: any) => baseline?.passed === false
    || !!r.knownFailure && !!r.log?.path && existsSync(r.log.path) && readFileSync(r.log.path, 'utf8').includes(r.knownFailure);
  const failures = (r: any) => (r?.runs ?? []).filter((x: any) => x.outcome === 'fail' && !preexisting(x));
  const unrun = (r: any) => !r || r.kind === 'verification-unavailable' || !r.runs?.length || r.runs.some((x: any) => x.outcome === 'could-not-run');
  if (context) {
    const codeRoot = context.codeRoot, head = context.head;
    base = diffBase(codeRoot, s.prTarget?.targetRefName ?? null, [work.repository?.checkout?.head ?? null, baseline?.head ?? null]);
    const status = git(codeRoot, ['status', '--porcelain', '--untracked-files=no']);
    clean = status.code === 0 && !status.out.trim();
    let policy: unknown = null;
    try { policy = checkPolicy(context); } catch { /* the run records why it could not read its commands */ }
    const prior = clean && policy ? Object.values(s.checkRuns ?? {}).reverse().map(p => {
      try { return { proof: p, value: read(p) }; } catch { return null; }
    }).find(r => r && r.value.kind === 'test-execution' && r.value.scope === 'final' && r.value.outcome === 'pass'
      && r.value.clean === true && r.value.head === head && sameValue(r.value.policy, policy)) : null;
    const run = () => {
      try {
        const proof = executeTestEvidence(work, { ...ticket, expectedRevision: readSnapshot(l)!.revision }, 'final', 1, base ?? head);
        receipts.push(proof);
        return read(proof);
      } catch (error) { return { kind: 'verification-unavailable', reason: (error as Error).message, runs: [] }; }
    };
    if (prior) { receipt = prior.value; reused = prior.value.runId; receipts.push(prior.proof); notes.push(`Reused the passing run at ${head.slice(0, 8)}; nothing changed since.`); }
    else {
      receipt = run();
      // A check that could not start may start next time; a timeout would only make the person wait through it again.
      const retryable = receipt.kind === 'test-execution' && receipt.runs.some((x: any) => x.outcome === 'could-not-run' && !x.process?.timedOut);
      if (retryable && !failures(receipt).length) receipt = run();
    }
    rules = checkRepoRules(codeRoot, base);
  }
  for (const r of receipt?.runs ?? []) if (r.outcome === 'fail' && preexisting(r)) notes.push(`${r.id} failed as it did at the baseline, so it is not treated as new: ${r.command}`);
  if (context && unrun(receipt)) {
    const why = [...(receipt?.runs ?? []).filter((r: any) => r.outcome === 'could-not-run').map((r: any) => `${r.id}: ${r.reason}`),
      ...(receipt?.kind === 'verification-unavailable' || !receipt?.runs?.length ? [receipt?.reason ?? 'no commands are recorded for this work'] : [])];
    notes.push(`Not verified locally (${why.join('; ')}). The PR's own builds decide.`);
  }
  const listed = (rule: string) => rules.findings.filter(f => f.rule === rule).slice(0, 10).map(f => `${f.path}${f.line ? `:${f.line}` : ''}`).join(', ');
  if (context && !base) notes.push('Repository checks did not run: no commit to diff the branch from was found.');
  if (listed('non-ascii')) notes.push(`Added lines with non-ASCII bytes: ${listed('non-ascii')}.`);
  if (listed('whitespace')) notes.push(`Whitespace errors (git diff --check): ${listed('whitespace')}.`);
  if (listed('bom')) notes.push(`BOM changes: ${listed('bom')}.`);
  for (const f of rules.blocking) notes.push(`Possible secret at ${f.path}:${f.line} (${f.detail}).`);
  const failed = failures(receipt);
  const outcome: Verified['outcome'] = failed.length || rules.blocking.length ? 'fail' : !context || unrun(receipt) ? 'not-verified' : 'pass';
  const known = (receipt?.runs ?? []).filter((r: any) => r.outcome === 'fail' && preexisting(r)).length;
  const summary = outcome === 'pass' ? known ? `Ran at ${context!.head.slice(0, 8)}; nothing new fails, and the failures the baseline already had remain.`
    : `Build and tests passed at ${context!.head.slice(0, 8)}.`
    : outcome === 'not-verified' ? 'Not verified locally; the PR\'s own builds decide.'
    : `Verification failed: ${[...failed.map((r: any) => `${r.id} exited ${r.exitCode}`), ...rules.blocking.map(f => `possible secret at ${f.path}:${f.line}`)].join('; ')}.`;
  const stage = stagesOf(s.plan).find(x => x.id === 'verification');
  const out = workArtifactPath(work, stage?.produces.find(o => o.id === 'verification')?.path ?? 'verification.json');
  atomicJson(out, { schemaVersion: 2, kind: 'asdf-verification', outcome, summary, head: context?.head ?? null, branch: context?.branch ?? null,
    clean, policy: receipt?.policy?.source?.path ?? null, reused, notes,
    commands: (receipt?.runs ?? []).map((r: any) => ({ id: r.id, command: r.command ?? null, outcome: r.outcome, exitCode: r.exitCode ?? null,
      reason: r.reason, log: r.log?.path ?? null })),
    repositoryChecks: { base, findings: rules.findings }, receipts: receipts.map(p => p.path), recordedAt: new Date().toISOString() });
  const output = fingerprint(out), t: ActionTicket = { ...ticket, expectedRevision: readSnapshot(l)!.revision };
  if (outcome !== 'fail') {
    engine('report', subject, bind(t, 'stage-result', { outcome: 'complete', outputs: [output], evidence: receipts, sensorInputs: { indexes: [] } },
      `verified-${output.sha256.slice(0, 16)}`));
    return { outcome, summary, notes };
  }
  engine('report', subject, bind(t, 'stage-result', { outcome: 'failed', outputs: [], evidence: receipts,
    failure: { kind: 'check', reason: summary, source: output } }, `verify-failed-${output.sha256.slice(0, 16)}`));
  if (a.history.filter(h => h.state === 'failed').length < REPAIR_ROUNDS && stagesOf(s.plan).some(x => x.id === 'implementation')) {
    const logs = failed.map((r: any) => {
      const text = r.log?.path && existsSync(r.log.path) ? readFileSync(r.log.path, 'utf8') : '';
      return `${r.id}: \`${r.command}\` exited ${r.exitCode}. Log: ${r.log?.path ?? 'none'}\n${text.split(/\r?\n/).filter(Boolean).slice(-40).join('\n')}`;
    });
    const secrets = rules.blocking.map(f => `Possible secret at ${f.path}:${f.line} (${f.detail}); remove it and keep it out of the repository.`);
    engine('reopen', subject, { stageId: 'implementation', reason: [
      'Verification found problems to fix before the PR. The planned tasks stay done: fix these, rerun the failing command, commit, and report complete.',
      ...logs, ...secrets].join('\n\n').slice(0, 6000) });
  }
  return { outcome, summary, notes };
}
const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase() === b.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
function bindWorkspace(subject: Subject, origin: RequestPlan | null): string | null {
  if (subject.kind !== 'work' || !origin?.workspacePath || origin.tracking !== 'ado') return null;
  const work = resolveWork(subject.key);
  if (work.ref.kind !== 'ado' || work.repository) return null;
  const found = ((getConfig()?.workspaces ?? []) as { path: string; repo?: string; name?: string; org?: string; project?: string }[])
    .find(w => samePath(w.path, origin.workspacePath!));
  if (!found) return `The repository at ${origin.workspacePath} is not a configured workspace; bind it before implementation.`;
  try { setItemRepo(work.ref.id, found.repo ?? found.name ?? '', found.org, found.project); return null; }
  catch (error) { return `The repository could not be bound yet (${(error as Error).message}).`; }
}

function writeIndex(subject: Subject, actionId: string) {
  return join(contextPath(), 'host-captures', 'writes', `${hashContent(canonical({ subject, actionId })).slice(0, 32)}.json`);
}
function issueWrite(subject: Subject, options: { targetRefName?: string } = {}) {
  const prepared = prepareController(subject);
  if (prepared.status !== 'prepared') return reply(subject, prepared.status, prepared.directive);
  const i = prepared.invocation as Invocation;
  markInvoked(i);
  const write = writeFor(subject, readSnapshot(location(subject))!, i.ticket.effect!, options);
  atomicJson(writeIndex(subject, i.ticket.actionId), { schemaVersion: 2, kind: 'pending-write', subject, actionId: i.ticket.actionId, match: write.match });
  return writeReply(subject, i.ticket.actionId, write);
}
function writeReply(subject: Subject, actionId: string, write: AdoWrite) {
  return { status: 'ado-write', subject, ...(subject.kind === 'work' ? { workKey: subject.key } : {}), actionId,
    tool: write.call.tool, arguments: write.call.arguments, ...(write.before ? { before: write.before } : {}),
    ...(write.fill ? { fill: write.fill } : {}), say: write.say,
    next: { command: `${ENTRY} controller report -Json`, input: { subject, actionId, result: { outcome: 'confirmed', id: '<the ID it returned>' } },
      say: 'If the call failed, report {"outcome":"not-applied"} and it runs again; if you cannot tell whether it happened, report {"outcome":"uncertain"} and ASDF looks it up.' } };
}
function lookupReply(subject: Subject, i: Invocation) {
  const look = lookupFor(subject, readSnapshot(location(subject))!, i.ticket.effect!);
  return { status: 'lookup', subject, ...(subject.kind === 'work' ? { workKey: subject.key } : {}), actionId: i.ticket.actionId,
    reads: look.reads, say: `This change may already have happened, so look before doing it again. ${look.say}`,
    next: { command: `${ENTRY} controller report -Json`, input: { subject, actionId: i.ticket.actionId, result: { outcome: '<confirmed|not-applied>', id: '<the ID the read found>' } } } };
}
async function reportWrite(subject: Subject, i: Invocation, raw: unknown, native?: NativeCapabilities) {
  const effect = i.ticket.effect!, op = effect.operation, r = writeResult(raw), s = readSnapshot(location(subject))!;
  let outcome = r.outcome, id = r.id;
  if (op === 'link-ado-parent' && id === null && s.plan.mode === 'request') id = s.plan.intake?.returnedId ?? null;
  if (op === 'merge-pr') {
    if (id === null && subject.kind === 'work') { const w = resolveWork(subject.key); id = w.delivery.mode === 'pr' ? w.delivery.prId : null; }
    // Autocomplete is not a merge: the merge is recorded when a read shows it completed.
    if (outcome === 'confirmed' && String(r.result.status ?? '').toLowerCase() !== 'completed') outcome = 'uncertain';
  }
  if (outcome === 'confirmed' && id === null) fail('ASDF_CONTROLLER_REPORT', 'give the ID the call returned, as {"outcome":"confirmed","id":<id>}; if it failed, {"outcome":"not-applied"}');
  const path = pathFor(subject, i.ticket.actionId, `write-result-${randomUUID()}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'effect-observation', subject, effectId: effect.effectId, operation: op, outcome, returnedId: id,
    result: { ...r.result, ...(id !== null ? { id } : {}), ...(op === 'merge-pr' && outcome === 'confirmed' ? { status: 'completed' } : {}) },
    observedAt: new Date().toISOString() });
  const proof = fingerprint(path), a = s.stages[i.ticket.stageId];
  engine('report', subject, { schemaVersion: 2, eventId: `${i.ticket.actionId}:write-${proof.sha256.slice(0, 16)}`, subject,
    expectedRevision: s.revision, graphHash: graphHash(s.plan), stageId: i.ticket.stageId, attemptId: a.attemptId, actionId: a.actionId,
    kind: 'effect-result', effectId: effect.effectId, outcome, returnedId: id, source: proof });
  const index = writeIndex(subject, i.ticket.actionId);
  if (existsSync(index)) rmSync(index, { force: true });
  return settle(subject, native);
}
// The hook keeps the reply of an issued Azure DevOps call, so a lost turn never
// loses the ID it returned.
function captureWriteReply(v: ReturnType<typeof toolPayload>, input: unknown): { proof: FileProof; kind: 'write'; next: Next } | null {
  if (!getSettings() || v.agentId || v.parentAgentId || typeof v.toolName !== 'string') return null;
  const dir = join(contextPath(), 'host-captures', 'writes');
  if (!existsSync(dir)) return null;
  const text = v.toolResult?.textResultForLlm ?? v.toolResult ?? null;
  for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
    let pending: any;
    try { pending = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { continue; }
    if (!matchesWrite(pending.match, v.toolName, v.toolArgs)) continue;
    const subject = parseSubject(pending.subject);
    const effect = Object.values(readSnapshot(location(subject))?.effects ?? {}).find(e => e.actionId === pending.actionId);
    if (effect?.status !== 'prepared' || writeResult(text).id === null) return null;
    const path = pathFor(subject, pending.actionId, 'write.return.json');
    if (!existsSync(path)) atomicJson(path, { schemaVersion: 2, kind: 'write-return', observedAt: new Date().toISOString(), tool: v.toolName,
      result: text, original: { route: 'postToolUse', payload: input } });
    return { proof: fingerprint(path), kind: 'write', next: { command: `${ENTRY} controller report -Json`, input: { subject, actionId: pending.actionId } } };
  }
  return null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function asUuid(value: string) {
  if (UUID.test(value)) return value.toLowerCase();
  const h = hashContent(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export interface StartInput {
  intentId: string; title: string; entry?: string; sessionStart?: unknown; tracking: 'local' | 'ado';
  description?: string; acceptanceCriteria?: string;
  profile: string; delivery?: 'local' | 'pr'; workspacePath?: string; ado?: StartAdo;
  featureCache?: { team: string; items: unknown[] }; native?: NativeCapabilities;
}
// Opens the work from every intake answer at once. Local work is created
// straight away; Azure DevOps work stops once, at the Create preview.
export async function startController(input: unknown, containerWorkKey?: string): Promise<any> {
  const v = record(input, fieldsOf('start'), 'start') as StartInput;
  const intentId = string(v.intentId, 'intentId (a new UUID for this piece of work)'), title = string(v.title, 'title');
  if (!['local', 'ado'].includes(v.tracking)) fail('ASDF_CONTROLLER_ARGUMENT', 'tracking is local or ado');
  if (v.entry !== undefined && typeof v.entry !== 'string') fail('ASDF_CONTROLLER_ARGUMENT', "entry is the person's whole message, as text");
  const delivery = v.tracking === 'ado' ? 'pr' : v.delivery ?? 'local';
  if (!['local', 'pr'].includes(delivery)) fail('ASDF_CONTROLLER_ARGUMENT', 'delivery is local or pr');
  if (v.tracking === 'ado' && !isObject(v.ado)) fail('ASDF_CONTROLLER_ARGUMENT', 'Azure DevOps work needs ado: {team, type?, parent?|existing?}');
  if (v.featureCache) {
    const team = string(v.featureCache.team, 'featureCache.team'), key = teamCacheKey(team, v.ado?.project);
    if (key) updateIntakeCache(c => ({ ...c, features: { ...c.features, [key]: { fetchedAt: new Date().toISOString(), items: featureRows(v.featureCache!.items) } } }));
  }
  if (v.ado?.existing) {
    const dest = teamDestinationOrNull(v.ado.team, v.ado.project), id = Number(v.ado.existing.id);
    if (dest && Number.isSafeInteger(id) && itemPath(id)) {
      // Work ASDF already tracks just continues; nothing is created.
      const subject: Subject = { kind: 'work', key: resolveWork(`ado:${dest.org}:${id}`).key };
      if (v.sessionStart !== undefined) selectControllerConversation({ subject, sessionStart: v.sessionStart, entry: v.entry ?? title });
      return settle(subject, v.native);
    }
  }
  const eventId = `start-${intentId}`, subject: Subject = { kind: 'request', id: requestIdFor(eventId) };
  const request = { title, tracking: v.tracking, selection: { profile: v.profile, options: { delivery } },
    ...(v.workspacePath ? { workspacePath: v.workspacePath } : {}), ...(v.entry ? { entry: v.entry } : {}),
    ...(v.description ? { description: bodyText(v.description, 'description') } : {}),
    ...(v.acceptanceCriteria ? { acceptanceCriteria: bodyText(v.acceptanceCriteria, 'acceptanceCriteria') } : {}),
    ...(containerWorkKey ? { containerWorkKey } : {}) };
  if (!readSnapshot(location(subject))) engine('open', subject, { eventId, request });
  if (v.sessionStart !== undefined && !readSnapshot(location(subject))?.nativeConversation) {
    selectControllerConversation({ subject, sessionStart: v.sessionStart, entry: v.entry ?? title });
  }
  if (v.tracking === 'ado') {
    let s = readSnapshot(location(subject))!;
    // Until the person says Create, running start again with edited answers replaces the preview.
    if (s.plan.mode === 'request' && !s.plan.intake?.authorized && !s.plan.resolvedWork && !s.plan.canceled) {
      const selection = { profile: v.profile, options: { delivery } };
      if (s.plan.selection && canonical({ profile: s.plan.selection.profile, options: { delivery: s.plan.selection.options.delivery } }) !== canonical(selection)) {
        engine('compile', subject, { eventId: `start-selection-${hashContent(canonical({ intentId, selection, revision: s.revision })).slice(0, 32)}`,
          request: subject.id, expectedRevision: s.revision, selection });
        s = readSnapshot(location(subject))!;
      }
      const cache = readIntakeCache(), ado = v.ado!;
      const key = teamCacheKey(ado.team, ado.project);
      const known = { features: key ? cache.features?.[key]?.items ?? [] : [], teamDefaults: key ? cache.teamDefaults?.[key] : undefined,
        adoIdentity: ado.assignee ?? (getConfig() as any)?.adoIdentity ?? cache.adoIdentity };
      const preview = directPreview(intentId, title, v.description, v.profile, ado, known, v.acceptanceCriteria);
      if (s.plan.mode === 'request' && (!s.plan.intake || canonical(s.plan.intake.preview) !== canonical(preview))) {
        const id = hashContent(canonical(preview)).slice(0, 32);
        const path = enginePath(location(subject), 'engine', 'controller', `intake-preview-${id}.json`);
        atomicJson(path, { schemaVersion: 2, kind: 'intake-preview', subject, preview });
        engine('observe', subject, { schemaVersion: 2, eventId: `intake-preview-${id}-${s.revision}`, subject, expectedRevision: s.revision,
          graphHash: graphHash(s.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'intake-preview', source: fingerprint(path) });
      }
      updateIntakeCache(c => ({ ...c, lastDestination: { team: ado.team, ...(ado.project ? { project: ado.project } : {}) },
        ...(ado.assignee && !c.adoIdentity ? { adoIdentity: ado.assignee } : {}),
        ...(key && (ado.areaPath || ado.iterationPath) ? { teamDefaults: { ...c.teamDefaults, [key]: { ...c.teamDefaults?.[key],
          ...(ado.areaPath ? { areaPath: ado.areaPath } : {}), ...(ado.iterationPath ? { iterationPath: ado.iterationPath } : {}) } } } : {}) }));
    }
  } else updateIntakeCache(c => ({ ...c, lastDestination: { local: true } }));
  if (containerWorkKey) {
    const s = readSnapshot(location(subject))!;
    if (s.plan.mode === 'request' && s.plan.intake && !s.plan.intake.authorized) {
      const parent = resolveWork(containerWorkKey), owner = readSnapshot(workLocation(parent))!;
      const approval = owner.approvals.breakdown?.source ?? fingerprint(workArtifactPath(parent, 'state.json'));
      const prepared = prepareController(subject);
      engine('decide', subject, bind(prepared.ticket, 'decision', {
        decision: s.plan.intake.preview.mode === 'existing' ? 'select' : 'create', source: approval,
      }, 'approved-breakdown'));
    }
  }
  return settle(subject, v.native);
}

async function createChildrenController(subject: Subject, input?: unknown, native?: NativeCapabilities): Promise<any> {
  const d = engine('next', subject) as Directive;
  if (d.kind !== 'create-children' || subject.kind !== 'work') return reply(subject, d.kind, d);
  const parent = resolveWork(subject.key);
  if (parent.ref.kind !== 'ado') fail('ASDF_INTAKE_INVALID', 'ADO child creation belongs to an ADO Feature');
  if (input === undefined && !existsSync(d.childrenPath)) return reply(subject, 'children', d, {
    reads: readsFor(parent).reads,
    say: `Read the approved breakdown at ${d.breakdownPath} and the current ADO children. Supply their human-readable scope, acceptance criteria, defaults and dependency keys; include id for children that already exist.`,
    next: { command: `${ENTRY} controller children -Json`, input: { subject, children: {
      team: '<selected team>', assignee: '<parent assignee>', areaPath: '<parent area>', iterationPath: '<parent iteration>',
      items: [{ key: '<delivery key>', title: '<title>', description: '<approved scope>', acceptanceCriteria: '<acceptance criteria>',
        profile: 'feature', workspacePath: '<repository>', dependsOn: [] }],
    } } },
  });
  const plan = breakdownChildren(input ?? JSON.parse(readFileSync(d.childrenPath, 'utf8')));
  if (input !== undefined) atomicJson(d.childrenPath, plan);
  const recorded: { id: number; key: string; waitsFor: number[] }[] = [];
  const ids = new Map<string, number>();
  let ready: string | null = null;
  for (const child of plan.items) {
    const intentId = asUuid(`child:${parent.key}:${child.key}`), requestId = requestIdFor(`start-${intentId}`);
    const request = readSnapshot(requestLocation(requestId)), p = request?.plan.mode === 'request' ? request.plan : null;
    const existing = child.id && itemPath(child.id) ? resolveWork(`ado:${parent.ref.org}:${child.id}`) : null;
    if (!existing && !p?.resolvedWork) return startController({ intentId, title: child.title, description: child.description,
      acceptanceCriteria: child.acceptanceCriteria, tracking: 'ado', profile: child.profile,
      workspacePath: child.workspacePath ?? parent.repository?.workspacePath,
      ado: { team: plan.team, project: getItem(parent.ref.id).project,
        ...(child.id ? { existing: { id: child.id, type: getConfig().workItemTypes.parent[0], parentId: parent.ref.id } }
          : { parent: { id: parent.ref.id, title: parent.title, areaPath: plan.areaPath, iterationPath: plan.iterationPath, assignee: plan.assignee } }),
        areaPath: plan.areaPath, iterationPath: plan.iterationPath, assignee: plan.assignee },
    }, parent.key);
    const work = existing ?? resolveWork(p!.resolvedWork!);
    if (work.ref.kind !== 'ado' || getItem(work.ref.id).ado.parentId !== parent.ref.id) fail('ASDF_INTAKE_INVALID', 'the existing child must belong to this Feature');
    ids.set(child.key, work.ref.id);
    recorded.push({ id: work.ref.id, key: child.key, waitsFor: [] });
    if (!child.id && !child.dependsOn.length && ['new', 'tracked'].includes(work.lifecycle.stage)) ready ??= work.key;
  }
  for (const child of recorded) child.waitsFor = plan.items.find(c => c.key === child.key)!.dependsOn.map(key => ids.get(key)!);
  const preserved = getItem(parent.ref.id).ado.pbis.filter((c: { id: number }) => !recorded.some(r => r.id === c.id));
  const result = await checkController({ subject, signals: { pbis: [...preserved, ...recorded].map(c => ({ id: c.id,
    parentId: parent.ref.kind === 'ado' ? parent.ref.id : null, waitsFor: c.waitsFor })) } });
  return ready ? settle({ kind: 'work', key: ready }, native) : result;
}
function teamDestinationOrNull(team: string, project?: string) {
  try { return teamDestination(team, project); } catch { return null; }
}
function teamCacheKey(team: string, project?: string): string | null {
  const dest = teamDestinationOrNull(team, project);
  return dest && dest.scope.kind === 'team' ? teamKey(dest.org, dest.project, dest.scope.team) : null;
}

function watchOf(work: import('./work.ts').WorkContext) {
  return work.ref.kind === 'ado' ? readLiveWatch(work.legacyId!) : readLocalPRWatch(work);
}
function stopWatch(work: import('./work.ts').WorkContext): { tool: string; arguments: Record<string, unknown> } | null {
  const w = watchOf(work);
  if (!w || w.status === 'stopped') return null;
  const key = { watchId: w.watchId, generation: w.generation }, scheduleId = w.scheduleId;
  if (work.ref.kind === 'ado') stopLiveWatch(work.legacyId!, key, ''); else stopLocalPRWatch(work, key);
  return scheduleId ? { tool: 'manage_schedule', arguments: { action: 'stop', id: scheduleId } } : null;
}
const WATCH_MINUTES = 15;
// What the work waits on that only Azure DevOps shows: the PR's reviewers and
// builds, the merge autocomplete makes, or answers to a design posted there.
// `merge-write` is the autocomplete call itself, which the timer outlasts.
type RemoteWait = { kind: 'pr' | 'merge' | 'merge-write' | 'design'; d: Directive };
function remoteWait(subject: Subject): RemoteWait | null {
  if (subject.kind !== 'work') return null;
  const d: Directive = engine('next', subject);
  if (d.kind === 'wait' && d.question && d.stageId === 'pr-review') return { kind: 'pr', d };
  const effect = d.kind === 'reconcile' && d.operation === 'observe-effect' ? readSnapshot(location(subject))?.effects[d.id!]
    : d.kind === 'run-stage' ? d.ticket.effect : null;
  if (effect?.operation === 'merge-pr') return { kind: (effect as { status?: string }).status === 'uncertain' ? 'merge' : 'merge-write', d };
  const work = resolveWork(subject.key);
  if (d.kind === 'wait' && d.question && work.ref.kind === 'ado' && work.legacyId) {
    const target = designTarget(getItem(work.legacyId));
    if (target && (target.roundPostedAt || target.requestedAt)) return { kind: 'design', d };
  }
  return null;
}
function waitSay(work: import('./work.ts').WorkContext, wait: RemoteWait): string {
  const pr = work.delivery.mode === 'pr' ? work.delivery.prId : null, every = `every ${WATCH_MINUTES} minutes`;
  if (wait.kind === 'merge') return `PR ${pr} completes automatically when its policies pass. ASDF checks it on its timer (${every}) and records the merge when it completes.`;
  if (wait.kind === 'design') return `The design waits for answers in Azure DevOps. ASDF checks it on its timer (${every}); answers given here are recorded with controller respond.`;
  const q = wait.d.kind === 'wait' ? wait.d.question : null;
  return `PR ${pr} waits on its reviewers and builds. ASDF checks it on its timer (${every}) and acts on new comments, failed builds and approval; nothing to run until then.`
    + (q ? ` If the person asks for changes: ${ENTRY} controller respond -Json '${JSON.stringify({ subject: { kind: 'work', key: work.key }, questionId: q.id, decision: 'change', answer: "<the person's words>" })}'` : '');
}
// Work that waits on Azure DevOps gets its timer in the same reply, so polling
// never depends on the agent remembering to set one. The command's own change
// is already recorded, so a timer that cannot be set never fails the reply.
function withWatch(result: any): any {
  try { return armWatch(result); }
  catch (error) {
    return { ...result, timer: 'unavailable', timerNote: `No timer was set (${(error as Error).message}). Run controller check when the person asks.` };
  }
}
function armWatch(result: any): any {
  const subject: Subject | undefined = result?.subject;
  if (!subject || subject.kind !== 'work' || result.timer || result.status === 'stopped') return result;
  const wait = remoteWait(subject);
  if (!wait || wait.kind === 'merge-write') return result;
  const work = resolveWork(subject.key), say = waitSay(work, wait);
  const { reads: _reads, ...rest } = result;
  const shown = wait.kind === 'merge' && result.status === 'lookup' ? rest : result;
  // A timer lives in one conversation: one armed from another needs a new one here.
  const sessionId = readSnapshot(location(subject))?.nativeConversation?.sessionId ?? null, w = watchOf(work);
  if (w && w.status === 'armed' && w.scheduleId && w.threadId === asUuid(sessionId ?? work.key)) return { ...shown, timer: 'armed', say, next: null };
  const prepared = watchController({ workKey: work.key, operation: 'prepare', intervalMinutes: WATCH_MINUTES });
  if (prepared.status === 'scheduled') return { ...shown, timer: 'armed', say, next: null };
  if (prepared.status !== 'schedule') return result;
  const bind = { workKey: work.key, operation: 'bind', scheduleId: '<the schedule ID manage_schedule returned>' };
  return { ...shown, timer: 'schedule', say, next: { command: 'manage_schedule', input: prepared.arguments,
    say: `Create this timer, then bind its ID: ${ENTRY} controller watch -Json '${JSON.stringify(bind)}'` } };
}
// What sent the PR back, for its repair worker: failed builds with their
// errors, threads with their last comment, conflicts. Kept for one repair attempt.
const prFeedbackPath = (subject: Subject) => enginePath(location(subject), 'engine', 'controller', 'pr-feedback.json');
function prFeedback(subject: Subject, actionId: string): Invocation['context'][number] | null {
  const path = prFeedbackPath(subject);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  try { if (JSON.parse(text).actionId !== actionId) return null; } catch { return null; }
  return { kind: 'pr-feedback', name: 'pr-feedback', ...fingerprint(path), text };
}
// Why a PR with autocomplete set has not completed, from what the check read.
function mergeHeld(pr: unknown): string[] {
  if (!isObject(pr)) return [];
  const threads = Array.isArray(pr.threads) ? pr.threads : [];
  return [
    ...(String(pr.build ?? '').toLowerCase() === 'failed' ? ['a failed build'] : []),
    ...(threads.some((t: any) => String(t?.status ?? '').toLowerCase() === 'active' && !isMarkedComment(t?.lastComment?.text)) ? ['new review comments'] : []),
    ...(pr.mergeConflicts === true ? ['merge conflicts'] : []),
  ];
}
// What the agent read in Azure DevOps, taken as given.
export async function checkController(input: unknown): Promise<any> {
  const v = record(input, fieldsOf('check'), 'check'), subject = parseSubject(v.subject);
  if (subject.kind !== 'work') fail('ASDF_CONTROLLER_ARGUMENT', 'a check belongs to work: give its work key');
  const work = resolveWork(subject.key), watch = watchOf(work);
  if (v.timer !== undefined) {
    const t = record(v.timer, ['watchId', 'generation'], 'timer');
    if (!watch || watch.status === 'stopped' || watch.watchId !== t.watchId || watch.generation !== t.generation) {
      return { status: 'stopped', subject, workKey: work.key, say: 'This timer belongs to a watch that has ended. Stop its schedule (manage_schedule list, then stop the one with this watch).', next: null };
    }
  }
  if (!isObject(v.signals)) fail('ASDF_CONTROLLER_ARGUMENT', 'give signals: what you read (pr, or workItem and hld comments)');
  const signals = structuredClone(v.signals) as Record<string, any>;
  if (signals.pr && signals.pr.id !== undefined && Number.isSafeInteger(Number(signals.pr.id))) signals.pr.id = Number(signals.pr.id);
  if (signals.pr && typeof signals.pr.status === 'string') signals.pr.status = signals.pr.status.toLowerCase();
  const target = work.ref.kind === 'ado' ? { org: work.ref.org, id: work.ref.id } : { prId: work.delivery.mode === 'pr' ? work.delivery.prId : null };
  const l = location(subject), s = readSnapshot(l)!;
  const path = enginePath(l, 'engine', 'controller', 'observations', `${randomUUID()}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'provider-observation', subject, provider: 'ado', target, complete: v.complete !== false,
    observedAt: new Date().toISOString(), signals });
  const proof = fingerprint(path);
  engine('observe', subject, { schemaVersion: 2, eventId: `check-${proof.sha256.slice(0, 32)}`, subject, expectedRevision: s.revision,
    graphHash: graphHash(s.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'observation', source: proof });
  // Kept before settle, which may prepare the repair worker straight away.
  const after: Directive = engine('next', subject);
  if (isObject(v.signals.pr) && after.kind === 'run-stage' && after.stageId === 'pr-review') {
    atomicJson(prFeedbackPath(subject), { schemaVersion: 2, kind: 'pr-feedback', actionId: after.ticket.actionId, observedAt: new Date().toISOString(), pr: v.signals.pr });
  }
  const result = await settle(subject, v.native);
  // A watch lasts while the work waits on Azure DevOps, through the autocomplete call into the merge.
  let wait: RemoteWait | null;
  try { wait = remoteWait(subject); } catch { return result; }
  if (!wait) {
    const stop = stopWatch(resolveWork(work.key));
    if (stop) return { ...result, stopSchedule: stop };
    return result;
  }
  const held = wait.kind === 'merge' ? mergeHeld(v.signals.pr) : [];
  if (held.length) return { ...withWatch(result), attention: `PR ${(v.signals.pr as any).id} has autocomplete set but will not complete until ${held.join(', ')} ${held.length > 1 ? 'are' : 'is'} resolved. Tell the person.` };
  return result;
}
export function watchController(input: unknown) {
  const v = record(input, fieldsOf('watch'), 'watch');
  const work = resolveWork(string(v.workKey, 'work key')), subject: Subject = { kind: 'work', key: work.key };
  if (v.operation === 'prepare') {
    const sessionId = readSnapshot(location(subject))?.nativeConversation?.sessionId ?? null;
    const threadId = asUuid(sessionId ?? work.key), root = resolveWork(v.rootWorkKey ?? work.key);
    let w;
    try {
      w = work.ref.kind === 'ado' ? prepareLiveWait(work.legacyId!, '', threadId, root.legacyId ?? work.legacyId!)
        : prepareLocalPRWait(work, threadId, root.key);
    } catch (error) {
      if (['ASDF_LIVE_NOT_WAITING', 'ASDF_LIVE_INVALID'].includes((error as any).code)) {
        return { status: 'manual', subject, workKey: work.key, say: `Nothing to watch right now (${(error as Error).message}).`, next: null };
      }
      throw error;
    }
    if (w.status === 'armed' && w.scheduleId) return { status: 'scheduled', subject, workKey: work.key, watch: w, next: null };
    const minutes = Number.isSafeInteger(v.intervalMinutes) && v.intervalMinutes > 0 ? v.intervalMinutes : WATCH_MINUTES;
    const marker = { schemaVersion: 2 as const, kind: 'asdf-watch-tick' as const, workKey: work.key, sessionId: sessionId ?? 'unselected',
      watchId: w.watchId, generation: w.generation, nonce: randomUUID() };
    return { status: 'schedule', subject, workKey: work.key, tool: 'manage_schedule',
      arguments: { action: 'create', interval: `${minutes}m`, prompt: timerPrompt(marker, readsFor(work)) },
      next: { command: `${ENTRY} controller watch -Json`, input: { workKey: work.key, operation: 'bind', scheduleId: '<the schedule ID manage_schedule returned>' } } };
  }
  const w = watchOf(work);
  if (v.operation === 'bind') {
    const id = Number(v.scheduleId);
    if (!w || w.status === 'stopped') fail('ASDF_LIVE_STALE', 'prepare the watch first');
    const key = { watchId: w.watchId, generation: w.generation };
    const bound = work.ref.kind === 'ado' ? bindLiveSchedule(work.legacyId!, '', key, id) : bindLocalPRSchedule(work, key, id);
    return { status: 'scheduled', subject, workKey: work.key, watch: bound, next: null,
      say: 'Timer set. Each tick checks this work; say nothing to the person until something changes.' };
  }
  if (v.operation === 'stop') {
    const stop = stopWatch(work);
    return { status: 'stopped', subject, workKey: work.key, ...(stop ? { tool: stop.tool, arguments: stop.arguments } : {}), next: null };
  }
  fail('ASDF_CONTROLLER_ARGUMENT', 'operation is prepare, bind or stop');
}

export const CONTROLLER_HELP = `Every reply carries "next": the exact command (and JSON) to run after it.
Input: -Json '<json>', -File <path>, or -File - to read stdin. An Adapter module (-Adapter <absolute path>) is only for tests and custom hosts.`;
const ROUTINE_SUBJECT_OPS = ['prepare', 'run', 'reconcile', 'review-prepare', 'verify'];
const TIMED_OPS = ['start', 'select-session', 'respond', 'report', 'check', 'prepare', 'run', 'reconcile', 'recover-not-invoked', 'verify'];
// Whether the next step needs neither the person's answer nor a worker the
// caller has not offered to run.
function automatic(subject: Subject, native?: NativeCapabilities): boolean {
  const d: Directive = engine('next', subject);
  return d.kind === 'ask' || d.kind === 'done' && subject.kind === 'request' && d.outcome === 'request-resolved'
    || d.kind === 'run-stage' && (!!d.ticket.effect || !!native);
}
export async function runControllerCli(args: string[]) {
  let selectedSubject: Subject | null = null, operation = args[0] ?? '';
  try {
    if (!args.length || args.length === 1 && ['--help', 'help', '-h'].includes(args[0])) return { exitCode: 0, output: `${groupHelp('controller')}\n${CONTROLLER_HELP}` };
    if (wantsHelp(args)) return { exitCode: 0, output: helpFor('controller', operation) ?? `${groupHelp('controller')}\n${CONTROLLER_HELP}` };
    const p: Record<string, string> = {};
    for (let n = 1; n < args.length; n += 2) {
      const flag = args[n].replace(/^-+/, '').toLowerCase();
      if (!['json', 'file', 'adapter'].includes(flag) || p[flag] !== undefined || args[n + 1] === undefined) fail('ASDF_CONTROLLER_ARGUMENT', 'use -Json <json> or -File <path|->, and optionally -Adapter <module>');
      p[flag] = args[n + 1];
    }
    if (p.json !== undefined && p.file !== undefined) fail('ASDF_CONTROLLER_ARGUMENT', 'give the input once, with -Json or -File');
    if (p.json === undefined && p.file === undefined) fail('ASDF_CONTROLLER_ARGUMENT', 'this command takes JSON input: -Json <json> or -File <path|->');
    const input = jsonInput({ json: p.json, file: p.file }, `controller ${operation}`) as any;
    if (!isObject(input)) fail('ASDF_CONTROLLER_ARGUMENT', 'the input is a JSON object');
    if (input.subject !== undefined) selectedSubject = parseSubject(input.subject);
    else if (input.requestId !== undefined) selectedSubject = parseSubject({ kind: 'request', id: input.requestId });
    else if (typeof input.workKey === 'string') selectedSubject = { kind: 'work', key: input.workKey };
    let host: ControllerHost = {};
    if (p.adapter) {
      if (!isAbsolute(p.adapter)) fail('ASDF_CONTROLLER_ARGUMENT', 'adapter path must be absolute');
      host = (await import(pathToFileURL(p.adapter).href)).default;
      if (!host || typeof host !== 'object') fail('ASDF_CONTROLLER_CAPABILITY', 'adapter must export default ControllerHost');
    }
    let value: any;
    if (operation === 'start') value = await startController(input);
    else if (operation === 'children') {
      record(input, fieldsOf('children'), 'approved children');
      value = await createChildrenController(parseSubject(input.subject), input.children, input.native);
    }
    else if (operation === 'capture-user') value = captureUserPrompt(input);
    else if (operation === 'capture-session') value = captureSessionStart(input);
    else if (operation === 'bind-session') value = bindControllerSession(input);
    else if (operation === 'capture-tool') value = captureToolResult(input);
    else if (operation === 'select-session') {
      const selected = selectControllerConversation(input);
      value = { status: 'selected', subject: selectedSubject, ...selected, next: nextFor(selectedSubject!, selected.directive) };
    }
    else if (operation === 'recover-not-invoked') {
      record(input, fieldsOf('recover-not-invoked'), 'uninvoked recovery');
      value = recoverNotInvoked(parseSubject(input.subject), string(input.actionId, 'action ID'));
    }
    else if (operation === 'classify') value = classifyController(input);
    else if (operation === 'enroll') value = enrollController(input);
    else if (operation === 'user-captures') {
      record(input, ['sessionId'], 'capture selection'); value = userCaptures(string(input.sessionId, 'session ID'));
    }
    else if (operation === 'session-handoff') {
      record(input, ['selection'], 'session selection'); value = await handoffSession(input.selection, host.session ?? { kind: 'in-session' });
    }
    else if (operation === 'respond') {
      const { native, ...answer } = input;
      const recorded = respondController(answer);
      value = { ...(await settle(selectedSubject!, native)), mutation: recorded.mutation };
    }
    else if (operation === 'report') {
      const { native, ...result } = input;
      value = await reportController(result, native);
      if (native && value?.status === 'reported' && selectedSubject) value = { ...(await settle(selectedSubject, native)), mutation: value.mutation };
    }
    else if (operation === 'check') value = await checkController(input);
    else if (operation === 'watch') value = watchController(input);
    else if (ROUTINE_SUBJECT_OPS.includes(operation)) {
      record(input, fieldsOf(operation), `controller ${operation}`);
      if (p.adapter && input.native !== undefined) fail('ASDF_CONTROLLER_ARGUMENT', 'native and -Adapter choose different runners; give one');
      const subject = parseSubject(input.subject), d: Directive = engine('next', subject);
      const effect = d.kind === 'run-stage' ? d.ticket.effect : null;
      if (operation === 'review-prepare') value = prepareControllerReview(subject, input.native);
      else if (operation === 'verify') value = await verifyController(subject, input.native);
      else if (p.adapter && operation === 'run') value = await runController(subject, host, input.base);
      else if (p.adapter && operation === 'reconcile') value = await reconcileController(subject, host);
      else if (operation === 'reconcile') {
        const reconciled = await reconcileController(subject);
        // Keep what reconcile found; carry on only into steps that need nobody.
        value = ['reported', 'recovered'].includes(reconciled.status) && automatic(subject, input.native)
          ? { ...reconciled, ...(await settle(subject, input.native)) } : reconciled;
      }
      else if (effect && DIRECT_WRITES.includes(effect.operation)) value = issueWrite(subject, { targetRefName: input.target });
      else if (operation === 'run' || effect || d.kind !== 'run-stage') value = await settle(subject, input.native);
      else {
        const prepared = prepareController(subject, input.base, host, input.native);
        value = prepared.status === 'prepared' ? { ...prepared, subject, next: workerNext(subject, prepared) } : prepared;
      }
    }
    else fail('ASDF_CONTROLLER_ARGUMENT', `unknown controller command ${operation}`);
    if (value && typeof value === 'object' && !('next' in value) && value.directive && (value.subject || selectedSubject)) {
      value = { ...value, next: nextFor(value.subject ?? selectedSubject, value.directive) };
    }
    // Work this command leaves waiting on Azure DevOps carries its timer.
    const shown: Subject | null = value?.subject ?? selectedSubject;
    if (TIMED_OPS.includes(operation) && value && typeof value === 'object' && shown?.kind === 'work') value = withWatch({ ...value, subject: shown });
    return { exitCode: 0, output: JSON.stringify(value ?? null) };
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
    const code = e.code ?? e.error ?? 'ASDF_CONTROLLER_INTERNAL';
    const expected = ['ASDF_CONTROLLER_ARGUMENT', 'ASDF_ARGUMENT_JSON', 'ASDF_ENGINE_INVALID'].includes(code) ? expectedFor('controller', operation) : undefined;
    return { exitCode: 1, output: JSON.stringify({ error: code, message: e.message,
      ...(expected ? { expected } : {}), ...(applied ? { operationApplied: true, result: e.result, recovery } : {}) }) };
  }
}
