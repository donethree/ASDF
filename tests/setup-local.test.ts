import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { runSetup } from '../scripts/lib/setup.ts';
import { loadSetup, prepareSetupSave, saveSetup } from '../scripts/lib/setupState.ts';
import { branchPrefix, setSettings } from '../scripts/lib/settings.ts';
import { newFolder, newWorkspace } from './helpers.ts';

function fixture() {
  const root = newFolder('offline-setup');
  const paths = { settingsFile: join(root, 'profile', 'asdf.json'), mcpFile: join(root, 'profile', 'mcp.json'),
    copilotSettingsFile: join(root, 'profile', 'copilot.json') };
  process.env.ASDF_SETTINGS = paths.settingsFile;
  return { root, paths, context: join(root, 'context') };
}
function io(answers: string[], beforeRead?: (output: string) => void) {
  let output = '';
  return { write: (text: string) => { output += text; },
    readLine: async () => { beforeRead?.(output); return answers.shift() ?? null; } };
}
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

it('saves offline setup without reading MCP or generating ADO/phase templates', async () => {
  const f = fixture(), repo = newWorkspace(join(f.root, 'repo'), 'https://github.com/example/offline.git');
  mkdirSync(join(f.root, 'profile'), { recursive: true });
  writeFileSync(f.paths.mcpFile, '{broken MCP is not local setup input');
  const result = await runSetup(io([':local', f.context, 'jdoe', repo, 'n', '1']), f.paths);
  assert.equal(result.status, 'saved');
  assert.equal(read(f.paths.settingsFile).schemaVersion, 2);
  assert.equal(read(join(f.context, 'local.config.json')).workspaces[0].identity.provider, 'github');
  assert.equal(branchPrefix(), 'user/jdoe');
  assert.equal(existsSync(join(f.context, 'asdf.config.json')), false);
  assert.equal(existsSync(join(f.context, 'custom-instructions')), false);
  assert.equal(readFileSync(f.paths.mcpFile, 'utf8'), '{broken MCP is not local setup input');
});

it('offline cancellation writes no context or personal settings', async () => {
  const f = fixture();
  assert.equal((await runSetup(io([':local', f.context, 'jdoe', '', '0']), f.paths)).status, 'cancelled');
  assert.equal(existsSync(f.context), false);
  assert.equal(existsSync(f.paths.settingsFile), false);
});

it('offline setup preserves ADO bytes and genuine v1 pointer while ignoring invalid backlog settings', async () => {
  const f = fixture();
  mkdirSync(f.context, { recursive: true });
  mkdirSync(join(f.root, 'profile'), { recursive: true });
  const pointer = JSON.stringify({ schemaVersion: 1, contextPath: f.context, retained: 'history' });
  writeFileSync(f.paths.settingsFile, pointer);
  const ado = '{ "schemaVersion": 2, "userName": "jdoe", "orgs": "not a valid backlog" }\r\n';
  writeFileSync(join(f.context, 'asdf.config.json'), ado);
  assert.equal((await runSetup(io([':local', '', 'jdoe', '', '1']), f.paths)).status, 'saved');
  assert.equal(readFileSync(join(f.context, 'asdf.config.json'), 'utf8'), ado);
  assert.equal(readFileSync(f.paths.settingsFile, 'utf8'), pointer);
  assert.equal(branchPrefix(), 'user/jdoe');
});

it('offline setup refuses a conflicting branch namespace and detects concurrent config edits', async () => {
  const f = fixture();
  setSettings(f.context);
  writeFileSync(join(f.context, 'asdf.config.json'), '{"schemaVersion":2,"userName":"jdoe"}');
  let changed = false;
  await assert.rejects(() => runSetup(io([':local', '', 'other', 'jdoe', '', '1'], output => {
    if (!changed && output.includes('1) Save local configuration')) {
      changed = true;
      writeFileSync(join(f.context, 'asdf.config.json'), '{"schemaVersion":2,"userName":"new-owner"}');
    }
  }), f.paths), { code: 'ASDF_SETUP_CONFLICT' });
  assert.equal(changed, true);
  assert.equal(existsSync(join(f.context, 'local.config.json')), false);
});

it('ADO setup cannot save a different userName from the existing local policy', () => {
  const f = fixture();
  setSettings(f.context);
  writeFileSync(join(f.context, 'local.config.json'), '{"schemaVersion":2,"userName":"jdoe","workspaces":[]}');
  const loaded = loadSetup(f.paths);
  const repo = newWorkspace(join(f.root, 'ado'), 'https://dev.azure.com/contoso/Commerce/_git/Payments');
  Object.assign(loaded.draft.config, { userName: 'other', workspaces: [{ path: repo, name: 'Payments', org: 'contoso',
    project: 'Commerce', repo: 'Payments' }], orgs: [{ org: 'contoso', projects: [{ project: 'Commerce', watchScopes: [{ kind: 'project', areaPaths: [] }] }] }] });
  assert.throws(() => prepareSetupSave(loaded), { code: 'ASDF_BRANCH_POLICY' });
});

it('offline save rollback retains the previous context pointer after a partial write', async () => {
  const f = fixture();
  // Capture the real local plan at the Save boundary, then exercise the shared store rollback.
  let plan: ReturnType<typeof prepareSetupSave> | undefined;
  await runSetup(io([':local', f.context, 'jdoe', '', '0'], output => {
    if (output.includes('1) Save local configuration') && !plan) {
      const loaded = loadSetup(f.paths, 'local');
      loaded.draft.contextPath = f.context;
      loaded.draft.local = { schemaVersion: 2, userName: 'jdoe', workspaces: [] };
      plan = prepareSetupSave(loaded);
    }
  }), f.paths);
  assert.ok(plan);
  const { setupStore } = await import('../scripts/lib/setupState.ts');
  assert.throws(() => saveSetup(plan!, { ...setupStore, replace: (path, text) => {
    if (path === f.paths.settingsFile) throw new Error('controlled disk failure');
    setupStore.replace(path, text);
  } }), { code: 'ASDF_SETUP_SAVE_FAILED' });
  assert.equal(existsSync(join(f.context, 'local.config.json')), false);
  assert.equal(existsSync(f.paths.settingsFile), false);
});

it('refuses worker setup before consuming terminal input or loading any configuration', async () => {
  const f = fixture(), previous = process.env.ASDF_WORKER_REQUEST;
  process.env.ASDF_WORKER_REQUEST = 'controlled-worker-request';
  let consumed = false, closed = false;
  try {
    await assert.rejects(() => runSetup({ write: () => {},
      readLine: async () => { consumed = true; throw new Error('noninteractive input must not be consumed'); },
      close: () => { closed = true; } }, f.paths), { code: 'ASDF_SETUP_MANUAL_ONLY' });
  } finally {
    if (previous === undefined) delete process.env.ASDF_WORKER_REQUEST;
    else process.env.ASDF_WORKER_REQUEST = previous;
  }
  assert.equal(consumed, false);
  assert.equal(closed, true);
  assert.equal(existsSync(f.paths.settingsFile), false);
});
