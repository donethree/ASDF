import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import fs from 'node:fs';
import { mock } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import { fixture, file, startCurrent } from './task6-helpers.ts';
import { REPO } from './helpers.ts';
import { contextPath } from '../scripts/lib/settings.ts';
import { captureAdapterSource } from '../scripts/lib/engineAdapters.ts';
import { applyEngineEvent, loadWorkflow } from '../scripts/lib/engine.ts';
import { atomicText } from '../scripts/lib/localState.ts';
import { parseTransition, transitions, workLocation } from '../scripts/lib/engineStore.ts';
import { nextFromSnapshot } from '../scripts/lib/engineTransitions.ts';
import { createLocalWork } from '../scripts/lib/work.ts';
import { newRepoWithTwoCommits, git } from './helpers.ts';
import { setLocalConfig } from '../scripts/lib/localConfig.ts';

async function api() {
  assert.ok(existsSync(join(REPO, 'scripts', 'lib', 'rules.ts')), 'engine-backed scoped rules are not implemented');
  return import('../scripts/lib/rules.ts');
}
async function setup() {
  const a = await api(), f = await fixture();
  const scope = { kind: 'repository' as const, repository: f.work.repository!.identity };
  file(contextPath(), 'workflow-config.json', { schemaVersion: 2, ruleMemberships: [{
    repository: f.work.repository!.identity, scopes: [scope], packs: ['local-guidance'],
  }] });
  const proposal = { packId: 'local-guidance', scope, stages: ['verification'], key: 'compatibility',
    text: 'Verify the existing public result.', rationale: 'An exact correction.', supersedes: [],
    sourceDecision: captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-correction', subject: f.subject, source: f.user }) };
  return { a, f, scope, proposal };
}
it('candidates remain inactive; only exact explicit rule adoption promotes and replay/dedup retain history', async () => {
  const { a, f, scope, proposal } = await setup();
  const candidate = a.proposeRule(f.work, proposal);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 0);
  const source = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: candidate.hash, packId: proposal.packId, scope, source: f.user });
  a.approveRule(f.work, candidate.hash, source);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 0);
  a.promoteRule(f.work, candidate.hash);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 1);
  const revision = loadWorkflow(f.work).snapshot.revision;
  a.promoteRule(f.work, candidate.hash);
  assert.equal(loadWorkflow(f.work).snapshot.revision, revision);
  const second = a.proposeRule(f.work, { ...proposal, rationale: 'Same rule from another correction.' });
  const decision = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: second.hash, packId: proposal.packId, scope, source: { ...f.user, messageId: 'second' } });
  a.approveRule(f.work, second.hash, decision); a.promoteRule(f.work, second.hash);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 1);
});
it('scope membership is explicit, local identities work, same-named foreign repos and generic code approval cannot adopt', async () => {
  const { a, f, proposal } = await setup();
  assert.throws(() => a.proposeRule(f.work, { ...proposal, scope: { kind: 'team', org: 'other', id: 'team' } }));
  const candidate = a.proposeRule(f.work, proposal);
  const wrong = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'human-decision', subject: f.subject,
    decision: 'approve', source: f.user });
  assert.throws(() => a.approveRule(f.work, candidate.hash, wrong));
  const fake = { ...f.work, repository: { ...f.work.repository!, identity: { provider: 'github', origin: 'https://github.com/other/repo.git', owner: 'other', name: 'repo' } } };
  assert.throws(() => a.resolveRules(fake as any, f.stage));
});
it('changed candidates reject stale approval; conflicts remain visible and explicit supersession/revocation preserve history', async () => {
  const { a, f, scope, proposal } = await setup();
  const adopt = (p: any) => {
    const c = a.proposeRule(f.work, p);
    a.approveRule(f.work, c.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
      operation: 'adopt', candidateHash: c.hash, packId: p.packId, scope, source: f.user }));
    return c;
  };
  const first = adopt(proposal); a.promoteRule(f.work, first.hash);
  const second = adopt({ ...proposal, text: 'Do not retain the existing result.' }); a.promoteRule(f.work, second.hash);
  assert.equal(a.resolveRules(f.work, f.stage).conflicts.length, 1);
  const active = a.resolveRules(f.work, f.stage).rules;
  const third = adopt({ ...proposal, text: 'Use the agreed compatibility guidance.', supersedes: active.map(r => r.id) });
  a.promoteRule(f.work, third.hash);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 1);
  const current = a.resolveRules(f.work, f.stage).rules[0];
  const revoke = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'revoke', ruleIds: [current.id], packId: proposal.packId, scope, source: f.user });
  a.revokeRules(f.work, proposal.packId, [current.id], revoke);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 0);
  const stale = adopt({ ...proposal, text: 'Unchanged approved candidate.' });
  const bytes = JSON.parse(readFileSync(stale.path, 'utf8')); bytes.proposal.text = 'Changed after approval';
  writeFileSync(stale.path, JSON.stringify(bytes));
  assert.throws(() => a.promoteRule(f.work, stale.hash));
});
it('promotion interruption recovers the exact shared pack with the same journal, and rejects unauthorized shared paths', async () => {
  const { a, f, scope, proposal } = await setup();
  const candidate = a.proposeRule(f.work, proposal);
  a.approveRule(f.work, candidate.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: candidate.hash, packId: proposal.packId, scope, source: f.user }));
  let interrupted = false;
  assert.throws(() => a.promoteRule(f.work, candidate.hash, { writeAtomic(path, bytes) {
    if (path.includes(join('rules', 'packs')) && !interrupted) { interrupted = true; throw new Error('owned interruption'); }
    atomicText(path, bytes);
  } }));
  a.promoteRule(f.work, candidate.hash);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 1);
  assert.equal(loadWorkflow(f.work).snapshot.pendingRecovery, null);
  const journal = transitions(workLocation(f.work)).find(t => (t.event as any).operation === 'promote')!;
  const escaped = structuredClone(journal);
  const shared = escaped.images.find(i => i.sharedTarget)!;
  shared.path = join(contextPath(), 'unrelated.json');
  assert.throws(() => parseTransition(workLocation(f.work), escaped));
});
it('candidate provenance is required and a fabricated approval field has no journal authority', async () => {
  const { a, f, scope, proposal } = await setup();
  const { sourceDecision, ...missingSource } = proposal;
  assert.throws(() => a.proposeRule(f.work, missingSource as any), 'candidate must retain the source correction/decision');
  const origin = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-correction', subject: f.subject, source: f.user });
  const c = a.proposeRule(f.work, { ...proposal, sourceDecision: origin });
  const decision = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: c.hash, packId: proposal.packId, scope, source: f.user });
  const raw = JSON.parse(readFileSync(c.path, 'utf8'));
  raw.approval = { hash: c.hash, source: decision, at: f.user.observedAt };
  writeFileSync(c.path, JSON.stringify(raw, null, 2) + '\n');
  assert.throws(() => a.promoteRule(f.work, c.hash));
});
it('rule refresh is explicit and cannot reshuffle a running stage; future guidance stays pinned to its accepted content', async () => {
  const { a, f, scope, proposal } = await setup();
  const c = a.proposeRule(f.work, proposal);
  a.approveRule(f.work, c.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: c.hash, packId: proposal.packId, scope, source: f.user }));
  a.promoteRule(f.work, c.hash);
  const resolved = a.resolveRules(f.work, null);
  const source = captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-refresh', subject: f.subject,
    rulesHash: resolved.hash, application: 'guidance-only', source: f.user });
  assert.equal(typeof a.refreshRules, 'function', 'explicit rule refresh must be an engine-backed operation');
  a.refreshRules(f.work, source);
  assert.equal(loadWorkflow(f.work).snapshot.rules!.rules.length, 1);
  startCurrent(f);
  assert.throws(() => a.refreshRules(f.work, source));
  assert.equal(loadWorkflow(f.work).snapshot.rules!.rules[0].text, proposal.text);
});
it('a pack created between admission and before-image capture cannot erase another approved promotion', async () => {
  const { a, f, scope, proposal } = await setup();
  const first = a.proposeRule(f.work, proposal);
  a.approveRule(f.work, first.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: first.hash, packId: proposal.packId, scope, source: f.user }));
  const other = createLocalWork({ title: 'Other scoped correction', profile: 'express', workspacePath: f.repo });
  const otherSubject = { kind: 'work', key: other.key };
  const second = a.proposeRule(other, { ...proposal, key: 'other-guidance', text: 'Document the actual failure behavior.',
    sourceDecision: captureAdapterSource(other, { schemaVersion: 2, kind: 'rule-correction', subject: otherSubject, source: f.user }) });
  a.approveRule(other, second.hash, captureAdapterSource(other, { schemaVersion: 2, kind: 'rule-decision', subject: otherSubject,
    operation: 'adopt', candidateHash: second.hash, packId: proposal.packId, scope, source: f.user }));
  const path = a.rulePackPath({ kind: 'rule-pack', packId: proposal.packId, scope }), original = fs.readFileSync;
  let inserted = false;
  const patched = mock.method(fs, 'readFileSync', (...args: any[]) => {
    if (!inserted && String(args[0]) === path) { inserted = true; a.promoteRule(other, second.hash); }
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => a.promoteRule(f.work, first.hash), { code: 'ASDF_ENGINE_EVIDENCE_STALE' }); }
  finally { patched.mock.restore(); syncBuiltinESMExports(); assert.equal(inserted, true); }
  assert.deepEqual(a.resolveRules(f.work, f.stage).rules.map(r => r.key), ['other-guidance']);
  a.promoteRule(f.work, first.hash);
  assert.deepEqual(a.resolveRules(f.work, f.stage).rules.map(r => r.key).sort(), ['compatibility', 'other-guidance']);
});
it('genuine same-name repositories remain isolated while explicitly selected org/team guidance and historical memory retain their meaning', async () => {
  const { a, f, scope, proposal } = await setup(), second = newRepoWithTwoCommits();
  setLocalConfig({ schemaVersion: 2, userName: 'jdoe', workspaces: [f.repo, second.repo] });
  const other = createLocalWork({ title: 'Same-name repository', profile: 'express', workspacePath: second.repo });
  const otherScope = { kind: 'repository' as const, repository: other.repository!.identity };
  const org = { kind: 'org' as const, id: 'explicit-organization' }, team = { kind: 'team' as const, org: org.id, id: 'explicit-team' };
  file(contextPath(), 'workflow-config.json', { schemaVersion: 2, ruleMemberships: [
    { repository: f.work.repository!.identity, scopes: [scope, org, team], packs: ['local-guidance'] },
    { repository: other.repository!.identity, scopes: [otherScope], packs: ['local-guidance'] },
  ] });
  const memory = file(contextPath(), 'memory/history.md', '# Historical decision\nItem 123 chose option A. Always use A was its decision, not standing guidance.\n');
  const before = readFileSync(memory.path, 'utf8');
  const adopt = (p: any) => {
    const c = a.proposeRule(f.work, p);
    a.approveRule(f.work, c.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
      operation: 'adopt', candidateHash: c.hash, packId: p.packId, scope: p.scope, source: f.user }));
    a.promoteRule(f.work, c.hash);
  };
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 0);
  adopt(proposal); adopt({ ...proposal, scope: org, text: 'Preserve the agreed organization contract.' });
  adopt({ ...proposal, scope: team, key: 'failure-format', text: 'Document the actual team failure format.' });
  assert.equal(a.resolveRules(other, f.stage).rules.length, 0);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 3);
  assert.equal(a.resolveRules(f.work, { id: 'intake' }).rules.length, 0);
  assert.ok(a.resolveRules(f.work, f.stage).conflicts.some(c => c.key === 'compatibility'));
  assert.equal(readFileSync(memory.path, 'utf8'), before);
  assert.throws(() => a.proposeRule(f.work, { ...proposal, stages: ['unregistered-stage'] }));
});
it('the first worker reads adopted guidance and binds it; later promotions cannot alter its immutable source or approved work scope', async () => {
  const { a, f, scope, proposal } = await setup();
  const c = a.proposeRule(f.work, proposal);
  a.approveRule(f.work, c.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: c.hash, packId: proposal.packId, scope, source: f.user }));
  a.promoteRule(f.work, c.hash);
  startCurrent(f);
  const pinned = loadWorkflow(f.work).snapshot.rules!;
  assert.equal(pinned.rules.length, 1, 'metadata operations must not pin empty guidance before the first worker');
  const immutable = readFileSync(pinned.rules[0].source.path, 'utf8');
  const second = a.proposeRule(f.work, { ...proposal, key: 'additional-guidance', text: 'Retain the existing failure behavior.' });
  a.approveRule(f.work, second.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: second.hash, packId: proposal.packId, scope, source: f.user }));
  a.promoteRule(f.work, second.hash);
  assert.equal(loadWorkflow(f.work).snapshot.rules!.hash, pinned.hash);
  assert.equal(readFileSync(pinned.rules[0].source.path, 'utf8'), immutable);
  assert.equal(a.resolveRules(f.work, f.stage).rules.length, 2);
});
it('originless repository scope is stable across commits and future local work, not keyed by a mutable HEAD snapshot', async () => {
  const { a, f, scope, proposal } = await setup();
  const c = a.proposeRule(f.work, proposal);
  a.approveRule(f.work, c.hash, captureAdapterSource(f.work, { schemaVersion: 2, kind: 'rule-decision', subject: f.subject,
    operation: 'adopt', candidateHash: c.hash, packId: proposal.packId, scope, source: f.user }));
  a.promoteRule(f.work, c.hash);
  git('-C', f.repo, 'commit', '--allow-empty', '-qm', 'Future work on the same genuine repository');
  const future = createLocalWork({ title: 'Future local work', profile: 'express', workspacePath: f.repo });
  assert.equal(a.resolveRules(future, f.stage).rules.length, 1, 'the same repository retains its explicitly adopted guidance');
});
