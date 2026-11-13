// JSON input for an engine or controller operation: -Json '<json>' inline,
// -File - from stdin, or -File <path>. Inline input needs no file per call.
import { readFileSync } from 'node:fs';
import { fail } from './util.ts';

export function jsonInput(flags: { json?: string; file?: string }, label: string): unknown {
  let text: string;
  try {
    text = flags.json !== undefined ? flags.json : flags.file === '-' ? readFileSync(0, 'utf8') : readFileSync(flags.file!, 'utf8');
  } catch (error) {
    return fail('ASDF_ARGUMENT_JSON', `${label}: cannot read the input ${flags.file} (${(error as Error).message})`);
  }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (error) { return fail('ASDF_ARGUMENT_JSON', `${label}: the input is not valid JSON (${(error as Error).message})`); }
}

export function wantsHelp(args: string[]): boolean {
  return args.some(a => ['--help', '-help', '-h', '/?'].includes(a.toLowerCase()));
}
