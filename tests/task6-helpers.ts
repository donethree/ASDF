import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setSettings } from '../scripts/lib/settings.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';
import { createLocalWork, resolveWork } from '../scripts/lib/work.ts';
import { recordWorkCheckout } from '../scripts/lib/sourceBranch.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';
import { loadWorkflow, runEngine, applyEngineEvent } from '../scripts/lib/engine.ts';
import { nextFromSnapshot } from '../scripts/lib/engineTransitions.ts';
import { independentNodeTests, newFolder, newRepoWithTwoCommits, git, proofFixture } from './helpers.ts';

export const file = proofFixture;
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');
export async function fixture() {
  const root = newFolder('task6');
  process.env.ASDF_SETTINGS = join(root, 'settings.json');
  setSettings(join(root, 'context'));
  const { repo, base } = newRepoWithTwoCommits();
  git('-C', repo, 'switch', '-qc', 'user/jdoe/task6');
  file(repo, 'app.js', 'export const answer = 42;\n');
  file(repo, 'acceptance.test.js', "import { test } from 'node:test';import assert from 'node:assert/strict';import { answer } from './app.js';test('answer',()=>assert.equal(answer,42));\n");
  file(repo, 'package.json', { type: 'module', scripts: { test: 'node --test acceptance.test.js' } });
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'Executable acceptance');
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [repo] });
  let work = createLocalWork({ title: 'Bounded answer', profile: 'express', workspacePath: repo });
  recordWorkCheckout(work, repo, 'Existing authorized fixture branch');
  work = resolveWork(work.key);
  independentNodeTests(() => runBaseline(work, '', 'node --check app.js'));
  const subject = { kind: 'work' as const, key: work.key };
  const snapshot = loadWorkflow(work).snapshot;
  const stage = snapshot.plan.mode === 'legacy' ? snapshot.plan.stages.find(s => s.id === 'verification')!
    : snapshot.plan.mode === 'profile' ? snapshot.plan.compiled.stages.find(s => s.id === 'verification')! : null!;
  const ticket = { schemaVersion: 2 as const, eventId: 'test-run', subject, expectedRevision: snapshot.revision,
    graphHash: snapshot.plan.mode === 'profile' ? snapshot.plan.compiled.graphHash : snapshot.plan.graphHash,
    directiveId: 'directive', actionId: 'action', stageId: 'verification', attemptId: 'attempt',
    kind: 'run-stage' as const, inputs: [], target: null, effect: null };
  const user = { kind: 'host-message', role: 'user', sessionId: 'owned-session', messageId: 'owned-message',
    text: 'Remember the exact proposed guidance for this repository.', observedAt: '2026-11-07T18:00:00Z' };
  return { root, repo, base, work, subject, snapshot, stage, ticket, user };
}
export function startCurrent(f: Awaited<ReturnType<typeof fixture>>) {
  const snapshot = loadWorkflow(f.work, { previewRules: true }).snapshot;
  const d = nextFromSnapshot(f.work, snapshot);
  if (!('ticket' in d)) throw new Error(JSON.stringify(d));
  const t = d.ticket;
  return applyEngineEvent(f.work, { schemaVersion: 2, eventId: t.eventId, subject: t.subject, expectedRevision: t.expectedRevision,
    graphHash: t.graphHash, stageId: t.stageId, attemptId: t.attemptId, actionId: t.actionId, kind: 'start', ticket: t });
}
export function engineFile(f: Awaited<ReturnType<typeof fixture>>, operation: string, value: unknown) {
  return runEngine([operation, '-File', file(f.work.artifactRoot, 'engine-input.json', value).path]);
}
