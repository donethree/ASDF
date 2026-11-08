import { fail } from './util.ts';

export interface WatchTimer {
  schemaVersion: 2; kind: 'asdf-watch-tick'; workKey: string; sessionId: string;
  watchId: string; generation: number; nonce: string;
}
// Exact transport syntax, not interpretation of the person's language.
export function watchTimer(prompt: unknown): WatchTimer | null {
  if (typeof prompt !== 'string' || !prompt.startsWith('ASDF_WATCH_TICK=')) return null;
  let v: any;
  try { v = JSON.parse(prompt.split(/\r?\n/)[0].slice('ASDF_WATCH_TICK='.length)); }
  catch { return fail('ASDF_LIVE_INVALID', 'invalid ASDF timer protocol'); }
  if (v.schemaVersion !== 2 || v.kind !== 'asdf-watch-tick' || typeof v.workKey !== 'string'
    || typeof v.sessionId !== 'string' || typeof v.watchId !== 'string' || typeof v.nonce !== 'string'
    || !Number.isSafeInteger(v.generation) || v.generation < 1) fail('ASDF_LIVE_INVALID', 'invalid ASDF timer identity');
  return v;
}
export function timerPrompt(timer: WatchTimer) {
  return `ASDF_WATCH_TICK=${JSON.stringify(timer)}\nContinue only this selected work's bounded watch check through controller schedule. This is a timer observation, not a human answer or approval.`;
}
