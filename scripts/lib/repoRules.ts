// Checks a repository's own rules over the lines a branch adds, never over lines
// already on its base: whitespace errors, non-ASCII bytes, a changed or new
// BOM, and secrets. They are notes for review and the PR; only a secret blocks.
import { spawnSync } from 'node:child_process';
import { git } from './util.ts';

export interface RepoRuleFinding { rule: 'whitespace' | 'non-ascii' | 'bom' | 'secret'; path: string; line?: number; detail: string }
export interface RepoRules { base: string | null; findings: RepoRuleFinding[]; blocking: RepoRuleFinding[] }

const SECRETS: [RegExp, string][] = [
  [/AccountKey=[A-Za-z0-9+/]{40,}={0,2}/, 'a storage account key'],
  [/SharedAccessSignature=[^;\s]*sig=[A-Za-z0-9%+/]{20,}/, 'a shared access signature'],
  [/[?&]sig=[A-Za-z0-9%+/]{30,}/, 'a SAS token signature'],
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/, 'a private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, 'a bearer token'],
];
const BOM = [0xef, 0xbb, 0xbf];

function bytes(codeRoot: string, args: string[]): Buffer | null {
  const r = spawnSync('git', ['-C', codeRoot, ...args], { maxBuffer: 512 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}
const hasBom = (b: Buffer | null) => !!b && b.length >= 3 && BOM.every((x, i) => b[i] === x);

// The commit the branch's changes start from: its merge base with the PR
// target (or the remote's default branch), else the first given commit that is
// an ancestor of HEAD, for example where the work was checked out.
export function diffBase(codeRoot: string, target: string | null, fallbacks: (string | null)[]): string | null {
  const name = target?.replace(/^refs\/heads\//, '');
  for (const ref of name ? [`origin/${name}`, name] : ['origin/HEAD']) {
    const r = git(codeRoot, ['merge-base', 'HEAD', ref]);
    if (r.code === 0 && r.out.trim()) return r.out.trim();
  }
  for (const commit of fallbacks) {
    if (commit && git(codeRoot, ['merge-base', '--is-ancestor', commit, 'HEAD']).code === 0) return commit;
  }
  return null;
}

export function checkRepoRules(codeRoot: string, base: string | null): RepoRules {
  const findings: RepoRuleFinding[] = [];
  if (!base) return { base, findings, blocking: [] };
  const check = git(codeRoot, ['-c', 'core.quotepath=off', 'diff', '--check', base, 'HEAD']);
  for (const line of check.out.split('\n')) {
    const m = /^(.+?):(\d+): (.+?)\.?$/.exec(line);
    if (m) findings.push({ rule: 'whitespace', path: m[1], line: Number(m[2]), detail: m[3] });
  }
  const diff = bytes(codeRoot, ['-c', 'core.quotepath=off', 'diff', '-U0', '--no-color', '--no-ext-diff', base, 'HEAD']);
  let path = '', line = 0;
  for (const raw of diff ? splitLines(diff) : []) {
    const text = raw.toString('latin1');
    if (text.startsWith('+++ ')) { path = text.slice(4).replace(/^b\//, ''); continue; }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (!text.startsWith('+') || path === '/dev/null') continue;
    const added = raw.subarray(1), at = line++;
    // A BOM on a file's first line is the BOM rule's to report.
    const body = at === 1 && hasBom(added) ? added.subarray(3) : added;
    if (body.some(b => b > 127)) findings.push({ rule: 'non-ascii', path, line: at, detail: 'added line has non-ASCII bytes' });
    const utf8 = body.toString('utf8');
    for (const [pattern, what] of SECRETS) if (pattern.test(utf8)) findings.push({ rule: 'secret', path, line: at, detail: `looks like ${what}` });
  }
  const changed = git(codeRoot, ['-c', 'core.quotepath=off', 'diff', '--name-status', '--no-renames', base, 'HEAD']);
  for (const entry of changed.out.split('\n')) {
    const [status, file] = entry.split('\t');
    if (!file || !['A', 'M'].includes(status)) continue;
    const after = hasBom(bytes(codeRoot, ['show', `HEAD:${file}`]));
    const before = status === 'M' ? hasBom(bytes(codeRoot, ['show', `${base}:${file}`])) : false;
    if (after !== before) findings.push({ rule: 'bom', path: file, detail: status === 'A' ? 'new file starts with a BOM' : after ? 'BOM added' : 'BOM removed' });
  }
  return { base, findings, blocking: findings.filter(f => f.rule === 'secret') };
}
function splitLines(b: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let start = 0, i = b.indexOf(10); start < b.length; start = i + 1, i = b.indexOf(10, start)) {
    const end = i === -1 ? b.length : i;
    out.push(b.subarray(start, end > start && b[end - 1] === 13 ? end - 1 : end));
    if (i === -1) break;
  }
  return out;
}
