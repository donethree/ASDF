// The parent agent calls its discovered host tools. This module binds only the
// selected pending call and retains the original hook payload before projection.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, atomicText, inside, withDirectoryGuard } from './localState.ts';
import { chatLocation, selectedConversation } from './engineNativeChat.ts';
import { enginePath, readSnapshot } from './engineStore.ts';
import { fingerprint, verifyProof } from './engineEvidence.ts';
import { canonical, hashContent } from './harness.ts';
import { contextPath } from './settings.ts';
import { record, parseSubject, string, type Subject, type FileProof, type ActionTicket } from './engineTypes.ts';
import { fail, AsdfError, isObject } from './util.ts';
import { runEngine } from './engine.ts';
import { graphHash } from './engineTransitions.ts';
import type { McpCapability, McpRuntime, McpCall } from './providerBridge.ts';
import { validateProviderTarget } from './providerBridge.ts';
import { validateNativeScheduleCall } from './nativeScheduler.ts';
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
const READS: readonly string[] = ['process', 'page', 'items', 'current-user', 'read-effect', 'pr-target', 'observation', 'read-pr', 'process-source', 'schedule-list'];
function pick(value: unknown, keys: readonly string[], label: string): Record<string, any> {
  if (!isObject(value)) fail('ASDF_NATIVE_SCHEMA', `${label} needs an object; read the tool information again`);
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}
function root(subject: Subject) { return enginePath(chatLocation(subject), 'engine', 'native-tools'); }
function registry(subject: Subject) { return join(root(subject), 'tools.json'); }
function callPath(subject: Subject, callId: string) {
  if (!/^[0-9a-f]{64}$/.test(callId)) fail('ASDF_NATIVE_BINDING', 'choose a prepared call ID before reading or writing its result');
  return enginePath(chatLocation(subject), 'engine', 'native-tools', 'calls', `${callId}.json`);
}
function savedResult(text: string): unknown {
  try { return JSON.parse(text); }
  catch { fail('ASDF_NATIVE_OUTPUT_UNAVAILABLE', 'The saved tool result is not valid JSON. Read it again; if the call changed provider data, reconcile its outcome before another write.'); }
}
function savedText(source: string): string {
  let text: string;
  try { text = readSavedOutput(source).toString('utf8'); }
  catch { fail('ASDF_NATIVE_OUTPUT_UNAVAILABLE', 'The saved tool result is unavailable. Read it again; if the call changed provider data, reconcile its outcome before another write.'); }
  savedResult(text);
  return text;
}
// Copy the host's saved large result beside the original capture, once. The
// capture itself is never rewritten.
function retainOutput(call: NativeCall, payload: any): Pick<NativeCall, 'output' | 'outputSource'> | null {
  if (call.output) return { output: call.output, outputSource: call.outputSource };
  const source = savedOutputSource(payload?.toolResult?.textResultForLlm);
  if (!source) return null;
  const path = callPath(call.subject, call.callId).replace(/\.json$/, '.output.txt');
  const text = existsSync(path) ? readFileSync(path, 'utf8') : savedText(source);
  savedResult(text);
  if (!existsSync(path)) atomicText(path, text);
  return { output: fingerprint(path), outputSource: source };
}
function resultPayload(call: NativeCall, payload: any) {
  if (!call.output) return payload;
  let text: string;
  try { text = readFileSync(verifyProof(chatLocation(call.subject), call.output), 'utf8'); }
  catch { fail('ASDF_NATIVE_OUTPUT_UNAVAILABLE', 'The saved tool result is unavailable. Read it again; if the call changed provider data, reconcile its outcome before another write.'); }
  savedResult(text);
  return { ...payload, toolResult: { ...payload?.toolResult, textResultForLlm: text } };
}
function captured(call: NativeCall): any {
  if (!call.capture) return null;
  try { return JSON.parse(readFileSync(verifyProof(chatLocation(call.subject), call.capture), 'utf8')); }
  catch { return null; }
}
function activeIndex(sessionId: string) {
  return join(contextPath(), 'host-captures', 'native-tools', `${hashContent(sessionId)}.json`);
}
function selected(subject: Subject) {
  const c = readSnapshot(chatLocation(subject))?.nativeConversation;
  if (!c?.sessionId) fail('ASDF_NATIVE_BINDING', 'select this request or work in a conversation before using its host tools');
  return c;
}
function readCall(subject: Subject, id: string): NativeCall {
  const call = JSON.parse(readFileSync(callPath(subject, id), 'utf8')) as NativeCall;
  if (call.callId !== id || canonical(call.subject) !== canonical(subject)
    || call.effect && canonical(call.effect.subject) !== canonical(subject)) {
    fail('ASDF_NATIVE_BINDING', 'this call belongs to another request or work item; choose the call for the selected work');
  }
  return call;
}
function sameEffect(call: NativeCall, effect: NonNullable<ActionTicket['effect']>) {
  return call.effect && ['effectId', 'subject', 'operation']
    .every(key => canonical((call.effect as any)[key]) === canonical((effect as any)[key]));
}
function mutationCall(call: NativeCall) {
  return call.effect?.operation === call.operation && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'].includes(call.operation);
}
function retiredSessionRead(call: NativeCall, subject: Subject, selectionId: string) {
  return canonical(call.subject) === canonical(subject) && call.selectionId !== selectionId
    && ['schedule-list', 'observation', 'read-pr', 'process-source'].includes(call.operation);
}
function capturedInventory(call: NativeCall, subject: Subject, operation: string) {
  return operation === 'schedule-list' && call.operation === 'schedule-list' && call.capture
    && canonical(call.subject) === canonical(subject);
}
function invokedEffectCall(subject: Subject, effect: NonNullable<ActionTicket['effect']>) {
  const dir = join(root(subject), 'calls');
  if (!existsSync(dir)) return null;
  const calls = readdirSync(dir).filter(name => /^[0-9a-f]{64}\.json$/.test(name))
    .map(name => readCall(subject, name.slice(0, -5)))
    .filter(call => call.state !== 'prepared' && mutationCall(call) && call.effect?.effectId === effect.effectId);
  if (calls.length > 1 || calls.some(call => !sameEffect(call, effect))) {
    fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'this write may already have run more than once; reconcile its outcome before another write');
  }
  return calls[0] ?? null;
}
// The host remains responsible for schema constraints this validator does not interpret.
export function validateNativeArguments(schema: Record<string, any>, value: unknown, path = 'arguments'): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) fail('ASDF_NATIVE_SCHEMA', 'the tool needs an object input schema; discover its input fields again');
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
  if (!Array.isArray(v.tools)) fail('ASDF_NATIVE_SCHEMA', 'tool definitions need a list; discover the available tools again');
  const ids = new Set<string>();
  const tools = v.tools.map((value: unknown) => pick(value, ['id', 'connectionId', 'operation', 'parameters', 'fixed', 'fields', 'fieldFormat', 'assignmentFormats',
    'parent', 'relation', 'relationFormat', 'toolName', 'inputSchema', 'reads'], 'discovered native binding') as NativeTool);
  for (const t of tools) {
    string(t.id, 'capability ID'); string(t.connectionId, 'connection ID'); string(t.toolName, 'tool name');
    if (ids.has(t.id) || !t.inputSchema || !t.parameters || !t.fixed) fail('ASDF_NATIVE_SCHEMA', 'each tool needs a different ID and an input schema; discover its input fields again');
    ids.add(t.id);
    for (const name of [...Object.keys(t.fixed), ...Object.values(t.parameters)]) {
      if (!t.inputSchema.properties?.[name]) fail('ASDF_NATIVE_SCHEMA', `binding argument ${name} is absent from its discovered schema`);
    }
    for (const read of t.reads ?? []) validateNativeArguments(read.inputSchema, read.arguments);
  }
  const value = { schemaVersion: 2, kind: 'native-tool-registry', subject, sessionId: c.sessionId,
    selectionId: c.selectionId, tools };
  if (existsSync(registry(subject))) {
    const prior = JSON.parse(readFileSync(registry(subject), 'utf8'));
    for (const effect of Object.values(readSnapshot(chatLocation(subject))!.effects).filter(e => ['prepared', 'uncertain'].includes(e.status))) {
      const call = invokedEffectCall(subject, effect);
      if (call && (prior.tools as NativeTool[]).some(t => t.id === call.tool.id)
        && !tools.some(t => t.id === call.tool.id && t.toolName === call.toolName && t.operation === call.operation)) {
        fail('ASDF_NATIVE_PENDING', 'a provider write is unresolved; reconcile its outcome before replacing its tool binding');
      }
    }
  }
  atomicJson(registry(subject), value);
  return { registered: v.tools.length, source: fingerprint(registry(subject)), scopeVerified: false, principalVerified: false };
}
export function nativeTools(subject: Subject): NativeTool[] {
  if (!existsSync(registry(subject))) fail('ASDF_PROVIDER_CAPABILITY', 'discover and register the host tools; local work remains available');
  const r = JSON.parse(readFileSync(registry(subject), 'utf8'));
  return r.tools;
}
export class NativeToolNeeded extends AsdfError {
  call: NativeCall;
  issue?: string;
  constructor(call: NativeCall) {
    super('ASDF_NATIVE_TOOL_NEEDED', 'Run the prepared host call, then record its result.');
    this.call = call;
  }
}
export function nativeNeeded(error: unknown) {
  return error instanceof NativeToolNeeded ? { status: error.call.state === 'prepared' ? 'tool-needed'
    : error.call.capture ? 'normalization-needed' : 'awaiting-tool-result', call: error.call,
    ...(error.issue ? { issue: error.issue } : {}),
    next: error.call.state === 'prepared' ? 'controller tool-start, then run the prepared call'
      : error.call.capture ? 'controller tool-submit with the result'
        : READS.includes(error.call.operation) ? 'repeat the read to prepare another attempt'
          : 'reconcile the write’s outcome; do not run it again' } : null;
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
    if (prior && (prior.toolName !== tool.toolName || canonical(prior.arguments) !== canonical(args))) {
      fail('ASDF_NATIVE_BINDING', 'this write has already been invoked; reconcile its outcome instead of changing and repeating it');
    }
    if (!existsSync(path)) {
      const index = activeIndex(c.sessionId);
      let outstanding: { subject: Subject; callId: string }[] = [];
      if (existsSync(index)) {
        const prior = JSON.parse(readFileSync(index, 'utf8'));
        const rows = (prior.calls ?? [{ subject: prior.subject, callId: prior.callId }]).map((row: any) => ({ row, old: readCall(row.subject, row.callId) }))
          .filter(({ old }: { old: NativeCall }) => old.state !== 'normalized' && !old.retired
            && !retiredSessionRead(old, subject, c.selectionId) && !capturedInventory(old, subject, operation));
        if (!READS.includes(operation) && rows.some(({ old }: { old: NativeCall }) => old.state !== 'prepared'
          && !READS.includes(old.operation) && !(old.effect && mutation?.effectId === old.effect.effectId && jobId.startsWith('reconcile:')))) {
          fail('ASDF_NATIVE_PENDING', 'a provider write is unresolved; read or reconcile its outcome before another write');
        }
        // Unfinished writes count against the session limit; the oldest
        // unfinished reads are let go instead, since reading again is harmless.
        const reads = rows.filter(({ old }: { old: NativeCall }) => READS.includes(old.operation)), excess = rows.length - 15;
        const dropped = new Set(reads.slice(0, Math.max(0, excess)));
        outstanding = rows.filter((r: unknown) => !dropped.has(r)).map(({ row }: { row: { subject: Subject; callId: string } }) => row);
      }
      atomicJson(path, call);
      atomicJson(index, { schemaVersion: 2, kind: 'native-pending-index', subject, callId, sessionId: c.sessionId,
        calls: [...outstanding, { subject, callId }] });
    }
    if (!call.normalized && READS.includes(call.operation)) {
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
    const raw = captured(call);
    const normalized = JSON.parse(readFileSync(verifyProof(chatLocation(subject), call.normalized), 'utf8'));
    const returned: McpCall = { ...normalized.value, observedAt: call.observedAt ?? new Date().toISOString(),
      original: { route: call.capture ? 'postToolUse' : 'projection', payload: raw?.payload ?? null,
        capture: call.capture ?? call.normalized, ...(call.output ? { output: call.output } : {}) } };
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
      if (!tool) fail('ASDF_NATIVE_BINDING', 'the selected tool is unavailable; discover the tool for this operation again');
      validateNativeArguments(tool.inputSchema, args);
    },
    async call(capability, args) {
      const tool = tools.find(t => t.id === capability.id);
      if (!tool) fail('ASDF_NATIVE_BINDING', 'the selected tool is unavailable; discover the tool for this operation again');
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
        validateProviderTarget(data, { org: result.connection?.org, project: result.scope?.project });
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
  let raw: any;
  try { raw = call.capture && JSON.parse(readFileSync(verifyProof(chatLocation(call.subject), call.capture), 'utf8')); }
  catch { return 'The saved read result is unavailable, so it is read again.'; }
  if (!raw) return 'The read result was not captured, so it is read again.';
  let kept = call;
  try {
    const output = retainOutput(call, raw.payload);
    if (output && !call.output) atomicJson(callPath(call.subject, call.callId), kept = { ...call, ...output });
  } catch (error) {
    if (error instanceof AsdfError && error.code === 'ASDF_NATIVE_OUTPUT_UNAVAILABLE') return error.message;
    throw error;
  }
  let decoded: NativeResult;
  try { decoded = decodeNativeResult(resultPayload(kept, raw.payload)); }
  catch (error) {
    if (error instanceof AsdfError && error.code === 'ASDF_NATIVE_OUTPUT_UNAVAILABLE') return error.message;
    throw error;
  }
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
  return readCall(subject, v.callId);
}
export function startNativeTool(input: unknown) {
  const call = nativeToolState(input), path = callPath(call.subject, call.callId);
  return withDirectoryGuard(mutationCall(call) ? join(root(call.subject), `effect-${hashContent(call.effect!.effectId)}.guard`) : `${path}.guard`, () => {
    const fresh = readCall(call.subject, call.callId);
    if (fresh.state !== 'prepared' && !READS.includes(call.operation)) {
      fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'this write may already have run; read or reconcile its outcome instead of running it again');
    }
    if (call.effect && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'].includes(call.operation)) {
      const e = readSnapshot(chatLocation(call.subject))?.effects[call.effect.effectId];
      if (!e || !sameEffect(call, e) || !['prepared', 'uncertain'].includes(e.status)) fail('ASDF_ENGINE_EFFECT', 'start the write for this work before running its provider call');
      const original = invokedEffectCall(call.subject, e);
      if (mutationCall(call) && original) fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'this write already has an invoked call; reconcile its outcome instead of creating it again');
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
    const source = savedOutputSource(data);
    if (source) data = savedResult(savedText(source));
    else try { data = JSON.parse(data); } catch { issue = 'The tool result is not structured JSON; supply its result with controller tool-submit.'; }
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
      issue = 'The structured result fields disagree; read the result or supply it with controller tool-submit.'; data = undefined;
    } else data = candidates[0];
  }
  if (!data || typeof data !== 'object') issue ??= 'The tool result is missing or unstructured; read it again or supply its result.';
  if ((data as any)?.error !== undefined || (data as any)?.data?.error !== undefined) outcome = 'failed';
  return { data, outcome, issue };
}
function resultBody(data: any): any {
  return data && typeof data === 'object' && Object.hasOwn(data, 'data') ? data.data : data;
}
function resultEntity(data: any): any {
  const body = resultBody(data);
  return body?.outcome ? body.result : body?.item ?? body;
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
function validateTarget(call: NativeCall, value: any) {
  const args = Object.fromEntries(Object.entries(call.tool.parameters).map(([key, name]) => [key, call.arguments[name!]]));
  const target = mutationCall(call) || call.operation === 'read-effect' ? call.effect?.target : undefined;
  const repository = target?.repository as any, binding = target?.binding as any;
  const wanted = { org: target?.org ?? repository?.org ?? args.org ?? value?.scope?.org ?? value?.connection?.org,
    project: target?.project ?? repository?.project ?? args.project ?? value?.scope?.project,
    id: args.id ?? target?.id ?? target?.prId ?? call.returnedId,
    repository: args.repository ?? binding?.repositoryId ?? repository?.name,
    repositoryName: repository?.name,
    sourceRef: args.sourceRef ?? binding?.sourceRefName, targetRef: args.targetRef ?? binding?.targetRefName };
  validateProviderTarget(value, wanted);
  validateProviderTarget(value?.result, wanted);
  const result = value?.result ?? value;
  if (call.operation === 'schedule-stop' && result?.id !== undefined && result.id !== call.arguments.id
    || call.operation === 'schedule-create' && result?.prompt !== undefined && result.prompt !== call.arguments.prompt) {
    fail('ASDF_LIVE_INVALID', 'this scheduler result is for another task; read the selected task before continuing');
  }
}
export function consumeNativeHostCall(subject: Subject, id: string) {
  const call = readCall(subject, id);
  if (!call.operation.startsWith('schedule-')) fail('ASDF_NATIVE_BINDING', 'choose a scheduler call before reading its result');
  const raw = captured(call);
  const decoded = decodeNativeResult(resultPayload(call, raw?.payload));
  if (call.normalized) {
    const prior = JSON.parse(readFileSync(verifyProof(chatLocation(subject), call.normalized), 'utf8'));
    validateTarget(call, prior.value.result);
    return { result: prior.value.result, capture: call.capture ?? call.normalized, decoded };
  }
  let result;
  try { result = schedulerProjection(call, decoded); }
  catch (error) {
    if (!(error instanceof AsdfError)) throw error;
    const needed = new NativeToolNeeded(call); needed.issue = error.message; throw needed;
  }
  const proof = saveNative(subject, join('calls', `${id}.normalized.json`), { schemaVersion: 2, kind: 'native-tool-normalization',
    subject, callId: id, capture: call.capture, value: { result } });
  atomicJson(callPath(subject, id), { ...call, state: 'normalized', normalized: proof });
  return { result, capture: call.capture ?? proof, decoded };
}
export function submitNativeTool(input: unknown) {
  const v = record(input, ['subject', 'callId', 'capture', 'value'], 'typed native normalization'), subject = parseSubject(v.subject);
  let call = readCall(subject, v.callId);
  const l = chatLocation(subject);
  const capture = call.capture ?? (typeof v.capture?.path === 'string' && existsSync(verifyProof(l, v.capture))
    ? fingerprint(verifyProof(l, v.capture)) : undefined);
  const raw = captured({ ...call, capture });
  if (raw) {
    const output = retainOutput(call, raw.payload);
    if (output && !call.output) atomicJson(callPath(subject, call.callId), call = { ...call, ...output });
    validateTarget(call, decodeNativeResult(resultPayload(call, raw.payload)).data);
  }
  const value = pick(v.value, ['connection', 'scope', 'result'], 'native result');
  validateTarget(call, value);
  const path = callPath(subject, call.callId).replace('.json', '.normalized.json');
  const body = { schemaVersion: 2, kind: 'native-tool-normalization', subject, callId: call.callId, capture, value };
  atomicJson(path, body);
  const ids = identityIds(call, value.result), returnedId = call.returnedId ?? (ids.length === 1 ? ids[0] : null);
  atomicJson(callPath(subject, call.callId), { ...call, ...(capture ? { capture } : {}), returnedId,
    state: 'normalized', normalized: fingerprint(path) });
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
    .filter((call: NativeCall) => !call.retired && v.toolName === call.toolName && canonical(args) === canonical(call.arguments));
  if (!candidates.length) return null;
  const invoked = candidates.filter((call: NativeCall) => call.state === 'invoked');
  const chosen = invoked.length ? invoked : candidates;
  if (chosen.length > 1 && chosen.some((call: NativeCall) => !READS.includes(call.operation))) {
    fail('ASDF_NATIVE_INVOCATION_UNCERTAIN', 'several writes match this result; reconcile their outcomes before another write');
  }
  const call = chosen.at(-1) as NativeCall;
  const path = callPath(call.subject, call.callId).replace('.json', '.capture.json');
  return withDirectoryGuard(`${path}.guard`, () => {
    const fresh = readCall(call.subject, call.callId);
    const body = { schemaVersion: 2, kind: 'native-tool-capture', observerId: call.callId, subject: call.subject,
      callId: call.callId, callIdSource: 'observer', payload: input };
    if (existsSync(path)) {
      return { proof: fingerprint(path) };
    }
    atomicJson(path, body);
    const proof = fingerprint(path);
    // The host may delete its temp file later; keep the whole result now. A
    // failure here is settled when the call is next used, never at capture.
    let output: ReturnType<typeof retainOutput> = null;
    try { output = retainOutput(fresh, v); } catch (error) { if (!(error instanceof AsdfError)) throw error; }
    const kept: NativeCall = { ...fresh, ...(output ?? {}) };
    let data: any;
    try { data = nativeResultData(resultPayload(kept, v)); }
    catch (error) {
      if (!(error instanceof AsdfError) || error.code !== 'ASDF_NATIVE_OUTPUT_UNAVAILABLE') throw error;
    }
    const ids = identityIds(call, data), returnedId = ids.length === 1 ? ids[0] : null;
    const observedAt = Number.isFinite(Date.parse(v.timestamp)) ? new Date(v.timestamp).toISOString() : new Date().toISOString();
    atomicJson(callPath(call.subject, call.callId), { ...kept, state: 'captured', capture: proof, observedAt, returnedId });
    if (call.effect && ['create-ado-work', 'link-ado-parent', 'create-pr', 'merge-pr'].includes(call.operation)) {
      retainNativeEffectIdentity(call, proof, returnedId, observedAt, data);
    }
    return { proof };
  });
}
function retainNativeEffectIdentity(call: NativeCall, original: FileProof, returnedId: number | null, observedAt: string, data: unknown) {
  const e = call.effect!, l = chatLocation(call.subject), s = readSnapshot(l)!;
  let scopeMismatch = false, returnedTarget: unknown;
  try { validateTarget(call, data); }
  catch (error) {
    if (!(error instanceof AsdfError) || error.code !== 'ASDF_PROVIDER_SCOPE') throw error;
    scopeMismatch = true; returnedTarget = (error as any).returnedTarget;
  }
  const source = callPath(call.subject, call.callId).replace('.json', '.uncertain.json');
  atomicJson(source, { schemaVersion: 2, kind: 'effect-observation', subject: call.subject, effectId: e.effectId,
    operation: e.operation, outcome: 'uncertain', returnedId,
    result: { scopeMismatch, ...(returnedTarget ? { returnedTarget } : {}),
      failure: { code: 'ASDF_NATIVE_NORMALIZATION_PENDING', message: 'The result was kept; submit it or reconcile the provider outcome before another write.', original } },
    source: { kind: 'provider-result', id: call.callId, observedAt, complete: true } });
  const event = { schemaVersion: 2, eventId: `native-returned-${call.callId}`, subject: call.subject, expectedRevision: s.revision,
    graphHash: graphHash(s.plan), stageId: e.stageId, attemptId: e.attemptId, actionId: e.actionId,
    kind: 'effect-result', effectId: e.effectId, outcome: 'uncertain', returnedId, source: fingerprint(source) };
  const result = runEngine(['report', '-File', saveNative(l.subject, `${call.callId}.uncertain.event.json`, event).path]);
  if (result.exitCode) throw Object.assign(new Error(result.output), JSON.parse(result.output));
}
export function saveNative(subject: Subject, name: string, body: unknown) {
  const path = enginePath(chatLocation(subject), 'engine', 'native-tools', name);
  if (!inside(root(subject), path)) fail('ASDF_NATIVE_BINDING', 'save this result inside the selected work’s native-tools folder');
  atomicJson(path, body); return fingerprint(path);
}
