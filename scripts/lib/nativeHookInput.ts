import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { record } from './engineTypes.ts';
import { isObject } from './util.ts';

// Host envelopes are extensible. Engine commands remain closed schemas, and
// captures retain the original envelope rather than this consumed-field view.
export function hookPayload(input: unknown, fields: readonly string[], label: string) {
  if (!isObject(input)) return record(input, fields, label);
  return record(Object.fromEntries(fields.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]])), fields, label);
}

export function toolPayload(input: unknown) {
  return hookPayload(input, ['sessionId', 'timestamp', 'cwd', 'toolCallId', 'toolName', 'toolArgs',
    'toolResult', 'error', 'agentId', 'agentType', 'parentAgentId'], 'native tool-result payload');
}

export function captureWarning(error: unknown) {
  const message = `ASDF capture warning (non-blocking): ${error instanceof Error ? error.message : String(error)}`;
  process.stderr.write(message + '\n');
  try {
    appendFileSync(process.env.ASDF_HOOK_LOG || join(tmpdir(), 'asdf-hooks.log'), `${new Date().toISOString()} ${message}\n`);
  } catch (logError) {
    process.stderr.write(`ASDF capture diagnostic could not be saved: ${logError instanceof Error ? logError.message : String(logError)}\n`);
  }
}
