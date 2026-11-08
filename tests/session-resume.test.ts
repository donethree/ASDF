import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { delimiter, join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO, fixtureItem, fixtureStage, newFolder, runCli } from './helpers.ts';
import { newItem, itemPath } from '../scripts/lib/items.ts';
import { catalogFixture, historicalLocal, mappingFixture, treeBytes } from './task7-helpers.ts';

async function api(): Promise<any> {
  const path = join(REPO, 'scripts', 'lib', 'sessionResume.ts');
  const { existsSync } = await import('node:fs');
  assert.ok(existsSync(path), 'selectable session API is required');
  return import(pathToFileURL(path).href);
}
it('catalog keeps numeric JSON, local associations and deduplicated native targets without rule preview', async () => {
  const a = await api(), f = catalogFixture();
  const local = historicalLocal(f.ctx);
  mappingFixture(local.root, local.key, f.nativeId, f.threadId, f.ctx.workspace);
  writeFileSync(join(f.ctx.context, 'workflow-config.json'), '{broken rules');
  const before = treeBytes(f.ctx.context), catalog = a.getSessionCatalog();
  assert.equal(catalog.complete, true);
  assert.equal(catalog.rows.length, 2);
  assert.equal(catalog.targets.length, 1);
  assert.equal(catalog.rows[0].association.workKey, 'ado:contoso:42');
  assert.equal(catalog.rows.find((r: any) => r.association.workKey === local.key).nativeSessionId, f.nativeId);
  assert.equal(runCli('sessions').json[0].item.id, 42);
  assert.equal(typeof runCli('sessions').json[0].item.id, 'number');
  assert.deepEqual(treeBytes(f.ctx.context), before);
});
it('selection binds exact fresh work/mode/native context, not index or display text', async () => {
  const a = await api(), f = catalogFixture();
  const row = a.getSessionCatalog().rows[0];
  assert.equal(a.prepareResume(row.selection).nativeSessionId, f.nativeId);
  for (const bad of ['0', 'Export', f.nativeId, row.selection.slice(0, 12)]) {
    assert.throws(() => a.prepareResume(bad), { code: 'ASDF_SESSION_SELECTION_STALE' });
  }
  fixtureItem(42, { title: 'Renamed work' });
  assert.throws(() => a.prepareResume(row.selection), { code: 'ASDF_SESSION_SELECTION_STALE' });
  const current = a.getSessionCatalog().rows[0];
  const before = treeBytes(f.ctx.context);
  assert.equal(await a.handoffSession(null, { kind: 'terminal' }), 'cancelled');
  assert.deepEqual(treeBytes(f.ctx.context), before);
  rmSync(join(f.nativeRoot, 'events.jsonl'));
  assert.throws(() => a.prepareResume(current.selection), /native|history/i);
});
it('confirmed historical sessions without a repository resume from their artifact root without rewriting history', async () => {
  const a = await api(), f = catalogFixture();
  fixtureItem(42, { repo: { clonePath: null } });
  const before = treeBytes(f.ctx.context), catalog = a.getSessionCatalog(), row = catalog.rows[0];
  assert.equal(catalog.complete, true);
  assert.equal(row.availability, 'verified');
  assert.equal(catalog.targets.length, 1);
  const target = a.prepareResume(row.selection);
  assert.equal(target.nativeSessionId, f.nativeId);
  assert.equal(target.workKey, 'ado:contoso:42');
  assert.equal(target.cwd, f.root);
  assert.deepEqual(treeBytes(f.ctx.context), before);
});
it('rich catalog resolves actual ADO Feature/PBI associations without widening legacy numeric IDs', async () => {
  const a = await api(), f = catalogFixture();
  newItem({ id: 50, org: 'contoso', project: 'Storage', kind: 'feature', type: 'Feature', title: 'Export Feature' });
  fixtureItem(42, { ado: { parentId: 50 } });
  newItem({ id: 43, org: 'contoso', project: 'Storage', kind: 'task', type: 'Task', title: 'Emit rows' });
  fixtureItem(43, { ado: { parentId: 42 } });
  const root = itemPath(43)!;
  mkdirSync(join(root, 'session'), { recursive: true });
  writeFileSync(join(root, 'session', 'binding.json'), JSON.stringify({ ...f.binding, item: { ...f.binding.item, id: 43, kind: 'task' } }));
  const catalog = a.getSessionCatalog(), task = catalog.rows.find((r: any) => r.association?.workKey === 'ado:contoso:43');
  assert.deepEqual(task.association.feature, { id: 50, title: 'Export Feature' });
  assert.deepEqual(task.association.pbi, { id: 42, title: 'Export' });
  assert.equal(task.association.rootWorkKey, 'ado:contoso:50');
  assert.equal(catalog.targets.length, 1);
});
it('native mapping rejects thread-only, reserved, unknown/unverified and export-only targets', async () => {
  const a = await api(), f = catalogFixture();
  fixtureStage(42, 'pr-open');
  fixtureItem(42, { ado: { prId: 71 } });
  writeFileSync(join(f.root, 'live-watch.json'), JSON.stringify({ schemaVersion: 1, item: { id: 42, org: 'contoso', project: 'Storage' },
    rootItemId: 42, threadId: f.threadId, watchId: randomUUID(), generation: 1, status: 'armed', waitStage: 'pr-open',
    target: null, prId: 71, scheduleId: 2, operationOwner: null, intervalSeconds: 300, lastSuccessfulCheckAt: null,
    expiresAt: '2026-11-07T12:15:00Z' }));
  writeFileSync(join(f.root, 'session', 'binding.json'), JSON.stringify({ ...f.binding, provisioning: 'reserved' }));
  const catalog = a.getSessionCatalog();
  assert.equal(catalog.rows.find((r: any) => r.mode === 'interactive').availability, 'unverified');
  assert.equal(catalog.rows.find((r: any) => r.mode === 'persistent').availability, 'reserved');
  assert.equal(catalog.targets.length, 0);
  for (const row of catalog.rows) assert.throws(() => a.prepareResume(row.selection), /native|reserved|verified/i);
  const livePath = join(f.root, 'live-watch.json'), live = JSON.parse(readFileSync(livePath, 'utf8'));
  writeFileSync(livePath, JSON.stringify({ ...live, threadId: f.nativeId }));
  assert.equal(a.getSessionCatalog().rows.find((r: any) => r.mode === 'interactive').availability, 'unverified',
    'an ASDF thread UUID equal to an existing native ID still needs observed mapping proof');
  const m = mappingFixture(f.root, f.work.key, f.nativeId, f.threadId, f.ctx.workspace);
  for (const source of [{ kind: 'assistant', sessionId: f.nativeId }, { kind: 'sessionStart', sessionId: f.threadId, cwd: f.ctx.workspace }]) {
    writeFileSync(join(f.root, 'session', 'host.json'), JSON.stringify({ ...m, source }));
    assert.equal(a.getSessionCatalog().complete, false);
  }
  writeFileSync(join(f.root, 'session', 'host.json'), JSON.stringify({ ...m, schemaVersion: 99 }));
  assert.equal(a.getSessionCatalog().complete, false);
  rmSync(join(f.root, 'session', 'host.json'));
  rmSync(join(f.nativeRoot, 'events.jsonl'));
  writeFileSync(join(f.root, 'session', 'transcript.md'), '# Export\n');
  assert.equal(a.getSessionCatalog().rows.find((r: any) => r.mode === 'interactive').availability, 'export-only');
});
it('catalog diagnoses invalid work history and prevents uncertain shared-conversation attachment', async () => {
  const a = await api(), f = catalogFixture();
  const local = historicalLocal(f.ctx);
  mappingFixture(local.root, local.key, f.nativeId, null, f.ctx.workspace);
  const runId = randomUUID(), request = { schemaVersion: 1, backend: 'copilot-cli', item: f.binding.item,
    sessionId: f.nativeId, runId, owner: runId, passId: 'old', expectedStage: 'new', artifactRoot: f.root,
    cli: { executable: process.execPath, script: join(REPO, 'scripts', 'asdf.ts') }, pluginRoot: REPO };
  mkdirSync(join(f.root, 'session', 'runs', runId), { recursive: true });
  writeFileSync(join(f.root, 'session', 'runs', runId, 'run.json'), JSON.stringify({ schemaVersion: 1, request, state: 'running',
    cliMode: 'resume', startedAt: '2026-11-07T12:00:00Z', endedAt: null, host: hostname(), runnerPid: process.pid,
    childPid: null, termination: 'unknown', cliExitCode: null, finalStage: null, error: null, observationError: null }));
  for (const row of a.getSessionCatalog().rows) assert.throws(() => a.prepareResume(row.selection), { code: 'ASDF_SESSION_ATTACHMENT_UNCERTAIN' });
  const broken = join(f.ctx.context, 'local', randomUUID());
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, 'work.json'), '{"schemaVersion":99}');
  const catalog = a.getSessionCatalog();
  assert.equal(catalog.complete, false);
  assert.ok(catalog.diagnostics.some((d: any) => d.path.includes(broken)));
  assert.ok(catalog.rows.some((r: any) => r.availability === 'unreadable'));
  writeFileSync(join(f.root, 'state.json'), '{"schemaVersion":99}');
  assert.equal(runCli('sessions').code, 1);
});
it('honest in-session fallback and host confirmation differ from terminal launch', async () => {
  const a = await api(), f = catalogFixture(), selection = a.getSessionCatalog().rows[0].selection;
  const result = await a.handoffSession(selection, { kind: 'in-session' });
  assert.equal(result.status, 'command-only');
  assert.match(result.command, new RegExp(`--resume ${f.nativeId}`));
  assert.equal(result.switched, false);
  const unsupported = await a.handoffSession(selection, { kind: 'app' });
  assert.equal(unsupported.status, 'command-only');
  const switched = await a.handoffSession(selection, { kind: 'native-action',
    switch: async (target: any) => ({ confirmed: true, nativeSessionId: target.nativeSessionId }) });
  assert.equal(switched.status, 'switched');
  const wrong = await a.handoffSession(selection, { kind: 'native-action',
    switch: async () => ({ confirmed: true, nativeSessionId: randomUUID() }) });
  assert.equal(wrong.status, 'failed');
});
it('actual standalone picker launches exact interactive argv with inherited stdin/stdout/stderr', async () => {
  await api();
  const f = catalogFixture(), bin = newFolder('owned npm launcher'), pkg = join(bin, 'node_modules', '@github', 'copilot');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(bin, 'copilot.cmd'), 'echo NEVER-RUN-SHELL');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { copilot: 'index.js' }, type: 'module' }));
  writeFileSync(join(pkg, 'index.js'), `import fs from 'node:fs';
const args=process.argv.slice(2);
if(args.includes('--help')) { console.log('  -r, --resume [<value>]\\n  -C <directory>'); process.exit(0); }
fs.writeFileSync(process.env.OWNED_HANDOFF_LOG, JSON.stringify({args,cwd:process.cwd(),input:fs.readFileSync(0,'utf8')}));
console.log('OWNED-INTERACTIVE-OUTPUT'); console.error('OWNED-INTERACTIVE-ERROR'); process.exit(Number(process.env.OWNED_EXIT||0));`);
  const capture = join(f.ctx.context, 'handoff.json');
  const env = { ...process.env, PATH: bin + delimiter + (process.env.PATH ?? ''), OWNED_HANDOFF_LOG: capture };
  const picker = spawnSync(process.execPath, [join(REPO, 'asdf.js'), '--sessions'], { env, encoding: 'utf8', input: '1\nhello interactive child\n' });
  assert.equal(picker.status, 0, picker.stderr + picker.stdout);
  assert.match(picker.stdout, /OWNED-INTERACTIVE-OUTPUT/);
  assert.match(picker.stderr, /OWNED-INTERACTIVE-ERROR/);
  assert.match(picker.stdout, /"status":"launched"/);
  const actual = JSON.parse(readFileSync(capture, 'utf8'));
  assert.deepEqual(actual.args, ['-C', f.ctx.workspace, '--resume', f.nativeId]);
  assert.equal(actual.cwd, f.ctx.workspace);
  assert.equal(actual.input, 'hello interactive child\n');
  const failed = spawnSync(process.execPath, [join(REPO, 'asdf.js'), '--sessions'], { env: { ...env, OWNED_EXIT: '7' }, encoding: 'utf8', input: '1\n' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /"status":"failed"/);
  fixtureItem(42, { repo: { clonePath: null } });
  const historical = spawnSync(process.execPath, [join(REPO, 'asdf.js'), '--sessions'],
    { env, encoding: 'utf8', input: '1\nartifact-root child\n' });
  assert.equal(historical.status, 0, historical.stderr + historical.stdout);
  const resumed = JSON.parse(readFileSync(capture, 'utf8'));
  assert.deepEqual(resumed.args, ['-C', f.root, '--resume', f.nativeId]);
  assert.equal(resumed.cwd, f.root);
  assert.equal(resumed.input, 'artifact-root child\n');
  const before = treeBytes(f.ctx.context);
  const cancel = spawnSync(process.execPath, [join(REPO, 'asdf.js'), '--sessions'], { env, encoding: 'utf8', input: ':cancel\n' });
  assert.equal(cancel.status, 130);
  assert.deepEqual(treeBytes(f.ctx.context), before);
});
