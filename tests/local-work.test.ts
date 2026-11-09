// Real local Git execution keeps identity, paths, branch policy and truthful baseline/review evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { getItem, newItem } from '../scripts/lib/items.ts';
import { fixtureItem as setItem, fixtureStage as setItemStage } from './helpers.ts';
import { setSettings } from '../scripts/lib/settings.ts';
import { CLI, git, newContext, newFolder, newItemWorktree, newRepoWithTwoCommits, REPO } from './helpers.ts';
import { createIntakeLocalWork } from '../scripts/lib/work.ts';
import { heldRename } from './native-rename.ts';
import { randomUUID } from 'node:crypto';

it('filesystem reliability publishes exactly the original intake identity after a native staged-file handle releases', { skip: process.platform !== 'win32' }, async () => {
  const { settings, context } = newContext(), root = dirname(settings), id = randomUUID();
  const canonical = join(context, 'local', id);
  const input = { title: 'One original intake identity', profile: 'express' as const };
  const result = await heldRename(root, { matches: (_, to) => to === canonical, hold: 'source', mode: 'release' },
    () => createIntakeLocalWork(input, id));
  assert.equal(result.error, undefined);
  assert.equal(result.value.key, `local:${id}`);
  const bytes = readFileSync(join(canonical, 'work.json'), 'utf8');
  assert.equal(bytes, result.attempts[0].bytes);
  assert.equal(JSON.parse(bytes).intakeRequestId, id);
  assert.equal(JSON.parse(bytes).schemaVersion, 2);
  assert.deepEqual(readdirSync(join(context, 'local')), [id]);
  assert.deepEqual(readdirSync(join(context, '.local-work-pending')), []);
  assert.equal(createIntakeLocalWork(input, id).key, result.value.key);
  assert.equal(readFileSync(join(canonical, 'work.json'), 'utf8'), bytes);
});

it('filesystem reliability bounds native publication denial and retains truthful failed-cleanup evidence', { skip: process.platform !== 'win32' }, async () => {
  const { settings, context } = newContext(), root = dirname(settings), id = randomUUID(), canonical = join(context, 'local', id);
  const result = await heldRename(root, { matches: (_, to) => to === canonical, hold: 'source', mode: 'hold' },
    () => createIntakeLocalWork({ title: 'Denied original intake' }, id));
  assert.ok(result.error);
  assert.equal(result.error.code, 'EPERM');
  assert.equal(result.error.errno, -4048);
  assert.equal(result.error.syscall, 'rename');
  assert.equal(result.error.path, result.attempts[0].source);
  assert.equal(result.error.dest, canonical);
  assert.equal(result.error.cleanupPath, result.attempts[0].source);
  assert.equal(result.error.cleanupError.code, 'EPERM');
  assert.ok(result.error.message.includes(result.error.cleanupPath));
  assert.equal(existsSync(canonical), false);
  assert.deepEqual(readdirSync(join(context, 'local')), []);
  assert.equal(readFileSync(join(result.error.cleanupPath, 'work.json'), 'utf8'), result.attempts[0].bytes);
  assert.ok(result.elapsedMs >= 150 && result.elapsedMs < 1500, String(result.elapsedMs));
  assert.ok(result.attempts.length > 1 && result.attempts.length <= 11);
});

it('filesystem reliability never replaces an external empty intake target introduced during native publication wait', { skip: process.platform !== 'win32' }, async () => {
  const { settings, context } = newContext(), root = dirname(settings), id = randomUUID(), canonical = join(context, 'local', id);
  const result = await heldRename(root, { matches: (_, to) => to === canonical, hold: 'source', mode: 'collision', delayAfterDenialMs: 300 },
    () => createIntakeLocalWork({ title: 'Collision is not permission to replace' }, id));
  assert.ok(result.error);
  assert.equal(result.error.code, 'ASDF_WORK_NOT_FOUND');
  assert.deepEqual(readdirSync(canonical), []);
  assert.deepEqual(readdirSync(join(context, 'local')), [id]);
  assert.deepEqual(readdirSync(join(context, '.local-work-pending')), []);
  assert.equal(result.attempts.length, 1, 'collision must be checked before issuing another native rename');
  assert.ok(result.observed.holderDelayMs >= 200, 'the independent holder must exceed the entire production wait budget');
});

async function api() {
  assert.ok(existsSync(join(REPO, 'scripts', 'lib', 'work.ts')), 'provider-neutral work API must exist');
  return {
    ...(await import('../scripts/lib/work.ts')),
    ...(await import('../scripts/lib/localConfig.ts')),
    ...(await import('../scripts/lib/execution.ts')),
    ...(await import('../scripts/lib/sourceBranch.ts')),
    ...(await import('../scripts/lib/worktreePaths.ts')),
    ...(await import('../scripts/lib/sdd.ts')),
  };
}
async function fixture(origin: string | null = 'https://github.com/example/payments.git') {
  const a = await api();
  const root = newFolder('local-work');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  const context = join(root, 'context');
  setSettings(context);
  const repo = newRepoWithTwoCommits();
  if (origin) git('-C', repo.repo, 'remote', 'add', 'origin', origin);
  a.setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo.repo] });
  const work = a.createLocalWork({ title: 'Repair payment export', workspacePath: repo.repo, profile: 'bugfix' });
  const branch = 'user/jdoe/existing-repair';
  git('-C', repo.repo, 'switch', '-qc', branch);
  return { a, root, context, work, branch, ...repo };
}
function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: newFolder('unrelated-launcher'), env: process.env, encoding: 'utf8',
  });
  return { code: result.status, json: JSON.parse(result.stdout) };
}

// Native debugger boundaries let the child fail or stop with real filesystem
// operations, without mocking storage or adding fault hooks to production.
function createAtStorageBoundary(mode: 'failure' | 'interruption' | 'collision' | 'empty-collision') {
  const url = (name: string) => JSON.stringify(pathToFileURL(join(REPO, 'scripts', 'lib', `${name}.ts`)).href);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { Session } from 'node:inspector';
    import { mkdirSync, writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    import { atomicJson } from ${url('localState')};
    import { createLocalWork } from ${url('work')};
    import { contextPath } from ${url('settings')};
    const emit = value => writeSync(1, JSON.stringify(value) + '\\n');
    const session = new Session();
    session.connect();
    const post = (method, params = {}) => new Promise((resolve, reject) =>
      session.post(method, params, (error, result) => error ? reject(error) : resolve(result)));
    await post('Debugger.enable');
    globalThis.storageBoundary = atomicJson;
    const { result: { objectId } } = await post('Runtime.evaluate', { expression: 'globalThis.storageBoundary' });
    await post('Debugger.setBreakpointOnFunctionCall', { objectId });
    let injected = false;
    session.on('Debugger.paused', ({ params }) => {
      session.post('Debugger.evaluateOnCallFrame', {
        callFrameId: params.callFrames[0].callFrameId, expression: 'JSON.stringify({ path, value })',
      }, (error, result) => {
        if (error) throw error;
        const { path, value } = JSON.parse(result.result.value);
        if (injected || !path.endsWith('work.json')) return;
        injected = true;
        const canonical = join(contextPath(), 'local', value.ref.uuid);
        const prior = { ...value, title: 'Existing user record' };
        emit({ boundary: path, canonical, key: value.key, prior });
        if (${JSON.stringify(mode)} === 'interruption') process.exit(86);
        if (${JSON.stringify(mode)} === 'failure') mkdirSync(path);
        else {
          mkdirSync(canonical, { recursive: true });
          if (${JSON.stringify(mode)} === 'collision')
            writeFileSync(join(canonical, 'work.json'), JSON.stringify(prior) + '\\n');
        }
      });
      session.post('Debugger.resume');
    });
    try { emit({ work: createLocalWork({ title: 'New local request' }) }); }
    catch (error) { emit({ error: error.code, message: error.message }); process.exitCode = 1; }
    finally { session.disconnect(); }
  `], { cwd: REPO, env: process.env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.error, undefined, result.stderr);
  const messages = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const boundary = messages.find(message => message.boundary);
  assert.ok(boundary, result.stderr);
  return { code: result.status, boundary, outcome: messages.at(-1) };
}

for (const mode of ['failure', 'interruption'] as const) {
  it(`keeps numeric ADO execution usable after local creation ${mode}`, async () => {
    const a = await api();
    const ctx = newContext();
    newItem({ org: 'contoso', project: 'Storage', id: 303, kind: 'parent', type: 'User Story', title: 'Ordinary execution' });
    const old = newItemWorktree(ctx, 303);
    assert.equal(cli('execution-context', '-Id', '303').code, 0);
    const child = createAtStorageBoundary(mode);
    assert.equal(child.code, mode === 'interruption' ? 86 : 1);
    if (mode === 'failure') assert.match(child.outcome.error, /^(EPERM|EACCES|EISDIR|ENOTEMPTY|EEXIST)$/);
    const packet = cli('execution-context', '-Id', '303');
    assert.equal(packet.code, 0, JSON.stringify(packet.json));
    assert.equal(packet.json.codeRoot, old.repo);
    assert.deepEqual(a.localWorks(), []);
    assert.deepEqual(readdirSync(join(ctx.context, 'local')), []);
    if (mode === 'interruption') assert.ok(existsSync(dirname(child.boundary.boundary)), 'interrupted staging remains outside inventory');
    assert.equal(cli('baseline', '-Id', '303', '-BuildCommand', 'echo still usable').code, 0);
    assert.equal(cli('code-path', '-Id', '303', '-Path', 'a.txt').code, 0);
  });
}

it('publishes complete local records without overwriting a colliding existing record', async () => {
  const a = await api();
  newContext();
  const child = createAtStorageBoundary('collision');
  assert.equal(child.code, 0, JSON.stringify(child.outcome));
  assert.notEqual(child.outcome.work.key, child.boundary.key);
  const file = join(child.boundary.canonical, 'work.json');
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(child.boundary.prior) + '\n');
  assert.equal(a.resolveWork(child.boundary.key).title, 'Existing user record');
  assert.equal(a.resolveWork(child.outcome.work.key).title, 'New local request');
  assert.equal(a.localWorks().length, 2);
  assert.equal(JSON.parse(readFileSync(join(child.outcome.work.artifactRoot, 'work.json'), 'utf8')).schemaVersion, 2);
});

it('preserves an empty canonical UUID collision and diagnoses its unfinished reservation', async () => {
  const a = await api();
  newContext();
  const child = createAtStorageBoundary('empty-collision');
  assert.equal(child.code, 0, JSON.stringify(child.outcome));
  assert.notEqual(child.outcome.work.key, child.boundary.key);
  assert.deepEqual(readdirSync(child.boundary.canonical), []);
  assert.throws(() => a.workCheckouts(), (error: any) => {
    assert.equal(error.code, 'ASDF_WORK_NOT_FOUND');
    assert.ok(error.message.includes(join(child.boundary.canonical, 'work.json')));
    assert.match(error.message, /restore|backup/i);
    assert.match(error.message, /reservation|checkout/i);
    return true;
  });
  assert.ok(existsSync(child.boundary.canonical));
});

it('diagnoses missing and corrupt canonical local records without hiding them from numeric execution', async () => {
  const a = await api();
  const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 304, kind: 'parent', type: 'User Story', title: 'Corruption check' });
  newItemWorktree(ctx, 304);
  const work = a.createLocalWork({ title: 'Canonical reservation' });
  const file = join(work.artifactRoot, 'work.json');
  const original = readFileSync(file, 'utf8');
  for (const [content, code] of [
    [null, 'ASDF_WORK_NOT_FOUND'], ['{', 'ASDF_WORK_INVALID'],
    [JSON.stringify({ ...JSON.parse(original), schemaVersion: 1 }), 'ASDF_WORK_INVALID'],
  ] as const) {
    if (content === null) rmSync(file);
    else writeFileSync(file, content);
    const packet = cli('execution-context', '-Id', '304');
    assert.equal(packet.code, 1);
    assert.equal(packet.json.error, code);
    assert.ok(packet.json.message.includes(file), packet.json.message);
    assert.match(packet.json.message, /restore|backup/i);
    assert.match(packet.json.message, /reservation|checkout/i);
    assert.ok(existsSync(work.artifactRoot));
    if (content !== null) assert.equal(readFileSync(file, 'utf8'), content);
    writeFileSync(file, original);
    assert.equal(cli('execution-context', '-Id', '304').code, 0);
  }
  const malformed = join(ctx.context, 'local', 'unfinished-user-entry');
  mkdirSync(malformed);
  writeFileSync(join(malformed, 'notes.txt'), 'User data');
  const packet = cli('execution-context', '-Id', '304');
  assert.equal(packet.json.error, 'ASDF_WORK_REFERENCE');
  assert.ok(packet.json.message.includes(malformed), packet.json.message);
  assert.match(packet.json.message, /move|restore/i);
  assert.equal(readFileSync(join(malformed, 'notes.txt'), 'utf8'), 'User data');
});

it('diagnoses escaped canonical records before numeric execution without modifying the linked target', async () => {
  const a = await api();
  const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 305, kind: 'parent', type: 'User Story', title: 'Escape check' });
  newItemWorktree(ctx, 305);
  const work = a.createLocalWork({ title: 'Escaped reservation' });
  const moved = join(newFolder('escaped-canonical'), 'record');
  renameSync(work.artifactRoot, moved);
  const before = readFileSync(join(moved, 'work.json'), 'utf8');
  symlinkSync(moved, work.artifactRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const packet = cli('execution-context', '-Id', '305');
  assert.equal(packet.json.error, 'ASDF_ARTIFACT_PATH');
  assert.ok(packet.json.message.includes(work.artifactRoot), packet.json.message);
  assert.match(packet.json.message, /restore|link/i);
  assert.equal(readFileSync(join(moved, 'work.json'), 'utf8'), before);
});

it('creates and resolves v2 local work without numeric IDs or ADO configuration', async () => {
  const { a, work, context } = await fixture();
  assert.match(work.key, /^local:[0-9a-f-]{36}$/);
  assert.deepEqual(work.ref, { kind: 'local', uuid: work.key.slice(6) });
  assert.equal(work.legacyId, undefined);
  assert.equal(work.artifactRoot, join(context, 'local', work.key.slice(6)));
  assert.equal(work.lifecycle.stage, 'tracked');
  assert.equal(work.delivery.mode, 'local');
  const file = join(work.artifactRoot, 'work.json');
  const before = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(before).schemaVersion, 2);
  assert.deepEqual(a.resolveWork(work.key), work);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(existsSync(join(context, 'asdf.config.json')), false);
  assert.deepEqual(cli('items').json, []);
  assert.equal(cli('work', '-Work', work.key).json.key, work.key);
  const another = a.createLocalWork({ title: work.title });
  assert.notEqual(another.key, work.key);
  assert.notEqual(another.artifactRoot, work.artifactRoot);
  assert.equal(readFileSync(file, 'utf8'), before);
});

it('permits design before a Git checkout exists but never silently initializes one', async () => {
  const a = await api();
  const root = newFolder('design-only');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  const work = a.createLocalWork({ title: 'Explore a new idea', profile: 'feature' });
  assert.equal(work.repository, null);
  assert.throws(() => a.workExecutionContext(work), { code: 'ASDF_EXECUTION_CONTEXT' });
  assert.equal(existsSync(join(root, '.git')), false);
});

it('resolves genuine ADO keys with legacy version and collision checks preserved', async () => {
  const a = await api();
  const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 37, kind: 'parent', type: 'User Story', title: 'Existing' });
  const file = join(ctx.context, '37-existing', 'state.json');
  const record = getItem(37);
  writeFileSync(file, JSON.stringify({ ...record, schemaVersion: 1 }));
  const before = readFileSync(file, 'utf8');
  const work = a.resolveWork('ado:CONTOSO:37');
  assert.equal(work.key, 'ado:contoso:37');
  assert.equal(work.legacyId, 37);
  assert.equal(work.lifecycle.stage, 'tracked');
  assert.throws(() => a.resolveWork('ado:other:37'), { code: 'ASDF_ID_CLASH' });
  for (const key of ['37', 'ado:contoso:0', 'ado:contoso:-1', 'ado:contoso:01', 'ado:contoso:1.5', 'local:37', 'local:../escape']) {
    assert.throws(() => a.resolveWork(key), { code: 'ASDF_WORK_REFERENCE' });
  }
  setItem(37, { title: 'Updated' });
  assert.equal(getItem(37).schemaVersion, 1);
  assert.notEqual(readFileSync(file, 'utf8'), before);
});

it('rejects local v1/unknown formats, misplaced keys, collisions and directory-link escapes', async () => {
  const { a, work, context, root } = await fixture();
  const file = join(work.artifactRoot, 'work.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  for (const schemaVersion of [1, 3]) {
    writeFileSync(file, JSON.stringify({ ...record, schemaVersion }));
    assert.throws(() => a.resolveWork(work.key), { code: 'ASDF_WORK_INVALID' });
  }
  writeFileSync(file, JSON.stringify({ ...record, key: 'local:11111111-1111-4111-8111-111111111111' }));
  assert.throws(() => a.resolveWork(work.key), { code: 'ASDF_WORK_INVALID' });
  writeFileSync(file, JSON.stringify(record));
  const local = join(context, 'local');
  renameSync(local, join(root, 'moved-local'));
  symlinkSync(join(root, 'moved-local'), local, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => a.resolveWork(work.key), { code: 'ASDF_ARTIFACT_PATH' });
  assert.throws(() => a.createLocalWork({ title: 'Another idea' }), { code: 'ASDF_ARTIFACT_PATH' });
});

for (const origin of ['https://github.com/example/payments.git', null]) {
  it(`runs baseline/tests/review in a verified ${origin ? 'GitHub' : 'originless'} checkout from another launcher`, async () => {
    const { a, work, repo, branch, head } = await fixture(origin);
    const packet = a.recordWorkCheckout(work, repo, 'Adopt the README-created branch');
    assert.equal(packet.codeRoot, repo);
    assert.equal(packet.branch, branch);
    assert.equal(packet.workKey, work.key);
    assert.equal('itemId' in packet, false);
    assert.equal('customInstructions' in packet, false);
    const baseline = cli('baseline', '-Work', work.key, '-BuildCommand', 'echo baseline > baseline-marker.txt');
    assert.equal(baseline.code, 0, JSON.stringify(baseline.json));
    assert.equal(baseline.json.recorded, true);
    assert.ok(existsSync(join(repo, 'baseline-marker.txt')));
    writeFileSync(join(work.artifactRoot, 'plan.md'), '### Task 1: Repair\nDo the bounded repair\n');
    const start = cli('task-start', '-Work', work.key, '-PlanPath', 'plan.md', '-TaskNumber', '1', '-RepoPath', repo);
    assert.equal(start.code, 0, JSON.stringify(start.json));
    assert.equal(start.json.base, head);
    const done = cli('task-done', '-Work', work.key, '-TaskNumber', '1', '-Base', head, '-RepoPath', repo,
      '-TestCommand', 'echo tested > tested-marker.txt');
    assert.equal(done.code, 0, JSON.stringify(done.json));
    assert.equal(done.json.recorded, true);
    assert.ok(existsSync(join(repo, 'tested-marker.txt')));
    writeFileSync(join(repo, 'a.txt'), 'repair\n');
    git('-C', repo, 'commit', '-qam', 'repair payment export');
    const final = git('-C', repo, 'rev-parse', 'HEAD');
    const review = cli('review-package', '-Work', work.key, '-RepoPath', repo, '-Base', head, '-Head', final);
    assert.equal(review.code, 0, JSON.stringify(review.json));
    assert.match(readFileSync(review.json.path, 'utf8'), /repair payment export/);
    const delivery = a.resolveWork(work.key).delivery;
    assert.ok(delivery.mode === 'local');
    assert.equal(delivery.deliveryOutcome, null);
    assert.equal(git('-C', repo, 'branch', '--show-current'), branch);
  });
}

it('binds originless identity to actual Git metadata rather than accepting a replacement repository', async () => {
  const { a, work, repo, root } = await fixture(null);
  a.recordWorkCheckout(work, repo, 'Adopt branch');
  const old = join(root, 'old-git');
  renameSync(join(repo, '.git'), old);
  git('-C', repo, 'init', '-q');
  git('-C', repo, 'switch', '-qc', 'user/jdoe/existing-repair');
  assert.throws(() => a.workExecutionContext(a.resolveWork(work.key)), { code: 'ASDF_EXECUTION_CONTEXT' });
});

it('supports ADO PR metadata independently of work tracking and rejects fictional GitHub PR delivery', async () => {
  const { a, repo } = await fixture('https://dev.azure.com/contoso/Commerce/_git/Payments');
  const work = a.createLocalWork({ title: 'Untracked repair', workspacePath: repo, delivery: 'pr' });
  assert.equal(work.delivery.mode, 'pr');
  assert.equal(work.delivery.provider, 'ado');
  assert.deepEqual(work.delivery.repository, { org: 'contoso', project: 'Commerce', name: 'Payments' });
  assert.equal(work.delivery.prId, null);
  assert.equal(work.legacyId, undefined);
  assert.equal('ado' in JSON.parse(readFileSync(join(work.artifactRoot, 'work.json'), 'utf8')), false);
  const github = await fixture();
  assert.throws(() => github.a.createLocalWork({ title: 'Unsupported', workspacePath: github.repo, delivery: 'pr' }), { code: 'ASDF_WORK_INVALID' });
});

it('checks policy, real origins/branches and requested repo paths before any command executes', async () => {
  const { a, work, repo, branch } = await fixture();
  git('-C', repo, 'switch', '-qc', 'feature/unsafe');
  assert.throws(() => a.recordWorkCheckout(work, repo, 'Adopt'), { code: 'ASDF_CHECKOUT_RECORD' });
  git('-C', repo, 'switch', '-q', branch);
  a.recordWorkCheckout(work, repo, 'Adopt');
  const wrong = newFolder('wrong-repo');
  assert.throws(() => a.taskDone(a.resolveWork(work.key), 1, 'HEAD', wrong, 'echo unsafe > marker.txt', ''), { code: 'ASDF_EXECUTION_CONTEXT' });
  assert.equal(existsSync(join(wrong, 'marker.txt')), false);
  git('-C', repo, 'switch', '-qc', 'user/jdoe/different');
  assert.equal(cli('execution-context', '-Work', work.key).json.error, 'ASDF_EXECUTION_CONTEXT');
  git('-C', repo, 'switch', '-q', branch);
  git('-C', repo, 'remote', 'set-url', 'origin', 'https://github.com/example/different.git');
  assert.equal(cli('baseline', '-Work', work.key, '-BuildCommand', 'echo unsafe > marker.txt').json.error, 'ASDF_EXECUTION_CONTEXT');
  assert.equal(existsSync(join(repo, 'marker.txt')), false);
});

it('requires a current baseline and explicit matching known failures rather than claiming green', async () => {
  const { a, work, repo, head } = await fixture(null);
  a.recordWorkCheckout(work, repo, 'Adopt');
  assert.equal(cli('code-path', '-Work', work.key, '-Path', 'new.ts').json.error, 'ASDF_BASELINE_REQUIRED');
  const failed = cli('baseline', '-Work', work.key, '-BuildCommand', 'exit 4');
  assert.equal(failed.code, 0);
  assert.deepEqual({ exit: failed.json.exitCode, recorded: failed.json.recorded, passed: failed.json.passed }, { exit: 4, recorded: true, passed: false });
  const done = (...extra: string[]) => cli('task-done', '-Work', work.key, '-TaskNumber', '1', '-Base', head,
    '-RepoPath', repo, '-TestCommand', 'exit 3', ...extra);
  assert.equal(done().code, 3);
  assert.equal(done().json.recorded, false);
  const known = done('-KnownFailure', 'Same restore error as the baseline log');
  assert.equal(known.code, 0);
  assert.equal(known.json.exitCode, 3);
  assert.equal(known.json.recorded, true);
  assert.match(readFileSync(join(work.artifactRoot, 'sdd', 'ledger.md'), 'utf8'), /known baseline failure/);
  cli('baseline', '-Work', work.key, '-BuildCommand', 'echo green');
  assert.equal(done('-KnownFailure', 'old failure').json.error, 'ASDF_BASELINE_PASSED');
  const baseline = join(work.artifactRoot, 'baseline.json');
  const record = JSON.parse(readFileSync(baseline, 'utf8'));
  writeFileSync(baseline, JSON.stringify({ ...record, branch: 'user/jdoe/other' }));
  assert.equal(cli('code-path', '-Work', work.key, '-Path', 'new.ts').json.error, 'ASDF_BASELINE_REQUIRED');
});

it('rejects outside, artifact, git-metadata, nested-repository and junction paths while retaining instructions', async () => {
  const { a, work, repo, root } = await fixture();
  a.recordWorkCheckout(work, repo, 'Adopt');
  a.runBaseline(a.resolveWork(work.key), '', 'echo green');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  git('init', '-q', join(repo, 'nested'));
  for (const path of [join(outside, 'new.ts'), join(work.artifactRoot, 'new.ts'), '..', '.git', join('linked', 'new.ts'), join('nested', 'new.ts')]) {
    assert.equal(cli('code-path', '-Work', work.key, '-Path', path).json.error, 'ASDF_CODE_PATH', path);
  }
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'AGENTS.md'), 'Root instructions');
  writeFileSync(join(repo, 'src', 'AGENTS.md'), 'Source instructions');
  const result = cli('code-path', '-Work', work.key, '-Path', join('src', 'new.ts'));
  assert.equal(result.code, 0, JSON.stringify(result.json));
  assert.equal(result.json.path, join(realpathSync.native(repo), 'src', 'new.ts'));
  assert.deepEqual(result.json.instructions.directory, [join(realpathSync.native(repo), 'src', 'AGENTS.md')]);
  symlinkSync(outside, join(work.artifactRoot, 'sdd'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => a.reviewPackage(a.resolveWork(work.key), repo, 'HEAD', 'HEAD', ''), { code: 'ASDF_ARTIFACT_PATH' });
  assert.equal(existsSync(join(outside, 'review.diff')), false);
});

it('refuses unfinished local-local and ADO-local shared checkouts and overlapping worktree reservations', async () => {
  const { a, work, repo } = await fixture();
  a.recordWorkCheckout(work, repo, 'Adopt');
  const second = a.createLocalWork({ title: 'Second', workspacePath: repo });
  assert.throws(() => a.recordWorkCheckout(second, repo, 'Share'), { code: 'ASDF_CHECKOUT_IN_USE' });
  assert.throws(() => a.validateWorkWorktreeLocation(second, join(repo, 'nested-wt')), { code: 'ASDF_EXECUTION_CONTEXT' });
  const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 91, kind: 'parent', type: 'User Story', title: 'Legacy' });
  const old = newItemWorktree(ctx, 91);
  const local = a.createLocalWork({ title: 'Local in ADO repo', workspacePath: ctx.workspace });
  assert.throws(() => a.recordWorkCheckout(local, old.repo, 'Share'), { code: 'ASDF_CHECKOUT_IN_USE' });
  setItemStage(91, 'done');
  assert.equal(a.recordWorkCheckout(local, old.repo, 'Reuse finished checkout').codeRoot, old.repo);
  newItem({ org: 'contoso', project: 'Storage', id: 92, kind: 'parent', type: 'User Story', title: 'Other' });
  setItem(92, { repo: { ...getItem(91).repo } });
  assert.equal(cli('execution-context', '-Id', '92').json.error, 'ASDF_EXECUTION_CONTEXT');
});

it('uses exactly one numeric Id or Work selector on every execution/SDD command', async () => {
  const { a, work, repo } = await fixture();
  a.recordWorkCheckout(work, repo, 'Adopt');
  const entries: [string, string[]][] = [
    ['execution-context', []], ['code-path', ['-Path', 'a.txt']],
    ['baseline', ['-BuildCommand', 'echo green']], ['checkout-record', ['-Path', repo, '-Reason', 'Adopt']],
    ['worktree-path', []], ['source-fallback', ['-BaseRef', 'origin/main', '-Reason', 'README']],
    ['review-package', ['-RepoPath', repo, '-Base', 'HEAD', '-Head', 'HEAD']],
    ['task-start', ['-PlanPath', 'plan.md', '-TaskNumber', '1', '-RepoPath', repo]],
    ['task-done', ['-TaskNumber', '1', '-RepoPath', repo, '-Base', 'HEAD', '-TestCommand', 'echo green']],
    ['task-brief', ['-PlanPath', 'plan.md', '-TaskNumber', '1']], ['ledger-add', ['-Text', 'Observation']],
  ];
  for (const [command, args] of entries) {
    assert.equal(cli(command, ...args).json.error, 'ASDF_BAD_ARGUMENT', command);
    assert.equal(cli(command, '-Id', '1', '-Work', work.key, ...args).json.error, 'ASDF_BAD_ARGUMENT', command);
    assert.equal(cli(command, '-Work', work.key, '-Work', work.key, ...args).json.error, 'ASDF_BAD_ARGUMENT', command);
  }
  assert.equal(cli('execution-context', '-Work', work.key).code, 0);
  assert.throws(() => a.shellWorkingDirectory('relative'), { code: 'ASDF_EXECUTION_CONTEXT' });
  if (process.platform === 'win32') assert.throws(() => a.shellWorkingDirectory('\\\\server\\share\\work'), { code: 'ASDF_EXECUTION_CONTEXT' });
});

it('reserves a local worktree without creating it, then adopts the real linked checkout', async () => {
  const { a, work, repo } = await fixture(null);
  const parent = process.platform === 'win32' ? join(parse(repo).root, 'w') : '/w';
  a.setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo], worktreeRoot: parent });
  const reserved = cli('worktree-path', '-Work', work.key);
  assert.equal(reserved.code, 0, JSON.stringify(reserved.json));
  assert.equal(existsSync(reserved.json.path), false);
  assert.equal(cli('worktree-path', '-Work', work.key).json.path, reserved.json.path);
  assert.equal(cli('execution-context', '-Work', work.key).json.error, 'ASDF_EXECUTION_CONTEXT');
  // Keep the real fixture outside the repo and inside this task's owned root,
  // rather than creating a short directory in a user's actual worktree parent.
  const linked = join(newFolder('local-linked'), 'checkout');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'user/jdoe/linked-local', linked);
  const recorded = cli('checkout-record', '-Work', work.key, '-Path', linked, '-Reason', 'README linked checkout');
  assert.equal(recorded.code, 0, JSON.stringify(recorded.json));
  assert.equal(recorded.json.checkoutMode, 'worktree');
  assert.equal(a.runBaseline(a.resolveWork(work.key), '', 'echo linked').passed, true);
  assert.equal(cli('execution-context', '-Work', work.key).json.codeRoot, linked);
});

it('rejects artifact-root checkouts before recording them and supports explicit source adoption without remotes', async () => {
  const { a, work, repo } = await fixture(null);
  const nested = join(work.artifactRoot, 'checkout');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'user/jdoe/inside-artifacts', nested);
  const before = readFileSync(join(work.artifactRoot, 'work.json'), 'utf8');
  assert.throws(() => a.recordWorkCheckout(work, nested, 'Wrong artifact checkout'), { code: 'ASDF_EXECUTION_CONTEXT' });
  assert.equal(readFileSync(join(work.artifactRoot, 'work.json'), 'utf8'), before);
  assert.equal(cli('source-fallback', '-Work', work.key, '-BaseRef', 'origin/main', '-Reason', 'No remote').json.error, 'ASDF_SOURCE_FALLBACK');
  assert.equal(git('-C', repo, 'remote'), '');
  a.recordWorkCheckout(work, repo, 'Adopt source directly');
  assert.equal(cli('source-fallback', '-Work', work.key, '-BaseRef', 'origin/main', '-Reason', 'Already adopted').json.codeRoot, repo);
});

it('rejects empty tests and mismatched baseline success claims without recording completion', async () => {
  const { a, work, repo, head } = await fixture();
  a.recordWorkCheckout(work, repo, 'Adopt');
  a.runBaseline(a.resolveWork(work.key), '', 'exit 4');
  const baseline = join(work.artifactRoot, 'baseline.json');
  const record = JSON.parse(readFileSync(baseline, 'utf8'));
  writeFileSync(baseline, JSON.stringify({ ...record, passed: true }));
  assert.equal(cli('code-path', '-Work', work.key, '-Path', 'new.ts').json.error, 'ASDF_BASELINE_REQUIRED');
  a.runBaseline(a.resolveWork(work.key), '', 'echo green');
  assert.equal(cli('task-done', '-Work', work.key, '-TaskNumber', '1', '-Base', head, '-RepoPath', repo, '-TestCommand', ' ').json.error, 'ASDF_BAD_ARGUMENT');
  assert.equal(existsSync(join(work.artifactRoot, 'sdd', 'ledger.md')), false);
});

it('rejects a retargeted workspace junction even when origin and branch names agree', async () => {
  const { a, root, context, repo } = await fixture();
  const alias = join(root, 'workspace-alias');
  symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  a.setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [alias] });
  const work = a.createLocalWork({ title: 'Aliased checkout', workspacePath: alias });
  a.recordWorkCheckout(work, alias, 'README alias');
  const replacement = newRepoWithTwoCommits();
  git('-C', replacement.repo, 'remote', 'add', 'origin', 'https://github.com/example/payments.git');
  git('-C', replacement.repo, 'switch', '-qc', 'user/jdoe/existing-repair');
  rmSync(alias);
  symlinkSync(replacement.repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(cli('baseline', '-Work', work.key, '-BuildCommand', 'echo unsafe > marker.txt').json.error, 'ASDF_EXECUTION_CONTEXT');
  assert.equal(existsSync(join(replacement.repo, 'marker.txt')), false);
  assert.equal(existsSync(join(context, 'asdf.config.json')), false);
});

it('rejects spoofed ADO delivery identity and fictional local merged/completed records', async () => {
  const { a, work, repo } = await fixture('https://dev.azure.com/contoso/Commerce/_git/Payments');
  a.recordWorkCheckout(work, repo, 'Adopt');
  const file = join(work.artifactRoot, 'work.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...record, repository: { ...record.repository,
    identity: { ...record.repository.identity, project: 'Spoofed' } },
    delivery: { mode: 'pr', provider: 'ado', repository: { org: 'contoso', project: 'Spoofed', name: 'Payments' }, prId: 123 } }));
  assert.throws(() => a.workExecutionContext(a.resolveWork(work.key)));
  for (const stage of ['merged', 'merging', 'done']) {
    writeFileSync(file, JSON.stringify({ ...record, lifecycle: { stage, resumeStage: null } }));
    assert.throws(() => a.resolveWork(work.key), { code: 'ASDF_WORK_INVALID' });
  }
});

it('rejects baseline HEAD changes and unreachable commits while leaving failed runs truthful', async () => {
  const { a, work, repo, branch } = await fixture(null);
  a.recordWorkCheckout(work, repo, 'Adopt');
  const result = cli('baseline', '-Work', work.key, '-BuildCommand', 'git commit --allow-empty -qm changed-head');
  assert.equal(result.json.error, 'ASDF_EXECUTION_CONTEXT');
  const baseline = JSON.parse(readFileSync(join(work.artifactRoot, 'baseline.json'), 'utf8'));
  assert.equal(baseline.exitCode, null);
  assert.match(readFileSync(join(work.artifactRoot, 'baseline.log'), 'utf8'), /Exit code: 0/);
  assert.equal(cli('code-path', '-Work', work.key, '-Path', 'a.txt').json.error, 'ASDF_BASELINE_REQUIRED');
  a.runBaseline(a.resolveWork(work.key), '', 'echo green');
  git('-C', repo, 'switch', '--orphan', 'user/jdoe/unrelated-history');
  writeFileSync(join(repo, 'other.txt'), 'unrelated\n');
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'unrelated root');
  const unrelated = git('-C', repo, 'rev-parse', 'HEAD');
  git('-C', repo, 'switch', '-q', branch);
  const file = join(work.artifactRoot, 'baseline.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), head: unrelated }));
  assert.equal(cli('code-path', '-Work', work.key, '-Path', 'a.txt').json.error, 'ASDF_BASELINE_REQUIRED');
});

it('keeps genuine numeric ADO execution compatible through the Work selectors', async () => {
  const a = await api();
  const ctx = newContext();
  newItem({ org: 'contoso', project: 'Storage', id: 88, kind: 'parent', type: 'User Story', title: 'Compatible' });
  const old = newItemWorktree(ctx, 88);
  const file = join(ctx.context, '88-compatible', 'state.json');
  writeFileSync(file, JSON.stringify({ ...getItem(88), schemaVersion: 1 }));
  const before = readFileSync(file, 'utf8');
  const packet = cli('execution-context', '-Work', 'ado:contoso:88');
  assert.equal(packet.code, 0, JSON.stringify(packet.json));
  assert.equal(packet.json.legacyId, 88);
  assert.equal(packet.json.codeRoot, old.repo);
  assert.equal(cli('baseline', '-Work', 'ado:contoso:88', '-BuildCommand', 'echo green').code, 0);
  const afterMutation = readFileSync(file, 'utf8');
  const review = cli('review-package', '-Work', 'ado:contoso:88', '-RepoPath', old.repo, '-Base', old.base, '-Head', old.head);
  assert.equal(review.code, 0, JSON.stringify(review.json));
  assert.equal(cli('code-path', '-Work', 'ado:contoso:88', '-Path', 'new.ts').code, 0);
  assert.equal(cli('execution-context', '-Id', '88').json.itemId, 88);
  assert.equal(a.resolveWork('ado:contoso:88').schemaVersion, 1);
  assert.equal(readFileSync(file, 'utf8'), afterMutation);
});

it('validates local worktree paths without requiring an ADO business backlog', async () => {
  const { a, work, context } = await fixture();
  writeFileSync(join(context, 'asdf.config.json'), JSON.stringify({ schemaVersion: 2, userName: 'jdoe' }));
  const outside = join(newFolder('uncreated-worktree'), 'checkout');
  assert.equal(a.validateWorkWorktreeLocation(work, outside), outside);
  assert.equal(existsSync(outside), false);
});

it('rejects an old WorkContext after the settings pointer changes instead of writing into a copied record', async () => {
  const { a, work, root } = await fixture();
  const copyContext = join(root, 'another-context');
  const copied = join(copyContext, 'local', work.key.slice(6));
  mkdirSync(copied, { recursive: true });
  writeFileSync(join(copied, 'work.json'), readFileSync(join(work.artifactRoot, 'work.json')));
  setSettings(copyContext);
  assert.throws(() => a.workArtifactPath(work, 'stale-report.md'), { code: 'ASDF_WORK_INVALID' });
  assert.throws(() => a.ledgerAdd(work, 'Stale report'), { code: 'ASDF_WORK_INVALID' });
  assert.equal(existsSync(join(copied, 'sdd')), false);
});

it('binds local review and completion ranges to the current checkout HEAD and ancestry', async () => {
  const { a, work, repo, head, branch } = await fixture();
  a.recordWorkCheckout(work, repo, 'Adopt');
  a.runBaseline(a.resolveWork(work.key), '', 'echo green');
  git('-C', repo, 'commit', '--allow-empty', '-qm', 'current repair');
  const current = git('-C', repo, 'rev-parse', 'HEAD');
  assert.equal(cli('review-package', '-Work', work.key, '-RepoPath', repo, '-Base', head, '-Head', head).json.error, 'ASDF_EXECUTION_CONTEXT');
  git('-C', repo, 'switch', '--orphan', 'user/jdoe/unrelated-review');
  writeFileSync(join(repo, 'other.txt'), 'unrelated\n');
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'unrelated review root');
  const unrelated = git('-C', repo, 'rev-parse', 'HEAD');
  git('-C', repo, 'switch', '-q', branch);
  assert.equal(cli('review-package', '-Work', work.key, '-RepoPath', repo, '-Base', unrelated, '-Head', current).json.error, 'ASDF_EXECUTION_CONTEXT');
  assert.equal(cli('task-done', '-Work', work.key, '-TaskNumber', '1', '-RepoPath', repo, '-Base', unrelated, '-TestCommand', 'echo unsafe > marker.txt').json.error, 'ASDF_EXECUTION_CONTEXT');
  assert.equal(existsSync(join(repo, 'marker.txt')), false);
  assert.equal(existsSync(join(work.artifactRoot, 'sdd')), false);
});

it('does not acquire a local storage guard through a junction outside this work', async () => {
  const { a, work, repo } = await fixture();
  const outside = newFolder('outside-work-guard');
  symlinkSync(outside, join(work.artifactRoot, '.work-guard'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => a.recordWorkCheckout(work, repo, 'Adopt'), { code: 'ASDF_ARTIFACT_PATH' });
  assert.equal(JSON.parse(readFileSync(join(work.artifactRoot, 'work.json'), 'utf8')).repository.checkout, null);
});

it('does not hide an unfinished checkout reservation when its local record directory becomes a junction', async () => {
  const { a, work, repo, root } = await fixture();
  a.recordWorkCheckout(work, repo, 'Adopt');
  const second = a.createLocalWork({ title: 'Other recorded reservation', workspacePath: repo });
  const file = join(second.artifactRoot, 'work.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  // An interrupted/external record change must not be interpreted as no peer.
  writeFileSync(file, JSON.stringify({ ...record, repository: a.resolveWork(work.key).repository }));
  assert.throws(() => a.workExecutionContext(a.resolveWork(work.key)), { code: 'ASDF_EXECUTION_CONTEXT' });
  const moved = join(root, 'moved-peer-record');
  renameSync(second.artifactRoot, moved);
  symlinkSync(moved, second.artifactRoot, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => a.workExecutionContext(a.resolveWork(work.key)), { code: 'ASDF_ARTIFACT_PATH' });
});
