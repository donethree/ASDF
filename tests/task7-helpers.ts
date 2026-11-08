import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newContext, fixtureRepo, fixtureStage, git, STORAGE_URL } from './helpers.ts';
import { newItem, itemPath } from '../scripts/lib/items.ts';
import { resolveWork } from '../scripts/lib/work.ts';

export function catalogFixture() {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Export' });
  fixtureRepo(42, 'Storage');
  fixtureStage(42, 'new');
  const nativeId = randomUUID(), threadId = randomUUID();
  const home = join(ctx.context, 'owned-host');
  process.env.COPILOT_HOME = home;
  delete process.env.COPILOT_AGENT_SESSION_ID;
  const nativeRoot = join(home, 'session-state', nativeId);
  mkdirSync(nativeRoot, { recursive: true });
  writeFileSync(join(nativeRoot, 'events.jsonl'), '{"type":"session.start","data":{}}\n');
  const root = itemPath(42)!;
  const binding = { schemaVersion: 1, backend: 'copilot-cli', item: { id: 42, org: 'contoso', project: 'Storage', kind: 'parent' },
    sessionId: nativeId, name: 'Export', createdAt: '2026-11-07T12:00:00Z', provisioning: 'confirmed', previous: [] };
  mkdirSync(join(root, 'session'), { recursive: true });
  writeFileSync(join(root, 'session', 'binding.json'), JSON.stringify(binding));
  const work = resolveWork('ado:contoso:42');
  return { ctx, nativeId, threadId, nativeRoot, root, binding, work };
}
export function mappingFixture(root: string, workKey: string, nativeSessionId: string, threadId: string | null, cwd: string) {
  mkdirSync(join(root, 'session'), { recursive: true });
  const mapping = { schemaVersion: 2, kind: 'host-session', backend: 'copilot-cli', workKey, nativeSessionId, threadId,
    source: { kind: 'sessionStart', sessionId: nativeSessionId, cwd, timestamp: '2026-11-07T12:00:00Z', source: 'resume' } };
  writeFileSync(join(root, 'session', 'host.json'), JSON.stringify(mapping));
  return mapping;
}
export function historicalLocal(ctx: ReturnType<typeof newContext>, stage = 'tracked', pr = false) {
  const uuid = randomUUID(), key = `local:${uuid}`, root = join(ctx.context, 'local', uuid);
  const record = { schemaVersion: 2, key, ref: { kind: 'local', uuid }, title: 'Local export', profile: null,
    lifecycle: { stage, resumeStage: null }, createdAt: '2026-11-07T12:00:00Z',
    repository: pr ? { workspacePath: ctx.workspace, workspacePhysicalPath: ctx.workspace,
      identity: { provider: 'ado', origin: STORAGE_URL, org: 'contoso', project: 'Storage', name: 'Storage' },
      checkout: { codeRoot: ctx.workspace, physicalPath: ctx.workspace, branch: 'user/jdoe/local', reason: 'Historical source checkout',
        recordedAt: '2026-11-07T12:00:00Z', head: git('-C', ctx.workspace, 'rev-parse', 'HEAD') } } : null,
    delivery: pr ? { mode: 'pr', provider: 'ado', repository: { org: 'contoso', project: 'Storage', name: 'Storage' }, prId: 71 }
      : { mode: 'local', deliveryOutcome: null, branch: null, head: null, evidence: [] } };
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'work.json'), JSON.stringify(record));
  return { root, key, record, work: resolveWork(key) };
}
export function localPRFixture() {
  const ctx = newContext();
  git('-C', ctx.workspace, 'config', 'user.name', 'Fixture');
  git('-C', ctx.workspace, 'config', 'user.email', 'fixture@example.com');
  git('-C', ctx.workspace, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(ctx.workspace, 'source.txt'), 'local PR source\n');
  git('-C', ctx.workspace, 'add', '.');
  git('-C', ctx.workspace, 'commit', '-qm', 'Fixture');
  git('-C', ctx.workspace, 'branch', '-m', 'user/jdoe/local');
  return { ctx, ...historicalLocal(ctx, 'pr-open', true), threadId: randomUUID() };
}
export function treeBytes(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => { const p = join(e.parentPath, e.name); return [p, readFileSync(p).toString('base64')]; }));
}
