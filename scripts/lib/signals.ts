import { getItem } from './itemStore.ts';
import { applyEngineEvent, loadWorkflow } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { resolveWork, type WorkTarget } from './work.ts';
import { fail, isObject, type Json } from './util.ts';
export { getTransition, plainText, isMarkedComment, isApprovalText, readyPbis } from './signalRules.ts';
export type { Transition } from './signalRules.ts';

export function invokeSignals(id: WorkTarget, input: Json, at?: string | Date, owner?: string): Json {
  const work = typeof id === 'number' ? resolveWork(`ado:${getItem(id).org}:${id}`) : id;
  if (!isObject(input) || input.kind !== 'provider-observation') {
    fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'signals requires a source-bound provider-observation with actual target/revision/time/completeness and signals; use engine observe -File');
  }
  const before = work.ref.kind === 'ado' ? getItem(work.legacyId!) : { stage: work.lifecycle.stage, resumeStage: work.lifecycle.resumeStage, ado: {}, hld: {} };
  const source = captureAdapterSource(work, input);
  const snapshot = loadWorkflow(work).snapshot;
  if (snapshot.pendingFeedback) applyEngineEvent(work, adapterEvent(work, 'feedback-reconcile', { receipt: snapshot.pendingFeedback.receipt }, `feedback-${snapshot.pendingFeedback.feedbackId}`));
  const event = adapterEvent(work, 'observation', { source }, `observe-${source.sha256}`);
  const result = applyEngineEvent(work, event, { at: at instanceof Date ? at.toISOString() : at ?? input.observedAt });
  const after = work.ref.kind === 'ado' ? getItem(work.legacyId!).stage : resolveWork(work.key).lifecycle.stage;
  return { from: before.stage, to: after, reason: snapshot.pendingFeedback ? 'design revision pending' : null,
    ...result.legacySignals, processed: true };
}
