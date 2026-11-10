// The parent agent calls its discovered host tools. This module binds only the
// selected pending call and retains the original hook payload before projection.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, atomicText, withDirectoryGuard } from './localState.ts';
import { chatLocation, selectedConversation } from './engineNativeChat.ts';
import { enginePath, readSnapshot, readTransition } from './engineStore.ts';
import { fingerprint, verifyProof } from './engineEvidence.ts';
import { canonical, hashContent } from './harness.ts';
import { contextPath } from './settings.ts';
import { record, parseSubject, parseProof, string, type Subject, type FileProof, type ActionTicket } from './engineTypes.ts';
import { fail, AsdfError } from './util.ts';
import { runEngine } from './engine.ts';
import { graphHash } from './engineTransitions.ts';
import type { McpCapability, McpRuntime, McpCall } from './providerBridge.ts';
import { validateNativeScheduleCall } from './nativeScheduler.ts';
import { adoUrl } from './setupInputs.ts';
import { schedulerProjection, schedulerIds } from './nativeScheduleResult.ts';
import { readSavedOutput, savedOutputSource } from './nativeOutput.ts';

export type NativeOperation = McpCapability['operation'] | 'observation' | 'read-pr' | 'process-source'
  | 'schedule-list' | 'schedule-create' | 'schedule-stop';
export interface NativeTool extends Omit<McpCapability, 'operation'> {
  operation: NativeOperation; toolName: string; inputSchema: Record<string, any>;
  reads?: { toolName: string; inputSchema: Record<string, any>; arguments: Record<string, unknown> }[];
}
interface NativeCall {
  schemaVersion: 2; kind: 'native-tool-call'; callId: string; subject: Subject; sessionId: string;
  selectionId: string; jobId: string; operation: NativeOperation; toolName: string;
  arguments: Record<string, unknown>; tool: NativeTool; state: 'prepared' | 'invoked' | 'captured' | 'normalized';
  effect?: NonNullable<ActionTicket['effect']>;
  capture?: FileProof; normalized?: FileProof; observedAt?: string; returnedId?: number | null;
  attempt?: number; retired?: { reason: string; at: string }; output?: FileProof; outputSource?: string;
}
// Reads change nothing outside ASDF. An unfinished read never holds up other
// calls, and a failed, lost or unreadable read is simply read again.
const READS: readonly string[] = ['process', 'page', 'items', 'current-user', 'read-effect', 'pr-target', 'observation', 'read-pr', 'process-source'];
// A failed read that settles whether a mutation happened stays for the
// conductor's uncertain projection instead of being repeated.
const REPEATABLE: readonly string[] = READS.filter(operation => operation !== 'read-effect');
// A mutation's result, and the read that settles whether a mutation happened,
// still need positive scope in the original result. Other reads only must not
// contradict the selected scope.
const SCOPE_PROVEN: readonly string[] = ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr', 'read-effect'];
function root(subject: Subject) { return enginePath(chatLocation(subject), 'engine', 'native-tools'); }
function registry(subject: Subject) { return join(root(subject), 'tools.json'); }
function callPath(subject: Subject, callId: string) {
  if (!/^[0-9a-f]{64}$/.test(callId)) fail('ASDF_NATIVE_BINDING', 'use the exact prepared call ID');
  return join(root(subject), 'calls', `${callId}.json`);
}
// Copy the host's saved large result beside the original capture, once. The
// capture itself is never rewritten.
function retainOutput(call: NativeCall, payload: any): Pick<NativeCall, 'output' | 'outputSource'> | null {
  if (call.output) return { output: call.output, outputSource: call.outputSource };
  const source = savedOutputSource(payload?.toolResult?.textResultForLlm);
  if (!source) return null;
  const text = readSavedOutput(source).toString('utf8'), path = callPath(call.subject, call.callId).replace(/\.json$/, '.output.txt');
  if (!existsSync(path)) atomicText(path, text);
  else if (readFileSync(path, 'utf8') !== text) fail('ASDF_NATIVE_REPLAY', 'another saved result cannot replace the retained one');
  return { output: fingerprint(path), outputSource: source };
}
function resultPayload(call: NativeCall, payload: any) {
  if (!call.output) return payload;
  const text = readFileSync(verifyProof(chatLocation(call.subject), call.output), 'utf8');
  return { ...payload, toolResult: { ...payload?.toolResult, textResultForLlm: text } };
}
function activeIndex(sessionId: string) {
  return join(contextPath(), 'host-captures', 'native-tools', `${hashContent(sessionId)}.json`);
}
function selected(subject: Subject) {
  const l = chatLocation(subject), s = readSnapshot(l), c = s?.nativeConversation;
  const current = c && selectedConversation(c.sessionId);
  if (!c || !current || canonical(current.location.subject) !== canonical(subject) || current.selected.selectionId !== c.selectionId) {
    fail('ASDF_NATIVE_BINDING', 'explicitly select this request/work in its actual native conversation first');
  }
  return c;
}
function readCall(subject: Subject, id: string): NativeCall {
  const call = JSON.parse(readFileSync(callPath(subject, id), 'utf8')) as NativeCall;
  if (call.schemaVersion !== 2 || call.kind !== 'native-tool-call' || call.callId !== id || canonical(call.subject) !== canonical(subject)) {
    fail('ASDF_NATIVE_BINDING', 'pending call identity differs');
  }
  return call;
}
function sameEffect(call: NativeCall, effect: NonNullable<ActionTicket['effect']>) {
  return call.effect && ['effectId', 'subject', 'actionId', 'stageId', 'attemptId', 'operation', 'target', 'inputs', 'reconciliation']
    .every(key => canonical((call.effect as any)[key]) === canonical((effect as any)[key]));
}
function mutationCall(call: NativeCall) {
  return call.effect?.operation === call.operation && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'].includes(call.operation);
}
function retiredSessionRead(call: NativeCall, subject: Subject, selectionId: string) {
  return canonical(call.subject) === canonical(subject) && call.selectionId !== selectionId
    && ['schedule-list', 'schedule-create', 'schedule-stop', 'observation', 'read-pr', 'process-source'].includes(call.operation);
}
function capturedInventory(call: NativeCall, subject: Subject, operation: string) {
  return operation === 'schedule-list' && call.operation === 'schedule-list' && call.capture
    && canonical(call.subject) === canonical(subject);
}
function originalSelection(call: NativeCall) {
  const l = chatLocation(call.subject), transition = readTransition(l, call.selectionId);
  if (transition?.status !== 'committed' || (transition.event as any)?.kind !== 'native-conversation') return false;
  verifyProof(l, (transition.event as any).source);
  return transition.images.some(image => {
    const snapshot = JSON.parse(image.after);
    return canonical(snapshot.subject) === canonical(call.subject)
      && snapshot.nativeConversation?.selectionId === call.selectionId && snapshot.nativeConversation?.sessionId === call.sessionId;
  });
}
function current(call: NativeCall, recovery = false) {
  const c = selected(call.subject);
  if (c.sessionId === call.sessionId && c.selectionId === call.selectionId) return;
  const e = call.effect && readSnapshot(chatLocation(call.subject))?.effects[call.effect.effectId];
  // Explicit selection changes dispatch authority, not the lineage of an
  // already invoked effect. Only that exact original outcome is recoverable.
  if (recovery && call.state !== 'prepared' && mutationCall(call) && e && sameEffect(call, e) && originalSelection(call)) return;
  fail('ASDF_NATIVE_BINDING', 'pending call belongs to the earlier selection; reconcile only its exact original effect/result');
}
function invokedEffectCall(subject: Subject, effect: NonNullable<ActionTicket['effect']>) {
  const dir = join(root(subject), 'calls');
  if (!existsSync(dir)) return null;
  const calls = readdirSync(dir).filter(name => /^[0-9a-f]{64}\.json$/.test(name))
    .map(name => readCall(subject, name.slice(0, -5)))
    .filter(call => call.state !== 'prepared' && mutationCall(call) && call.effect?.effectId === effect.effectId);
  if (calls.length > 1 || calls.some(call => !sameEffect(call, effect))) {
    fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'the original effect/call lineage is ambiguous; controller reconcile before any mutation');
  }
  return calls[0] ?? null;
}
// Validate the discovered wire shape, not a guessed signature. Unknown schema
// assertions are refused rather than silently treated as supported.
export function validateNativeArguments(schema: Record<string, any>, value: unknown, path = 'arguments'): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) fail('ASDF_NATIVE_SCHEMA', 'actual object input schema required');
  const supported = ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'anyOf', 'oneOf',
    'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'not', 'description', 'default', 'title', '$schema'];
  for (const key of Object.keys(schema)) if (!supported.includes(key)) fail('ASDF_NATIVE_SCHEMA', `unsupported discovered schema constraint ${key}`);
  if (schema.anyOf || schema.oneOf) {
    const branches = schema.anyOf ?? schema.oneOf;
    const matches = branches.filter((s: any) => { try { validateNativeArguments(s, value, path); return true; } catch { return false; } });
    if (!matches.length || schema.oneOf && matches.length !== 1) fail('ASDF_NATIVE_SCHEMA', `${path} does not match the discovered alternatives`);
  }
  if (schema.not) {
    let matches = false;
    try { validateNativeArguments(schema.not, value, path); matches = true; } catch { /* excluded branch did not match */ }
    if (matches) fail('ASDF_NATIVE_SCHEMA', `${path} matches an excluded shape`);
  }
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (types.length && !types.some((t: string) => t === type || t === 'integer' && Number.isSafeInteger(value))) fail('ASDF_NATIVE_SCHEMA', `${path} has the wrong wire type`);
  if (schema.enum && !schema.enum.some((v: unknown) => canonical(v) === canonical(value))
    || Object.hasOwn(schema, 'const') && canonical(schema.const) !== canonical(value)) fail('ASDF_NATIVE_SCHEMA', `${path} is not an advertised value`);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (!Object.hasOwn(v, name)) fail('ASDF_NATIVE_SCHEMA', `${path}.${name} is required`);
    for (const [name, item] of Object.entries(v)) {
      if (schema.properties?.[name]) validateNativeArguments(schema.properties[name], item, `${path}.${name}`);
      else if (schema.additionalProperties === false) fail('ASDF_NATIVE_SCHEMA', `${path}.${name} is not advertised`);
      else if (typeof schema.additionalProperties === 'object') validateNativeArguments(schema.additionalProperties, item, `${path}.${name}`);
    }
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail('ASDF_NATIVE_SCHEMA', `${path} has an unsupported array length`);
    if (schema.items) value.forEach((v, n) => validateNativeArguments(schema.items, v, `${path}[${n}]`));
  }
  if (typeof value === 'string' && (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity))
    || typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) fail('ASDF_NATIVE_SCHEMA', `${path} is outside the advertised bounds`);
}
export function registerNativeTools(input: unknown) {
  const v = record(input, ['subject', 'tools'], 'discovered native tools'), subject = parseSubject(v.subject), c = selected(subject);
  if (!Array.isArray(v.tools)) fail('ASDF_NATIVE_SCHEMA', 'actual tool definitions must be an array');
  const ids = new Set<string>();
  for (const t of v.tools as NativeTool[]) {
    record(t, ['id', 'connectionId', 'operation', 'parameters', 'fixed', 'fields', 'fieldFormat', 'assignmentFormats',
      'parent', 'relation', 'relationFormat', 'toolName', 'inputSchema', 'reads'], 'discovered native binding');
    string(t.id, 'opaque capability ID'); string(t.connectionId, 'actual transport ID'); string(t.toolName, 'actual tool name');
    if (ids.has(t.id) || !t.inputSchema || !t.parameters || !t.fixed) fail('ASDF_NATIVE_SCHEMA', 'unique binding and actual wire schema required');
    ids.add(t.id);
    for (const name of [...Object.keys(t.fixed), ...Object.values(t.parameters)]) {
      if (!t.inputSchema.properties?.[name]) fail('ASDF_NATIVE_SCHEMA', `binding argument ${name} is absent from its discovered schema`);
    }
    for (const read of t.reads ?? []) validateNativeArguments(read.inputSchema, read.arguments);
  }
  const value = { schemaVersion: 2, kind: 'native-tool-registry', subject, sessionId: c.sessionId,
    selectionId: c.selectionId, tools: v.tools };
  if (existsSync(registry(subject))) {
    const prior = JSON.parse(readFileSync(registry(subject), 'utf8'));
    if (canonical(prior.tools) !== canonical(v.tools)
      && Object.values(readSnapshot(chatLocation(subject))!.effects).some(e => ['prepared', 'uncertain'].includes(e.status))) {
      fail('ASDF_NATIVE_PENDING', 'an exact native effect is unresolved; reconcile with its original tool binding before replacing discovery');
    }
  }
  atomicJson(registry(subject), value);
  return { registered: v.tools.length, source: fingerprint(registry(subject)), scopeVerified: false, principalVerified: false };
}
export function nativeTools(subject: Subject): NativeTool[] {
  const c = selected(subject);
  if (!existsSync(registry(subject))) fail('ASDF_PROVIDER_CAPABILITY', 'discover/register the actual native tools; local work remains available');
  const r = JSON.parse(readFileSync(registry(subject), 'utf8'));
  if (r.sessionId !== c.sessionId || r.selectionId !== c.selectionId) fail('ASDF_PROVIDER_CAPABILITY', 'rediscover the capabilities of the newly selected native conversation');
  return r.tools;
}
export class NativeToolNeeded extends AsdfError {
  call: NativeCall;
  issue?: string;
  constructor(call: NativeCall) {
    super('ASDF_NATIVE_TOOL_NEEDED', 'Invoke/capture only the exact prepared host call.');
    this.call = call;
  }
}
export function nativeNeeded(error: unknown) {
  return error instanceof NativeToolNeeded ? { status: error.call.state === 'prepared' ? 'tool-needed'
    : error.call.capture ? 'normalization-needed' : 'awaiting-tool-result', call: error.call,
    ...(error.issue ? { issue: error.issue } : {}),
    next: error.call.state === 'prepared' ? 'controller tool-start, then invoke these exact native arguments'
      : error.call.capture ? 'controller tool-submit with the original capture and typed projection' : 'retain/reconcile the original outcome; do not invoke it again' } : null;
}
export function nativeJob(subject: Subject, jobId: string) {
  return join(root(subject), 'jobs', `${hashContent(jobId)}.json`);
}
export function nativeRuntime(subject: Subject, jobId: string, effect?: NonNullable<ActionTicket['effect']>): McpRuntime {
  const tools = nativeTools(subject);
  async function one(tool: NativeTool, args: Record<string, unknown>, operation = tool.operation, mutation = effect): Promise<McpCall> {
    validateNativeArguments(tool.inputSchema, args);
    const c = selected(subject), identity = { subject, selectionId: c.selectionId, jobId, tool, args, operation };
    const prior = mutation && operation === mutation.operation ? invokedEffectCall(subject, mutation) : null;
    let attempt = 0, callId = hashContent(canonical(identity)), retried: string | undefined;
    // A retired read stays as history; the next attempt gets its own call ID.
    while (!prior && existsSync(callPath(subject, callId))) {
      const old = readCall(subject, callId);
      if (!old.retired) break;
      retried = old.retired.reason; attempt += 1;
      callId = hashContent(canonical({ ...identity, attempt }));
    }
    const path = callPath(subject, prior?.callId ?? callId);
    let call: NativeCall = prior ?? (existsSync(path) ? readCall(subject, callId) : { schemaVersion: 2, kind: 'native-tool-call',
      callId, subject, sessionId: c.sessionId, selectionId: c.selectionId, jobId, operation,
      toolName: tool.toolName, arguments: args, tool, state: 'prepared', ...(mutation ? { effect: mutation } : {}),
      ...(attempt ? { attempt } : {}) });
    current(call, true);
    if (prior && (canonical(prior.tool) !== canonical(tool) || canonical(prior.arguments) !== canonical(args))) {
      fail('ASDF_NATIVE_BINDING', 'preserve the original mutation binding; controller reconcile uses an exact readonly lookup, not another create');
    }
    if (!existsSync(path)) {
      const index = activeIndex(c.sessionId);
      let outstanding: { subject: Subject; callId: string }[] = [];
      if (existsSync(index)) {
        const prior = JSON.parse(readFileSync(index, 'utf8'));
        const pending = readCall(prior.subject, prior.callId);
        const rows = (prior.calls ?? [{ subject: prior.subject, callId: prior.callId }]).map((row: any) => ({ row, old: readCall(row.subject, row.callId) }))
          .filter(({ old }: { old: NativeCall }) => old.state !== 'normalized' && !old.retired
            && !retiredSessionRead(old, subject, c.selectionId) && !capturedInventory(old, subject, operation));
        if (pending.state !== 'normalized' && !pending.retired && !READS.includes(pending.operation)
          && !retiredSessionRead(pending, subject, c.selectionId)
          && !capturedInventory(pending, subject, operation)
          && !(pending.effect && mutation?.effectId === pending.effect.effectId
          && jobId.startsWith('reconcile:')) && !(operation === 'schedule-list'
          && ['schedule-create', 'schedule-stop'].includes(pending.operation)
          && canonical(pending.subject) === canonical(subject))) fail('ASDF_NATIVE_PENDING', 'one exact host write outcome is unresolved; capture/normalize/reconcile it before another call');
        // Unfinished writes count against the session limit; the oldest
        // unfinished reads are let go instead, since reading again is harmless.
        const reads = rows.filter(({ old }: { old: NativeCall }) => READS.includes(old.operation)), excess = rows.length - 15;
        if (excess > reads.length) fail('ASDF_NATIVE_PENDING', 'reconcile the selected session unresolved calls before preparing another; unrelated tool results are never scanned');
        const dropped = new Set(reads.slice(0, Math.max(0, excess)));
        outstanding = rows.filter((r: unknown) => !dropped.has(r)).map(({ row }: { row: { subject: Subject; callId: string } }) => row);
      }
      atomicJson(path, call);
      atomicJson(index, { schemaVersion: 2, kind: 'native-pending-index', subject, callId, sessionId: c.sessionId,
        calls: [...outstanding, { subject, callId }] });
    }
    if (!call.normalized && REPEATABLE.includes(call.operation)) {
      const settled = settleRead(call);
      if (typeof settled === 'string') {
        atomicJson(callPath(subject, call.callId), { ...readCall(subject, call.callId), retired: { reason: settled, at: new Date().toISOString() } });
        return one(tool, args, operation, mutation);
      }
      call = settled;
    }
    if (!call.normalized) {
      const needed = new NativeToolNeeded(call);
      if (retried && call.state === 'prepared') needed.issue = retried;
      throw needed;
    }
    const raw = JSON.parse(readFileSync(verifyProof(chatLocation(subject), call.capture!), 'utf8'));
    const normalized = JSON.parse(readFileSync(verifyProof(chatLocation(subject), call.normalized), 'utf8'));
    if (canonical(normalized.capture) !== canonical(call.capture)) fail('ASDF_NATIVE_BINDING', 'normalization lost its original source');
    const returned: McpCall = { ...normalized.value, observedAt: call.observedAt!,
      original: { route: 'postToolUse', payload: raw.payload, capture: call.capture, ...(call.output ? { output: call.output } : {}) } };
    return returned;
  }
  function capturedData(proof: FileProof) {
    const raw = JSON.parse(readFileSync(verifyProof(chatLocation(subject), proof), 'utf8'));
    return decodeNativeResult(resultPayload(readCall(subject, raw.callId), raw.payload)).data;
  }
  return {
    discover: async () => tools.filter(t => !t.operation.startsWith('schedule-') && !['observation', 'read-pr', 'process-source'].includes(t.operation)) as McpCapability[],
    validate(capability, args) {
      const tool = tools.find(t => t.id === capability.id);
      if (!tool || canonical(tool) !== canonical(capability)) fail('ASDF_NATIVE_BINDING', 'selected tool binding changed');
      validateNativeArguments(tool.inputSchema, args);
    },
    async call(capability, args) {
      const tool = tools.find(t => t.id === capability.id);
      if (!tool || canonical(tool) !== canonical(capability)) fail('ASDF_NATIVE_BINDING', 'selected tool binding changed');
      const auxiliary: FileProof[] = [];
      for (const read of tool.reads ?? []) {
        const r = await one({ ...tool, toolName: read.toolName, inputSchema: read.inputSchema }, read.arguments, 'process-source', undefined);
        auxiliary.push((r.original as any).capture);
      }
      const result = await one(tool, args);
      // Supporting reads need no scope proof of their own, but one that names
      // another organization or project than the main read is not used.
      for (const proof of auxiliary) {
        const data = capturedData(proof);
        if (sourceOrgs(data).some(org => org !== result.connection?.org) || projectConflict(sourceScope(data), result.scope?.project)) {
          fail('ASDF_PROVIDER_SCOPE', 'a supporting read returned another organization or project than the selected one; nothing was inferred from it');
        }
      }
      if (auxiliary.length) (result.original as any).sources = auxiliary;
      return result;
    },
    normalize: (_capability, call) => call.result,
  };
}
// A captured read either completes (supporting reads need no projection), waits
// for the conductor's projection, or is unusable: the returned reason retires
// it so the same read is invoked again under a new call ID.
function settleRead(call: NativeCall): NativeCall | string {
  if (call.state === 'prepared') return call;
  if (call.state === 'invoked') return 'The host result for this read was not captured, so it is read again.';
  const raw = JSON.parse(readFileSync(verifyProof(chatLocation(call.subject), call.capture!), 'utf8'));
  let kept = call;
  try {
    const output = retainOutput(call, raw.payload);
    if (output && !call.output) atomicJson(callPath(call.subject, call.callId), kept = { ...call, ...output });
  } catch (error) {
    if (error instanceof AsdfError && error.code === 'ASDF_NATIVE_OUTPUT_UNAVAILABLE') return error.message;
    throw error;
  }
  const decoded = decodeNativeResult(resultPayload(kept, raw.payload));
  if (decoded.outcome !== 'success') return `The read did not succeed${decoded.issue ? ` (${decoded.issue})` : ''}, so it is read again.`;
  return kept.operation === 'process-source' ? completeSupportingRead(kept) : kept;
}
// A supporting read's original capture is the evidence its main read cites.
function completeSupportingRead(call: NativeCall): NativeCall {
  const path = callPath(call.subject, call.callId).replace(/\.json$/, '.normalized.json');
  if (!existsSync(path)) atomicJson(path, { schemaVersion: 2, kind: 'native-tool-normalization', subject: call.subject,
    callId: call.callId, capture: call.capture, value: { supporting: true } });
  const done: NativeCall = { ...call, state: 'normalized', normalized: fingerprint(path) };
  atomicJson(callPath(call.subject, call.callId), done);
  return done;
}
export function nativeToolState(input: unknown) {
  const v = record(input, ['subject', 'callId'], 'native call selection'), subject = parseSubject(v.subject);
  const call = readCall(subject, v.callId);
  current(call, true);
  return call;
}
export function startNativeTool(input: unknown) {
  const call = nativeToolState(input), path = callPath(call.subject, call.callId);
  return withDirectoryGuard(mutationCall(call) ? join(root(call.subject), `effect-${hashContent(call.effect!.effectId)}.guard`) : `${path}.guard`, () => {
    const fresh = readCall(call.subject, call.callId);
    current(fresh);
    if (fresh.state !== 'prepared') fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'this exact host call may have run; retain/reconcile its original outcome, never invoke twice');
    if (call.effect && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'].includes(call.operation)) {
      const e = readSnapshot(chatLocation(call.subject))?.effects[call.effect.effectId];
      if (!e || e.actionId !== call.effect.actionId || !['prepared', 'uncertain'].includes(e.status)) fail('ASDF_ENGINE_EFFECT', 'start the exact engine effect before the real mutation');
      const original = invokedEffectCall(call.subject, e);
      if (mutationCall(call) && original) fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'this exact effect already has an invoked native call; controller reconcile, never create again after handoff');
    }
    if (call.operation === 'schedule-create' || call.operation === 'schedule-stop') validateNativeScheduleCall(call);
    atomicJson(path, { ...fresh, state: 'invoked' });
    return { status: 'invoke-once', callId: call.callId, toolName: call.toolName, arguments: call.arguments };
  });
}
export function nativeResultData(payload: any): unknown {
  return decodeNativeResult(payload).data;
}
export interface NativeResult {
  data: unknown; outcome: 'success' | 'failed' | 'unknown'; issue: string | null;
}
// Decode only declared transport containers. JSON in prose and arbitrary nested
// objects are not additional result lanes.
export function decodeNativeResult(payload: any): NativeResult {
  const result = payload?.toolResult;
  let data = result?.textResultForLlm;
  let outcome: NativeResult['outcome'] = result?.resultType === 'success' ? 'success' : 'unknown';
  let issue: string | null = null;
  if (payload?.error !== undefined) outcome = 'failed';
  if (typeof data === 'string') {
    if (savedOutputSource(data)) {
      issue = 'The host saved this large result to a file that ASDF has not retained; its preview is not the result.'; data = undefined;
    } else try { data = JSON.parse(data); } catch { issue = 'The original result has no structured JSON projection.'; }
  }
  if (data && typeof data === 'object' && !Array.isArray(data)
    && (Object.hasOwn(data, 'structuredContent') || Array.isArray(data.content))) {
    if (data.isError === true) outcome = 'failed';
    const candidates: unknown[] = [];
    if (Object.hasOwn(data, 'structuredContent')) candidates.push(data.structuredContent);
    for (const content of Array.isArray(data.content) ? data.content : []) {
      if (content?.type !== 'text' || typeof content.text !== 'string') continue;
      try { candidates.push(JSON.parse(content.text)); } catch { /* prose is not a structured result */ }
    }
    if (!candidates.length || candidates.some(c => !c || typeof c !== 'object')) {
      issue = 'The MCP result has no supported structured projection.'; data = undefined;
    } else if (candidates.some(c => canonical(c) !== canonical(candidates[0]))) {
      issue = 'The original structured result lanes disagree; reconcile without choosing one.'; data = undefined;
    } else data = candidates[0];
  }
  if (!data || typeof data !== 'object') issue ??= 'The original result is missing or unstructured.';
  if ((data as any)?.error !== undefined || (data as any)?.data?.error !== undefined) outcome = 'failed';
  return { data, outcome, issue };
}
function resultBody(data: any): any {
  return data && typeof data === 'object' && Object.hasOwn(data, 'data') ? data.data : data;
}
function resultRows(data: any): any[] {
  const body = resultBody(data);
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.value)) return body.value;
  if (Array.isArray(body?.workItems)) return body.workItems;
  return [];
}
function resultEntity(data: any): any {
  const body = resultBody(data);
  return body?.outcome ? body.result : body?.item ?? body;
}
function itemUrlId(text: unknown): number | undefined {
  if (typeof text !== 'string') return undefined;
  try {
    const url = new URL(text);
    if (url.hostname.toLowerCase() !== 'dev.azure.com' && !url.hostname.toLowerCase().endsWith('.visualstudio.com')) return undefined;
    const id = Number(url.pathname.match(/\/_apis\/wit\/workItems\/([1-9]\d*)$/i)?.[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  } catch { return undefined; }
}
function parentIdentity(entity: any): number | null | undefined {
  if (Object.hasOwn(entity ?? {}, 'parentId')) return entity.parentId;
  const field = entity?.fields?.['System.Parent'];
  if (Number.isSafeInteger(field) && field > 0) return field;
  if (!Array.isArray(entity?.relations)) return undefined;
  const parents = entity.relations.filter((r: any) => r?.rel === 'System.LinkTypes.Hierarchy-Reverse');
  if (!parents.length) return null;
  if (parents.length !== 1) return undefined;
  return itemUrlId(parents[0].url);
}
function identityIds(call: NativeCall, data: any): number[] {
  if (call.operation === 'schedule-create') return schedulerIds(data);
  const body = resultBody(data), entity = resultEntity(data);
  const pr = ['create-pr', 'merge-pr', 'read-pr'].includes(call.operation)
    || call.operation === 'read-effect' && ['create-pr', 'merge-pr'].includes(call.effect?.operation ?? '');
  if (!['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr', 'read-effect', 'read-pr'].includes(call.operation)) return [];
  const candidates = pr ? [data?.pullRequestId, data?.id, body?.returnedId, body?.pullRequestId, entity?.pullRequestId, entity?.id]
    : [data?.id, data?.returnedId, body?.returnedId, entity?.id];
  return [...new Set(candidates.filter(id => Number.isSafeInteger(id) && id > 0))] as number[];
}
function resultUrls(data: any): string[] {
  const nodes = [data, resultBody(data), resultEntity(data), ...resultRows(data)];
  return [...new Set(nodes.flatMap(node => [
    node?.url, node?._links?.self?.href, node?._links?.web?.href,
    ...(Array.isArray(node?.relations) ? node.relations.map((r: any) => r?.url) : []),
  ]).filter(u => typeof u === 'string'))] as string[];
}
function entitySelfUrls(data: any): string[] {
  const nodes = [data, resultBody(data), resultEntity(data), ...resultRows(data)];
  return [...new Set(nodes.flatMap(node => [node?.url, node?._links?.self?.href])
    .filter(url => typeof url === 'string'))] as string[];
}
function ownUrlScope(data: any) {
  return entitySelfUrls(data).flatMap(text => {
    try { return [adoUrl(text)]; } catch { return []; }
  });
}
function sourceOrgs(data: any): string[] {
  const nodes = [data, resultBody(data), resultEntity(data), ...resultRows(data)];
  const found = nodes.flatMap(node => [node?.connection?.org, node?.org, node?.scope?.org, node?.repository?.org])
    .filter(org => typeof org === 'string');
  found.push(...ownUrlScope(data).map(url => url.org));
  return [...new Set(found)];
}
const projectGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function sourceScope(data: any) {
  const nodes = [data, resultBody(data), resultEntity(data), ...resultRows(data)];
  const projects = nodes.flatMap(node => [node?.project?.name, node?.fields?.['System.TeamProject'],
    node?.repository?.project?.name]).filter(project => typeof project === 'string');
  const projectIds = nodes.flatMap(node => [node?.projectId, node?.project?.id, node?.repository?.project?.id])
    .filter(id => typeof id === 'string');
  const selectors = nodes.flatMap(node => [node?.project, node?.scope?.project, node?.repository?.project])
    .filter(project => typeof project === 'string');
  const teams = nodes.flatMap(node => [typeof node?.team === 'string' ? node.team : node?.team?.name,
    node?.scope?.scope?.kind === 'team' ? node.scope.scope.team : undefined]).filter(team => typeof team === 'string');
  for (const url of ownUrlScope(data)) if (url.parts[0] && !url.parts[0].startsWith('_')) selectors.push(url.parts[0]);
  for (const selector of selectors) {
    if (projectGuid.test(selector)) projectIds.push(selector);
    else projects.push(selector);
  }
  return { projects: [...new Set(projects)], projectIds: [...new Set(projectIds)], teams: [...new Set(teams)] };
}
function projectConflict(source: ReturnType<typeof sourceScope>, wanted: unknown) {
  if (source.projects.length > 1 || source.projectIds.length > 1) return true;
  if (typeof wanted !== 'string') return false;
  if (source.projects.includes(wanted) || source.projectIds.includes(wanted)) return false;
  // A GUID alone does not contradict (or establish) a human project name.
  return typeof wanted === 'string' && (projectGuid.test(wanted) ? source.projectIds.length > 0 : source.projects.length > 0);
}
function verifiedProject(source: ReturnType<typeof sourceScope>, wanted: unknown) {
  return typeof wanted === 'string'
    && (source.projects.includes(wanted) || source.projectIds.includes(wanted)) && !projectConflict(source, wanted);
}
function validateProjection(call: NativeCall, decoded: NativeResult, value: any) {
  const reject = (message: string): never => fail('ASDF_PROVIDER_NORMALIZATION', message);
  const proposed = value.result, data = decoded.data, body = resultBody(data), entity = resultEntity(data);
  if (decoded.issue) reject(decoded.issue);
  if (decoded.outcome !== 'success' && proposed?.outcome !== 'uncertain') {
    reject('The original failed/unknown tool outcome cannot become success or proof of not-applied.');
  }
  if (body?.outcome && proposed?.outcome !== body.outcome) reject('Preserve the original partial operation outcome.');
  if (['observation', 'read-pr'].includes(call.operation) && body?.complete === false && proposed?.complete !== false) {
    reject('An explicitly incomplete original provider read cannot become a completed watch refresh.');
  }
  const ids = identityIds(call, data);
  const actualId = ids.length === 1 ? ids[0] : null;
  if (ids.length > 1) reject('Original operation identities disagree; reconcile without selecting an arbitrary ID.');
  const normalized = resultEntity(proposed);
  const proposedIds = identityIds(call, proposed);
  if (proposedIds.some(id => id !== actualId)) reject('Every projected operation ID must equal the original returned identity.');
  if (sourceOrgs(proposed).some(org => !sourceOrgs(data).includes(org))) {
    reject('The projected entity organization differs from its actual original scope.');
  }
  const reference = proposed?.assignedIdentity ?? normalized?.assignedIdentity;
  if (reference !== undefined) {
    const actual = [data, body, entity].map(node => node?.assignedIdentity).filter(r => r !== undefined);
    const wire = entity?.fields?.['System.AssignedTo'];
    if (!actual.some(r => canonical(r) === canonical(reference))
      && !(reference.scheme === 'ado-subject-descriptor' && typeof wire?.descriptor === 'string' && reference.id === wire.descriptor)
      && !(reference.scheme === 'ado-identity-id' && typeof wire?.id === 'string' && reference.id === wire.id)) {
      reject('The assigned immutable identity must be observed on the original returned entity.');
    }
  }
  const numeric = proposed?.returnedId ?? normalized?.id;
  if (numeric !== undefined && numeric !== null && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr', 'read-effect', 'read-pr'].includes(call.operation)
    && numeric !== actualId) reject('Normalized identity is unsupported by the actual operation result.');
  if (call.returnedId !== null && call.returnedId !== undefined && numeric !== call.returnedId) {
    reject('Preserve the actual retained returned ID even when normalization is uncertain.');
  }
  if (['items', 'page'].includes(call.operation)) {
    const rows = resultRows(data);
    const requested = call.tool.parameters.id && call.arguments[call.tool.parameters.id];
    if (call.operation === 'items' && Number.isSafeInteger(requested)) {
      const selfIds = [data as any, body].map(node => itemUrlId(node?.url)).filter(id => id !== undefined);
      if (selfIds.some(id => id !== requested)
        || proposed?.url !== undefined && itemUrlId(proposed.url) !== requested) {
        reject('The parent URL must identify the exact selected provider item, not another entity or collection.');
      }
    }
    for (const row of resultRows(proposed)) {
      const actual = rows.filter(r => r?.id === row?.id);
      if (actual.length !== 1 || row.org && actual[0].org && row.org !== actual[0].org
        || row.parentId !== undefined && row.parentId !== parentIdentity(actual[0])
        || itemUrlId(row.url) !== undefined && itemUrlId(row.url) !== row.id) {
        reject('Each selected item and parent identity must come from its exact original row.');
      }
    }
  }
  for (const url of resultUrls(proposed)) if (!resultUrls(data).includes(url)) {
    reject('Use the actual returned relation URL; do not construct it from desired scope.');
  }
  if (normalized?.parentId !== undefined && !['items', 'page'].includes(call.operation)
    && normalized.parentId !== parentIdentity(entity)) reject('The parent identity differs from the original operation result.');
  if (call.operation === 'current-user') {
    if (!body || proposed?.scheme !== body.scheme || proposed?.id !== body.id
      || canonical(proposed?.assignment) !== canonical(body.assignment)) {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'Use the exact actual current principal and its observed assignment mapping.');
    }
  }
}
export function consumeNativeHostCall(subject: Subject, id: string) {
  const call = readCall(subject, id); current(call);
  if (!call.capture || !call.operation.startsWith('schedule-')) fail('ASDF_NATIVE_BINDING', 'use the actual original scheduler call capture');
  const raw = JSON.parse(readFileSync(verifyProof(chatLocation(subject), call.capture), 'utf8'));
  const decoded = decodeNativeResult(resultPayload(call, raw.payload));
  if (call.normalized) {
    const prior = JSON.parse(readFileSync(verifyProof(chatLocation(subject), call.normalized), 'utf8'));
    if (canonical(prior.capture) !== canonical(call.capture)) fail('ASDF_NATIVE_BINDING', 'scheduler normalization lost its original capture');
    const cached = decodeNativeResult({ ...raw.payload,
      toolResult: { ...raw.payload.toolResult, textResultForLlm: prior.value.result } });
    const rawProjection = !cached.issue && canonical(cached.data) === canonical(decoded.data);
    return { result: schedulerProjection(call, decoded, rawProjection ? undefined : prior.value.result),
      capture: call.capture, decoded };
  }
  let result;
  try { result = schedulerProjection(call, decoded); }
  catch (error) {
    if (!(error instanceof AsdfError)) throw error;
    const needed = new NativeToolNeeded(call); needed.issue = error.message; throw needed;
  }
  const proof = saveNative(subject, `calls/${id}.normalized.json`, { schemaVersion: 2, kind: 'native-tool-normalization',
    subject, callId: id, capture: call.capture, value: { result } });
  atomicJson(callPath(subject, id), { ...call, state: 'normalized', normalized: proof });
  return { result, capture: call.capture, decoded };
}
export function submitNativeTool(input: unknown) {
  const v = record(input, ['subject', 'callId', 'capture', 'value'], 'typed native normalization'), subject = parseSubject(v.subject);
  let call = readCall(subject, v.callId); current(call, true);
  const capture = parseProof(v.capture), l = chatLocation(subject);
  if (!call.capture || canonical(call.capture) !== canonical(capture)) fail('ASDF_NATIVE_BINDING', 'submit the original capture of this exact pending call');
  const raw = JSON.parse(readFileSync(verifyProof(l, capture), 'utf8'));
  const output = retainOutput(call, raw.payload);
  if (output && !call.output) atomicJson(callPath(subject, call.callId), call = { ...call, ...output });
  if (call.operation === 'process-source') {
    const settled = settleRead(call);
    if (typeof settled === 'string') fail('ASDF_NATIVE_READ_REPEAT', `${settled} Repeat the operation; it prepares the read again.`);
    return { status: 'normalized', callId: call.callId, source: settled.normalized, original: capture };
  }
  const value = record(v.value, ['connection', 'scope', 'result'], 'actual scoped native result'), decoded = decodeNativeResult(resultPayload(call, raw.payload)), data = decoded.data;
  if (call.operation.startsWith('schedule-')) {
    if (value.connection !== undefined || value.scope !== undefined) fail('ASDF_LIVE_INVALID', 'session scheduler projections do not claim provider scope');
    schedulerProjection(call, decoded, value.result);
  } else {
    validateProjection(call, decoded, value);
    const actualScope = sourceScope(data), orgs = sourceOrgs(data), org = value.connection?.org;
    const team = value.scope?.scope?.kind === 'team' ? value.scope.scope.team : undefined;
    if (value.connection?.id !== call.tool.connectionId || typeof org !== 'string' || value.scope?.org !== org
      || orgs.some(found => found !== org) || projectConflict(actualScope, value.scope?.project)
      || team !== undefined && actualScope.teams.length > 0 && !actualScope.teams.includes(team)) {
      fail('ASDF_PROVIDER_SCOPE_UNVERIFIED', 'the result belongs to another transport, organization, project or team than the one selected; nothing was inferred from it');
    }
    if (SCOPE_PROVEN.includes(call.operation) && (!orgs.includes(org) || !verifiedProject(actualScope, value.scope?.project)
      || team !== undefined && !actualScope.teams.includes(team))) {
      fail('ASDF_PROVIDER_SCOPE_UNVERIFIED', 'positive organization/project/team evidence must come from the original result, not tool registration or desired arguments');
    }
  }
  const path = callPath(subject, call.callId).replace('.json', '.normalized.json');
  const body = { schemaVersion: 2, kind: 'native-tool-normalization', subject, callId: call.callId, capture, value };
  if (existsSync(path) && canonical(JSON.parse(readFileSync(path, 'utf8'))) !== canonical(body)) fail('ASDF_NATIVE_REPLAY', 'original normalization is immutable; reconcile with a new exact read');
  if (!existsSync(path)) atomicJson(path, body);
  atomicJson(callPath(subject, call.callId), { ...call, state: 'normalized', normalized: fingerprint(path) });
  return { status: 'normalized', callId: call.callId, source: fingerprint(path), original: capture };
}
export function captureNativeTool(input: unknown): { proof: FileProof } | null {
  const v = input as any;
  if (!v || v.agentId || v.parentAgentId || typeof v.sessionId !== 'string') return null;
  const selected = selectedConversation(v.sessionId), index = selected && activeIndex(v.sessionId);
  if (!index || !existsSync(index)) return null;
  const pending = JSON.parse(readFileSync(index, 'utf8'));
  let args = v.toolArgs;
  try { if (typeof args === 'string') args = JSON.parse(args); } catch { return null; }
  const candidates = (pending.calls ?? [{ subject: pending.subject, callId: pending.callId }])
    .filter((row: any) => canonical(row.subject) === canonical(selected!.location.subject))
    .map((row: any) => readCall(row.subject, row.callId))
    .filter((call: NativeCall) => !call.retired && call.selectionId === selected!.selected.selectionId
      && v.toolName === call.toolName && canonical(args) === canonical(call.arguments));
  if (!candidates.length) return null;
  // Several jobs may read with identical arguments; the result belongs to the
  // one actually invoked.
  const invoked = candidates.filter((call: NativeCall) => call.state === 'invoked');
  const chosen = invoked.length ? invoked : candidates;
  if (chosen.length !== 1) fail('ASDF_NATIVE_BINDING', 'several outstanding calls have identical wire arguments; reconcile their original outcomes without guessing call identity');
  const call = chosen[0] as NativeCall;
  current(call);
  const path = callPath(call.subject, call.callId).replace('.json', '.capture.json');
  return withDirectoryGuard(`${path}.guard`, () => {
    const fresh = readCall(call.subject, call.callId);
    if (fresh.state === 'prepared') fail('ASDF_NATIVE_BINDING', 'register exact invocation with tool-start before using the host tool');
    const body = { schemaVersion: 2, kind: 'native-tool-capture', observerId: call.callId, subject: call.subject,
      callId: call.callId, callIdSource: 'observer', payload: input };
    if (existsSync(path)) {
      if (canonical(JSON.parse(readFileSync(path, 'utf8'))) !== canonical(body)) fail('ASDF_NATIVE_REPLAY', 'another result cannot replace the original host capture');
      return { proof: fingerprint(path) };
    }
    atomicJson(path, body);
    const proof = fingerprint(path);
    // The host may delete its temp file later; keep the whole result now. A
    // failure here is settled when the call is next used, never at capture.
    let output: ReturnType<typeof retainOutput> = null;
    try { output = retainOutput(fresh, v); } catch (error) { if (!(error instanceof AsdfError)) throw error; }
    const kept: NativeCall = { ...fresh, ...(output ?? {}) }, data = nativeResultData(resultPayload(kept, v)) as any;
    const ids = identityIds(call, data), returnedId = ids.length === 1 ? ids[0] : null;
    const observedAt = new Date(v.timestamp).toISOString();
    atomicJson(callPath(call.subject, call.callId), { ...kept, state: 'captured', capture: proof, observedAt, returnedId });
    if (call.effect && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'].includes(call.operation)) {
      retainNativeEffectIdentity(call, proof, returnedId, observedAt, data);
    }
    return { proof };
  });
}
function retainNativeEffectIdentity(call: NativeCall, original: FileProof, returnedId: number | null, observedAt: string, data: unknown) {
  const e = call.effect!, l = chatLocation(call.subject), s = readSnapshot(l)!;
  const wanted = e.target.org ?? (e.target.repository as any)?.org;
  const wantedProject = e.target.project ?? (e.target.repository as any)?.project;
  const source = callPath(call.subject, call.callId).replace('.json', '.uncertain.json');
  atomicJson(source, { schemaVersion: 2, kind: 'effect-observation', subject: call.subject, effectId: e.effectId,
    operation: e.operation, outcome: 'uncertain', returnedId,
    result: { scopeMismatch: sourceOrgs(data).some(org => org !== wanted) || projectConflict(sourceScope(data), wantedProject),
      failure: { code: 'ASDF_NATIVE_NORMALIZATION_PENDING', message: 'Original result retained; typed normalization or exact reconciliation is pending.', original } },
    source: { kind: 'provider-result', id: call.callId, observedAt, complete: true } });
  const event = { schemaVersion: 2, eventId: `native-returned-${call.callId}`, subject: call.subject, expectedRevision: s.revision,
    graphHash: graphHash(s.plan), stageId: e.stageId, attemptId: e.attemptId, actionId: e.actionId,
    kind: 'effect-result', effectId: e.effectId, outcome: 'uncertain', returnedId, source: fingerprint(source) };
  const result = runEngine(['report', '-File', saveNative(l.subject, `${call.callId}.uncertain.event.json`, event).path]);
  if (result.exitCode) throw Object.assign(new Error(result.output), JSON.parse(result.output));
}
export function saveNative(subject: Subject, name: string, body: unknown) {
  const path = join(root(subject), name);
  atomicJson(path, body); return fingerprint(path);
}
