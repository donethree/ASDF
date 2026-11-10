// The host replaces a large tool result with a notice naming a temp file that
// holds the whole result. The notice and its preview are never the result: the
// bridge copies that file beside the original capture, and every reader of the
// capture resolves the copy through the call record's hash.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative } from 'node:path';
import { fail } from './util.ts';

const NOTICE = /^Output too large to read at once \([^)\r\n]*\)\. Saved to: ([^\r\n]+?)[ \t]*(?:\r?\n|$)/;
export function savedOutputSource(text: unknown): string | null {
  return typeof text === 'string' ? text.match(NOTICE)?.[1] ?? null : null;
}
export function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}
// Only the host temp folder is read: tool output text cannot name another file.
export function readSavedOutput(source: string): Buffer {
  let actual: string;
  try { actual = realpathSync.native(source); }
  catch { fail('ASDF_NATIVE_OUTPUT_UNAVAILABLE', 'The host saved this large result to a file that is no longer available, so the read is repeated.'); }
  const where = relative(realpathSync.native(tmpdir()), actual);
  if (!where || where.startsWith('..') || isAbsolute(where)) {
    fail('ASDF_NATIVE_OUTPUT_UNAVAILABLE', 'The host saved this large result outside its temp folder; ASDF did not read it, so the read is repeated.');
  }
  try {
    if (!statSync(actual).isFile()) throw new Error('not a file');
    return readFileSync(actual);
  } catch { fail('ASDF_NATIVE_OUTPUT_UNAVAILABLE', 'The host saved this large result to a file ASDF could not read, so the read is repeated.'); }
}
// The capture is <id>.capture.json and its call record <id>.json sits beside it.
export function capturedResultText(capturePath: string, payload: any): unknown {
  const text = payload?.toolResult?.textResultForLlm;
  if (!savedOutputSource(text)) return text;
  let output: { path?: unknown; sha256?: unknown } | undefined;
  try { output = JSON.parse(readFileSync(capturePath.replace(/\.capture\.json$/, '.json'), 'utf8')).output; }
  catch { return undefined; }
  if (typeof output?.path !== 'string' || typeof output.sha256 !== 'string') return undefined;
  const bytes = readFileSync(output.path);
  if (sha256(bytes) !== output.sha256) fail('ASDF_ENGINE_EVIDENCE_STALE', `a retained tool result changed: ${output.path}`);
  return bytes.toString('utf8');
}
