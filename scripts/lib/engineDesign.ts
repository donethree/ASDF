import { designTarget, pendingDesignRevision } from './approval.ts';
import { getItem } from './itemStore.ts';
import { enginePath, readBytes, type EngineLocation } from './engineStore.ts';
import { bodyText, string, type EngineEvent, type FileProof, type WorkflowSnapshot } from './engineTypes.ts';
import { sameValue, type AdmittedEvent } from './engineTransitions.ts';
import { fail, isObject } from './util.ts';
import { uuid } from './localState.ts';
import { canonical, hashContent } from './harness.ts';
import { jsonBytes } from './engineStore.ts';
import { parseInteractionRecord, readInteraction } from './liveContinuation.ts';
import { validateLiveKey } from './liveWatch.ts';
import { getTransition } from './signalRules.ts';
import { targetFor, stagesOf } from './engineTransitions.ts';
import { workArtifactPath } from './work.ts';
import { watchTimer } from './watchTimer.ts';

type ProofReader = (location: EngineLocation, proof: FileProof) => unknown;
type ProofVerifier = (location: EngineLocation, proof: FileProof) => string;

function object(value: unknown): Record<string, any> {
  if (!isObject(value)) fail('ASDF_ENGINE_PUBLICATION', 'the design result must be an object; read the result and report it again');
  return value;
}
function workTarget(value: Record<string, any>, workKey: string, subject: WorkflowSnapshot['subject']): void {
  if (value.workKey !== undefined && value.workKey !== workKey
    || value.subject?.kind !== undefined && value.subject.kind !== subject.kind
    || value.subject?.key !== undefined && value.subject.key !== workKey) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'this design result belongs to another work item; select its matching work');
  }
}
function designIdentity(value: any, id: number | null | undefined): void {
  if (id != null && value?.designId !== undefined && value.designId !== id) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'this result belongs to another design; read the selected design instead');
  }
}
export function admitDesignOperation(location: EngineLocation, snapshot: WorkflowSnapshot,
  event: Extract<EngineEvent, { kind: 'design-operation' }>, at: string,
  read: ProofReader, _verify: ProofVerifier, _verifyInput: ProofVerifier = _verify): Partial<AdmittedEvent> {
  const work = location.work;
  if (!work) fail('ASDF_ENGINE_BINDING', 'select work before recording its design result');
  const cited = (proof: FileProof) => read(location, { ...proof, path: workArtifactPath(work, proof.path) });
  const v = object(cited(event.source));
  workTarget(v, work.key, snapshot.subject);
  const state = work.ref.kind === 'ado' ? getItem(work.legacyId!) : null;
  const preserve = { stage: work.lifecycle.stage };
  if (['publish', 'adopt'].includes(event.operation) && v.version !== undefined
    && (!Number.isSafeInteger(v.version) || v.version < 0)) fail('ASDF_ENGINE_PUBLICATION', 'report the design version as a nonnegative whole number');
  designIdentity(v, state?.ado.hldId);
  designIdentity(v.target, state?.ado.hldId);
  if (['receive', 'driver'].includes(event.operation)) {
    const answer = v.interaction ?? v, source = answer.source ?? v.source ?? {};
    if ([source.action, answer.action, v.action].some(action => action !== undefined && action !== 'accept')
      || source.kind === 'host-user-form' && source.action !== 'accept'
      || [source.text, source.payload?.prompt, answer.summary, answer.payload?.prompt].some(text => watchTimer(text))
      || source.role !== undefined && source.role !== 'user') {
      fail('ASDF_ENGINE_HUMAN_SOURCE', 'a timer or dismissed form is not a decision; wait for the person to answer');
    }
  }
  if (event.operation === 'receive') {
    if (!state) {
      if (!uuid(v.feedbackId)) fail('ASDF_ENGINE_FEEDBACK', 'give the feedback a UUID before recording it');
      const target = snapshot.stages['design-approval']?.question?.target ?? snapshot.approvals['design-approval']?.target;
      const path = enginePath(location, 'live-interactions', `${string(v.feedbackId, 'local feedback ID')}.json`);
      const source = isObject(v.source) ? Object.fromEntries(['kind', 'sessionId', 'messageId', 'role', 'text',
        'observedAt', 'messageIdSource', 'capture'].filter(key => v.source[key] !== undefined).map(key => [key, v.source[key]])) : v.source;
      const value = { schemaVersion: 2, kind: 'local-design-feedback', feedbackId: v.feedbackId, workKey: work.key,
        target: v.target ?? target ?? { hash: hashContent(''), artifacts: [] }, receivedAt: v.receivedAt ?? at,
        status: v.status ?? 'pending', consumedAt: v.consumedAt ?? null, source };
      const proof = { path, sha256: hashContent(jsonBytes(value)) };
      return { legacyProjection: { stage: 'answers-received' }, records: [{ path, value }],
        feedback: { receipt: proof, feedbackId: v.feedbackId, targetHash: value.target?.hash ?? hashContent(canonical(value.target ?? {})) } };
    }
    const r = parseInteractionRecord(v.interaction, work.legacyId!, v.interaction?.interactionId);
    const watch = validateLiveKey(work.legacyId!, r.key);
    const target = designTarget(state);
    if (watch.status !== 'working') fail('ASDF_LIVE_STALE', 'pause the waiting watch before recording the person’s answer');
    designIdentity(r.target, target?.designId);
    const path = enginePath(location, 'live-interactions', `${r.interactionId}.json`);
    const proof = { path, sha256: hashContent(jsonBytes(r)) };
    const pendingFeedback = { feedbackId: r.interactionId, target: r.target, receivedAt: r.receivedAt,
      source: 'session', recordedAt: null, consumedAt: null, delegatedAt: null };
    return { records: [{ path, value: r }], legacyProjection: r.kind === 'feedback'
      ? { stage: 'answers-received', hld: { pendingFeedback } } : preserve,
    ...(r.kind === 'feedback' ? { feedback: { receipt: proof, feedbackId: r.interactionId, targetHash: hashContent(canonical(r.target)) } } : {}) };
  }
  if (event.operation === 'record') {
    if (!state) {
      const marker = snapshot.feedbackMarkers[v.feedbackId];
      const proof = v.receipt ?? marker?.receipt;
      if (!proof?.path) return { legacyProjection: preserve };
      const original = object(cited(proof));
      workTarget(original, work.key, snapshot.subject);
      if (original.feedbackId !== undefined && original.feedbackId !== v.feedbackId) fail('ASDF_ENGINE_FEEDBACK', 'this result names different feedback; select the matching feedback');
      const value = { ...original, status: 'recorded' };
      const path = workArtifactPath(work, proof.path);
      return { records: [{ path, value }], legacyProjection: preserve,
        ...(marker ? { feedback: { feedbackId: v.feedbackId, receipt: { path, sha256: hashContent(jsonBytes(value)) }, targetHash: marker.targetHash } } : {}) };
    }
    if (!Number.isSafeInteger(v.commentId) || v.commentId <= 0) fail('ASDF_ENGINE_FEEDBACK', 'read the posted comment and report its comment ID');
    const r = readInteraction(work.legacyId!, v.interactionId);
    const path = enginePath(location, 'live-interactions', `${r.interactionId}.json`);
    const original = JSON.parse(readBytes(path)!);
    const target = designTarget(state);
    designIdentity(r.target, target?.designId);
    if (r.kind === 'approval') {
      validateLiveKey(work.legacyId!, r.key);
      if (v.key) validateLiveKey(work.legacyId!, v.key);
    }
    const value = { ...original, status: 'recorded', recordedCommentId: v.commentId };
    return { records: [{ path, value }], ...(r.kind === 'feedback' ? { feedback: {
      feedbackId: r.interactionId, receipt: { path, sha256: hashContent(jsonBytes(value)) }, targetHash: hashContent(canonical(r.target)),
    } } : {}), legacyProjection: r.kind === 'approval'
      ? { stage: 'approved', hld: { approvedBy: `${r.author} (session)`, approvedAt: r.receivedAt } }
      : { stage: 'answers-received', hld: { pendingFeedback: { feedbackId: r.interactionId, target: r.target,
        receivedAt: r.receivedAt, source: 'session', consumedAt: null, ...state.hld.pendingFeedback, recordedAt: at } } } };
  }
  if (event.operation === 'driver') {
    if (!['owned', 'shared'].includes(v.mode)) fail('ASDF_ENGINE_FEEDBACK', 'choose owned or shared for the design');
    if (!state) {
      const gate = stagesOf(snapshot.plan).find(s => s.id === 'design-approval');
      const target = v.target ?? snapshot.stages['design-approval']?.question?.target ?? snapshot.approvals['design-approval']?.target
        ?? (gate ? targetFor(gate, snapshot, work) : { hash: hashContent(''), artifacts: [] });
      return { localDesignDriver: { mode: v.mode, target, source: event.source },
        legacyProjection: { stage: work.lifecycle.stage, hld: { designDriver: v.mode, driverSource: event.source } } };
    }
    const pending = pendingDesignRevision(state);
    const cutoff = Math.max(Date.parse(state.hld.approvalRequestedAt ?? '1970-01-01'), pending ? Date.parse(pending.receivedAt) : 0,
      pending?.source === 'session' && pending.recordedAt ? Date.parse(pending.recordedAt) : 0);
    return { legacyProjection: { stage: v.mode === 'shared' && pending ? 'awaiting-approval' : work.lifecycle.stage, hld: { designDriver: v.mode,
      ...(pending ? { pendingFeedback: { ...state.hld.pendingFeedback, delegatedAt: v.mode === 'shared' ? at : null } } : {}),
      ...(v.mode === 'shared' && pending ? { approvalRequestedAt: new Date(cutoff).toISOString() } : {}) } } };
  }
  if (event.operation === 'publish' || event.operation === 'question') {
    const time = (event.operation === 'publish' ? v.requestedAt : v.postedAt) ?? at;
    if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) fail('ASDF_ENGINE_PUBLICATION', 'report the publication date in a readable date format');
    const source = isObject(v.source) ? v.source : {};
    if (v.outcome === 'uncertain' || source.outcome === 'uncertain') fail('ASDF_ENGINE_PUBLICATION', 'publication may already have happened; read the page before reporting its outcome');
    if (['failed', 'not-applied'].includes(v.outcome) || ['failed', 'not-applied'].includes(source.outcome)) return { legacyProjection: preserve };
    designIdentity(source, state?.ado.hldId);
    if (state && (source.org !== undefined && String(source.org).toLowerCase() !== state.org.toLowerCase()
      || source.project !== undefined && source.project !== state.project)) fail('ASDF_LIVE_TARGET_CHANGED', 'the publication result is for another project; read the selected page');
    const artifacts: FileProof[] = Array.isArray(v.artifacts) ? v.artifacts.map((p: any) => {
      if (typeof p?.path !== 'string') fail('ASDF_ENGINE_PUBLICATION', 'each design file needs a path; report the files to publish');
      const path = workArtifactPath(work, p.path);
      return { path, sha256: hashContent(readBytes(path) ?? '') };
    }) : [];
    const gate = stagesOf(snapshot.plan).find(s => s.id === 'design-approval');
    const current = gate ? targetFor(gate, snapshot, work) : null;
    const target = current ? { ...current, artifacts: artifacts.length ? artifacts : current.artifacts } : null;
    if (target) target.hash = hashContent(canonical({ subject: snapshot.subject, gate: gate!.approval, artifacts: target.artifacts }));
    const approval = gate && snapshot.approvals[gate.id];
    const preserved = approval && target && sameValue(approval.target, target) ? approval : null;
    if (state) {
      return { legacyProjection: event.operation === 'publish' ? { stage: preserved ? work.lifecycle.stage : 'awaiting-approval', hld: {
        version: v.version ?? state.hld.version, approvalRequestedAt: time, manifest: v.manifest ?? state.hld.manifest, pendingFeedback: null,
        approvedAt: preserved?.at ?? null, approvedBy: preserved ? state.hld.approvedBy : null, closedAt: preserved ? state.hld.closedAt : null }, artifacts }
        : { stage: 'awaiting-answers', hld: { roundPostedAt: time }, ...(v.question ? { question: v.question } : {}), countQuestionRound: true },
      ...(event.operation === 'publish' && gate && target ? { designPublication: { stageId: gate.id, target } } : {}) };
    }
    if (event.operation === 'question') {
      return { legacyProjection: { stage: 'awaiting-answers', hld: { roundPostedAt: time } } };
    }
    return { ...(gate && target ? { designPublication: { stageId: gate.id, target } } : {}),
      legacyProjection: { stage: preserved ? work.lifecycle.stage : 'awaiting-approval',
        hld: { ...(v.version !== undefined ? { version: v.version } : {}), approvalRequestedAt: time,
          ...(v.manifest !== undefined ? { manifest: v.manifest } : {}), target, approvedAt: preserved?.at ?? null,
          approvedBy: preserved ? 'Recorded decision' : null } } };
  }
  if (event.operation === 'close') {
    if (!state?.ado.hldId) fail('ASDF_ENGINE_PUBLICATION', 'select the design task before recording its closure');
    if (v.org !== undefined && String(v.org).toLowerCase() !== state.org.toLowerCase()
      || v.project !== undefined && v.project !== state.project || v.parentId !== undefined && v.parentId !== state.id) {
      fail('ASDF_LIVE_TARGET_CHANGED', 'the closed task belongs to another project or parent; read the selected design task');
    }
    if (v.outcome === 'uncertain' || v.source?.outcome === 'uncertain') fail('ASDF_ENGINE_PUBLICATION', 'the task may already be closed; read its state before reporting the outcome');
    return { taskEffect: { id: String(state.ado.hldId), value: { transport: 'ado',
      ref: { kind: 'ado', org: state.org, id: state.ado.hldId }, role: 'hld', stateCategory: v.stateCategory ?? 'Completed',
      assignedToMe: v.assignedToMe ?? true,
      source: event.source, observedAt: v.source?.observedAt ?? at } },
      legacyProjection: { stage: work.lifecycle.stage, hld: { closedAt: v.stateChangedAt ?? at } } };
  }
  if (event.operation === 'adopt') {
    if (!state) fail('ASDF_ENGINE_PUBLICATION', 'select the Azure DevOps work before adopting its design');
    const target = designTarget(state);
    const provider = v.source?.path ? object(cited(v.source)) : {};
    workTarget(provider, work.key, snapshot.subject);
    if (provider.target?.id !== undefined && provider.target.id !== state.id
      || provider.target?.org !== undefined && String(provider.target.org).toLowerCase() !== state.org.toLowerCase()
      || provider.signals?.workItem?.id !== undefined && provider.signals.workItem.id !== state.id
      || provider.signals?.hld?.id !== undefined && provider.signals.hld.id !== state.ado.hldId) {
      fail('ASDF_LIVE_TARGET_CHANGED', 'the read is for another work item or design; read this work’s design');
    }
    const candidate = { ...state, stage: 'awaiting-approval', hld: { ...state.hld,
      version: v.version ?? target?.version ?? 0, approvalRequestedAt: v.requestedAt ?? target?.requestedAt ?? null,
      roundPostedAt: v.roundPostedAt ?? target?.roundPostedAt ?? null,
      approvedAt: null, approvedBy: null, closedAt: null } };
    const transition = provider.signals ? getTransition(candidate, provider.signals, provider.observedAt ?? at) : { stage: undefined, patch: undefined };
    return { legacyProjection: { stage: transition.stage ?? 'awaiting-approval',
      hld: { ...candidate.hld, manifest: v.manifest ?? state.hld.manifest, ...transition.patch?.hld } } };
  }
  string(v.feedbackId, 'feedback ID'); bodyText(v.summary, 'resolution summary');
  const marker = snapshot.feedbackMarkers[v.feedbackId];
  const pending = state && pendingDesignRevision(state);
  if (pending && pending.feedbackId !== v.feedbackId) fail('ASDF_ENGINE_FEEDBACK', 'this resolution names different feedback; select the matching feedback');
  return { legacyProjection: { ...preserve, ...(pending ? {
    hld: { pendingFeedback: { ...state!.hld.pendingFeedback, consumedAt: at, resolution: v.summary } },
  } : {}) }, ...(marker ? { feedbackConsumption: { feedbackId: v.feedbackId, source: event.source } } : {}) };
}
