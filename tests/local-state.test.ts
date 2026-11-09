import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { it, mock } from 'node:test';
import { newItem } from '../scripts/lib/items.ts';
import { settingsPath, withSettingsGuard } from '../scripts/lib/settings.ts';
import { newContext, REPO } from './helpers.ts';
import { newFolder } from './helpers.ts';
import { atomicText } from '../scripts/lib/localState.ts';
import { heldRename } from './native-rename.ts';

it('filesystem reliability replaces complete prepared bytes after a native destination handle releases', { skip: process.platform !== 'win32' }, async () => {
  const root = newFolder('rename-replacement'), path = join(root, 'status.json');
  fs.writeFileSync(path, '{"revision":1}\n');
  const result = await heldRename(root, { matches: (_, to) => to === path, hold: 'destination', mode: 'release', delayAfterDenialMs: 300 },
    () => atomicText(path, '{"revision":2,"complete":true}\n'));
  assert.equal(result.error, undefined);
  assert.equal(result.observed.oldBytes, '{"revision":1}\n');
  assert.equal(fs.readFileSync(path, 'utf8'), '{"revision":2,"complete":true}\n');
  assert.ok(result.attempts.length > 1);
  assert.deepEqual(fs.readdirSync(root).sort(), ['native-holder', 'status.json']);
  assert.ok(result.observed.holderDelayMs >= 200, 'the independent holder must exceed the entire production wait budget');
});

it('filesystem reliability preserves a nonretryable native source-sharing error when cleanup is also denied', { skip: process.platform !== 'win32' }, async () => {
  const root = newFolder('rename-cleanup'), path = join(root, 'status.json');
  fs.writeFileSync(path, 'old intact\n');
  const result = await heldRename(root, { matches: (_, to) => to === path, hold: 'both', mode: 'hold' },
    () => atomicText(path, 'complete replacement\n'));
  assert.ok(result.error);
  assert.equal(result.error.code, 'EBUSY');
  assert.equal(result.error.errno, result.observed.denied.errno);
  assert.equal(result.error.syscall, 'rename', 'cleanup must not replace the original rename error');
  assert.equal(result.error.path, result.attempts[0].source);
  assert.equal(result.error.dest, path);
  assert.equal(result.error.cleanupPath, result.attempts[0].source);
  assert.equal(result.error.cleanupError.code, 'EPERM');
  assert.equal(result.error.cleanupError.path, result.attempts[0].source);
  assert.ok(result.error.message.includes(result.error.cleanupPath));
  assert.equal(fs.readFileSync(path, 'utf8'), 'old intact\n');
  assert.equal(fs.readFileSync(result.error.cleanupPath, 'utf8'), 'complete replacement\n');
  assert.ok(result.elapsedMs < 1500, String(result.elapsedMs));
  assert.equal(result.attempts.length, 1, 'source-sharing EBUSY is not the supported transient destination EPERM');
});

it('filesystem reliability leaves a real non-file destination untouched and reports its rename failure once', () => {
  const root = newFolder('rename-invalid-target'), path = join(root, 'status.json');
  fs.mkdirSync(path);
  fs.writeFileSync(join(path, 'user-data'), 'not replaceable');
  const original = fs.renameSync;
  let attempts = 0;
  const hooked = mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    attempts++;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => atomicText(path, 'replacement'), (error: any) => {
      assert.equal(error.syscall, 'rename');
      assert.equal(error.dest, path);
      return true;
    });
    assert.equal(attempts, 1);
    assert.equal(fs.readFileSync(join(path, 'user-data'), 'utf8'), 'not replaceable');
    assert.deepEqual(fs.readdirSync(root), ['status.json']);
  } finally { hooked.mock.restore(); syncBuiltinESMExports(); }
});

it('retries an unreadable contender marker without reclaiming its live holder', async () => {
  newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Guard contention' });
  const child = spawn(process.execPath, [join(REPO, 'tests', 'fixtures', 'settings-race.ts'), 'hold'], {
    env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const original = fs.readFileSync;
  let mocked: ReturnType<typeof mock.method> | undefined;
  try {
    await once(child.stdout, 'data');
    let denied = false;
    mocked = mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (!denied && String(args[0]).includes('.setup-guard') && String(args[0]).endsWith('.json')) {
        denied = true;
        throw Object.assign(new Error('temporary Windows sharing violation'), { code: 'EPERM' });
      }
      return Reflect.apply(original, fs, args);
    });
    syncBuiltinESMExports();
    assert.equal(withSettingsGuard(() => 'guarded'), 'guarded');
    assert.equal(fs.existsSync(settingsPath() + '.held'), false);
    await closed;
  } finally {
    mocked?.mock.restore();
    syncBuiltinESMExports();
    child.kill();
  }
});
