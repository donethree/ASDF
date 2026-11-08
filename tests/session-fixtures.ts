import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { artifactPath, atomicJson } from '../scripts/lib/artifacts.ts';
import { newItem } from '../scripts/lib/items.ts';
import { fixtureStage as setItemStage } from './helpers.ts';
import { lockItem } from '../scripts/lib/lock.ts';
import { identity, readBinding, runPath, sessionPath, type SessionBinding, type WorkerRun, type WorkerRequest } from '../scripts/lib/sessions.ts';
import { readWorkerClaim, type WorkerClaim } from '../scripts/lib/workerLease.ts';
import { CLI, REPO, newContext } from './helpers.ts';

export function sessionFixture(writeRequest = true) {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Export' });
  setItemStage(42, 'new');
  const owner = randomUUID();
  lockItem(42, owner);
  const binding = fixtureBinding(42, owner);
  const request: WorkerRequest = { schemaVersion: 1, backend: 'copilot-cli', item: binding.item,
    sessionId: binding.sessionId, runId: owner, owner, passId: 'pass-a', expectedStage: 'new',
    artifactRoot: artifactPath(42), mcpServer: 'ado-contoso',
    cli: { executable: process.execPath, script: CLI }, pluginRoot: REPO };
  if (writeRequest) atomicJson(runPath(42, owner, 'request.json'), request);
  return { ctx, binding, request };
}

// Seed retained pre-redesign records. These are fixture inputs, not production
// allocation/update APIs and cannot dispatch a client.
export function fixtureBinding(id: number, _owner = ''): SessionBinding {
  const existing = readBinding(id);
  if (existing) return existing;
  const binding: SessionBinding = { schemaVersion: 2, backend: 'copilot-cli', item: identity(id), sessionId: randomUUID(),
    name: `Historical ${id}`, createdAt: new Date().toISOString(), provisioning: 'reserved', previous: [] };
  atomicJson(sessionPath(id, 'binding.json'), binding);
  return binding;
}
export function fixtureRun(id: number, run: WorkerRun): void {
  const file = runPath(id, run.request.runId, 'run.json');
  const previous = (() => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } })();
  atomicJson(file, { ...run, schemaVersion: previous?.schemaVersion ?? 2,
    request: { ...run.request, schemaVersion: previous?.request.schemaVersion ?? run.request.schemaVersion } });
}
export function fixtureClaim(id: number, claim: WorkerClaim): void {
  atomicJson(sessionPath(id, 'active-run.json'), { ...claim, schemaVersion: readWorkerClaim(id)?.schemaVersion ?? 2 });
}
