import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { fixture, file, engineFile } from './task6-helpers.ts';
import { independentNodeTests } from './helpers.ts';
import * as evidenceOwner from '../scripts/lib/engineEvidence.ts';
const { executeTestEvidence, checkPolicy } = evidenceOwner;
const admitTestReceipt = (evidenceOwner as any).admitTestReceipt;
import { workExecutionContext } from '../scripts/lib/execution.ts';
import { workLocation } from '../scripts/lib/engineStore.ts';
import { git } from './helpers.ts';
import { runBaseline } from '../scripts/lib/sdd.ts';

it('large check output keeps its beginning and end, and the real exit code decides the outcome', async () => {
  const f = await fixture();
  const loud = (code: number) => ({ executable: process.execPath, args: ['-e',
    `process.stdout.write('FIRST-LINE\\n'+'x'.repeat(3*1024*1024)+'\\nLAST-LINE\\n',()=>process.exit(${code}))`] });
  for (const [code, expected] of [[0, 'pass'], [7, 'fail']] as const) {
    file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
      { id: 'test', command: loud(code), timeoutMs: 60000, result: 'exit-code' },
    ] });
    const proof = independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base));
    const receipt = JSON.parse(readFileSync(proof.path, 'utf8'));
    assert.equal(receipt.runs[0].outcome, expected, JSON.stringify(receipt.runs[0].reason));
    assert.equal(receipt.runs[0].exitCode, code);
    assert.equal(receipt.runs[0].process.truncated, true);
    const log = readFileSync(receipt.runs[0].log.path, 'utf8');
    assert.match(log, /FIRST-LINE/);
    assert.match(log, /LAST-LINE/);
    assert.match(log, /bytes of output omitted/);
    assert.ok(log.length < 2 * 1024 * 1024);
    if (expected === 'pass') admitTestReceipt(workLocation(f.work), proof, f.ticket, 'final');
  }
});
it('a policy in the work folder runs when the repository has none, and a repository policy still wins', async () => {
  const f = await fixture();
  rmSync(join(f.repo, 'package.json'));
  const own = file(f.work.artifactRoot, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['--check', 'app.js'] }, timeoutMs: 10000, result: 'exit-code' },
  ] });
  assert.equal(checkPolicy(workExecutionContext(f.work)).source.path, own.path);
  const proof = independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base));
  assert.equal(JSON.parse(readFileSync(proof.path, 'utf8')).outcome, 'pass');
  admitTestReceipt(workLocation(f.work), proof, f.ticket, 'final');
  const team = file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['--check', 'app.js'] }, timeoutMs: 20000, result: 'exit-code' },
  ] });
  assert.equal(checkPolicy(workExecutionContext(f.work)).source.path, team.path);
});
it('configured non-Node policy actually executes all applicable checks and pins command config/log/range', async () => {
  const f = await fixture();
  rmSync(join(f.repo, 'package.json'));
  const nativeTest = process.platform === 'win32'
    ? { executable: join(process.env.SystemRoot ?? 'C:\\Windows', 'system32', 'findstr.exe'), args: ['/L', '/C:answer = 42', 'app.js'] }
    : { executable: '/bin/sh', args: ['-c', 'grep -q "answer = 42" app.js'] };
  const config = file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'build', command: { executable: process.execPath, args: ['--check', 'app.js'] }, timeoutMs: 10000, result: 'exit-code' },
    { id: 'test', command: nativeTest, timeoutMs: 10000, result: 'exit-code' },
    { id: 'lint', command: { executable: process.execPath, args: ['-e', "if(/[ \\t]+\\n/.test(require('fs').readFileSync('app.js','utf8')))process.exit(2)"] }, timeoutMs: 10000, result: 'exit-code' },
    { id: 'typecheck', command: { executable: process.execPath, args: ['-e', "import('./app.js').then(m=>{if(typeof m.answer!=='number')process.exit(2)})"] }, timeoutMs: 10000, result: 'exit-code' },
  ] });
  const policy = checkPolicy(workExecutionContext(f.work));
  assert.equal(policy.source.path, config.path, 'explicit policy must outrank package.json');
  const proof = independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base));
  const receipt = JSON.parse(readFileSync(proof.path, 'utf8'));
  assert.deepEqual(receipt.runs.map((r: any) => r.outcome), ['pass', 'pass', 'pass', 'pass'], JSON.stringify(receipt.runs));
  for (const run of receipt.runs.filter((r: any) => r.log)) assert.match(readFileSync(run.log.path, 'utf8'), /EXIT=0/);
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: nativeTest, timeoutMs: 10000, result: 'exit-code' },
    { id: 'lint', notApplicable: 'No separate linter applies to this policy.' },
    { id: 'typecheck', notApplicable: 'No separate type checker applies to this policy.' },
  ] });
  const optional = JSON.parse(readFileSync(independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base)).path, 'utf8'));
  assert.deepEqual(optional.runs.map((r: any) => r.outcome), ['pass', 'not-applicable', 'not-applicable']);
});
it('honors explicit budgets above ten minutes and the real timer boundary with a short native command', async () => {
  const f = await fixture();
  const command = process.platform === 'win32'
    ? { executable: join(process.env.SystemRoot ?? 'C:\\Windows', 'system32', 'findstr.exe'), args: ['/L', '/C:answer = 42', 'app.js'] }
    : { executable: '/bin/sh', args: ['-c', 'grep -q "answer = 42" app.js'] };
  for (const timeoutMs of [900000, 2147483647]) {
    file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
      { id: 'test', command, timeoutMs, result: 'exit-code' },
    ] });
    const proof = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
    const receipt = JSON.parse(readFileSync(proof.path, 'utf8'));
    assert.equal(receipt.outcome, 'pass', JSON.stringify(receipt));
    assert.equal(receipt.policy.checks[0].timeoutMs, timeoutMs, 'the explicit budget must not be clamped or replaced by the fallback default');
    assert.equal(receipt.runs[0].exitCode, 0);
    assert.equal(receipt.runs[0].process.timedOut, false);
    assert.match(readFileSync(receipt.runs[0].log.path, 'utf8'), /EXIT=0/);
    admitTestReceipt(workLocation(f.work), proof, f.ticket, 'final');
  }
});
it('rejects invalid and unrepresentable explicit budgets without starting the configured command', async () => {
  const f = await fixture(), context = workExecutionContext(f.work);
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: 'owned-asdf-never-run', args: [] }, timeoutMs: 1, result: 'exit-code' },
  ] });
  assert.equal(checkPolicy(context).checks![0].timeoutMs, 1, 'the positive timer lower boundary remains valid');
  for (const budget of ['null', '0', '-1', '0.5', '1e309', '-1e309', '2147483648', '9007199254740991', '9007199254740992', '"900000"']) {
    file(f.repo, '.asdf-verification.json', `{"schemaVersion":2,"kind":"verification-policy","checks":[{"id":"test",
      "command":{"executable":"owned-asdf-never-run","args":[]},"timeoutMs":${budget},"result":"exit-code"}]}`);
    assert.throws(() => checkPolicy(context), { code: 'ASDF_ENGINE_CHECK_POLICY' }, `invalid timeoutMs ${budget}`);
  }
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: 'owned-asdf-never-run', args: [] }, timeoutMs: 2147483648, result: 'exit-code' },
  ] });
  const proof = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
  const unavailable = JSON.parse(readFileSync(proof.path, 'utf8'));
  assert.equal(unavailable.kind, 'verification-unavailable');
  assert.match(readFileSync(unavailable.log.path, 'utf8'), /COMMAND=NOT_RUN/);
});
it('real nonzero, timeout, unavailable executable and malformed structured output persist distinct failures, never verified success', async () => {
  const f = await fixture();
  for (const [command, result, timeoutMs, expected, reason] of [
    [{ executable: process.execPath, args: ['-e', 'process.exit(9)'] }, 'exit-code', 10000, 'fail', /exited 9/],
    [{ executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }, 'exit-code', 300, 'could-not-run', /timed out/],
    [{ executable: 'owned-asdf-missing-executable', args: [] }, 'exit-code', 10000, 'could-not-run', /ENOENT/],
    [{ executable: process.execPath, args: ['-e', 'console.log("not JSON")'] }, 'json', 10000, 'could-not-run', /JSON result/],
  ] as const) {
    file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
      { id: 'test', command, timeoutMs, result },
    ] });
    const proof = independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base));
    const receipt = JSON.parse(readFileSync(proof.path, 'utf8'));
    assert.equal(receipt.runs[0].outcome, expected);
    assert.match(receipt.runs[0].reason, reason);
    assert.notEqual(receipt.outcome, 'pass');
    assert.ok(receipt.runs[0].log && readFileSync(receipt.runs[0].log.path, 'utf8').includes('COMMAND='));
  }
});
it('actual test admission rejects changed policy, changed source files, HEAD changes and plausible worker receipts', async () => {
  const f = await fixture(), location = workLocation(f.work);
  const config = { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['--test', 'acceptance.test.js'] }, timeoutMs: 10000, result: 'exit-code' },
  ] };
  file(f.repo, '.asdf-verification.json', config);
  const proof = independentNodeTests(() => executeTestEvidence(f.work, f.ticket, 'final', 1, f.base));
  assert.equal(typeof admitTestReceipt, 'function', 'verification must expose its one actual receipt admission owner');
  admitTestReceipt(location, proof, f.ticket, 'final');
  file(f.repo, 'app.js', 'export const answer = 13;\n');
  assert.throws(() => admitTestReceipt(location, proof, f.ticket, 'final'));
  file(f.repo, 'app.js', 'export const answer = 42;\n');
  file(f.repo, '.asdf-verification.json', { ...config, checks: [{ ...config.checks[0], timeoutMs: 9000 }] });
  assert.throws(() => admitTestReceipt(location, proof, f.ticket, 'final'));
  file(f.repo, '.asdf-verification.json', config);
  const fake = JSON.parse(readFileSync(proof.path, 'utf8')); delete fake.source;
  const forged = file(f.work.artifactRoot, 'plausible.json', fake);
  assert.throws(() => admitTestReceipt(location, forged, f.ticket, 'final'));
  const plausible = JSON.parse(readFileSync(proof.path, 'utf8'));
  plausible.runId = 'worker-invented-run';
  const { source: originalSource, ...claimed } = plausible;
  plausible.source = file(f.work.artifactRoot, 'worker-invented-capture.json', {
    schemaVersion: 2, kind: 'verification-capture', result: claimed,
  });
  assert.throws(() => admitTestReceipt(location, file(f.work.artifactRoot, 'worker-invented-receipt.json', plausible), f.ticket, 'final'),
    'matching fields/logs cannot manufacture an unexecuted command run');
  git('-C', f.repo, 'commit', '--allow-empty', '-qm', 'Changed HEAD after checks');
  assert.throws(() => admitTestReceipt(location, proof, f.ticket, 'final'));
});
it('a newer failed actual run supersedes an older pass for the same unchanged task and source scope', async () => {
  const f = await fixture(), marker = join(f.work.artifactRoot, 'external-check-state.txt');
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['-e',
      `process.exit(require('fs').existsSync(${JSON.stringify(marker)})?9:0)`] }, timeoutMs: 10000, result: 'exit-code' },
  ] });
  const pass = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
  admitTestReceipt(workLocation(f.work), pass, f.ticket, 'final');
  file(f.work.artifactRoot, 'external-check-state.txt', 'The actual configured check now fails.\n');
  const failure = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
  assert.equal(JSON.parse(readFileSync(failure.path, 'utf8')).outcome, 'fail');
  assert.throws(() => admitTestReceipt(workLocation(f.work), pass, f.ticket, 'final'),
    'workers cannot select an older green outcome after a more recent actual failure');
});
it('the public verification command runs configured tools and returns journal-backed evidence rather than trusting a result file', async () => {
  const f = await fixture();
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['--test', 'acceptance.test.js'] }, timeoutMs: 10000, result: 'exit-code' },
  ] });
  const result = independentNodeTests(() => engineFile(f, 'verify', { schemaVersion: 2, work: f.work.key, ticket: f.ticket, scope: 'final', taskNumber: 1, base: f.base }));
  assert.equal(result.exitCode, 0, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.outcome, 'pass');
  admitTestReceipt(workLocation(f.work), value.proof, f.ticket, 'final');
});
it('malformed configured commands deliver a persisted could-not-run diagnostic without invoking or installing a substitute', async () => {
  const f = await fixture();
  file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: false }, timeoutMs: 1000, result: 'exit-code' },
  ] });
  const proof = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
  const result = JSON.parse(readFileSync(proof.path, 'utf8'));
  assert.equal(result.outcome, 'could-not-run');
  assert.match(readFileSync(result.log.path, 'utf8'), /COMMAND=NOT_RUN/);
  assert.throws(() => admitTestReceipt(workLocation(f.work), proof, f.ticket, 'final'));
});
it('configured known failures retain real failing outcomes and require the same actual baseline failure', async () => {
  const f = await fixture();
  independentNodeTests(() => runBaseline(f.work, '', `"${process.execPath}" -e "console.error('KNOWN-FIXTURE-FAILURE');process.exit(5)"`));
  const configure = (message: string) => file(f.repo, '.asdf-verification.json', { schemaVersion: 2, kind: 'verification-policy', checks: [
    { id: 'test', command: { executable: process.execPath, args: ['-e', `console.error('${message}');process.exit(5)`] },
      timeoutMs: 10000, result: 'exit-code', knownFailure: 'KNOWN-FIXTURE-FAILURE' },
  ] });
  configure('KNOWN-FIXTURE-FAILURE');
  const proof = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
  assert.equal(JSON.parse(readFileSync(proof.path, 'utf8')).outcome, 'fail');
  admitTestReceipt(workLocation(f.work), proof, f.ticket, 'final');
  configure('DIFFERENT-NEW-FAILURE');
  const fresh = executeTestEvidence(f.work, f.ticket, 'final', 1, f.base);
  assert.throws(() => admitTestReceipt(workLocation(f.work), fresh, f.ticket, 'final'));
});
