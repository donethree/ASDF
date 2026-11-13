import { fail } from './util.ts';
import { ENTRY } from './commandCatalog.ts';

export interface WatchTimer {
  schemaVersion: 2; kind: 'asdf-watch-tick'; workKey: string; sessionId: string;
  watchId: string; generation: number; nonce: string;
}
// Exact transport syntax, not interpretation of the person's language.
export function watchTimer(prompt: unknown): WatchTimer | null {
  if (typeof prompt !== 'string') return null;
  const markers = [...prompt.matchAll(/^ASDF_WATCH_TICK=(\{[^\r\n]+\})$/gm)];
  if (!markers.length) return null;
  if (markers.length !== 1) fail('ASDF_LIVE_INVALID', 'ambiguous ASDF timer protocol');
  let v: any;
  try { v = JSON.parse(markers[0][1]); }
  catch { return fail('ASDF_LIVE_INVALID', 'invalid ASDF timer protocol'); }
  if (v.schemaVersion !== 2 || v.kind !== 'asdf-watch-tick' || typeof v.workKey !== 'string'
    || typeof v.sessionId !== 'string' || typeof v.watchId !== 'string' || typeof v.nonce !== 'string'
    || !Number.isSafeInteger(v.generation) || v.generation < 1) fail('ASDF_LIVE_INVALID', 'invalid ASDF timer identity');
  return v;
}
export function timerPrompt(timer: WatchTimer, reads: { reads: { tool: string; arguments: Record<string, unknown> }[]; report: string } = { reads: [], report: '' }) {
  const check = { subject: { kind: 'work', key: timer.workKey }, timer: { watchId: timer.watchId, generation: timer.generation }, signals: '<what you read>' };
  return [`ASDF_WATCH_TICK=${JSON.stringify(timer)}`,
    `This is an ASDF timer for ${timer.workKey}, not a message from the person.`,
    ...(reads.reads.length ? ['Read:', ...reads.reads.map(r => `- ${r.tool} ${JSON.stringify(r.arguments)}`)] : ['Read the current state of this work in Azure DevOps.']),
    `Report it once: ${ENTRY} controller check -Json '${JSON.stringify(check)}'${reads.report ? ` with ${reads.report}` : ''}.`,
    'Then follow the reply\'s "next". If the reply says the watch stopped, stop this schedule. Say nothing to the person unless something changed.'].join('\n');
}
