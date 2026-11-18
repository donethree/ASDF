// Repository-rule checks over the lines a branch adds: whitespace errors,
// non-ASCII bytes, BOM changes and secrets. Lines already on the base are
// never reported, and only a secret blocks.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { checkRepoRules, diffBase } from '../scripts/lib/repoRules.ts';
import { git, newRepoWithTwoCommits } from './helpers.ts';

const BOM = '\uFEFF';
function repoWithBase() {
  const { repo } = newRepoWithTwoCommits();
  writeFileSync(join(repo, 'legacy.cs'), `${BOM}// caf\u00e9 stays as it was\nclass Legacy {}\n`, 'utf8');
  writeFileSync(join(repo, 'plain.txt'), 'first\n', 'utf8');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'base files');
  return { repo, base: git('-C', repo, 'rev-parse', 'HEAD') };
}

it('reports only what the branch added and blocks only on a secret', () => {
  const { repo, base } = repoWithBase();
  writeFileSync(join(repo, 'legacy.cs'), `${BOM}// caf\u00e9 stays as it was\nclass Legacy {}\nclass Added {}\n`, 'utf8');
  writeFileSync(join(repo, 'plain.txt'), 'first\nna\u00efve\ntrailing  \n', 'utf8');
  writeFileSync(join(repo, 'new.txt'), `${BOM}new file\n`, 'utf8');
  writeFileSync(join(repo, 'settings.txt'), `AccountKey=${'Ab3/'.repeat(22)}==\n`, 'utf8');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'branch change');
  const r = checkRepoRules(repo, base);
  const seen = r.findings.map(f => `${f.rule} ${f.path}${f.line ? `:${f.line}` : ''}`).sort();
  assert.deepEqual(seen, ['bom new.txt', 'non-ascii plain.txt:2', 'secret settings.txt:1', 'whitespace plain.txt:3']);
  assert.deepEqual(r.blocking.map(f => f.rule), ['secret']);
  assert.ok(r.findings.every(f => !f.detail.includes('Ab3/Ab3/')), 'a found secret is never repeated in the record');
});

it('a branch that adds plain ASCII lines has nothing to report', () => {
  const { repo, base } = repoWithBase();
  writeFileSync(join(repo, 'plain.txt'), 'first\nsecond\n', 'utf8');
  git('-C', repo, 'commit', '-qam', 'ascii change');
  assert.deepEqual(checkRepoRules(repo, base).findings, []);
});

it('without a PR target the diff starts where the work was checked out', () => {
  const { repo, base } = repoWithBase();
  writeFileSync(join(repo, 'plain.txt'), 'first\nsecond\n', 'utf8');
  git('-C', repo, 'commit', '-qam', 'after checkout');
  assert.equal(diffBase(repo, null, [null, base]), base);
  assert.equal(diffBase(repo, null, ['0'.repeat(40)]), null);
});
