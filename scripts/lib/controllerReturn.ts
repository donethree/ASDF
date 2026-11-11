// One parser for controller consumption and shared admission of malformed finals.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parseQuestion, type FileProof } from './engineTypes.ts';
import { canonical } from './harness.ts';
import { fail } from './util.ts';
import type { Invocation, StageReturn, ReviewReturn } from './controller.ts';
import { toolPayload } from './nativeHookInput.ts';

export function nativeStartAcknowledgement(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  let value: any;
  try { value = JSON.parse(text); } catch { return false; }
  // This is a task transport envelope, not a search for words in a worker reply.
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(k => k === 'agent_id' || k === 'status')
    && typeof value.agent_id === 'string' && value.agent_id.trim().length > 0 && value.status === 'running';
}
export function nativeTaskReturn(_lane: { native?: Invocation['native']; sessionId?: string }, input: unknown) {
  // The task's own reply is the result, whichever agent ran it and in whichever
  // session; a failed task still returns its text so the stage can fail and retry.
  const v = toolPayload(input);
  const text = v.toolResult?.textResultForLlm;
  return { text: typeof text === 'string' ? text : JSON.stringify(v.toolResult ?? null) };
}
export function parseHostReturn(i: Invocation, value: unknown, lane = 'worker', roots: string[] = []): StageReturn | ReviewReturn {
  const host = value && typeof value === 'object' ? value as Record<string, unknown> : { text: value };
  return parseTerminalReturn(i, host.text, lane, roots);
}
const OUTCOMES = ['complete', 'ready-for-approval', 'input-required', 'failed', 'skip'] as const;
const isResult = (v: any) => v && typeof v === 'object' && !Array.isArray(v) && ('outcome' in v || 'verdict' in v);
// The worker's final JSON may sit inside prose, a code fence or the host's
// read_agent framing; the last object that names an outcome or verdict wins.
function resultJson(text: string): Record<string, any> | null {
  const objects: Record<string, any>[] = [];
  const attempt = (candidate: string) => {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) objects.push(value);
    } catch { /* not a whole JSON object */ }
  };
  attempt(text.trim());
  for (const m of [...text.matchAll(/```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)```/g)].reverse()) attempt(m[1]);
  const close = text.lastIndexOf('}');
  for (let open = text.lastIndexOf('{', close), tries = 0; open >= 0 && tries < 2000 && !objects.some(isResult); open = text.lastIndexOf('{', open - 1), tries++) {
    attempt(text.slice(open, close + 1));
  }
  return objects.find(isResult) ?? objects[0] ?? null;
}
function finalJson(text: string): Record<string, any> {
  return resultJson(text) ?? fail('ASDF_CONTROLLER_CAPTURE', 'the final reply has no JSON result object');
}
// The agent to read later when the host moved a synchronous task to the background
// instead of returning the worker's final reply.
export function backgroundAgentId(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  if (nativeStartAcknowledgement(text)) return JSON.parse(text).agent_id;
  if (isResult(resultJson(text))) return null;
  return /agent[_ ]?id["']?\s*[:=]\s*["']?([A-Za-z0-9][\w-]{5,127})/i.exec(text)?.[1] ?? null;
}
export function hasFinalResult(text: unknown): boolean {
  return typeof text === 'string' && isResult(resultJson(text));
}
function fileProofs(value: unknown, roots: string[]): FileProof[] {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return items.flatMap(item => {
    const raw = typeof item === 'string' ? item : typeof (item as any)?.path === 'string' ? (item as any).path as string : null;
    if (!raw?.trim()) return [];
    for (const path of isAbsolute(raw) ? [raw] : roots.map(root => join(root, raw))) {
      try {
        if (existsSync(path) && statSync(path).isFile()) return [{ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }];
      } catch { /* unreadable: look at the next root */ }
    }
    const sha256 = (item as any)?.sha256;
    return typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) ? [{ path: raw, sha256 }] : [];
  });
}
function question(value: any, outputs: FileProof[]) {
  if (!value || typeof value !== 'object') fail('ASDF_CONTROLLER_CAPTURE', 'input-required needs the question to ask');
  const prompt = typeof value.prompt === 'string' && value.prompt.trim() ? value.prompt : typeof value.text === 'string' ? value.text : '';
  const choices = Array.isArray(value.choices) ? value.choices.filter((c: unknown) => typeof c === 'string' && c.trim()) : [];
  const target = value.target ?? { hash: createHash('sha256').update(canonical(outputs)).digest('hex'), artifacts: outputs };
  return parseQuestion({ id: typeof value.id === 'string' && value.id.trim() ? value.id
    : `q-${createHash('sha256').update(prompt).digest('hex').slice(0, 16)}`, prompt, choices, target,
    ...(choices.length ? {} : { answerSchema: { kind: 'text' } }) });
}
export function parseTerminalReturn(i: Invocation, text: unknown, lane = 'worker', roots: string[] = []): StageReturn | ReviewReturn {
  if (typeof text !== 'string' || !text.trim()) fail('ASDF_CONTROLLER_CAPTURE', 'the final reply is empty');
  const result = finalJson(text);
  const review = lane !== 'worker' || i.responseContract?.kind === 'review'
    || !i.responseContract && ['design-review', 'self-review'].includes(i.ticket.stageId) && result.verdict !== undefined;
  if (review) {
    const verdict = typeof result.verdict === 'string' ? result.verdict.toLowerCase()
      : result.outcome === 'complete' ? 'pass' : result.outcome === 'failed' ? 'fail' : undefined;
    if (verdict !== 'pass' && verdict !== 'fail') fail('ASDF_CONTROLLER_CAPTURE', 'a review reply says pass or fail');
    const findings = (Array.isArray(result.findings) ? result.findings : result.findings ? [result.findings] : [])
      .map((f: unknown) => typeof f === 'string' ? f : JSON.stringify(f)).filter((f: string) => f.trim());
    return { verdict, findings, report: typeof result.report === 'string' && result.report.trim() ? result.report : text };
  }
  if (!OUTCOMES.includes(result.outcome)) fail('ASDF_CONTROLLER_CAPTURE', `the outcome is one of ${OUTCOMES.join(', ')}`);
  const outputs = fileProofs(result.outputs, roots);
  const r: StageReturn = { outcome: result.outcome, outputs, evidence: fileProofs(result.evidence, roots), indexes: fileProofs(result.indexes, roots) };
  const tasks = Array.isArray(result.tasks) ? [...new Set(result.tasks.filter((n: unknown) => Number.isSafeInteger(n) && Number(n) > 0) as number[])] : [];
  if (tasks.length) r.tasks = tasks;
  const reason = typeof result.reason === 'string' && result.reason.trim() ? result.reason : undefined;
  if (reason) r.reason = reason;
  if (r.outcome === 'input-required') r.question = question(result.question, outputs);
  if (r.outcome === 'failed') {
    const f = result.failure && typeof result.failure === 'object' ? result.failure : {};
    const why = typeof f.reason === 'string' && f.reason.trim() ? f.reason : reason ?? 'the worker reported that the stage failed';
    // The source is the captured reply itself unless the worker named one.
    r.failure = { kind: ['infrastructure', 'check', 'business'].includes(f.kind) ? f.kind : 'business', reason: why,
      ...(fileProofs(f.source, roots)[0] ? { source: fileProofs(f.source, roots)[0] } : {}) } as StageReturn['failure'];
  }
  return r;
}
