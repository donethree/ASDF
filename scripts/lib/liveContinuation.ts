import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { artifactPath, optionalJson, uuid } from './artifacts.ts';
import { designTarget, pendingDesignRevision, sameDesignTarget, validateDesignTarget, type DesignTarget } from './approval.ts';
export { ownsDesign } from './approval.ts';
import { getItem, getItems, managedChildReason } from './itemStore.ts';
import { LIVE_INTERVAL_SECONDS, LIVE_RESERVATION_GRACE_SECONDS, LIVE_WAIT_STAGES,
  isLiveReserved, readLiveWatch, validateLiveKey, writeLiveWatch, type LiveKey, type LiveWatch } from './liveWatch.ts';
import { getConfig, withSettingsGuard } from './settings.ts';
import { withItemGuard } from './itemGuard.ts';
import { fail, isObject, now, same, toList } from './util.ts';
import type { RecordVersion } from './recordVersion.ts';
import { applyEngineEvent, loadWorkflow } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { fingerprint } from './engineEvidence.ts';
import { resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import type { FileProof } from './engineTypes.ts';
import { finishCadence, resetCadence, reconcileSchedules, type ObservedSchedule } from './watchCadence.ts';

function interactive(): void {
  if (process.env.ASDF_WORKER_REQUEST) fail('ASDF_LIVE_INTERACTIVE_ONLY', 'unattended workers cannot control live watches');
}
export function reconcileLiveSchedules(id: number, key: LiveKey, schedules: ObservedSchedule[], complete: boolean) {
  const watch = validateLiveKey(id, key), item = getItem(id);
  const rows = schedules.filter(s => Number.isSafeInteger(s?.id) && s.id > 0 && typeof s.workKey === 'string'
    && typeof s.key?.watchId === 'string' && Number.isSafeInteger(s.key.generation) && s.key.generation > 0);
  return reconcileSchedules(`ado:${String(item.org).toLowerCase()}:${id}`, watch, rows, complete || rows.length > 0);
}
function guarded<T>(id: number, action: () => T): T {
  interactive();
  return withSettingsGuard(() => withItemGuard(id, action));
}
function selectedSource(work: WorkContext, source?: FileProof): Record<string, any> {
  const value = source ? optionalJson(workArtifactPath(work, source.path)) : {};
  if (value === null) return {};
  if (!isObject(value)) fail('ASDF_BAD_ARGUMENT', 'report the design result as an object before recording it');
  if (value.workKey !== undefined && value.workKey !== work.key || value.subject?.key !== undefined && value.subject.key !== work.key
    || value.subject?.kind !== undefined && value.subject.kind !== 'work') {
    fail('ASDF_LIVE_TARGET_CHANGED', 'the result belongs to another work item; select its matching work');
  }
  return value;
}
export function prepareLiveWait(id: number, owner: string, threadId: string, rootItemId: number, at?: Date): LiveWatch {
  return guarded(id, () => {
    const previous = readLiveWatch(id);
    if (!uuid(threadId) || !Number.isSafeInteger(rootItemId) || rootItemId <= 0) fail('ASDF_BAD_ARGUMENT', 'give the conversation’s thread UUID and root work item ID to start monitoring');
    const item = getItem(id);
    if (!LIVE_WAIT_STAGES.some(s => s === item.stage)) fail('ASDF_LIVE_NOT_WAITING', 'only design answer/approval and PR waits are monitored');
    if (rootItemId !== id) {
      const root = getItem(rootItemId);
      if (root.kind !== 'feature' || !same(root.org, item.org) || item.ado?.parentId !== rootItemId
        || !root.ado?.pbis?.some((p: { id: number }) => p.id === id)) fail('ASDF_LIVE_INVALID', 'item is not a recorded child of this Feature');
    }
    const target = designTarget(item);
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
    if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0) fail('ASDF_BAD_ARGUMENT', 'use the returned schedule ID to bind this timer');
    if (watch.status === 'armed' && watch.scheduleId === scheduleId) return watch;
    if (watch.status !== 'preparing') fail('ASDF_LIVE_STALE', 'this watch is not waiting for a timer; prepare its current timer first');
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
    if (watch.status !== 'checking') fail('ASDF_LIVE_STALE', 'start a watch check before finishing it');
    if (typeof readsSucceeded !== 'boolean') fail('ASDF_BAD_ARGUMENT', 'ReadsSucceeded must be true or false');
    if (readsSucceeded) {
      const item = getItem(id);
      const target = designTarget(item);
      if (item.stage !== watch.waitStage || (item.ado?.prId ?? null) !== watch.prId
        || (target && watch.target ? !sameDesignTarget(target, watch.target) : target !== watch.target)) {
        const reset = { ...resetCadence(watch), operationOwner: null };
        writeLiveWatch(id, reset, 'suspend');
        return reset;
      }
    }
    const finished = { ...finishCadence(watch, readsSucceeded, now(at), scheduleMissing), operationOwner: null };
    writeLiveWatch(id, finished, 'finish');
    return finished;
  });
}
export function suspendLiveWatch(id: number, key: LiveKey, owner: string): LiveWatch {
  return guarded(id, () => {
    const watch = validateLiveKey(id, key);
    const reset = { ...resetCadence(watch), operationOwner: null };
    writeLiveWatch(id, reset, 'suspend');
    return reset;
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
  if (!target) fail('ASDF_LIVE_TARGET_CHANGED', 'select a design before recording the person’s answer');
  if (expected?.designId !== undefined && target.designId !== expected.designId) fail('ASDF_LIVE_TARGET_CHANGED', 'the answer names another design; select the matching design');
  return target;
}
export function readInteraction(id: number, interactionId: string): LiveInteraction {
  return parseInteractionRecord(optionalJson(interactionPath(id, interactionId)), id, interactionId);
}
export function parseInteractionRecord(v: unknown, id: number, interactionId: string): LiveInteraction {
  if (!isObject(v) || !uuid(interactionId) || !['approval', 'feedback'].includes(v.kind)) {
    fail('ASDF_LIVE_INVALID', 'record the person’s approval or feedback before posting its comment');
  }
  if (v.interactionId !== undefined && v.interactionId !== interactionId || v.itemId !== undefined && v.itemId !== id) {
    fail('ASDF_LIVE_TARGET_CHANGED', 'the answer belongs to another work item; select its matching work');
  }
  const key = v.key ?? readLiveWatch(id);
  if (!uuid(key?.watchId) || !Number.isSafeInteger(key?.generation) || key.generation < 1) {
    fail('ASDF_LIVE_INVALID', 'prepare or pause the watch before recording the person’s answer');
  }
  const current = designTarget(getItem(id));
  const target = validateDesignTarget({ designId: v.target?.designId ?? current?.designId,
    version: v.target?.version ?? current?.version ?? 0, requestedAt: v.target?.requestedAt ?? current?.requestedAt ?? null,
    roundPostedAt: v.target?.roundPostedAt ?? current?.roundPostedAt ?? null });
  return { ...v, schemaVersion: v.schemaVersion === 1 ? 1 : 2, interactionId, itemId: id,
    key: { watchId: key.watchId, generation: key.generation }, kind: v.kind, target,
    receivedAt: Number.isFinite(Date.parse(v.receivedAt)) ? v.receivedAt : new Date().toISOString(),
    author: typeof v.author === 'string' ? v.author : 'User', summary: typeof v.summary === 'string' ? v.summary : '',
    recordedCommentId: Number.isSafeInteger(v.recordedCommentId) && v.recordedCommentId > 0 ? v.recordedCommentId : null,
    status: v.status === 'recorded' ? 'recorded' : 'pending' };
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
export function inspectDesignFeedback(id: number): {
  pending: ReturnType<typeof pendingDesignRevision>; interaction: LiveInteraction | null; repair: boolean;
} {
  const item = getItem(id), target = designTarget(item), pending = pendingDesignRevision(item);
  const retained = (feedbackId: string) => uuid(feedbackId) && optionalJson(interactionPath(id, feedbackId)) !== null
    ? readInteraction(id, feedbackId) : null;
  if (pending && !pending.consumedAt) return { pending, interaction: pending.source === 'session' ? retained(pending.feedbackId) : null, repair: false };
  let names: string[];
  try { names = readdirSync(artifactPath(id, 'live-interactions')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pending: null, interaction: null, repair: false }; throw error; }
  const matching = names.filter(name => name.endsWith('.json') && uuid(name.slice(0, -5)))
    .map(name => readInteraction(id, name.slice(0, -5)))
    .filter(r => r.kind === 'feedback' && target && sameDesignTarget(r.target, target))
    .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || a.interactionId.localeCompare(b.interactionId));
  const interaction = matching.at(-1) ?? null;
  if (pending && (!interaction || interaction.interactionId === pending.feedbackId || Date.parse(interaction.receivedAt) <= Date.parse(pending.receivedAt))) {
    return { pending, interaction: pending.source === 'session' ? retained(pending.feedbackId) : null, repair: false };
  }
  return { pending: null, interaction, repair: interaction !== null };
}
export function beginLiveInteraction(id: number, key: LiveKey, owner: string,
  input: { kind: 'approval' | 'feedback'; target: DesignTarget; author: string; summary: string }): LiveInteraction {
  interactive();
  {
    const watch = validateLiveKey(id, key);
    if (watch.status !== 'working') fail('ASDF_LIVE_STALE', 'suspend the waiting generation before recording chat input');
    if (!isObject(input)) fail('ASDF_BAD_ARGUMENT', 'interaction must be an object');
    const target = currentTarget(id, input.target);
    if (watch.target && watch.target.designId !== target.designId) fail('ASDF_LIVE_TARGET_CHANGED', 'the watch is for another design; prepare a watch for this design');
    const item = getItem(id);
    if (!['approval', 'feedback'].includes(input.kind) || typeof input.author !== 'string' || !input.author.trim()
      || typeof input.summary !== 'string' || !input.summary.trim()) fail('ASDF_BAD_ARGUMENT', 'interaction needs kind, author and summary');
    const pendingReceipts = pendingInteractions(id).filter(r => sameDesignTarget(r.target, target));
    const retry = pendingReceipts.find(r => r.kind === input.kind && r.author === input.author && r.summary === input.summary
      && (r.kind !== 'approval' || r.key.watchId === key.watchId && r.key.generation === key.generation));
    if (retry) return retry;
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
    const item = getItem(id);
    const work = resolveWork(`ado:${item.org}:${id}`);
    const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'design-comment-result', workKey: work.key, interactionId, commentId, key });
    applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'record', source }, `record-${interactionId}-${commentId}`));
    return readInteraction(id, interactionId);
  }
}
export function publishDesignRequest(id: number, owner: string, expected: DesignTarget, version: number, requestedAt: string, supplied?: FileProof): DesignTarget {
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  const path = workArtifactPath(work, `hld.v${version}.publication.json`);
  checkDesignRequest(id, owner, expected, version, requestedAt);
  const source = supplied ?? (optionalJson(path) ? fingerprint(path) : captureAdapterSource(work, {
    schemaVersion: 2, kind: 'design-publication', subject: { kind: 'work', key: work.key },
    target: expected, version, requestedAt,
  }));
  const v = optionalJson(workArtifactPath(work, source.path)) as any;
  if (v?.target?.designId !== undefined && v.target.designId !== expected.designId) fail('ASDF_LIVE_TARGET_CHANGED', 'the publication names another design; read the selected page');
  const eventId = `publish-${source.sha256}`;
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'publish', source }, eventId));
  return designTarget(getItem(id))!;
}
export function checkDesignRequest(id: number, owner: string, expected: DesignTarget, version: number, requestedAt: string): DesignTarget {
  if (!Number.isSafeInteger(version) || version < 0 || !Number.isFinite(Date.parse(requestedAt))) fail('ASDF_BAD_ARGUMENT', 'give the design a version number and a readable publication date');
  return currentTarget(id, expected);
}
export function readDesignFeedback(id: number, owner?: string, at?: string | Date) {
  const view = inspectDesignFeedback(id);
  return { pending: view.pending, interaction: view.interaction };
}
export function recordDesignFeedback(id: number, owner: string, interactionId: string, commentId: number): LiveInteraction {
  {
    const receipt = readInteraction(id, interactionId);
    if (receipt.kind !== 'feedback') fail('ASDF_BAD_ARGUMENT', 'choose feedback for a feedback comment; record an approval with the approval operation');
    if (!Number.isSafeInteger(commentId) || commentId <= 0) fail('ASDF_BAD_ARGUMENT', 'use the confirmed ADO comment ID');
    const pending = pendingDesignRevision(getItem(id));
    if (pending?.feedbackId === interactionId && pending.recordedAt && receipt.status === 'recorded') return receipt;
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
export function consumeLocalDesignFeedback(work: WorkContext, feedbackId: string, summary: string, source?: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the numeric design adapter for ADO work');
  consumeFeedback(work, feedbackId, summary, source);
  return importMarker(work, feedbackId);
}
export function receiveLocalDesignFeedback(work: WorkContext, source: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the numeric live interaction adapter for ADO work');
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'receive', source }, `receive-local-${source.sha256}`));
  return readLocalDesignFeedback(work);
}
export function recordLocalDesignFeedback(work: WorkContext, feedbackId: string, source?: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'use the numeric comment adapter for ADO work');
  const v = selectedSource(work, source);
  if (v.feedbackId !== undefined && v.feedbackId !== feedbackId) fail('ASDF_ENGINE_FEEDBACK', 'the result names different feedback; select the matching feedback');
  const selected = captureAdapterSource(work, { ...v, schemaVersion: 2, kind: 'local-feedback-recorded',
    subject: { kind: 'work', key: work.key }, feedbackId });
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'record', source: selected }, `record-local-${selected.sha256}`));
  return readLocalDesignFeedback(work);
}
export function readLocalDesignFeedback(work: WorkContext) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'numeric feedback uses the numeric record adapter');
  const snapshot = loadWorkflow(work).snapshot;
  const marker = snapshot.pendingFeedback ?? Object.entries(snapshot.feedbackMarkers).filter(([, value]) => !value.consumedAt)
    .map(([feedbackId, value]) => ({ feedbackId, receipt: value.receipt })).at(-1);
  return { pending: marker ?? null, interaction: marker ? optionalJson(workArtifactPath(work, marker.receipt.path)) : null };
}
export function observeLocalDesignDriver(work: WorkContext, mode: 'owned' | 'shared', source?: FileProof) {
  if (work.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'numeric driver changes use their numeric source adapter');
  if (!['owned', 'shared'].includes(mode)) fail('ASDF_BAD_ARGUMENT', 'choose owned or shared for the design');
  const value = selectedSource(work, source);
  const selected = captureAdapterSource(work, { ...value, kind: 'local-design-driver', subject: { kind: 'work', key: work.key }, mode });
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'driver', source: selected }, `local-driver-${selected.sha256}`));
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
    source = optionalJson(file) ? fingerprint(file) : captureAdapterSource(work, {
      schemaVersion: 2, kind: 'feedback-resolution', subject: { kind: 'work', key: work.key }, feedbackId, summary,
    });
  }
  const resolution = selectedSource(work, source);
  if (resolution?.feedbackId !== undefined && resolution.feedbackId !== feedbackId) fail('ASDF_ENGINE_FEEDBACK', 'the resolution names different feedback; select the matching feedback');
  source = captureAdapterSource(work, { ...resolution, feedbackId, summary });
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'consume', source }, `consume-${feedbackId}-${source.sha256}`));
}
export function observeDesignDriver(id: number, owner: string, mode: 'owned' | 'shared', supplied?: FileProof) {
  if (!['owned', 'shared'].includes(mode)) fail('ASDF_BAD_ARGUMENT', 'design driver mode must be owned or shared');
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  const path = workArtifactPath(work, `design-driver.${mode}.json`);
  const prior = supplied ?? (optionalJson(path) ? fingerprint(path) : null);
  const value = selectedSource(work, prior ?? undefined);
  const source = captureAdapterSource(work, { ...value, kind: 'design-driver-input', workKey: work.key, mode });
  applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: 'driver', source }, `driver-${source.sha256}`));
  return getItem(id);
}
export function selectLiveChild(featureId: number, input: unknown, visited: number[]): { id: number | null; deferred: number[] } {
  const feature = getItem(featureId);
  if (feature.kind !== 'feature' || !Array.isArray(input) || !Array.isArray(visited)) fail('ASDF_BAD_ARGUMENT', 'choose a Feature and give the available children as a list');
  const entries = toList(feature.ado?.pbis);
  const children = new Map<number, { id: number; assignedToMe: boolean; parentId: number; stateCategory: string; type: string }>();
  for (const v of input) {
    if (!isObject(v) || !Number.isSafeInteger(v.id) || v.id <= 0
      || !Number.isSafeInteger(v.parentId) || typeof v.stateCategory !== 'string' || typeof v.type !== 'string') continue;
    children.set(v.id, { id: v.id, assignedToMe: v.assignedToMe !== false, parentId: v.parentId, stateCategory: v.stateCategory, type: v.type });
  }
  const items = getItems();
  const types: string[] = getConfig().workItemTypes.parent;
  const deferred: number[] = [];
  for (const entry of entries) {
    const child = children.get(entry.id);
    if (!child) { deferred.push(entry.id); continue; }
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
