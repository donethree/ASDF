// Scheduler projections select facts in the decoded original, never desired
// IDs or completeness from discovery metadata. Envelope decoding stays shared.
import type { NativeResult } from './nativeTools.ts';
import { canonical } from './harness.ts';
import { fail } from './util.ts';

type SourcePath = (string | number)[];
interface Evidence {
  rows?: SourcePath; entity?: SourcePath; id: SourcePath; prompt?: SourcePath;
  completeness?: SourcePath; sessionScope?: SourcePath; success?: SourcePath;
}
interface ScheduleCall { operation: string; arguments: Record<string, unknown> }
function samePath(path: unknown, choices: SourcePath[]) {
  return choices.some(choice => canonical(choice) === canonical(path));
}
function validateEvidence(operation: string, evidence: Evidence) {
  const rejects = () => fail('ASDF_LIVE_INVALID', 'unsupported scheduler source fields; diagnostics/metadata are not inventory facts');
  if (!samePath(evidence.id, [['id'], ['schedule_id'], ['scheduleId']])
    || operation !== 'schedule-stop' && !samePath(evidence.prompt, [['prompt'], ['message']])) rejects();
  if (operation === 'schedule-list') {
    if (!samePath(evidence.rows, [['schedules'], ['tasks'], ['data', 'schedules'], ['data', 'tasks']])) rejects();
    const prefix = evidence.rows![0] === 'data' ? ['data'] : [];
    const pairs = [
      [[...prefix, 'complete'], [...prefix, 'scope']],
      [[...prefix, 'inventory', 'complete'], [...prefix, 'inventory', 'scope']],
    ];
    if (!pairs.some(([complete, scope]) => canonical(evidence.completeness) === canonical(complete)
      && canonical(evidence.sessionScope) === canonical(scope))) rejects();
  } else if (!samePath(evidence.entity ?? [], [[], ['data'], ['task'], ['schedule'], ['data', 'task'], ['data', 'schedule']])
    || operation === 'schedule-stop' && !samePath(evidence.success, [['success'], ['cancelled'], ['canceled']])) rejects();
}
function at(source: any, path: unknown): any {
  if (!Array.isArray(path) || path.length > 8 || path.some(k => typeof k !== 'string' && !Number.isSafeInteger(k)
    || ['__proto__', 'prototype', 'constructor'].includes(String(k)))) {
    fail('ASDF_LIVE_INVALID', 'use bounded exact original scheduler field paths');
  }
  for (const key of path) {
    if (source === null || typeof source !== 'object' || !Object.hasOwn(source, key)) return undefined;
    source = source[key];
  }
  return source;
}
function row(source: any, evidence: Evidence) {
  const id = at(source, evidence.id), prompt = at(source, evidence.prompt);
  if (!Number.isSafeInteger(id) || id < 1 || typeof prompt !== 'string') {
    fail('ASDF_LIVE_INVALID', 'actual scheduler rows require exact positive IDs and original prompts');
  }
  if (['id', 'schedule_id', 'scheduleId'].some(k => source[k] !== undefined && source[k] !== id)
    || ['prompt', 'message'].some(k => source[k] !== undefined && source[k] !== prompt)) {
    fail('ASDF_LIVE_RESULT_UNKNOWN', 'Original scheduler identity/prompt fields disagree; do not choose one.');
  }
  return { id, prompt };
}
function incomplete(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  const containers = [data, data.data, data.inventory, data.pagination, data.page].filter(Boolean);
  return containers.some(v => v.truncated === true || v.isTruncated === true || v.hasMore === true
    || v.complete === false || v.end === 'more' || v.end === 'unknown'
    || ['nextCursor', 'nextToken', 'continuationToken', 'nextPage'].some(k => v[k] !== undefined && v[k] !== null && v[k] !== ''));
}
export function schedulerIds(data: any): number[] {
  const body = data && typeof data === 'object' && Object.hasOwn(data, 'data') ? data.data : data;
  const nodes = [body, body?.task, body?.schedule];
  return [...new Set(nodes.flatMap(node => ['id', 'schedule_id', 'scheduleId'].map(key => node?.[key]))
    .filter(id => Number.isSafeInteger(id) && id > 0))] as number[];
}
export function schedulerProjection(call: ScheduleCall, decoded: NativeResult, proposed?: any): any {
  const data: any = decoded.data, body = data && Object.hasOwn(data, 'data') ? data.data : data;
  const partial = [data, body, body?.task, body?.schedule].some(node => node?.success === false
    || node?.outcome !== undefined && !['success', 'confirmed'].includes(node.outcome));
  if (call.operation === 'schedule-list' && (decoded.outcome !== 'success' || decoded.issue || partial || incomplete(data) || incomplete(body))) {
    const result = { outcome: decoded.outcome === 'failed' ? 'failed' : 'unknown',
      issue: decoded.issue ?? (decoded.outcome !== 'success' ? `Original scheduler outcome is ${decoded.outcome}.`
        : 'Original session inventory is partial/incomplete; refresh it without registering or cancelling.') };
    if (proposed !== undefined && canonical(proposed) !== canonical(result)) {
      fail('ASDF_LIVE_INVALID', 'A failed/unknown inventory supplies no successful schedule facts.');
    }
    return result;
  }
  if (decoded.outcome !== 'success' || decoded.issue || partial) {
    fail('ASDF_LIVE_RESULT_UNKNOWN', decoded.issue ?? 'Original scheduler operation is failed/unknown/partial; reconcile it without another mutation.');
  }
  const evidence: Evidence | undefined = proposed?.evidence;
  if (evidence) validateEvidence(call.operation, evidence);
  let result: any;
  if (call.operation === 'schedule-list') {
    const rows = evidence ? at(data, evidence.rows) : body?.schedules ?? body?.tasks;
    const complete = evidence ? at(data, evidence.completeness) : body?.complete ?? body?.inventory?.complete;
    const scope = evidence?.sessionScope ? at(data, evidence.sessionScope)
      : body?.complete !== undefined ? body?.scope : body?.inventory?.scope;
    if (complete !== true || !Array.isArray(rows) || incomplete(data) || incomplete(body)
      || (evidence || body?.tasks || body?.complete === undefined || scope !== undefined) && !['session', 'session-local'].includes(scope)) {
      fail('ASDF_LIVE_RESULT_UNKNOWN', 'Original inventory lacks complete, untruncated session-local evidence; register/cancel nothing.');
    }
    const schedules = rows.map((r: any) => {
      const value = r && typeof r === 'object' ? r : {};
      return row(r, evidence ?? {
        id: [Object.hasOwn(value, 'id') ? 'id' : Object.hasOwn(value, 'schedule_id') ? 'schedule_id' : 'scheduleId'],
        prompt: [Object.hasOwn(value, 'prompt') ? 'prompt' : 'message'],
      });
    });
    if (new Set(schedules.map((s: any) => s.id)).size !== schedules.length) {
      fail('ASDF_LIVE_RESULT_UNKNOWN', 'Original schedule IDs are ambiguous; reconcile without choosing a row.');
    }
    result = { complete: true, schedules };
  } else if (call.operation === 'schedule-create') {
    const entity = evidence ? at(data, evidence.entity ?? []) : body;
    result = row(entity, evidence ?? { id: ['id'], prompt: ['prompt'] });
    const ids = schedulerIds(data);
    if (ids.length !== 1 || ids[0] !== result.id || result.prompt !== call.arguments.prompt || incomplete(data) || incomplete(entity)) {
      fail('ASDF_LIVE_RESULT_UNKNOWN', 'Registration must retain its exact returned ID and original requested prompt; no schedule was inferred.');
    }
  } else if (call.operation === 'schedule-stop') {
    const entity = evidence ? at(data, evidence.entity ?? []) : body;
    const id = evidence ? at(entity, evidence.id) : entity?.id;
    const success = evidence ? at(entity, evidence.success) : entity?.success;
    if (id !== call.arguments.id || success !== true) {
      fail('ASDF_LIVE_RESULT_UNKNOWN', 'Cancellation acknowledgement is unknown; refresh inventory before another action.');
    }
    result = { id, success: true };
  } else fail('ASDF_LIVE_INVALID', 'only the selected scheduler result can use this projection');
  if (proposed !== undefined) {
    const { evidence: _, ...projection } = proposed;
    if (canonical(projection) !== canonical(result)) {
      fail('ASDF_LIVE_INVALID', 'Scheduler projection contradicts exact original rows, IDs, prompts or completeness.');
    }
  }
  return result;
}
