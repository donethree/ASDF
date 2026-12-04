import { getItem, getItems } from './itemStore.ts';
import { getConfig } from './settings.ts';
import { internalWorkStore, parseWorkRef, resolveWork, type WorkRef } from './work.ts';
import { fail, same } from './util.ts';
import { record, string, type EngineEvent, type WorkflowSnapshot } from './engineTypes.ts';
import { sameValue, type AdmittedEvent } from './engineTransitions.ts';
import type { EngineLocation } from './engineStore.ts';
import { governing, getTransition } from './signalRules.ts';
import { readFileSync } from 'node:fs';
import { hashContent } from './harness.ts';
import { workArtifactPath } from './work.ts';

export function admitWorkRelation(location: EngineLocation, snapshot: WorkflowSnapshot,
  event: Extract<EngineEvent, { kind: 'work-relation' }>, value: unknown): Partial<AdmittedEvent> {
  const work = location.work;
  if (!work) fail('ASDF_ENGINE_BINDING', 'relations require an actual work record');
  if (work.ref.kind === 'local') {
    const v = record(value, ['schemaVersion', 'kind', 'subject', 'role', 'resultId', 'observedAt', 'complete', 'records'], 'actual local relation result');
    if (v.schemaVersion !== 2 || v.kind !== 'local-relation-result' || !sameValue(v.subject, snapshot.subject)
      || v.role !== 'children' || event.role !== 'children' || v.complete !== true || !Number.isFinite(Date.parse(v.observedAt))) fail('ASDF_ENGINE_RELATION', 'local links require actual local-keyed child records, never numeric ADO aliases');
    string(v.resultId, 'actual local relation result ID');
    if (!Array.isArray(v.records) || !v.records.length) fail('ASDF_ENGINE_RELATION', 'actual local children are required');
    const children: WorkRef[] = [], keys = new Set<string>();
    for (const raw of v.records) {
      const r = record(raw, ['key', 'parent'], 'actual local child');
      const ref = parseWorkRef(r.key), child = resolveWork(r.key);
      if (ref.kind !== 'local' || keys.has(child.key) || child.key === work.key || !sameValue(r.parent, work.ref)
        || !sameValue((internalWorkStore.readLocal(child.key) as any).relations?.parent, work.ref)) fail('ASDF_ENGINE_RELATION', 'verify the actual unique local child and its recorded local parent');
      children.push(ref); keys.add(child.key);
      const path = workArtifactPath(child, 'work.json');
      location.readSet?.set(path, hashContent(readFileSync(path, 'utf8')));
    }
    return { localRelations: { source: event.source, children }, legacyProjection: { stage: work.lifecycle.stage, relations: {
      ...(internalWorkStore.readLocal(work.key) as any).relations, children,
    } } };
  }
  const v = record(value, ['schemaVersion', 'kind', 'subject', 'role', 'provider', 'observedAt', 'complete', 'resultId', 'workItem', 'parent', 'records'], 'actual provider relation result');
  const state = getItem(work.legacyId!);
  if (v.schemaVersion !== 2 || v.kind !== 'provider-relation-result' || v.provider !== 'ado' || !sameValue(v.subject, snapshot.subject)
    || v.role !== event.role || v.complete !== true || !Number.isFinite(Date.parse(v.observedAt))) fail('ASDF_ENGINE_RELATION', 'relations require the actual complete scoped provider result');
  string(v.resultId, 'actual provider effect result ID');
  const own = record(v.workItem, ['id', 'assignedToMe', 'stateCategory', 'parentId'], 'current governing item');
  if (own.id !== work.ref.id || own.assignedToMe !== true || governing(state, { workItem: own, parent: v.parent })?.active !== true) fail('ASDF_ENGINE_ASSIGNMENT_REQUIRED', 'refresh the exact governing assignment/state before adopting provider relations');
  if (!Array.isArray(v.records) || !v.records.length) fail('ASDF_ENGINE_RELATION', 'actual returned child/task identities are required');
  const ids = new Set<number>(), records = v.records.map((raw: unknown) => {
    const r = record(raw, ['id', 'org', 'project', 'type', 'parentId', 'assignedToMe', 'waitsFor', 'stateCategory'], 'actual provider child/task');
    const sharedOwner = event.role === 'hld' ? getItems().find(other => other.id !== state.id && other.id === r.parentId
      && same(other.org, state.org) && same(other.project, state.project) && other.ado?.hldId === r.id && other.ado?.hldOwned === true) : null;
    if (sharedOwner) {
      const owner = resolveWork(`ado:${sharedOwner.org}:${sharedOwner.id}`), path = workArtifactPath(owner, 'state.json');
      location.readSet?.set(path, hashContent(readFileSync(path, 'utf8')));
    }
    if (!Number.isSafeInteger(r.id) || r.id <= 0 || ids.has(r.id) || !same(r.org, work.ref.kind === 'ado' ? work.ref.org : '')
      || !same(r.project, state.project) || (event.role === 'parent' ? r.id !== own.parentId : r.parentId !== state.id && !sharedOwner)
      || typeof r.assignedToMe !== 'boolean') fail('ASDF_ENGINE_RELATION', 'verify actual unique provider identities and parent/organization/project relations');
    string(r.type, 'actual provider work-item type'); ids.add(r.id); return r;
  });
  const single = ['hld', 'review', 'parent'].includes(event.role);
  if (single && records.length !== 1) fail('ASDF_ENGINE_RELATION', 'this role has exactly one actual provider target');
  const config = getConfig();
  const types: string[] = config.workItemTypes[event.role === 'children' || event.role === 'parent' ? 'parent' : 'task'];
  if (records.some((r: any) => !types.some(t => same(t, r.type)))) fail('ASDF_ENGINE_RELATION', 'returned work-item types do not match this actual provider process');
  const ado: Record<string, unknown> = {};
  if (event.role === 'hld') {
    const r = records[0];
    const shared = getItems().some(other => other.id !== state.id && same(other.org, state.org) && other.ado?.hldId === r.id && other.ado?.hldOwned);
    ado.hldId = r.id; ado.hldOwned = r.assignedToMe && !shared;
  } else if (event.role === 'review') ado.reviewId = records[0].id;
  else if (event.role === 'implementation') {
    if (records.some((r: any) => !r.assignedToMe)) fail('ASDF_ENGINE_ASSIGNMENT_REQUIRED', 'implementation task effects must retain their actual assignment');
    ado.implIds = records.map((r: any) => r.id);
  } else if (event.role === 'children') {
    if (state.kind !== 'feature') fail('ASDF_ENGINE_RELATION', 'numeric child-container relations require an actual provider Feature, not a selected profile name');
    ado.pbis = records.map((r: any) => {
      const waitsFor = r.waitsFor ?? [];
      if (!Array.isArray(waitsFor) || new Set(waitsFor).size !== waitsFor.length || waitsFor.some(id => !ids.has(id) || id === r.id)) fail('ASDF_ENGINE_RELATION', 'child dependencies must name distinct actual sibling IDs');
      return { id: r.id, waitsFor };
    });
  } else if (event.role === 'parent') ado.parentId = records[0].id;
  const stage = event.role === 'children' && ['approved', 'awaiting-pbis'].includes(state.stage) ? 'awaiting-pbis'
    : event.role === 'parent' ? getTransition(state, { workItem: own, parent: records[0] }, v.observedAt).stage ?? state.stage : state.stage;
  return { legacyProjection: { stage, ado },
    ...(event.role === 'children' ? { children: { source: event.source, ids: records.map(r => r.id),
      completed: records.every(r => ['Completed', 'Removed'].includes(r.stateCategory)) } } : {}),
    authority: { source: event.source, observedAt: v.observedAt, assignedToMe: true, eligible: true } };
}
