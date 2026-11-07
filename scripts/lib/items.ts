// Public compatibility APIs have no disk writer. itemStore owns lookup/creation;
// the admitted engine journal owns every update.
import { getItem, STAGES } from './itemStore.ts';
import { applyEngineEvent, loadWorkflow } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { assertDesignCanAdvance } from './approval.ts';
import { resolveWork } from './work.ts';
import { getConfig } from './settings.ts';
import { parseDisplayPatch } from './engineTypes.ts';
import { fail, isObject, prop, same, toList, type Json } from './util.ts';
export { getItem, getItems, itemPath, newItem, managedChildReason, slugify, STAGES, STAGE_PRIORITY } from './itemStore.ts';
export type { NewItem } from './itemStore.ts';

export function setItem(id: number, patch: Json): Json {
  parseDisplayPatch(patch);
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  applyEngineEvent(work, adapterEvent(work, 'display-update', { display: patch }));
  return getItem(id);
}
export function setItemStage(id: number, stageName: string, reason?: string, workItemId?: number | null, at?: string | Date, event?: unknown): Json {
  const stage = STAGES.find(s => same(s, stageName));
  if (!stage) fail('ASDF_STAGE_UNKNOWN', stageName);
  if (stage === 'blocked' && !reason) fail('ASDF_REASON_REQUIRED', 'blocking an item needs -Reason and its actual blocker source');
  const state = getItem(id);
  if (event) {
    const work = resolveWork(`ado:${state.org}:${id}`);
    if (!isObject(event) || event.kind === 'display-update') fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'stage requires the exact typed engine event, not a metadata patch');
    applyEngineEvent(work, event as import('./engineTypes.ts').EngineEvent, { at: at instanceof Date ? at.toISOString() : at, expectedLifecycle: stage });
    return getItem(id);
  }
  assertDesignCanAdvance(state, stage);
  if (['approved', 'implementing', 'self-review', 'pr-ready'].includes(stage)) {
    const work = resolveWork(`ado:${state.org}:${id}`), snapshot = loadWorkflow(work).snapshot;
    if (snapshot.error?.code === 'ASDF_ENGINE_AUTHORITY_CONFLICT') fail(snapshot.error.code, snapshot.error.message);
    if (snapshot.pendingFeedback) fail('ASDF_DESIGN_REVISION_PENDING', 'reconcile the original feedback receipt before advancing');
  }
  fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', `stage ${stage} requires its source-bound typed engine publication/decision/observation/result event; use engine report/decide/observe -File, or stage -File with that event`);
}
export function setItemRepo(id: number, name: string, org?: string, project?: string): Json {
  const workspaces = toList(prop(getConfig(), 'workspaces')).filter(w =>
    (org === undefined || same(w.org, org)) && (project === undefined || same(w.project, project)));
  let found = workspaces.filter(w => same(w.repo, name));
  if (!found.length) found = workspaces.filter(w => same(w.name, name));
  if (found.length !== 1) fail('ASDF_NO_WORKSPACE', `no single configured workspace holds '${name}'; select org/project explicitly. Configured: ${workspaces.map(w => `${w.org}/${w.project}/${w.repo}`).join(', ')}`);
  const work = resolveWork(`ado:${getItem(id).org}:${id}`);
  const workspacePath = found[0].path;
  const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'workspace-selection', workKey: work.key, workspacePath });
  applyEngineEvent(work, adapterEvent(work, 'workspace-binding', { workspacePath, source }, `workspace-${source.sha256}`));
  return getItem(id);
}
