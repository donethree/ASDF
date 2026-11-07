import { readFileSync } from 'node:fs';
import { fail } from './util.ts';

export type RecordVersion = 1 | 2;

export function readRecordVersion(value: unknown, code: string, label: string): RecordVersion {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(code, `${label}: expected a versioned record`);
  }
  const version = (value as Record<string, unknown>).schemaVersion;
  if (version !== 1 && version !== 2) fail(code, `${label}: unsupported schemaVersion ${String(version)}`);
  return version;
}

export function recordVersionForWrite(path: string, code: string): RecordVersion {
  let content: string;
  try { content = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 2;
    fail(code, `cannot read ${path}: ${(error as Error).message}`);
  }
  let value: unknown;
  try { value = JSON.parse(content.replace(/^\uFEFF/, '')); }
  catch { fail(code, `${path}: invalid JSON`); }
  return readRecordVersion(value, code, path);
}
