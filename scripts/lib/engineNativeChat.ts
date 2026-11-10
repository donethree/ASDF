// Ordering is the owner's question boundary, never a caller's clock or wording.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSettings, contextPath } from './settings.ts';
import { atomicJson, withDirectoryGuard } from './localState.ts';
import { hashContent, canonical } from './harness.ts';
import { resolveWork } from './work.ts';
import { requestLocation, workLocation, readSnapshot, readTransition, snapshotPath, enginePath, type EngineLocation } from './engineStore.ts';
import { bodyText, record, string, parseSubject, parseEvent, type Subject, type FileProof, type WorkflowSnapshot, type EngineEvent } from './engineTypes.ts';
import type { AdmittedEvent } from './engineTransitions.ts';
import { failedAttemptQuestion } from './engineTransitions.ts';
import { fail } from './util.ts';
import { createHash } from 'node:crypto';
import { watchTimer } from './watchTimer.ts';
import { hookPayload, toolPayload } from './nativeHookInput.ts';

export function chatLocation(subject: Subject): EngineLocation {
  return subject.kind === 'work' ? workLocation(resolveWork(subject.key)) : requestLocation(subject.id);
}
function proof(path: string): FileProof {
  return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}
function indexPath(sessionId: string) {
  return join(contextPath(), 'host-captures', 'selected', `${hashContent(sessionId)}.json`);
}
export function conversationIndexMatches(subject: Subject, selected: NonNullable<WorkflowSnapshot['nativeConversation']>) {
  const path = indexPath(selected.sessionId);
  if (!existsSync(path)) return true;
  const index = JSON.parse(readFileSync(path, 'utf8'));
  return canonical(index.subject) === canonical(subject) && index.selectionId === selected.selectionId;
}
function associationOrigin(location: EngineLocation, raw: any, readAt: (owner: EngineLocation, proof: FileProof) => any) {
  record(raw, ['schemaVersion', 'kind', 'subject', 'requestId', 'requestSelectionId'], 'confirmed native work association');
  const subject = parseSubject(raw.subject), requestSubject = parseSubject({ kind: 'request', id: raw.requestId });
  const owner = chatLocation(requestSubject), snapshot = readSnapshot(owner);
  owner.readSet = location.readSet;
  if (raw.schemaVersion !== 2 || raw.kind !== 'native-work-association' || subject.kind !== 'work'
    || canonical(subject) !== canonical(location.subject) || snapshot?.plan.mode !== 'request'
    || snapshot.plan.resolvedWork !== subject.key) fail('ASDF_ENGINE_HUMAN_SOURCE', 'native association requires this exact confirmed request-to-work relation');
  location.readSet?.set(snapshotPath(owner), proof(snapshotPath(owner)).sha256);
  const row = readTransition(owner, string(raw.requestSelectionId, 'recorded request selection'));
  if (row?.status !== 'committed') fail('ASDF_ENGINE_HUMAN_SOURCE', 'use the actual committed request conversation selection');
  const event = parseEvent(row.event);
  if (event.kind !== 'native-conversation') fail('ASDF_ENGINE_HUMAN_SOURCE', 'use the actual committed request conversation selection');
  const journal = enginePath(owner, 'engine', 'transitions', `${hashContent(raw.requestSelectionId)}.json`);
  location.readSet?.set(journal, proof(journal).sha256);
  const source = event.source;
  const original = readAt(owner, source);
  verifyObservedPrompt(owner, original, p => readAt(owner, p));
  return { owner, snapshot, source, original };
}
export function originalConversationEntry(location: EngineLocation, selected: NonNullable<WorkflowSnapshot['nativeConversation']>,
  readAt: (owner: EngineLocation, proof: FileProof) => any) {
  const raw = readAt(location, selected.source);
  if (raw.kind !== 'native-work-association') return { proof: selected.source, raw };
  const original = associationOrigin(location, raw, readAt);
  return { proof: original.source, raw: original.original };
}
export function selectedConversation(sessionId: string) {
  if (!getSettings()) return null;
  const path = indexPath(sessionId);
  if (!existsSync(path)) return null;
  const index = JSON.parse(readFileSync(path, 'utf8'));
  const location = chatLocation(index.subject), snapshot = readSnapshot(location);
  const selected = snapshot?.nativeConversation;
  return snapshot?.state !== 'completed' && selected?.sessionId === sessionId && selected.selectionId === index.selectionId
    ? { location, snapshot: snapshot!, selected } : null;
}
export function publishConversationIndex(location: EngineLocation) {
  const selected = readSnapshot(location)?.nativeConversation;
  if (selected) atomicJson(indexPath(selected.sessionId), { schemaVersion: 2, kind: 'selected-native-conversation',
    subject: location.subject, sessionId: selected.sessionId, selectionId: selected.selectionId });
}
export function promptPayload(input: unknown) {
  const v = hookPayload(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'prompt', 'hook_event_name', 'agentId', 'agentType', 'parentAgentId'], 'documented user-prompt payload');
  const sessionId = string(v.sessionId ?? v.session_id, 'observed native session identity');
  if (v.sessionId && v.session_id && v.sessionId !== v.session_id) fail('ASDF_ENGINE_HUMAN_SOURCE', 'native session fields disagree');
  bodyText(v.prompt, 'original user prompt'); string(v.cwd, 'observed host cwd');
  const observedAt = new Date(v.timestamp).toISOString();
  return { sessionId, observedAt, payload: input };
}
export function retainSelectedPrompt(input: unknown): { proof: FileProof } | null {
  if (!getSettings()) return null;
  if (watchTimer((input as any)?.prompt)) return null;
  const payload = promptPayload(input);
  if ((input as any).agentId || (input as any).parentAgentId) return null;
  const selected = selectedConversation(payload.sessionId);
  if (!selected) return null;
  return retainPrompt(selected.location, payload, selected.snapshot);
}
export function retainPrompt(location: EngineLocation, observed: ReturnType<typeof promptPayload>, snapshot?: WorkflowSnapshot) {
  if (watchTimer((observed.payload as any)?.prompt)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'a timer protocol observation is not a human selection or answer');
  const observerId = randomUUID(), correlation = promptCorrelation(snapshot);
  return retainObservation(location, observerId, { schemaVersion: 2, kind: 'host-user-prompt', observerId, messageIdSource: 'observer',
    ...observed, subject: location.subject, correlation }, observed.payload);
}
function promptCorrelation(snapshot?: WorkflowSnapshot) {
  const selected = snapshot?.nativeConversation;
  const failed = Object.values(snapshot?.stages ?? {}).find(a => a.state === 'failed');
  const question = failed?.retryQuestion
    ?? Object.values(snapshot?.stages ?? {}).find(a => ['awaiting-input', 'awaiting-approval'].includes(a.state) && a.question)?.question;
  return selected ? { selectionId: selected.selectionId,
    ...(question?.nativeBoundary?.selectionId === selected.selectionId && question.nativeBoundary.sessionId === selected.sessionId
      ? { boundaryId: question.nativeBoundary.boundaryId, questionId: question.id, targetHash: question.target.hash } : {}) } : null;
}
function formPath(location: EngineLocation, sessionId: string, callId: string) {
  return enginePath(location, 'engine', 'native-forms', `${hashContent(canonical([sessionId, callId]))}.json`);
}
function formArguments(input: unknown) {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); }
    catch { fail('ASDF_ENGINE_HUMAN_SOURCE', 'original form arguments are not valid JSON'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'original form arguments are required');
  return value;
}
export function retainFormInvocations(input: unknown) {
  if (!getSettings()) return;
  const v = hookPayload(input, ['sessionId', 'cwd', 'toolCallId', 'toolName', 'toolArgs', 'toolCalls',
    'agentId', 'parentAgentId'], 'native pre-tool payload');
  if (v.agentId || v.parentAgentId || typeof v.sessionId !== 'string') return;
  const selected = selectedConversation(v.sessionId);
  if (!selected) return;
  const correlation = promptCorrelation(selected.snapshot);
  if (!correlation?.boundaryId) return;
  const calls = Array.isArray(v.toolCalls) ? v.toolCalls : [{ id: v.toolCallId, name: v.toolName, args: v.toolArgs }];
  for (const call of calls) {
    if (call?.name !== 'ask_user' || call.agentId || call.parentAgentId) continue;
    const callId = string(call.id, 'original form call identity'), args = formArguments(call.args);
    const path = formPath(selected.location, v.sessionId, callId);
    withDirectoryGuard(enginePath(selected.location, 'engine', 'native-prompts.guard'), () => {
      if (existsSync(path)) {
        const prior = JSON.parse(readFileSync(path, 'utf8'));
        if (prior.sessionId !== v.sessionId || prior.call.id !== callId
          || canonical(formArguments(prior.call.args)) !== canonical(args)) {
          fail('ASDF_ENGINE_HUMAN_SOURCE', 'a different form cannot replace the original invocation');
        }
        return;
      }
      atomicJson(path, { schemaVersion: 2, kind: 'native-form-invocation', subject: selected.location.subject,
        sessionId: v.sessionId, cwd: v.cwd, call, correlation });
    });
  }
}
// The host's postToolUse payload carries no elicitation telemetry; it frames an
// answered form with its own fixed "User responded:" text, and a cancel or
// decline with other fixed text. Explicit telemetry wins when a host sends it.
export function formAction(toolResult: any): string {
  const told = toolResult?.toolTelemetry?.properties?.elicitation_action;
  if (typeof told === 'string') return told;
  return toolResult?.resultType === 'success' && typeof toolResult.textResultForLlm === 'string'
    && toolResult.textResultForLlm.startsWith('User responded:') ? 'accept' : 'unknown';
}
export function retainFormResponse(input: unknown): { proof: FileProof } | null {
  const v = toolPayload(input);
  if (!getSettings() || v.toolName !== 'ask_user' || v.agentId || v.parentAgentId
    || typeof v.sessionId !== 'string' || typeof v.toolCallId !== 'string') return null;
  const selected = selectedConversation(v.sessionId);
  if (!selected) return null;
  const path = formPath(selected.location, v.sessionId, v.toolCallId);
  if (!existsSync(path)) return null;
  const invocation = JSON.parse(readFileSync(path, 'utf8'));
  if (canonical(formArguments(v.toolArgs)) !== canonical(formArguments(invocation.call.args))) {
    fail('ASDF_ENGINE_HUMAN_SOURCE', 'the form result differs from its original invocation');
  }
  bodyText(v.toolResult?.textResultForLlm, 'original form result');
  const observerId = randomUUID(), action = formAction(v.toolResult);
  return retainObservation(selected.location, observerId, { schemaVersion: 2, kind: 'host-user-form', observerId,
    messageIdSource: 'observer', sessionId: v.sessionId, observedAt: new Date(v.timestamp).toISOString(),
    subject: selected.location.subject, payload: input, action, invocation: proof(path), correlation: invocation.correlation },
  { sessionId: v.sessionId, toolCallId: v.toolCallId });
}
export function originalPromptText(raw: Record<string, any>): string {
  return bodyText(raw.kind === 'native-selection-entry' ? raw.entry
    : raw.kind === 'host-user-form' ? raw.payload?.toolResult?.textResultForLlm : raw.payload?.prompt, 'original human response');
}
export function sessionStartPayload(input: unknown) {
  const v = hookPayload(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'source', 'initialPrompt', 'initial_prompt', 'hook_event_name'], 'documented sessionStart payload');
  const sessionId = string(v.sessionId ?? v.session_id, 'observed native session identity');
  if (v.sessionId && v.session_id && v.sessionId !== v.session_id || !['startup', 'resume', 'new'].includes(v.source)) {
    fail('ASDF_ENGINE_HUMAN_SOURCE', 'actual sessionStart identity/source required');
  }
  string(v.cwd, 'observed sessionStart cwd');
  if (!Number.isFinite(new Date(v.timestamp).getTime())) fail('ASDF_ENGINE_HUMAN_SOURCE', 'actual sessionStart timestamp required');
  return { sessionId, payload: input };
}
export function retainSelectionEntry(location: EngineLocation, input: unknown, entry: unknown) {
  const observed = sessionStartPayload(input), observerId = randomUUID();
  return retainObservation(location, observerId, { schemaVersion: 2, kind: 'native-selection-entry', observerId,
    messageIdSource: 'observer', sessionId: observed.sessionId, subject: location.subject, correlation: null,
    sessionStart: input, entry: bodyText(entry, 'original complete user entry'), observedAt: new Date().toISOString() },
  { sessionStart: input, entry });
}
function retainObservation(location: EngineLocation, observerId: string, raw: Record<string, unknown>, replayIdentity: unknown) {
  const path = enginePath(location, 'evidence', 'native-prompts', `${observerId}.json`);
  // This registry is per selected subject; hooks never inventory other chats.
  return withDirectoryGuard(enginePath(location, 'engine', 'native-prompts.guard'), () => {
    const replayPath = enginePath(location, 'engine', 'native-observations', `${hashContent(canonical(replayIdentity))}.json`);
    if (existsSync(replayPath)) {
      const prior = JSON.parse(readFileSync(replayPath, 'utf8'));
      const original = JSON.parse(readFileSync(prior.original.path, 'utf8'));
      const originalIdentity = original.kind === 'native-selection-entry'
        ? { sessionStart: original.sessionStart, entry: original.entry } : original.kind === 'host-user-form'
          ? { sessionId: original.sessionId, toolCallId: original.payload.toolCallId } : original.payload;
      if (proof(prior.original.path).sha256 !== prior.original.sha256 || canonical(originalIdentity) !== canonical(replayIdentity)
        || original.kind === 'host-user-form' && canonical(original.payload) !== canonical(raw.payload)) {
        fail('ASDF_ENGINE_HUMAN_SOURCE', 'the original host observation changed; preserve it rather than replacing its boundary');
      }
      return { proof: prior.original as FileProof };
    }
    atomicJson(path, raw);
    const p = proof(path);
    atomicJson(enginePath(location, 'engine', 'native-prompts', `${observerId}.json`),
      { schemaVersion: 2, kind: 'native-prompt-observation', observerId, original: p });
    atomicJson(replayPath, { schemaVersion: 2, kind: 'native-observation-replay', original: p });
    return { proof: p };
  });
}
export function admitNativeConversation(location: EngineLocation, snapshot: WorkflowSnapshot, event: EngineEvent,
  read: (proof: FileProof) => any, readAt: (owner: EngineLocation, proof: FileProof) => any): Partial<AdmittedEvent> {
  if (event.kind === 'native-conversation') {
    const raw = read(event.source);
    if (raw.kind === 'native-work-association') {
      const origin = associationOrigin(location, raw, readAt), selected = origin.snapshot!.nativeConversation;
      if (!selected || selected.selectionId !== raw.requestSelectionId || !conversationIndexMatches(origin.owner.subject, selected)) {
        fail('ASDF_ENGINE_HUMAN_SOURCE', 'a later explicit conversation selection must not be overwritten by request handoff');
      }
      const index = indexPath(selected.sessionId);
      if (existsSync(index)) location.readSet?.set(index, proof(index).sha256);
      return { nativeConversation: { sessionId: origin.original.sessionId, selectionId: event.eventId, source: event.source } };
    }
    verifyObservedPrompt(location, raw, read);
    if (raw.correlation !== null || canonical(raw.subject) !== canonical(snapshot.subject)) {
      fail('ASDF_ENGINE_HUMAN_SOURCE', 'select using the original entry observation for this work');
    }
    return { nativeConversation: { sessionId: raw.sessionId, selectionId: event.eventId, source: event.source } };
  }
  if (event.kind === 'native-question') {
    const a = snapshot.stages[event.stageId], selected = snapshot.nativeConversation;
    if (!selected || !a?.question || !['awaiting-input', 'awaiting-approval'].includes(a.state)
      || a.question.id !== event.questionId || a.question.target.hash !== event.targetHash
      || a.actionId !== event.actionId || a.attemptId !== event.attemptId) {
      fail('ASDF_ENGINE_HUMAN_SOURCE', 'present only the exact pending question in the explicitly selected conversation');
    }
    return { nativeBoundary: { sessionId: selected.sessionId, selectionId: selected.selectionId, boundaryId: event.eventId } };
  }
  return {};
}
function verifyObservedPrompt(location: EngineLocation, raw: any, read: (proof: FileProof) => any) {
  if (raw.schemaVersion !== 2 || !['host-user-prompt', 'host-user-form', 'native-selection-entry'].includes(raw.kind) || raw.messageIdSource !== 'observer'
    || !raw.observerId || canonical(raw.subject) !== canonical(location.subject)) {
    fail('ASDF_ENGINE_HUMAN_SOURCE', 'use the original selected host prompt observation');
  }
  if (watchTimer(originalPromptText(raw))) fail('ASDF_ENGINE_HUMAN_SOURCE', 'timer protocol cannot supply human judgement');
  if (raw.kind === 'host-user-form') {
    const invocation = read(raw.invocation), v = toolPayload(raw.payload);
    if (invocation.schemaVersion !== 2 || invocation.kind !== 'native-form-invocation'
      || canonical(invocation.subject) !== canonical(location.subject) || invocation.sessionId !== raw.sessionId
      || v.sessionId !== raw.sessionId || invocation.call.id !== v.toolCallId || invocation.call.name !== 'ask_user'
      || v.toolName !== 'ask_user' || v.agentId || v.parentAgentId || v.toolResult?.resultType !== 'success'
      || formAction(v.toolResult) !== 'accept'
      || canonical(invocation.correlation) !== canonical(raw.correlation)
      || canonical(formArguments(invocation.call.args)) !== canonical(formArguments(v.toolArgs))) {
      fail('ASDF_ENGINE_HUMAN_SOURCE', 'only an accepted original form response can supply this decision');
    }
  }
  const registryPath = enginePath(location, 'engine', 'native-prompts', `${string(raw.observerId, 'observer ID')}.json`);
  if (!existsSync(registryPath)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'this prompt has no actual scoped host observation');
  const registry = read(proof(registryPath)), original = read(registry.original);
  if (registry.kind !== 'native-prompt-observation' || registry.observerId !== raw.observerId
    || canonical(original) !== canonical(raw)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'prompt differs from its original observation');
}
export function admitNativeResponse(location: EngineLocation, snapshot: WorkflowSnapshot, stageId: string, decision: string, source: any,
  read: (proof: FileProof) => any) {
  // A genuine legacy source without a new native capture keeps its old rules.
  // A provenance label cannot hide a capture produced by this native path.
  const captured = source.capture ? read(source.capture) : null;
  if (!snapshot.nativeConversation && source.messageIdSource !== 'observer'
    && !['host-user-prompt', 'host-user-form', 'native-selection-entry'].includes(captured?.kind)) return;
  if (!source.capture) fail('ASDF_ENGINE_HUMAN_SOURCE', 'native chat requires its original capture');
  const raw = captured;
  verifyObservedPrompt(location, raw, read);
  if (!['host-user-prompt', 'host-user-form'].includes(raw.kind)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'an initial work-selection entry is not a response to a later question');
  const a = snapshot.stages[stageId];
  const selected = snapshot.nativeConversation, q = decision === 'retry'
    ? a?.state === 'failed' ? failedAttemptQuestion(snapshot, stageId) : null : a?.question;
  const boundary = q?.nativeBoundary, c = raw.correlation;
  if (!selected || !boundary || !c || raw.sessionId !== selected.sessionId
    || raw.sessionId !== source.sessionId || raw.observerId !== source.messageId || originalPromptText(raw) !== source.text
    || raw.observedAt !== source.observedAt || c.selectionId !== selected.selectionId
    || boundary.selectionId !== c.selectionId || boundary.sessionId !== raw.sessionId
    || c.boundaryId !== boundary.boundaryId || c.questionId !== q!.id || c.targetHash !== q!.target.hash) {
    fail('ASDF_ENGINE_HUMAN_SOURCE', 'this native prompt was not observed after the exact question in the selected conversation');
  }
  return q!;
}
