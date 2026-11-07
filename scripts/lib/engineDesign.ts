import { readFileSync } from 'node:fs';
import { designTarget, pendingDesignRevision, sameDesignTarget, validateDesignTarget, assertDesignPublication } from './approval.ts';
import { getItem } from './itemStore.ts';
import { enginePath, readBytes, type EngineLocation } from './engineStore.ts';
import { bodyText, parseProof, proofs, record, string, parseQuestion, parseCapturedUser, parseTarget, type EngineEvent, type FileProof, type WorkflowSnapshot } from './engineTypes.ts';
import { sameValue, type AdmittedEvent } from './engineTransitions.ts';
import { fail } from './util.ts';
import { uuid } from './localState.ts';
import { canonical, hashContent } from './harness.ts';
import { jsonBytes } from './engineStore.ts';
import { inspectDesignFeedback, ownsDesign, parseInteractionRecord, readInteraction } from './liveContinuation.ts';
import { parseLiveWatch, readLiveWatch, validateLiveKey } from './liveWatch.ts';
import { getTransition } from './signalRules.ts';
import { admitTaskEffect } from './engineTaskEffects.ts';
import { targetFor, stagesOf } from './engineTransitions.ts';
import { internalWorkStore } from './work.ts';

type ProofReader = (location: EngineLocation, proof: FileProof) => unknown;
type ProofVerifier = (location: EngineLocation, proof: FileProof) => string;

// This is admission, not persistence. It returns only validated projections
// and exact receipt participants for the shared reducer/journal.
export function admitDesignOperation(location: EngineLocation, snapshot: WorkflowSnapshot,
  event: Extract<EngineEvent, { kind: 'design-operation' }>, at: string,
  read: ProofReader, verify: ProofVerifier, verifyInput: ProofVerifier = verify): Partial<AdmittedEvent> {
  const work = location.work;
  if (!work) fail('ASDF_ENGINE_BINDING', 'design operations require an actual work record');
  const v = read(location, event.source) as Record<string, any>;
  const state = work.ref.kind === 'ado' ? getItem(work.legacyId!) : null;
  const preserve = { stage: work.lifecycle.stage };
  if (event.operation === 'receive') {
    if (!state) {
      record(v, ['schemaVersion', 'kind', 'feedbackId', 'workKey', 'target', 'receivedAt', 'status', 'consumedAt', 'source'], 'local feedback');
      if (v.schemaVersion !== 2 || v.kind !== 'local-design-feedback' || v.workKey !== work.key || v.consumedAt !== null
        || !uuid(v.feedbackId)
        || !['pending', 'recorded'].includes(v.status) || !Number.isFinite(Date.parse(v.receivedAt))) fail('ASDF_ENGINE_FEEDBACK', 'invalid actual local feedback');
      const source = record(v.source, ['kind', 'sessionId', 'messageId', 'role', 'text', 'observedAt'], 'original local feedback');
      if (source.kind !== 'host-message' || source.role !== 'user' || !source.sessionId || !source.messageId
        || !source.text || !Number.isFinite(Date.parse(source.observedAt))) fail('ASDF_ENGINE_HUMAN_SOURCE', 'local feedback requires the original captured user message');
      const target = snapshot.stages['design-approval']?.question?.target ?? snapshot.approvals['design-approval']?.target;
      if (!target || !sameValue(target, v.target)) fail('ASDF_LIVE_TARGET_CHANGED', 'local feedback must bind its current complete design target');
      const path = enginePath(location, 'live-interactions', `${string(v.feedbackId, 'local feedback ID')}.json`);
      const existing = readBytes(path);
      if (existing !== null && !sameValue(JSON.parse(existing), v) || snapshot.feedbackMarkers[v.feedbackId]?.consumedAt) fail('ASDF_ENGINE_FEEDBACK', 'a local feedback identity cannot be reused for another interaction');
      const proof = { path, sha256: hashContent(jsonBytes(v)) };
      return { legacyProjection: { stage: 'answers-received' }, records: [{ path, value: v }],
        feedback: { receipt: proof, feedbackId: v.feedbackId, targetHash: target.hash } };
    }
    record(v, ['schemaVersion', 'kind', 'workKey', 'interaction'], 'original live input');
    if (v.schemaVersion !== 2 || v.kind !== 'design-interaction-input' || v.workKey !== work.key) fail('ASDF_ENGINE_FEEDBACK', 'live input must bind this work');
    const r = parseInteractionRecord(v.interaction, work.legacyId!, v.interaction?.interactionId);
    const watch = validateLiveKey(work.legacyId!, r.key);
    verify(location, { path: enginePath(location, 'live-watch.json'), sha256: hashContent(readFileSync(enginePath(location, 'live-watch.json'), 'utf8')) });
    const target = designTarget(state), pending = inspectDesignFeedback(work.legacyId!);
    if (watch.status !== 'working' || !target || !sameDesignTarget(target, r.target) || !watch.target || !sameDesignTarget(watch.target, target)) fail('ASDF_LIVE_TARGET_CHANGED', 'live input must belong to the current suspended design generation');
    if (!ownsDesign(state)) fail('ASDF_DESIGN_NOT_OWNED', 'shared designs must be decided by their owner');
    if (pending.pending || pending.repair) fail('ASDF_DESIGN_REVISION_PENDING', 'resolve the original current feedback before accepting another interaction');
    if (r.kind === 'approval' && state.stage !== 'awaiting-approval') fail('ASDF_DESIGN_REVISION_PENDING', 'only the actual requested design can be approved');
    if (r.kind === 'feedback' && !['awaiting-answers', 'awaiting-approval', 'answers-received', 'approved'].includes(state.stage)) fail('ASDF_LIVE_NOT_WAITING', 'feedback needs an active design review');
    const path = enginePath(location, 'live-interactions', `${r.interactionId}.json`);
    const prior = readBytes(path);
    if (prior !== null && !sameValue(JSON.parse(prior), r)) fail('ASDF_LIVE_INVALID', 'interaction ID already belongs to another original receipt');
    const proof = { path, sha256: hashContent(jsonBytes(r)) };
    const pendingFeedback = { feedbackId: r.interactionId, target: r.target, receivedAt: r.receivedAt,
      source: 'session', recordedAt: null, consumedAt: null, delegatedAt: null };
    return { records: [{ path, value: r }], legacyProjection: r.kind === 'feedback'
      ? { stage: 'answers-received', hld: { pendingFeedback } } : preserve,
    ...(r.kind === 'feedback' ? { feedback: { receipt: proof, feedbackId: r.interactionId, targetHash: hashContent(canonical(target)) } } : {}) };
  }
  if (event.operation === 'record') {
    if (!state) {
      record(v, ['schemaVersion', 'kind', 'subject', 'feedbackId', 'receipt', 'source'], 'actual local feedback recording');
      const source = record(v.source, ['kind', 'id', 'observedAt', 'complete'], 'actual local recording source');
      if (v.schemaVersion !== 2 || v.kind !== 'local-feedback-recorded' || !sameValue(v.subject, snapshot.subject)
        || source.kind !== 'host-result' || !source.id || source.complete !== true || !Number.isFinite(Date.parse(source.observedAt))) fail('ASDF_ENGINE_FEEDBACK', 'local recording needs its actual host result, not a numeric comment');
      const proof = parseProof(v.receipt), original = read(location, proof) as any;
      const marker = snapshot.feedbackMarkers[v.feedbackId];
      if (!marker || marker.consumedAt || !sameValue(marker.receipt, proof) || original.workKey !== work.key
        || original.feedbackId !== v.feedbackId || original.kind !== 'local-design-feedback') fail('ASDF_DESIGN_REVISION_PENDING', 'record the exact reconciled local feedback');
      const value = { ...original, status: 'recorded' };
      return { records: [{ path: proof.path, value }], legacyProjection: { stage: work.lifecycle.stage },
        feedback: { feedbackId: v.feedbackId, receipt: { path: proof.path, sha256: hashContent(jsonBytes(value)) }, targetHash: marker.targetHash } };
    }
    record(v, ['schemaVersion', 'kind', 'workKey', 'interactionId', 'commentId', 'key'], 'actual design comment result');
    if (v.schemaVersion !== 2 || v.kind !== 'design-comment-result' || v.workKey !== work.key || !Number.isSafeInteger(v.commentId) || v.commentId <= 0) fail('ASDF_ENGINE_FEEDBACK', 'record the actual returned comment identity');
    const r = readInteraction(work.legacyId!, v.interactionId);
    const path = enginePath(location, 'live-interactions', `${r.interactionId}.json`);
    verify(location, { path, sha256: hashContent(readFileSync(path, 'utf8')) });
    const original = JSON.parse(readFileSync(path, 'utf8'));
    if (r.recordedCommentId !== null && r.recordedCommentId !== v.commentId) fail('ASDF_LIVE_INVALID', 'receipt is already bound to another actual comment');
    const target = designTarget(state);
    if (!target || !sameDesignTarget(target, r.target)) fail('ASDF_LIVE_TARGET_CHANGED', 'design target changed before comment reconciliation');
    if (r.kind === 'approval' && !ownsDesign(state)) fail('ASDF_DESIGN_NOT_OWNED', 'design ownership changed before recording approval');
    if (r.kind === 'approval') {
      if (!v.key) fail('ASDF_LIVE_STALE', 'old approvals cannot be applied by a fresh feedback reconciler');
      validateLiveKey(work.legacyId!, v.key);
      const pending = inspectDesignFeedback(work.legacyId!);
      if (pending.pending || pending.repair || Object.values(snapshot.feedbackMarkers).some(m => !m.consumedAt)) fail('ASDF_DESIGN_REVISION_PENDING', 'later feedback prevents this approval');
      if (state.stage !== 'awaiting-approval') fail('ASDF_ENGINE_TRANSITION', 'the current design no longer awaits approval');
    }
    const pending = pendingDesignRevision(state);
    if (r.kind === 'feedback' && (!pending || pending.feedbackId !== r.interactionId)) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile this exact feedback without replacing another pending receipt');
    const value = { ...original, status: 'recorded', recordedCommentId: v.commentId };
    return { records: [{ path, value }], ...(r.kind === 'feedback' ? { feedback: {
      feedbackId: r.interactionId, receipt: { path, sha256: hashContent(jsonBytes(value)) }, targetHash: hashContent(canonical(r.target)),
    } } : {}), legacyProjection: r.kind === 'approval'
      ? { stage: 'approved', hld: { approvedBy: `${r.author} (session)`, approvedAt: r.receivedAt } }
      : { stage: 'answers-received', hld: { pendingFeedback: { ...state.hld.pendingFeedback, recordedAt: at } } } };
  }
  if (event.operation === 'driver') {
    if (!state) {
      record(v, ['schemaVersion', 'kind', 'subject', 'target', 'mode', 'source'], 'local design driver');
      if (v.schemaVersion !== 2 || v.kind !== 'local-design-driver' || !sameValue(v.subject, snapshot.subject)
        || !['owned', 'shared'].includes(v.mode)) fail('ASDF_ENGINE_FEEDBACK', 'local driver selection needs its actual local-keyed source');
      parseCapturedUser(v.source);
      const gate = stagesOf(snapshot.plan).find(s => s.id === 'design-approval');
      const marker = Object.values(snapshot.feedbackMarkers).at(-1);
      const target = snapshot.stages['design-approval']?.question?.target ?? snapshot.approvals['design-approval']?.target
        ?? (marker ? (read(location, marker.receipt) as any).target : gate ? targetFor(gate, snapshot, work) : null);
      if (!target || !sameValue(parseTarget(v.target), target)) fail('ASDF_LIVE_TARGET_CHANGED', 'local driver selection is not for the current complete design target');
      if (v.mode === 'shared' && Object.values(snapshot.feedbackMarkers).some(m => !m.consumedAt)) fail('ASDF_DESIGN_REVISION_PENDING', 'record and consume local feedback before handing the design back');
      return { localDesignDriver: { mode: v.mode, target, source: event.source },
        legacyProjection: { stage: work.lifecycle.stage, hld: { designDriver: v.mode, driverSource: event.source } } };
    }
    record(v, ['schemaVersion', 'kind', 'workKey', 'target', 'mode', 'source'], 'design driver input');
    parseCapturedUser(v.source);
    const target = designTarget(state);
    if (v.schemaVersion !== 2 || v.kind !== 'design-driver-input' || v.workKey !== work.key
      || !target || !sameDesignTarget(target, validateDesignTarget(v.target)) || !['owned', 'shared'].includes(v.mode)) fail('ASDF_LIVE_TARGET_CHANGED', 'driver input must bind the current design');
    if (v.mode === 'owned' && !(state.ado.hldOwned === true || state.kind === 'feature' && state.ado.hldId === state.id)) fail('ASDF_DESIGN_NOT_OWNED', 'this item cannot drive another owner’s design');
    const pending = pendingDesignRevision(state);
    if (v.mode === 'shared' && pending && (!pending.recordedAt || !pending.consumedAt)) fail('ASDF_DESIGN_REVISION_PENDING', 'record and consume feedback before delegating it');
    const cutoff = Math.max(Date.parse(state.hld.approvalRequestedAt ?? '1970-01-01'), pending ? Date.parse(pending.receivedAt) : 0,
      pending?.source === 'session' && pending.recordedAt ? Date.parse(pending.recordedAt) : 0);
    return { legacyProjection: { stage: v.mode === 'shared' && pending ? 'awaiting-approval' : work.lifecycle.stage, hld: { designDriver: v.mode,
      ...(pending ? { pendingFeedback: { ...state.hld.pendingFeedback, delegatedAt: v.mode === 'shared' ? at : null } } : {}),
      ...(v.mode === 'shared' && pending ? { approvalRequestedAt: new Date(cutoff).toISOString() } : {}) } } };
  }
  if (event.operation === 'publish' || event.operation === 'question') {
    record(v, ['schemaVersion', 'kind', 'subject', 'target', 'version', 'requestedAt', 'postedAt', 'manifest', 'artifacts', 'question', 'source'], 'design publication');
    if (v.schemaVersion !== 2 || v.kind !== (event.operation === 'publish' ? 'design-publication' : 'question-publication')
      || !sameValue(v.subject, snapshot.subject)) fail('ASDF_ENGINE_PUBLICATION', 'publication needs its actual scoped tool result');
    const time = event.operation === 'publish' ? v.requestedAt : v.postedAt;
    if (!Number.isFinite(Date.parse(time))) fail('ASDF_ENGINE_PUBLICATION', 'publication requires the actual returned cutoff');
    const source = record(v.source, ['kind', 'id', 'observedAt', 'complete', 'designId', 'org', 'project', 'commentId', 'attachmentId', 'user', 'capture'], 'actual publication source');
    if (!source.id || source.complete !== true || !Number.isFinite(Date.parse(source.observedAt))) fail('ASDF_ENGINE_PUBLICATION', 'publication source is incomplete/unidentified');
    const artifacts = proofs(v.artifacts);
    if (!artifacts.length) fail('ASDF_ENGINE_PUBLICATION', 'publication requires the actual complete artifact manifest');
    for (const proof of artifacts) verifyInput(location, proof);
    const manifest = read(location, parseProof(v.manifest)) as any;
    record(manifest, ['schemaVersion', 'kind', 'subject', 'version', 'artifacts'], 'published manifest');
    if (manifest.schemaVersion !== 2 || manifest.kind !== 'design-manifest' || !sameValue(manifest.subject, snapshot.subject)
      || manifest.version !== v.version || !sameValue(manifest.artifacts, artifacts)) fail('ASDF_ENGINE_PUBLICATION', 'publication does not match its current complete manifest');
    if (state) {
      const target = designTarget(state), pending = inspectDesignFeedback(work.legacyId!);
      if (!target || !sameDesignTarget(target, validateDesignTarget(v.target))) fail('ASDF_LIVE_TARGET_CHANGED', 'publication target changed');
      if (!ownsDesign(state)) fail('ASDF_DESIGN_NOT_OWNED', 'cannot publish a shared design');
      if (event.operation === 'publish') assertDesignPublication(state, v.target, v.version, time);
      if (source.kind !== 'provider-result' || source.org !== state.org.toLowerCase() || source.project !== state.project
        || source.designId !== target.designId || !Number.isSafeInteger(source.commentId) || source.commentId <= 0
        || event.operation === 'publish' && (!source.attachmentId || !Number.isSafeInteger(v.version) || v.version <= target.version)) fail('ASDF_ENGINE_PUBLICATION', 'confirm the actual design attachment/comment/target identities');
      if (pending.repair || pending.pending && (!pending.pending.recordedAt || !pending.pending.consumedAt || Date.parse(time) <= Date.parse(pending.pending.receivedAt))) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile, record and consume original feedback before publication');
      let designPublication: AdmittedEvent['designPublication'];
      if (event.operation === 'publish' && snapshot.plan.mode === 'profile') {
        const gate = stagesOf(snapshot.plan).find(s => s.id === 'design-approval');
        if (!gate || snapshot.stages['hld-synthesis']?.state !== 'completed' || snapshot.stages['design-review']?.state !== 'completed') fail('ASDF_ENGINE_PUBLICATION', 'report the actual completed and reviewed profile design before publication');
        const completeTarget = targetFor(gate, snapshot, work);
        if (!sameValue(artifacts, completeTarget.artifacts)) fail('ASDF_ENGINE_PUBLICATION', 'publish the complete current profile design target, not a legacy-only draft');
        designPublication = { stageId: gate.id, target: completeTarget };
      }
      if (event.operation === 'question' && snapshot.plan.mode === 'profile' && !sameValue(v.question, snapshot.stages['hld-synthesis']?.question)) fail('ASDF_ENGINE_PUBLICATION', 'report the actual recorded profile question before its provider publication');
      const approval = designPublication && snapshot.approvals[designPublication.stageId];
      const preserved = approval && sameValue(approval.target, designPublication!.target) ? approval : null;
      return { legacyProjection: event.operation === 'publish' ? { stage: preserved ? work.lifecycle.stage : 'awaiting-approval', hld: {
        version: v.version, approvalRequestedAt: time, manifest: v.manifest, pendingFeedback: null,
        approvedAt: preserved?.at ?? null, approvedBy: preserved ? 'source-bound engine decision' : null, closedAt: preserved ? state.hld.closedAt : null }, artifacts }
        : { stage: 'awaiting-answers', hld: { roundPostedAt: time }, question: parseQuestion(v.question), countQuestionRound: true }, designPublication };
    }
    if (source.kind !== 'host-publication') fail('ASDF_ENGINE_PUBLICATION', 'local publication uses an actual host result, never numeric ADO IDs');
    const captured = record(read(location, parseProof(source.capture)), ['schemaVersion', 'kind', 'subject', 'id', 'observedAt', 'target', 'version', 'requestedAt', 'postedAt', 'manifest', 'artifacts', 'question'], 'captured local publication');
    if (captured.schemaVersion !== 2 || captured.kind !== 'host-publication-result' || !sameValue(captured.subject, snapshot.subject)
      || captured.id !== source.id || captured.observedAt !== source.observedAt || !sameValue(captured.target, v.target)
      || captured.version !== v.version || captured.requestedAt !== v.requestedAt || captured.postedAt !== v.postedAt
      || !sameValue(captured.manifest, v.manifest) || !sameValue(captured.artifacts, artifacts)
      || !sameValue(captured.question, v.question)) fail('ASDF_ENGINE_PUBLICATION', 'publication must match the actual captured host result');
    if (event.operation === 'question') {
      const question = parseQuestion(v.question), actual = snapshot.stages['hld-synthesis']?.question;
      if (!actual || !sameValue(question, actual)) fail('ASDF_ENGINE_PUBLICATION', 'post only the actual recorded local question for this attempt');
      return { legacyProjection: { stage: 'awaiting-answers', hld: { roundPostedAt: time } } };
    }
    const gate = stagesOf(snapshot.plan).find(s => s.id === 'design-approval');
    const target = snapshot.stages['design-approval']?.question?.target ?? (gate ? targetFor(gate, snapshot, work) : null);
    if (!target || !sameValue(parseTarget(v.target), target) || snapshot.stages['hld-synthesis']?.state !== 'completed'
      || snapshot.stages['design-review']?.state !== 'completed') fail('ASDF_ENGINE_PUBLICATION', 'publish only the actual completed and reviewed local design target; report its prepared stage outcomes first');
    if (!sameValue(artifacts, target.artifacts)) fail('ASDF_ENGINE_PUBLICATION', 'the local publication manifest must contain the complete actual design target');
    if (snapshot.localDesignDriver?.mode === 'shared') parseCapturedUser(source.user);
    const raw = internalWorkStore.readLocal(work.key) as any;
    if (!Number.isSafeInteger(v.version) || v.version <= (raw.hld?.version ?? 0)) fail('ASDF_ENGINE_PUBLICATION', 'local publication needs a newer actual content version');
    const approval = snapshot.approvals[gate!.id], preserved = approval && sameValue(approval.target, target) ? approval : null;
    return { designPublication: { stageId: gate!.id, target }, legacyProjection: { stage: preserved ? work.lifecycle.stage : 'awaiting-approval',
      hld: { version: v.version, approvalRequestedAt: time, manifest: v.manifest, target, approvedAt: preserved?.at ?? null,
        approvedBy: preserved ? 'source-bound engine decision' : null } } };
  }
  if (event.operation === 'close') {
    record(v, ['schemaVersion', 'kind', 'subject', 'designId', 'org', 'project', 'parentId', 'assignedToMe', 'stateCategory', 'stateChangedAt', 'source'], 'actual design closure');
    const source = record(v.source, ['kind', 'id', 'complete', 'observedAt'], 'actual design closure source');
    if (!state || !ownsDesign(state) || state.kind === 'feature' && state.ado.hldId === state.id) fail('ASDF_DESIGN_NOT_OWNED', 'closure requires an owned actual design task, never a Feature self-ID fallback');
    if (v.schemaVersion !== 2 || v.kind !== 'design-closure' || !sameValue(v.subject, snapshot.subject)
      || v.designId !== state.ado.hldId || v.org !== state.org || v.project !== state.project || v.parentId !== state.id
      || v.assignedToMe !== true || v.stateCategory !== 'Completed' || !Number.isFinite(Date.parse(v.stateChangedAt))
      || source.kind !== 'provider-result' || !source.id || source.complete !== true || !Number.isFinite(Date.parse(source.observedAt))) fail('ASDF_ENGINE_PUBLICATION', 'closure needs the actual complete owned provider task result');
    return admitTaskEffect(location, snapshot, event.source, { schemaVersion: 2, kind: 'provider-task-result',
      subject: v.subject, operation: 'closed', resultId: v.source.id, observedAt: v.source.observedAt, complete: true,
      task: { id: v.designId, org: v.org, project: v.project, parentId: v.parentId, assignedToMe: v.assignedToMe,
        stateCategory: v.stateCategory, stateChangedAt: v.stateChangedAt } });
  }
  if (event.operation === 'adopt') {
    record(v, ['schemaVersion', 'kind', 'subject', 'designId', 'version', 'requestedAt', 'roundPostedAt', 'artifacts', 'manifest', 'source'], 'actual design adoption');
    if (!state || v.schemaVersion !== 2 || v.kind !== 'design-adoption' || !sameValue(v.subject, snapshot.subject)
      || v.designId !== state.ado.hldId || !Number.isSafeInteger(v.version) || v.version < 1) fail('ASDF_ENGINE_PUBLICATION', 'adopt the actual recorded provider design target and its copied artifact version');
    if (v.version < (state.hld.version ?? 0)) fail('ASDF_LIVE_TARGET_CHANGED', 'adoption cannot replace the current design with an older artifact version');
    const target = validateDesignTarget({ designId: v.designId, version: v.version, requestedAt: v.requestedAt, roundPostedAt: v.roundPostedAt });
    if (inspectDesignFeedback(work.legacyId!).repair || pendingDesignRevision(state)) fail('ASDF_DESIGN_REVISION_PENDING', 'resolve the original feedback before adopting another target');
    const artifacts = proofs(v.artifacts);
    if (!artifacts.length) fail('ASDF_ENGINE_PUBLICATION', 'adoption requires the actual copied design artifacts');
    for (const proof of artifacts) verifyInput(location, proof);
    const manifest = read(location, parseProof(v.manifest)) as any;
    if (manifest.kind !== 'design-manifest' || manifest.schemaVersion !== 2 || !sameValue(manifest.subject, snapshot.subject)
      || manifest.version !== v.version || !sameValue(manifest.artifacts, artifacts)) fail('ASDF_ENGINE_PUBLICATION', 'adoption must match its copied current manifest');
    const provider = read(location, parseProof(v.source)) as any;
    if (provider.kind !== 'provider-observation' || provider.schemaVersion !== 2 || !sameValue(provider.subject, snapshot.subject)
      || provider.complete !== true || provider.target?.org !== state.org || provider.target?.id !== state.id
      || provider.signals?.hld?.id !== target.designId || !Number.isFinite(Date.parse(provider.observedAt))
      || provider.signals?.workItem?.id !== state.id || provider.signals.workItem.assignedToMe !== true) fail('ASDF_ENGINE_PUBLICATION', 'adoption requires the actual complete governing/design provider observation');
    const candidate = { ...state, stage: 'awaiting-approval', hld: { ...state.hld,
      version: target.version, approvalRequestedAt: target.requestedAt, roundPostedAt: target.roundPostedAt,
      approvedAt: null, approvedBy: null, closedAt: null } };
    const transition = getTransition(candidate, provider.signals, provider.observedAt);
    return { legacyProjection: { stage: transition.stage ?? 'awaiting-approval',
      hld: { ...candidate.hld, manifest: v.manifest, ...transition.patch?.hld } } };
  }
  record(v, ['schemaVersion', 'kind', 'subject', 'feedbackId', 'target', 'receipt', 'summary', 'outputs', 'source'], 'feedback resolution');
  if (v.schemaVersion !== 2 || v.kind !== 'feedback-resolution' || !sameValue(v.subject, snapshot.subject)) fail('ASDF_ENGINE_FEEDBACK', 'feedback resolution must bind this actual work');
  string(v.feedbackId, 'original feedback ID'); bodyText(v.summary, 'resolution summary');
  const marker = snapshot.feedbackMarkers[v.feedbackId];
  if (!marker || marker.consumedAt) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile the original unconsumed feedback receipt first');
  const receipt = parseProof(v.receipt);
  verify(location, receipt);
  if (!sameValue(receipt, marker.receipt)) fail('ASDF_ENGINE_FEEDBACK', 'resolution must reuse the original admitted feedback receipt');
  const original = read(location, receipt) as any;
  if (original.kind !== 'provider-observation' && !sameValue(original.target, v.target)) fail('ASDF_LIVE_TARGET_CHANGED', 'resolution is for another feedback target');
  let extra: Record<string, unknown> | undefined;
  if (work.ref.kind === 'ado') {
    const item = getItem(work.legacyId!), pending = pendingDesignRevision(item), target = designTarget(item);
    if (!pending || pending.feedbackId !== v.feedbackId || !pending.recordedAt || !target || !sameDesignTarget(pending.target, target)) {
      fail('ASDF_DESIGN_REVISION_PENDING', 'read and record this current feedback before consuming it');
    }
    if (original.kind === 'provider-observation' && (original.subject?.key !== work.key || original.signals?.hld?.id !== target.designId
      || !sameValue(target, v.target))) fail('ASDF_ENGINE_FEEDBACK', 'ADO feedback resolution must bind the original scoped design observation');
    extra = { hld: { pendingFeedback: { ...item.hld.pendingFeedback, consumedAt: at, resolution: v.summary } } };
  } else {
    if (original.workKey !== work.key || original.status !== 'recorded') fail('ASDF_DESIGN_REVISION_PENDING', 'record the local feedback before consuming it');
  }
  const outputs = proofs(v.outputs);
  if (!outputs.length) fail('ASDF_ENGINE_FEEDBACK', 'resolution needs actual revised output files');
  for (const output of outputs) verify(location, output);
  const source = record(v.source, ['kind', 'runId', 'observedAt', 'status', 'capture'], 'actual resolution run');
  if (source.kind !== 'host-run' || source.status !== 'completed' || !Number.isFinite(Date.parse(source.observedAt))) fail('ASDF_ENGINE_FEEDBACK', 'capture the actual completed revision run');
  string(source.runId, 'actual resolution run ID');
  const captured = read(location, parseProof(source.capture)) as any;
  record(captured, ['schemaVersion', 'kind', 'subject', 'feedbackId', 'target', 'runId', 'observedAt', 'status', 'outputs', 'finalMessage'], 'captured revision result');
  if (captured.schemaVersion !== 2 || captured.kind !== 'feedback-resolution-capture' || !sameValue(captured.subject, snapshot.subject)
    || captured.feedbackId !== v.feedbackId || !sameValue(captured.target, v.target) || captured.runId !== source.runId
    || captured.status !== 'completed' || captured.observedAt !== source.observedAt || !sameValue(captured.outputs, outputs)) fail('ASDF_ENGINE_FEEDBACK', 'resolution differs from the original captured run/output target');
  const message = record(captured.finalMessage, ['id', 'text'], 'original resolution result');
  string(message.id, 'original result message ID');
  let result: unknown;
  try { result = JSON.parse(message.text); } catch { fail('ASDF_ENGINE_FEEDBACK', 'original revision result must be structured'); }
  if (!sameValue(result, { summary: v.summary, feedbackId: v.feedbackId, outputs })) fail('ASDF_ENGINE_FEEDBACK', 'a worker assertion without its matching captured result cannot consume feedback');
  return { legacyProjection: extra, feedbackConsumption: { feedbackId: v.feedbackId, source: event.source } };
}
