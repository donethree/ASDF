import { loadWorkflow } from './engine.ts';
import { graphHash } from './engineTransitions.ts';
import { canonical, hashContent } from './harness.ts';
import { atomicText } from './localState.ts';
import { fingerprint } from './engineEvidence.ts';
import { readTransition, workLocation } from './engineStore.ts';
import { workArtifactPath, type WorkContext } from './work.ts';
import type { EngineEvent, FileProof } from './engineTypes.ts';

// Captures an actual caller/provider result unchanged. Capture alone grants no
// authority: admitEvent validates its exact source, target and operation.
export function captureAdapterSource(work: WorkContext, value: unknown): FileProof {
  const bytes = JSON.stringify(value, null, 2) + '\n';
  const path = workArtifactPath(work, 'engine', 'sources', `${hashContent(bytes)}.json`);
  atomicText(path, bytes);
  return fingerprint(path);
}
export function adapterEvent(work: WorkContext, kind: EngineEvent['kind'], payload: Record<string, unknown>, identity?: string): EngineEvent {
  if (identity) {
    const existing = readTransition(workLocation(work), identity);
    if (existing) return { ...(existing.event as EngineEvent), kind, ...payload } as EngineEvent;
  }
  const snapshot = loadWorkflow(work).snapshot;
  return { schemaVersion: 2, subject: snapshot.subject, expectedRevision: snapshot.revision,
    graphHash: graphHash(snapshot.plan), stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow',
    eventId: identity ?? `adapter-${hashContent(canonical({ work: work.key, kind, payload, revision: snapshot.revision }))}`,
    kind, ...payload } as EngineEvent;
}
