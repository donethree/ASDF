import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { artifactPath, atomicJson, optionalJson, uuid } from './artifacts.ts';
import { designTarget, pendingDesignRevision, sameDesignTarget, validateDesignTarget, ownsDesign, assertDesignPublication, type DesignTarget } from './approval.ts';
export { ownsDesign } from './approval.ts';
import { getItem, getItems, managedChildReason } from './itemStore.ts';
import { LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS, LIVE_RESERVATION_GRACE_SECONDS, LIVE_WAIT_STAGES,
  isLiveReserved, readLiveWatch, validateLiveKey, writeLiveWatch, type LiveKey, type LiveWatch } from './liveWatch.ts';
import { getConfig, withSettingsGuard } from './settings.ts';
import { withItemGuard } from './workerLease.ts';
import { fail, isObject, now, same, toList } from './util.ts';
import { readRecordVersion, type RecordVersion } from './recordVersion.ts';
import { applyEngineEvent, loadWorkflow } from './engine.ts';
import { readTransition, workLocation } from './engineStore.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { fingerprint } from './engineEvidence.ts';
import { resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import type { FileProof } from './engineTypes.ts';

function interactive(): void {
  if (process.env.ASDF_WORKER_REQUEST) fail('ASDF_LIVE_INTERACTIVE_ONLY', 'unattended workers cannot control live watches');
}
function guarded<T>(id: number, action: () => T): T {
  interactive();
  return withSettingsGuard(() => withItemGuard(id, action));
}
export function prepareLiveWait(id: number, owner: string, threadId: string, rootItemId: number, at?: Date): LiveWatch {
  return guarded(id, () => {
    const previous = readLiveWatch(id);
    if (!uuid(threadId) || !Number.isSafeInteger(rootItemId) || rootItemId <= 0) fail('ASDF_BAD_ARGUMENT', 'live wait needs a thread UUID and root item ID');
    const item = getItem(id);
    if (!LIVE_WAIT_STAGES.some(s => s === item.stage)) fail('ASDF_LIVE_NOT_WAITING', 'only design answer/approval and PR waits are monitored');
    if (rootItemId !== id) {
      const root = getItem(rootItemId);
      if (root.kind !== 'feature' || !same(root.org, item.org) || item.ado?.parentId !== rootItemId
        || !root.ado?.pbis?.some((p: { id: number }) => p.id === id)) fail('ASDF_LIVE_INVALID', 'item is not a recorded child of this Feature');
    }
    const target = designTarget(item);
    if (['awaiting-answers', 'awaiting-approval'].includes(item.stage)
      && (!target || (item.stage === 'awaiting-approval' ? !target.requestedAt : !target.roundPostedAt))) {
      fail('ASDF_LIVE_INVALID', 'a design wait needs its current request or question cutoff');
    }
    if (['pr-open', 'merging'].includes(item.stage) && !item.ado?.prId) fail('ASDF_LIVE_INVALID', 'PR wait needs a recorded PR');
    const continuing = previous && previous.threadId === threadId && previous.rootItemId === rootItemId
      && !['working', 'stopped'].includes(previous.status) && previous.waitStage === item.stage
      && previous.prId === (item.ado?.prId ?? null)
      && ((!target && !previous.target) || (target && previous.target && sameDesignTarget(target, previous.target))) ? previous : null;
    if (continuing?.status === 'preparing' || continuing?.status === 'armed' && isLiveReserved(continuing, at)) return continuing;
    const time = now(at);
    const watch: LiveWatch = { schemaVersion: previous?.schemaVersion ?? 2, item: { id, org: item.org, project: item.project },
      threadId, rootItemId, watchId: previous?.threadId === threadId ? previous.watchId : randomUUID(),
      generation: (previous?.generation ?? 0) + 1, status: 'preparing', waitStage: item.stage, target,
      prId: item.ado?.prId ?? null, scheduleId: null, operationOwner: null,
      intervalSeconds: continuing?.intervalSeconds ?? LIVE_INTERVAL_SECONDS,
      lastSuccessfulCheckAt: continuing?.lastSuccessfulCheckAt ?? null,
      expiresAt: continuing?.expiresAt ?? new Date(time.getTime() + (LIVE_INTERVAL_SECONDS + LIVE_RESERVATION_GRACE_SECONDS) * 1000).toISOString() };
    writeLiveWatch(id, watch, 'prepare');
    return watch;
  });
}
export function bindLiveSchedule(id: number, owner: string, key: LiveKey, scheduleId: number, at?: Date): LiveWatch {
  return guarded(id, () => {
    const watch = validateLiveKey(id, key);
    if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0) fail('ASDF_BAD_ARGUMENT', 'use the actual host schedule ID');
    if (watch.status === 'armed' && watch.scheduleId === scheduleId) return watch;
    if (watch.status !== 'preparing') fail('ASDF_LIVE_STALE', 'watch is not awaiting schedule registration');
    watch.scheduleId = scheduleId;
    watch.status = 'armed';
    watch.operationOwner = null;
    writeLiveWatch(id, watch, 'bind');
    return watch;
  });
}
export function enterLiveCheck(id: number, key: LiveKey, owner: string, at?: Date): { acquired: boolean; watch: LiveWatch | null; reason: string | null } {
  return guarded(id, () => {
    const watch = validateLiveKey(id, key);
    if (watch.status === 'checking') return { acquired: true, watch, reason: watch.scheduleId === null ? 'host schedule needs reconciliation' : null };
    // A working generation inherited a retired timer, not a timer for this key.
    if (!['armed', 'checking'].includes(watch.status)) watch.scheduleId = null;
    watch.status = 'checking';
    watch.operationOwner = null;
    writeLiveWatch(id, watch, 'enter');
    return { acquired: true, watch, reason: watch.scheduleId === null ? 'host schedule needs reconciliation' : null };
  });
}
export function finishLiveCheck(id: number, key: LiveKey, owner: string, readsSucceeded: boolean, at?: Date, scheduleMissing = false): LiveWatch {
  return guarded(id, () => {
    const watch = validateLiveKey(id, key);
    if (watch.status !== 'checking') fail('ASDF_LIVE_STALE', 'no live check is in progress');
    if (typeof readsSucceeded !== 'boolean') fail('ASDF_BAD_ARGUMENT', 'ReadsSucceeded must be true or false');
    const intervalSeconds = watch.scheduleId === null || scheduleMissing ? watch.intervalSeconds
      : Math.min(watch.intervalSeconds + LIVE_INTERVAL_SECONDS, LIVE_MAX_INTERVAL_SECONDS);
    if (readsSucceeded) {
      const item = getItem(id);
      const target = designTarget(item);
      if (item.stage !== watch.waitStage || (item.ado?.prId ?? null) !== watch.prId
        || (target && watch.target ? !sameDesignTarget(target, watch.target) : target !== watch.target)) {
        fail('ASDF_LIVE_TARGET_CHANGED', 'state changed; suspend and continue or rearm against the new target');
      }
      watch.lastSuccessfulCheckAt = now(at).toISOString();
      watch.expiresAt = new Date(now(at).getTime() + (intervalSeconds + LIVE_RESERVATION_GRACE_SECONDS) * 1000).toISOString();
    }
    if (intervalSeconds !== watch.intervalSeconds || watch.scheduleId === null || scheduleMissing) {
      watch.intervalSeconds = intervalSeconds;
      watch.generation++;
      watch.status = 'preparing';
      watch.scheduleId = null;
      writeLiveWatch(id, watch, 'finish');
      return watch;
    }
    watch.status = 'armed';
    watch.operationOwner = null;
    writeLiveWatch(id, watch, 'finish');
    return watch;
  });
}
export function suspendLiveWatch(id: number, key: LiveKey, owner: string): LiveWatch {
  return guarded(id, () => {
    const watch = validateLiveKey(id, key);
    watch.generation++;
    watch.status = 'working';
    watch.operationOwner = null;
    watch.intervalSeconds = LIVE_INTERVAL_SECONDS;
    watch.lastSuccessfulCheckAt = null;
    writeLiveWatch(id, watch, 'suspend');
    return watch;
  });
}
export function stopLiveWatch(id: number, key: LiveKey, owner: string): LiveWatch {
  return guarded(id, () => {
    const existing = readLiveWatch(id);
    if (existing?.status === 'stopped' && existing.watchId === key.watchId && existing.generation === key.generation + 1) return existing;
    const watch = validateLiveKey(id, key);
    watch.status = 'stopped';
    watch.operationOwner = null;
    watch.generation++;
    writeLiveWatch(id, watch, 'stop');
    return watch;
  });
}

export type LiveInteraction = {
  schemaVersion: RecordVersion; interactionId: string; itemId: number; key: LiveKey;
  kind: 'approval' | 'feedback'; target: DesignTarget; receivedAt: string;
  author: string; summary: string; recordedCommentId: number | null; status: 'pending' | 'recorded';
};
function interactionPath(id: number, interactionId: string): string {
  if (!uuid(interactionId)) fail('ASDF_BAD_ARGUMENT', 'interaction ID must be a UUID');
  return artifactPath(id, 'live-interactions', `${interactionId}.json`);
}
function currentTarget(id: number, expected: DesignTarget): DesignTarget {
  const target = designTarget(getItem(id));
  if (!target || !sameDesignTarget(target, validateDesignTarget(expected))) fail('ASDF_LIVE_TARGET_CHANGED', 'design version/request changed; refresh and present it before applying chat approval');
  return target;
}
export function readInteraction(id: number, interactionId: string): LiveInteraction {
  return parseInteractionRecord(optionalJson(interactionPath(id, interactionId)), id, interactionId);
}
export function parseInteractionRecord(v: unknown, id: number, interactionId: string): LiveInteraction {
  const schemaVersion = readRecordVersion(v, 'ASDF_LIVE_INVALID', 'live interaction');
  if (!isObject(v) || v.interactionId !== interactionId || v.itemId !== id
    || !isObject(v.key) || !uuid(v.key.watchId) || !Number.isSafeInteger(v.key.generation)
    || !['approval', 'feedback'].includes(v.kind) || !['pending', 'recorded'].includes(v.status)
    || typeof v.author !== 'string' || typeof v.summary !== 'string'
    || !Number.isFinite(Date.parse(v.receivedAt))
    || !(v.recordedCommentId === null || (Number.isSafeInteger(v.recordedCommentId) && v.recordedCommentId > 0))) {
    fail('ASDF_LIVE_INVALID', 'invalid live interaction');
  }
  return { schemaVersion, interactionId, itemId: id, key: { watchId: v.key.watchId, generation: v.key.generation },
    kind: v.kind, target: validateDesignTarget(v.target), receivedAt: v.receivedAt, author: v.author, summary: v.summary,
    recordedCommentId: v.recordedCommentId, status: v.status };
}
function pendingInteractions(id: number): LiveInteraction[] {
  let names: string[];
  try { names = readdirSync(artifactPath(id, 'live-interactions')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => name.endsWith('.json') && uuid(name.slice(0, -5)))
    .map(name => readInteraction(id, name.slice(0, -5))).filter(r => r.status === 'pending');
}
// Receipt presence is effective before its marker is repaired; inspection
// must never acknowledge, consume, or rewrite that original interaction.
export function inspectDesignFeedback(id: number): {
  pending: ReturnType<typeof pendingDesignRevision>; interaction: LiveInteraction | null; repair: boolean;
} {
  const item = getItem(id), target = designTarget(item), pending = pendingDesignRevision(item);
  if (pending && !pending.consumedAt) return { pending, interaction: pending.source === 'session' ? readInteraction(id, pending.feedbackId) : null, repair: false };
  let names: string[];
  try { names = readdirSync(artifactPath(id, 'live-interactions')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pending: null, interaction: null, repair: false }; throw error; }
  const matching = names.filter(name => name.endsWith('.json') && uuid(name.slice(0, -5)))
    .map(name => readInteraction(id, name.slice(0, -5)))
    .filter(r => r.kind === 'feedback' && target && sameDesignTarget(r.target, target))
    .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || a.interactionId.localeCompare(b.interactionId));
  // Consumed feedback is retained in the state marker until a newer target
  // supersedes it. A recorded comment alone does not prove consumption.
  const interaction = matching.at(-1) ?? null;
  if (pending && (!interaction || interaction.interactionId === pending.feedbackId || Date.parse(interaction.receivedAt) <= Date.parse(pending.receivedAt))) {
    return { pending, interaction: pending.source === 'session' ? readInteraction(id, pending.feedbackId) : null, repair: false };
  }
  return { pending: null, interaction, repair: interaction !== null };
}
function ensureFeedbackMarker(id: number, receipt: LiveInteraction): void {
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  const view = inspectDesignFeedback(id);
  if (view.repair) applyEngineEvent(work, adapterEvent(work, 'feedback-reconcile',
    { receipt: fingerprint(interactionPath(id, receipt.interactionId)) }, `feedback-${receipt.interactionId}`));
}
export function beginLiveInteraction(id: number, key: LiveKey, owner: string,
  input: { kind: 'approval' | 'feedback'; target: DesignTarget; author: string; summary: string }): LiveInteraction {
  interactive();
  {
    const watch = validateLiveKey(id, key);
    if (watch.status !== 'working') fail('ASDF_LIVE_STALE', 'suspend the waiting generation before recording chat input');
    if (!isObject(input)) fail('ASDF_BAD_ARGUMENT', 'interaction must be an object');
    const target = currentTarget(id, input.target);
    if (!watch.target || !sameDesignTarget(watch.target, target)) fail('ASDF_LIVE_TARGET_CHANGED', 'chat input belongs to the previously presented design');
    const item = getItem(id);
    if (!ownsDesign(item)) fail('ASDF_DESIGN_NOT_OWNED', 'shared designs must be approved or revised by their owner in ADO');
    if (!['approval', 'feedback'].includes(input.kind) || typeof input.author !== 'string' || !input.author.trim()
      || typeof input.summary !== 'string' || !input.summary.trim()) fail('ASDF_BAD_ARGUMENT', 'interaction needs kind, author and summary');
    const pendingReceipts = pendingInteractions(id).filter(r => sameDesignTarget(r.target, target));
    const retry = pendingReceipts.find(r => r.kind === input.kind && r.author === input.author && r.summary === input.summary);
    if (retry) {
      if (retry.kind === 'feedback') ensureFeedbackMarker(id, retry);
      return retry;
    }
    if (pendingReceipts.some(r => r.kind === 'feedback') || pendingDesignRevision(item)) {
      fail('ASDF_DESIGN_REVISION_PENDING', 'resolve the existing feedback before accepting additional changes');
    }
    if (input.kind === 'approval' && (item.stage !== 'awaiting-approval' || pendingDesignRevision(item))) {
      fail('ASDF_DESIGN_REVISION_PENDING', 'only the current requested design without pending feedback can be approved');
    }
    if (input.kind === 'feedback' && !['awaiting-answers', 'awaiting-approval', 'answers-received', 'approved'].includes(item.stage)) {
      fail('ASDF_LIVE_NOT_WAITING', 'this feedback is not for an active design review');
    }
    const receipt: LiveInteraction = { schemaVersion: 2, interactionId: randomUUID(), itemId: id,
      key: { watchId: key.watchId, generation: key.generation }, kind: input.kind, target, receivedAt: new Date().toISOString(),
      author: input.author, summary: input.summary, recordedCommentId: null, status: 'pending' };
    const work = resolveWork(`ado:${item.org}:${id}`);
    const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'design-interaction-input', workKey: work.key, interaction: receipt });
    applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'receive', source }, `receive-${receipt.interactionId}`));
    return readInteraction(id, receipt.interactionId);
  }
}
export function recordLiveInteraction(id: number, key: LiveKey, owner: string, interactionId: string, commentId: number): LiveInteraction {
  interactive();
  {
    validateLiveKey(id, key);
    const receipt = readInteraction(id, interactionId);
    if (receipt.kind === 'feedback') return recordDesignFeedback(id, owner, interactionId, commentId);
    currentTarget(id, receipt.target);
    if (!Number.isSafeInteger(commentId) || commentId <= 0) fail('ASDF_BAD_ARGUMENT', 'use the confirmed ADO comment ID');
    if (receipt.recordedCommentId !== null && receipt.recordedCommentId !== commentId) fail('ASDF_LIVE_INVALID', 'receipt is already bound to another comment');
    const item = getItem(id);
    if (!ownsDesign(item)) fail('ASDF_DESIGN_NOT_OWNED', 'design ownership changed');
    if (receipt.kind === 'approval' && pendingDesignRevision(item)) fail('ASDF_DESIGN_REVISION_PENDING', 'later feedback prevents this approval');
    const work = resolveWork(`ado:${item.org}:${id}`);
    const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'design-comment-result', workKey: work.key, interactionId, commentId, key });
    applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'record', source }, `record-${interactionId}-${commentId}`));
    return readInteraction(id, interactionId);
  }
}
export function publishDesignRequest(id: number, owner: string, expected: DesignTarget, version: number, requestedAt: string, supplied?: FileProof): DesignTarget {
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  const path = workArtifactPath(work, `hld.v${version}.publication.json`);
  const source = supplied ?? (optionalJson(path) ? fingerprint(path) : null);
  if (!source) {
    checkDesignRequest(id, owner, expected, version, requestedAt);
    fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'design-request needs the actual design-publication receipt with versioned artifacts, manifest and confirmed approval-request/attachment identities; use engine report design-operation publish');
  }
  const v = optionalJson(workArtifactPath(work, source.path)) as any;
  if (v?.version !== version || v.requestedAt !== requestedAt || !sameDesignTarget(validateDesignTarget(v.target), expected)) fail('ASDF_LIVE_TARGET_CHANGED', 'publication source differs from its exact target/version/cutoff');
  const eventId = `publish-${source.sha256}`;
  if (!readTransition(workLocation(work), eventId)) checkDesignRequest(id, owner, expected, version, requestedAt);
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'publish', source }, eventId));
  return designTarget(getItem(id))!;
}
export function checkDesignRequest(id: number, owner: string, expected: DesignTarget, version: number, requestedAt: string): DesignTarget {
  {
    const inspected = inspectDesignFeedback(id);
    if (inspected.repair) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile the original feedback receipt before publication');
    return assertDesignPublication(getItem(id), expected, version, requestedAt);
  }
}
export function readDesignFeedback(id: number, owner?: string, at?: string | Date) {
  const view = inspectDesignFeedback(id);
  return { pending: view.pending, interaction: view.interaction };
}
export function recordDesignFeedback(id: number, owner: string, interactionId: string, commentId: number): LiveInteraction {
  {
    const receipt = readInteraction(id, interactionId);
    if (receipt.kind !== 'feedback') fail('ASDF_BAD_ARGUMENT', 'fresh-owner reconciliation is only for feedback, not old approvals');
    if (!Number.isSafeInteger(commentId) || commentId <= 0) fail('ASDF_BAD_ARGUMENT', 'use the confirmed ADO comment ID');
    if (receipt.recordedCommentId !== null && receipt.recordedCommentId !== commentId) fail('ASDF_LIVE_INVALID', 'receipt already refers to another comment');
    const pending = pendingDesignRevision(getItem(id));
    if (pending?.feedbackId === interactionId && pending.recordedAt && receipt.status === 'recorded') return receipt;
    ensureFeedbackMarker(id, receipt);
    if (pendingDesignRevision(getItem(id))?.feedbackId === interactionId && pendingDesignRevision(getItem(id))?.recordedAt && receipt.status === 'recorded') return receipt;
    const work = resolveWork(`ado:${getItem(id).org}:${id}`);
    const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'design-comment-result', workKey: work.key, interactionId, commentId });
    applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'record', source }, `record-${interactionId}-${commentId}`));
    return readInteraction(id, interactionId);
  }
}
export function consumeDesignFeedback(id: number, owner: string, feedbackId: string, summary: string, source?: FileProof) {
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  consumeFeedback(work, feedbackId, summary, source);
  return pendingDesignRevision(getItem(id))!;
}
export function consumeLocalDesignFeedback(work: WorkContext, feedbackId: string, summary: string, source: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the numeric design adapter for ADO work');
  consumeFeedback(work, feedbackId, summary, source);
  return importMarker(work, feedbackId);
}
export function receiveLocalDesignFeedback(work: WorkContext, source: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the numeric live interaction adapter for ADO work');
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'receive', source }, `receive-local-${source.sha256}`));
  return readLocalDesignFeedback(work);
}
export function recordLocalDesignFeedback(work: WorkContext, feedbackId: string, source: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the numeric comment adapter for ADO work');
  const v = optionalJson(workArtifactPath(work, source.path)) as any;
  if (v?.feedbackId !== feedbackId) fail('ASDF_ENGINE_FEEDBACK', 'local recording belongs to another feedback receipt');
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'record', source }, `record-local-${source.sha256}`));
  return readLocalDesignFeedback(work);
}
export function readLocalDesignFeedback(work: WorkContext) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'numeric feedback uses the numeric record adapter');
  const snapshot = loadWorkflow(work).snapshot;
  const marker = snapshot.pendingFeedback ?? Object.entries(snapshot.feedbackMarkers).filter(([, value]) => !value.consumedAt)
    .map(([feedbackId, value]) => ({ feedbackId, receipt: value.receipt })).at(-1);
  return { pending: marker ?? null, interaction: marker ? optionalJson(marker.receipt.path) : null };
}
export function observeLocalDesignDriver(work: WorkContext, mode: 'owned' | 'shared', source: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'numeric driver changes use their numeric source adapter');
  const v = optionalJson(workArtifactPath(work, source.path)) as any;
  if (v?.mode !== mode) fail('ASDF_ENGINE_FEEDBACK', 'the driver source is for another choice');
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'driver', source }, `local-driver-${source.sha256}`));
  return resolveWork(work.key);
}
function importMarker(work: WorkContext, feedbackId: string) {
  const file = workArtifactPath(work, 'workflow.json');
  return (optionalJson(file) as any)?.feedbackMarkers?.[feedbackId];
}
function consumeFeedback(work: WorkContext, feedbackId: string, summary: string, supplied?: FileProof): void {
  let source = supplied;
  if (!source) {
    const file = workArtifactPath(work, 'live-interactions', `${feedbackId}.resolution.json`);
    if (!optionalJson(file)) fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'design-feedback-consume needs -File with the source-bound feedback-resolution, actual revised outputs and captured revision result');
    source = fingerprint(file);
  }
  const resolution = optionalJson(workArtifactPath(work, source.path)) as any;
  if (resolution?.feedbackId !== feedbackId || resolution.summary !== summary) fail('ASDF_ENGINE_FEEDBACK', 'resolution source differs from the selected feedback/summary');
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'consume', source }, `consume-${feedbackId}-${source.sha256}`));
}
export function observeDesignDriver(id: number, owner: string, mode: 'owned' | 'shared', supplied?: FileProof) {
  if (!['owned', 'shared'].includes(mode)) fail('ASDF_BAD_ARGUMENT', 'design driver mode must be owned or shared');
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  const path = workArtifactPath(work, `design-driver.${mode}.json`);
  const source = supplied ?? (optionalJson(path) ? fingerprint(path) : null);
  if (!source) fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'design-role requires its scoped design-driver-input with the original captured user choice; use -File or the matching design-driver.<mode>.json receipt');
  const value = optionalJson(workArtifactPath(work, source.path)) as any;
  if (value?.mode !== mode) fail('ASDF_ENGINE_FEEDBACK', 'driver source differs from the requested choice');
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'driver', source }, `driver-${source.sha256}`));
  return getItem(id);
}
export function selectLiveChild(featureId: number, input: unknown, visited: number[]): { id: number | null; deferred: number[] } {
  const feature = getItem(featureId);
  if (feature.kind !== 'feature' || !Array.isArray(input) || !Array.isArray(visited)) fail('ASDF_BAD_ARGUMENT', 'selection needs a Feature and complete child snapshot');
  const entries = toList(feature.ado?.pbis);
  const children = new Map<number, { id: number; assignedToMe: boolean; parentId: number; stateCategory: string; type: string }>();
  for (const v of input) {
    if (!isObject(v) || !Number.isSafeInteger(v.id) || v.id <= 0 || typeof v.assignedToMe !== 'boolean'
      || !Number.isSafeInteger(v.parentId) || typeof v.stateCategory !== 'string' || typeof v.type !== 'string' || children.has(v.id)) {
      fail('ASDF_LIVE_REFRESH_INCOMPLETE', 'invalid or duplicate child snapshot');
    }
    children.set(v.id, { id: v.id, assignedToMe: v.assignedToMe, parentId: v.parentId, stateCategory: v.stateCategory, type: v.type });
  }
  if (entries.some(entry => !children.has(entry.id))) fail('ASDF_LIVE_REFRESH_INCOMPLETE', 'refresh every recorded child before selection');
  const items = getItems();
  const types: string[] = getConfig().workItemTypes.parent;
  const deferred: number[] = [];
  for (const entry of entries) {
    const child = children.get(entry.id)!;
    if (visited.includes(child.id) || ['Completed', 'Removed'].includes(child.stateCategory)) continue;
    const local = items.find(i => i.id === child.id && same(i.org, feature.org));
    if (!child.assignedToMe || child.parentId !== featureId || !types.some(t => same(t, child.type))
      || !['InProgress', 'Resolved'].includes(child.stateCategory)
      || toList(entry.waitsFor).some(id => children.get(id)?.stateCategory !== 'Completed')
      || !local || local.stage === 'done' || managedChildReason(local, items)) {
      deferred.push(child.id); continue;
    }
    return { id: child.id, deferred };
  }
  return { id: null, deferred };
}
