// Local setup must not depend on ADO business settings or disable the shared push policy.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { branchPrefix, getConfig, setConfig, setSettings } from '../scripts/lib/settings.ts';
import { newContext, newFolder, newRepoWithTwoCommits, REPO, runHook } from './helpers.ts';

async function api() {
  assert.ok(existsSync(join(REPO, 'scripts', 'lib', 'localConfig.ts')), 'local setup needs its own config API');
  return import('../scripts/lib/localConfig.ts');
}
function setup() {
  const root = newFolder('local-config');
  const context = join(root, 'context');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(context);
  return { root, context, ...newRepoWithTwoCommits() };
}

it('saves local Git workspaces and enforces their prefix without creating ADO config', async () => {
  const { setLocalConfig, getLocalConfig } = await api();
  const { context, repo } = setup();
  assert.equal(getLocalConfig(), null);
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  assert.equal(branchPrefix(), 'user/jdoe');
  assert.equal(getLocalConfig()!.workspaces[0].path, repo);
  assert.equal(existsSync(join(context, 'asdf.config.json')), false);
  const allowed = runHook(REPO, 'guard.ts', JSON.stringify({ toolName: 'powershell', toolArgs: { command: 'git push origin user/jdoe/fix' } }));
  const denied = runHook(REPO, 'guard.ts', JSON.stringify({ toolName: 'powershell', toolArgs: { command: 'git push origin feature/fix' } }));
  assert.equal(allowed.out, '');
  assert.equal(JSON.parse(denied.out).permissionDecision, 'deny');
});

it('rejects unsafe usernames and v1 local formats without overwriting configuration', async () => {
  const { setLocalConfig, getLocalConfig } = await api();
  const { context, repo } = setup();
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  const file = join(context, 'local.config.json');
  const before = readFileSync(file, 'utf8');
  for (const userName of ['', 'a/b', 'a..b', 'a.lock', 'a.', 123]) {
    assert.throws(() => setLocalConfig({ schemaVersion: 2, userName, workspaces: [repo] }), { code: 'ASDF_LOCAL_CONFIG_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  writeFileSync(file, before.replace('"schemaVersion": 2', '"schemaVersion": 1'));
  assert.throws(() => getLocalConfig(), { code: 'ASDF_LOCAL_CONFIG_INVALID' });
  assert.throws(() => setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] }), { code: 'ASDF_LOCAL_CONFIG_INVALID' });
});

it('reads only ADO branch policy, not required backlog setup, and refuses conflicting explicit names', async () => {
  const { setLocalConfig } = await api();
  const { context, repo } = setup();
  writeFileSync(join(context, 'asdf.config.json'), JSON.stringify({ schemaVersion: 2, userName: 'jdoe' }));
  assert.equal(branchPrefix(), 'user/jdoe');
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  assert.throws(() => setLocalConfig({ schemaVersion: 2, userName: 'other', workspaces: [repo] }), { code: 'ASDF_BRANCH_POLICY' });
  writeFileSync(join(context, 'local.config.json'), JSON.stringify({ schemaVersion: 2, userName: 'other', workspaces: [] }));
  assert.throws(() => branchPrefix(), { code: 'ASDF_BRANCH_POLICY' });
  const result = runHook(REPO, 'guard.ts', JSON.stringify({ toolName: 'powershell', toolArgs: { command: 'git push origin user/jdoe/fix' } }));
  assert.equal(JSON.parse(result.out).permissionDecision, 'deny');
});

it('distinguishes absent legacy setup from broken configured policy and still permits non-push tools', () => {
  const { context } = setup();
  assert.equal(branchPrefix(), null);
  for (const payload of ['{broken', JSON.stringify({ schemaVersion: 2, userName: 'unsafe/name', workspaces: [] })]) {
    writeFileSync(join(context, 'local.config.json'), payload);
    assert.throws(() => branchPrefix());
    const pushed = runHook(REPO, 'guard.ts', JSON.stringify({ toolName: 'powershell', toolArgs: { command: 'git push origin user/jdoe/fix' } }));
    assert.equal(JSON.parse(pushed.out).permissionDecision, 'deny');
    const tags = runHook(REPO, 'guard.ts', JSON.stringify({ toolName: 'powershell', toolArgs: { command: 'git push origin --tags' } }));
    assert.equal(JSON.parse(tags.out).permissionDecision, 'deny');
    assert.equal(runHook(REPO, 'guard.ts', JSON.stringify({ toolName: 'powershell', toolArgs: { command: 'echo hello' } })).out, '');
  }
});

it('rejects non-Git, duplicate physical workspace aliases and context links outside its root', async () => {
  const { setLocalConfig } = await api();
  const { context, repo, root } = setup();
  const config = { schemaVersion: 2, userName: 'jdoe', workspaces: [root] };
  assert.throws(() => setLocalConfig(config), { code: 'ASDF_LOCAL_CONFIG_INVALID' });
  const alias = join(root, 'alias');
  symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => setLocalConfig({ ...config, workspaces: [repo, alias] }), { code: 'ASDF_LOCAL_CONFIG_INVALID' });
  const outside = join(root, 'outside.json');
  writeFileSync(outside, '{}');
  symlinkSync(outside, join(context, 'local.config.json'), 'file');
  assert.throws(() => setLocalConfig({ ...config, workspaces: [repo] }), { code: 'ASDF_LOCAL_CONFIG_INVALID' });
  assert.equal(readFileSync(outside, 'utf8'), '{}');
});

it('does not permit an ADO config save to introduce a conflicting local username', async () => {
  const { setLocalConfig } = await api();
  const ctx = newContext();
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [ctx.workspace] });
  const file = join(ctx.context, 'asdf.config.json');
  const before = readFileSync(file, 'utf8');
  assert.throws(() => setConfig({ ...getConfig(), userName: 'other' }), { code: 'ASDF_BRANCH_POLICY' });
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(branchPrefix(), 'user/jdoe');
});
