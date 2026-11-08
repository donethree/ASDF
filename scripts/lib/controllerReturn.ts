// One parser for controller consumption and shared admission of malformed finals.
import { bodyText, parseEvent, proofs, record, string, type FileProof } from './engineTypes.ts';
import { canonical } from './harness.ts';
import { fail } from './util.ts';
import type { Invocation, StageReturn, ReviewReturn } from './controller.ts';

export function nativeStartAcknowledgement(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  let value: any;
  try { value = JSON.parse(text); } catch { return false; }
  // This is a task transport envelope, not a search for words in a worker reply.
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(k => k === 'agent_id' || k === 'status')
    && typeof value.agent_id === 'string' && value.agent_id.trim().length > 0 && value.status === 'running';
}
export function nativeTaskReturn(lane: { native?: Invocation['native']; sessionId?: string }, input: unknown,
  invocationProof: FileProof, selection: { subject: unknown; actionId: string; lane: string }) {
  const v = record(input, ['sessionId', 'timestamp', 'cwd', 'toolName', 'toolArgs', 'toolResult',
    'agentId', 'agentType', 'parentAgentId'], 'documented postToolUse payload');
  if (!lane.native || lane.native.terminal !== 'synchronous') fail('ASDF_CONTROLLER_CAPTURE', 'the selected synchronous native terminal executor is required');
  if (v.toolName !== 'task' || v.toolResult?.resultType !== 'success') fail('ASDF_CONTROLLER_CAPTURE', 'the actual returned task result is required');
  if (v.agentId || v.parentAgentId) fail('ASDF_CONTROLLER_CAPTURE', 'capture the selected parent task return, not a nested marker');
  if (lane.sessionId && lane.sessionId !== v.sessionId) fail('ASDF_CONTROLLER_CAPTURE', 'result is from another conversation, not the invoking native session');
  let args = v.toolArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { fail('ASDF_CONTROLLER_CAPTURE', 'actual task argument JSON is invalid'); }
  }
  if (args?.agent_type !== lane.native.agentType) fail('ASDF_CONTROLLER_CAPTURE', `selected native worker ${lane.native.agentType} differs from actual agent ${args?.agent_type}`);
  const prompt = typeof args?.prompt === 'string' ? args.prompt : '';
  const marker = /^ASDF_INVOCATION=(\{[^\r\n]+\})$/m.exec(prompt);
  const capture = /^ASDF_RESULT_CAPTURE=(\{[^\r\n]+\})$/m.exec(prompt);
  if (!marker || !capture || canonical(JSON.parse(marker[1])) !== canonical(invocationProof)
    || canonical(JSON.parse(capture[1])) !== canonical(selection)) {
    fail('ASDF_CONTROLLER_CAPTURE', 'the task must bind the exact selected invocation, result lane and required context');
  }
  return { text: v.toolResult.textResultForLlm };
}
export function parseHostReturn(i: Invocation, value: unknown, lane = 'worker'): StageReturn | ReviewReturn {
  const host = record(value, ['text', 'nativeRunId', 'nativeMessageId', 'completion'], 'original returned host result');
  if (host.nativeRunId !== undefined) string(host.nativeRunId, 'actual native run ID');
  if (host.nativeMessageId !== undefined) string(host.nativeMessageId, 'actual native message ID');
  if (host.completion !== undefined && host.completion !== 'terminal') fail('ASDF_CONTROLLER_CAPTURE', 'the returned host result is not declared terminal');
  return parseTerminalReturn(i, host.text, lane);
}
export function parseTerminalReturn(i: Invocation, text: unknown, lane = 'worker'): StageReturn | ReviewReturn {
  if (typeof text !== 'string') fail('ASDF_CONTROLLER_CAPTURE', 'a final result must retain its original text string');
  let result: unknown;
  try { result = JSON.parse(text); }
  catch { fail('ASDF_CONTROLLER_CAPTURE', 'the declared final JSON is malformed; original text must be retained'); }
  const review = lane !== 'worker' || i.responseContract?.kind === 'review'
    || !i.responseContract && ['design-review', 'self-review'].includes(i.ticket.stageId) && (result as any)?.verdict !== undefined;
  if (review) {
    const r = record(result, ['verdict', 'findings', 'report'], 'selected review terminal return');
    if (!['pass', 'fail'].includes(r.verdict) || !Array.isArray(r.findings)
      || r.findings.some((f: unknown) => typeof f !== 'string' || !f.trim()) || r.verdict === 'pass' && r.findings.length) {
      fail('ASDF_CONTROLLER_CAPTURE', 'review terminal return requires an actual verdict and unresolved findings');
    }
    bodyText(r.report, 'original reviewer report');
    return r as unknown as ReviewReturn;
  }
  const r = record(result, ['outcome', 'outputs', 'evidence', 'indexes', 'tasks', 'question', 'failure', 'reason'], 'selected stage terminal return');
  proofs(r.indexes);
  const t = i.ticket;
  parseEvent({ schemaVersion: 2, eventId: `${t.actionId}:terminal-validation`, subject: t.subject,
    expectedRevision: t.expectedRevision, graphHash: t.graphHash, stageId: t.stageId, attemptId: t.attemptId,
    actionId: t.actionId, kind: 'stage-result', outcome: r.outcome, outputs: r.outputs, evidence: r.evidence,
    ...(r.question ? { question: r.question } : {}), ...(r.failure ? { failure: r.failure } : {}), ...(r.reason ? { reason: r.reason } : {}) });
  if (r.tasks !== undefined && (!Array.isArray(r.tasks) || !r.tasks.length || new Set(r.tasks).size !== r.tasks.length
    || r.tasks.some((n: unknown) => !Number.isSafeInteger(n) || Number(n) < 1))) fail('ASDF_CONTROLLER_TASKS', 'return distinct actual task numbers');
  if (t.stageId === 'implementation' && ['complete', 'ready-for-approval'].includes(r.outcome) && !r.tasks?.length) {
    fail('ASDF_CONTROLLER_TASKS', 'selected implementation must return actual task numbers');
  }
  return r as unknown as StageReturn;
}
