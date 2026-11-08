import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { resolveCopilotExecutable } from '../scripts/lib/copilotProcess.ts';
import { newFolder } from './helpers.ts';

it('resolves an owned npm launcher without executing cmd shell text, rejects escaped entries', () => {
  const folder = newFolder('npm'), pkg = join(folder, 'node_modules', '@github', 'copilot');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(folder, 'copilot.cmd'), 'echo NEVER-EXECUTE');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { copilot: 'index.js' } }));
  writeFileSync(join(pkg, 'index.js'), '');
  assert.deepEqual(resolveCopilotExecutable({ PATH: folder }, 'win32'),
    { executable: process.execPath, prefixArgs: [realpathSync.native(join(pkg, 'index.js'))] });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { copilot: '../../escape.js' } }));
  assert.throws(() => resolveCopilotExecutable({ PATH: folder }, 'win32'), { code: 'ASDF_CLI_UNSUPPORTED' });
  assert.throws(() => resolveCopilotExecutable({ PATH: newFolder('no-executable') }), { code: 'ASDF_CLI_NOT_FOUND' });
});
it('resolves a native executable symlink without evaluating shell launcher text', () => {
  const folder = newFolder('native-link'), target = join(folder, 'owned-native');
  writeFileSync(target, '#!/usr/bin/env node\nconsole.log("owned fixture")\n');
  const link = join(folder, 'copilot');
  symlinkSync(target, link, 'file');
  assert.equal(resolveCopilotExecutable({ PATH: folder }, 'linux').executable, link);
});
