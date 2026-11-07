import { getItem } from './itemStore.ts';
import { ownsDesign } from './approval.ts';
import { getTransition } from './signalRules.ts';
import { record, string, type FileProof, type WorkflowSnapshot } from './engineTypes.ts';
import type { AdmittedEvent } from './engineTransitions.ts';
import { sameValue } from './engineTransitions.ts';
import type { EngineLocation } from './engineStore.ts';
import { fail } from './util.ts';
import { internalWorkStore, resolveWork, workArtifactPath } from './work.ts';
import { readSnapshot, workLocation, workflowConflict, projectionConflict } from './engineStore.ts';
import { readFileSync } from 'node:fs';
import { hashContent } from './harness.ts';

export function admitTaskEffect(location: EngineLocation, snapshot: WorkflowSnapshot, proof: FileProof, value: unknown): Partial<AdmittedEvent> {
  const work = location.work;
  if (!work) fail('ASDF_WORK_REFERENCE', 'task effects require actual work');
  if (work.ref.kind === 'local') {
    const v = record(value, ['schemaVersion', 'kind', 'subject', 'resultId', 'observedAt', 'complete', 'workKey', 'workflow'], 'actual local child result');
    if (v.schemaVersion !== 2 || v.kind !== 'local-task-result' || !sameValue(v.subject, snapshot.subject) || v.complete !== true
      || !Number.isFinite(Date.parse(v.observedAt))) fail('ASDF_ENGINE_EFFECT', 'local task results use actual local WorkRefs, not numeric ADO state');
    string(v.resultId, 'actual local result identity');
    const child = resolveWork(v.workKey);
    const parent = internalWorkStore.readLocal(work.key);
    if (child.ref.kind !== 'local' || child.key !== work.key && !parent.relations?.children?.some(ref => sameValue(ref, child.ref))) fail('ASDF_ENGINE_EFFECT', 'this is not an actual recorded local child');
    const path = workArtifactPath(child, 'workflow.json'), bytes = readFileSync(path, 'utf8');
    if (v.workflow?.path !== path || v.workflow?.sha256 !== hashContent(bytes)) fail('ASDF_ENGINE_EFFECT', 'local completion must pin its actual linked child workflow');
    const childLocation = workLocation(child), current = readSnapshot(childLocation);
    if (current?.state !== 'completed' || workflowConflict(childLocation) || projectionConflict(childLocation)) fail('ASDF_ENGINE_EFFECT', 'a worker assertion is not actual committed local completion');
    location.readSet?.set(path, v.workflow.sha256);
    const projection = workArtifactPath(child, 'work.json');
    location.readSet?.set(projection, hashContent(readFileSync(projection, 'utf8')));
    return { taskEffect: { id: child.key, value: { transport: 'local', ref: child.ref,
      role: child.key === work.key ? 'root' : 'child', state: 'completed', source: proof, observedAt: v.observedAt } },
      legacyProjection: { stage: work.lifecycle.stage }, sourceIdentity: `local-task:${v.resultId}`, sourceHash: proof.sha256 };
  }
  const v = record(value, ['schemaVersion', 'kind', 'subject', 'operation', 'resultId', 'observedAt', 'complete', 'task'], 'actual provider task result');
  const task = record(v.task, ['id', 'org', 'project', 'parentId', 'assignedToMe', 'stateCategory', 'stateChangedAt'], 'actual provider task');
  const state = getItem(work.legacyId!);
  if (v.schemaVersion !== 2 || v.kind !== 'provider-task-result' || !sameValue(v.subject, snapshot.subject)
    || !['closed', 'reopened', 'observed'].includes(v.operation) || v.complete !== true
    || !Number.isFinite(Date.parse(v.observedAt)) || task.org !== state.org || task.project !== state.project
    || typeof task.assignedToMe !== 'boolean' || !['Proposed', 'InProgress', 'Resolved', 'Completed', 'Removed'].includes(task.stateCategory)) fail('ASDF_ENGINE_EFFECT', 'task result must be a complete actual provider observation for this work');
  string(v.resultId, 'actual task result identity');
  const role = task.id === state.id ? 'root' : task.id === state.ado?.hldId ? 'hld'
    : task.id === state.ado?.reviewId ? 'review' : state.ado?.implIds?.includes(task.id) ? 'implementation' : null;
  if (!role || (role === 'root' ? task.parentId !== (state.ado?.parentId ?? null) : task.parentId !== state.id)) fail('ASDF_ENGINE_EFFECT', 'task result does not match an actual registered role/parent relation');
  if (v.operation === 'closed' && (!task.assignedToMe || !['Completed', 'Removed'].includes(task.stateCategory))) fail('ASDF_ENGINE_ASSIGNMENT_REQUIRED', 'only the actual completed result of an assigned task can confirm closure');
  if (v.operation === 'reopened' && !['Proposed', 'InProgress'].includes(task.stateCategory)) fail('ASDF_ENGINE_EFFECT', 'reopening requires its actual current provider category');
  const previous = snapshot.taskEffects?.[String(task.id)];
  if (previous?.observedAt && Date.parse(v.observedAt) < Date.parse(previous.observedAt)) return {
    taskEffect: { id: String(task.id), value: previous }, legacyProjection: { stage: state.stage },
    sourceIdentity: `task-result:${v.resultId}`, sourceHash: proof.sha256,
  };
  const extra: Record<string, unknown> = { stage: state.stage };
  let designRevising = false;
  if (role === 'hld' && ownsDesign(state)) {
    if (v.operation === 'closed' && task.stateCategory === 'Completed') {
      const time = task.stateChangedAt ?? v.observedAt;
      if (!Number.isFinite(Date.parse(time))) fail('ASDF_ENGINE_EFFECT', 'design closure needs its actual provider time');
      extra.hld = { closedAt: time };
    } else if (v.operation === 'reopened') {
      extra.hld = { closedAt: null };
      const transition = getTransition(state, { hld: { id: task.id, stateCategory: task.stateCategory } }, v.observedAt);
      if (transition.stage) Object.assign(extra, { stage: transition.stage, ...transition.patch });
      designRevising = transition.stage === 'answers-received';
    }
  }
  return { taskEffect: { id: String(task.id), value: { transport: 'ado', ref: { kind: 'ado', org: task.org, id: task.id }, role, stateCategory: task.stateCategory,
    assignedToMe: task.assignedToMe, source: proof, observedAt: v.observedAt } }, legacyProjection: extra, designRevising,
    sourceIdentity: `task-result:${v.resultId}`, sourceHash: proof.sha256 };
}
