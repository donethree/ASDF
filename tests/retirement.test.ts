import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { REPO, newItemWorktree, newContext, runCli, fixtureRepo, fixtureStage } from './helpers.ts';
import { newItem, itemPath } from '../scripts/lib/items.ts';
import { taskBrief } from '../scripts/lib/sdd.ts';
import { treeBytes } from './task7-helpers.ts';
import { loadWorkflow } from '../scripts/lib/engine.ts';
import { resolveWork } from '../scripts/lib/work.ts';
import { prepareSetupSave, loadSetup } from '../scripts/lib/setupState.ts';

it('retired public commands cannot allocate, read phase JSON or execute retained packets', () => {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Historical work' });
  fixtureStage(42, 'approved');
  const checkout = newItemWorktree(ctx, 42), root = itemPath(42)!;
  const old = join(ctx.context, 'custom-instructions', 'org-contoso', 'project-storage', 'repo-storage', 'instructions.json');
  mkdirSync(join(old, '..'), { recursive: true });
  writeFileSync(old, '{malformed old phase payload');
  writeFileSync(join(root, 'execution-context.json'), JSON.stringify({ customInstructions: { path: old, phases: { implementation: { before: 'RUN OLD DRIVER' } } } }));
  writeFileSync(join(root, 'plan.md'), '# Plan\n## Task 1: Preserve work\n- [ ] Do the bounded work.\n');
  mkdirSync(join(root, 'sdd'), { recursive: true });
  writeFileSync(join(root, 'sdd', 'ledger.md'), 'Hook implementation.before: incomplete invalid payload\n');
  const before = treeBytes(ctx.context);
  for (const args of [['queue'], ['queue-report'], ['do-next'], ['bg-orch'], ['phase-instructions', '-Id', '42', '-Phase', 'implementation'],
    ['worker-request'], ['worker-complete'], ['worker-fail']]) {
    const result = runCli(...args);
    assert.equal(result.code, 1);
    assert.equal(result.json.error, 'ASDF_UNKNOWN_COMMAND');
  }
  assert.deepEqual(treeBytes(ctx.context), before);
  const packet = runCli('execution-context', '-Id', '42');
  assert.equal(packet.code, 0, JSON.stringify(packet.json));
  assert.equal('customInstructions' in packet.json, false);
  const brief = taskBrief(42, join(root, 'plan.md'), 1);
  assert.doesNotMatch(readFileSync(brief, 'utf8'), /RUN OLD DRIVER|customInstructions/);
  assert.equal(readFileSync(old, 'utf8'), '{malformed old phase payload');
  assert.equal(readFileSync(join(root, 'sdd', 'ledger.md'), 'utf8'), 'Hook implementation.before: incomplete invalid payload\n');
  assert.equal(existsSync(join(REPO, 'scripts', 'asdf-worker.ts')), false);
  assert.equal(existsSync(join(REPO, 'skills', 'bg-orch')), false);
});
it('retained hook ledger text cannot masquerade as actual task completion evidence', () => {
  const ctx = newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'History' });
  const root = itemPath(42)!;
  mkdirSync(join(root, 'sdd'), { recursive: true });
  const ledger = '- Hook planning.after: Task 99: complete (commits abcdef0..abcdef1, tests: old hook → pass)\n'
    + '- 2026-11-06T08:00:00Z Task 1: complete (commits abcdef0..abcdef1, tests: npm test → pass)\n';
  writeFileSync(join(root, 'sdd', 'ledger.md'), ledger);
  const snapshot = loadWorkflow(resolveWork('ado:contoso:42')).snapshot;
  assert.equal(snapshot.plan.mode, 'legacy');
  if (snapshot.plan.mode === 'legacy') assert.deepEqual(snapshot.plan.completedTasks, [1]);
  assert.equal(readFileSync(join(root, 'sdd', 'ledger.md'), 'utf8'), ledger);
});
