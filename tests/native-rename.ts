// Real Windows sharing denial; the holder releases on its own process clock,
// never a timer on the synchronous rename caller's blocked event loop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { mock } from 'node:test';
import { REPO } from './helpers.ts';

const pause = new Int32Array(new SharedArrayBuffer(4));
function waitFor(path: string, root: string): void {
  const until = performance.now() + 6_000;
  while (!fs.existsSync(path)) {
    const error = join(root, 'error.txt');
    assert.ok(!fs.existsSync(error), fs.existsSync(error) ? fs.readFileSync(error, 'utf8') : '');
    assert.ok(performance.now() < until, `native holder did not produce ${path}`);
    Atomics.wait(pause, 0, 0, 5);
  }
}

export async function heldRename<T>(fixtureRoot: string, input: {
  matches: (source: string, destination: string) => boolean;
  hold: 'source' | 'destination' | 'both';
  mode: 'release' | 'hold' | 'collision';
}, action: () => T) {
  const root = join(fixtureRoot, 'native-holder');
  fs.mkdirSync(root);
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive',
    '-File', join(REPO, 'tests', 'fixtures', 'native-read-handle.ps1'), root], {
    cwd: REPO, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += String(bytes); });
  const closed = new Promise<number | null>((accept, reject) => {
    child.once('error', reject);
    child.once('close', accept);
  });
  const nativeRename = fs.renameSync;
  const attempts: { source: string; destination: string; bytes: string; code?: string }[] = [];
  let value: T | undefined, error: any, elapsedMs = 0, operationStarted = 0;
  let hooked: ReturnType<typeof mock.method> | undefined;
  try {
    waitFor(join(root, 'started'), root);
    hooked = mock.method(fs, 'renameSync', (source: fs.PathLike, destination: fs.PathLike) => {
      if (!input.matches(String(source), String(destination))) return nativeRename(source, destination);
      if (!attempts.length) {
        const sourceFile = fs.statSync(source).isDirectory() ? join(String(source), 'work.json') : String(source);
        const paths = input.hold === 'source' ? [sourceFile] : input.hold === 'both'
          ? [String(destination), sourceFile] : [String(destination)];
        fs.writeFileSync(join(root, 'request.json'), JSON.stringify({ fixtureRoot: resolve(fixtureRoot), paths,
          destination: String(destination), mode: input.mode }));
        waitFor(join(root, 'ready'), root);
        operationStarted = performance.now();
      }
      const sourceFile = fs.statSync(source).isDirectory() ? join(String(source), 'work.json') : source;
      const attempt = { source: String(source), destination: String(destination), bytes: fs.readFileSync(sourceFile, 'utf8'), code: undefined as string | undefined };
      attempts.push(attempt);
      try { return nativeRename(source, destination); }
      catch (denial) {
        attempt.code = (denial as NodeJS.ErrnoException).code;
        if (attempts.length === 1) fs.writeFileSync(join(root, 'denied.json'), JSON.stringify({
          code: attempt.code, errno: (denial as NodeJS.ErrnoException).errno, syscall: (denial as NodeJS.ErrnoException).syscall,
          path: (denial as NodeJS.ErrnoException).path, dest: (denial as any).dest,
        }));
        throw denial;
      }
    });
    syncBuiltinESMExports();
    try { value = action(); } catch (failure) { error = failure; }
    elapsedMs = performance.now() - operationStarted;
  } finally {
    hooked?.mock.restore();
    syncBuiltinESMExports();
    fs.writeFileSync(join(root, 'release'), 'release');
    const timeout = setTimeout(() => child.kill(), 3_000);
    try { assert.equal(await closed, 0, stderr || (fs.existsSync(join(root, 'error.txt')) ? fs.readFileSync(join(root, 'error.txt'), 'utf8') : '')); }
    finally { clearTimeout(timeout); }
  }
  assert.ok(attempts.length > 0, 'real target rename must be exercised');
  assert.equal(attempts[0].code, input.hold === 'both' ? 'EBUSY' : 'EPERM', 'the original native rename must actually be denied');
  const observed = JSON.parse(fs.readFileSync(join(root, 'observed.json'), 'utf8'));
  if (input.hold !== 'both') assert.equal(observed.denied.errno, -4048);
  assert.equal(observed.denied.syscall, 'rename');
  assert.ok(attempts.every(a => a.source === attempts[0].source && a.destination === attempts[0].destination && a.bytes === attempts[0].bytes),
    'every rename must keep exactly the same prepared source, destination and bytes');
  console.log(JSON.stringify({ kind: 'native-rename-evidence', mode: input.mode, hold: input.hold,
    attempts: attempts.length, elapsedMs, observed, error: error ? { code: error.code, errno: error.errno,
      syscall: error.syscall, path: error.path, dest: error.dest, message: error.message,
      cleanupPath: error.cleanupPath, cleanupCode: error.cleanupError?.code } : null }));
  return { value: value!, error, attempts, observed, elapsedMs };
}
