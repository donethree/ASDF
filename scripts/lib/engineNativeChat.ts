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
  const v = record(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'prompt', 'hook_event_name', 'agentId', 'agentType', 'parentAgentId'], 'documented user-prompt payload');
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
  const observerId = randomUUID(), selected = snapshot?.nativeConversation;
  const failed = Object.values(snapshot?.stages ?? {}).find(a => a.state === 'failed');
  const question = failed?.retryQuestion
    ?? Object.values(snapshot?.stages ?? {}).find(a => ['awaiting-input', 'awaiting-approval'].includes(a.state) && a.question)?.question;
  const correlation = selected ? { selectionId: selected.selectionId,
    ...(question?.nativeBoundary?.selectionId === selected.selectionId && question.nativeBoundary.sessionId === selected.sessionId
      ? { boundaryId: question.nativeBoundary.boundaryId, questionId: question.id, targetHash: question.target.hash } : {}) } : null;
  return retainObservation(location, observerId, { schemaVersion: 2, kind: 'host-user-prompt', observerId, messageIdSource: 'observer',
    ...observed, subject: location.subject, correlation }, observed.payload);
}
export function sessionStartPayload(input: unknown) {
  const v = record(input, ['sessionId', 'session_id', 'timestamp', 'cwd', 'source', 'initialPrompt', 'initial_prompt', 'hook_event_name'], 'documented sessionStart payload');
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
        ? { sessionStart: original.sessionStart, entry: original.entry } : original.payload;
      if (proof(prior.original.path).sha256 !== prior.original.sha256 || canonical(originalIdentity) !== canonical(replayIdentity)) {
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
  if (watchTimer(raw.payload?.prompt ?? raw.entry)) fail('ASDF_ENGINE_HUMAN_SOURCE', 'timer protocol cannot supply human judgement');
  if (raw.schemaVersion !== 2 || !['host-user-prompt', 'native-selection-entry'].includes(raw.kind) || raw.messageIdSource !== 'observer'
    || !raw.observerId || canonical(raw.subject) !== canonical(location.subject)) {
    fail('ASDF_ENGINE_HUMAN_SOURCE', 'use the original selected host prompt observation');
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
    && !['host-user-prompt', 'native-selection-entry'].includes(captured?.kind)) return;
  if (!source.capture) fail('ASDF_ENGINE_HUMAN_SOURCE', 'native chat requires its original capture');
  const raw = captured;
  verifyObservedPrompt(location, raw, read);
  if (raw.kind !== 'host-user-prompt') fail('ASDF_ENGINE_HUMAN_SOURCE', 'an initial work-selection entry is not a response to a later question');
  const a = snapshot.stages[stageId];
  const selected = snapshot.nativeConversation, q = decision === 'retry'
    ? a?.state === 'failed' ? failedAttemptQuestion(snapshot, stageId) : null : a?.question;
  const boundary = q?.nativeBoundary, c = raw.correlation;
  if (!selected || !boundary || !c || raw.sessionId !== selected.sessionId
    || raw.sessionId !== source.sessionId || raw.observerId !== source.messageId || raw.payload.prompt !== source.text
    || raw.observedAt !== source.observedAt || c.selectionId !== selected.selectionId
    || boundary.selectionId !== c.selectionId || boundary.sessionId !== raw.sessionId
    || c.boundaryId !== boundary.boundaryId || c.questionId !== q!.id || c.targetHash !== q!.target.hash) {
    fail('ASDF_ENGINE_HUMAN_SOURCE', 'this native prompt was not observed after the exact question in the selected conversation');
  }
  return q!;
}
