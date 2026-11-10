import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { canonical, hashContent, safeRelative } from './harness.ts';
import { atomicJson, atomicText, stat, physical, inside } from './localState.ts';
import { workCodePath, workCodePaths, workExecutionContext, requireBaseline, shellWorkingDirectory, type WorkExecutionContext } from './execution.ts';
import { resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import { record, string, bodyText, parseProof, type FileProof, type ActionTicket } from './engineTypes.ts';
import { fail, git } from './util.ts';

export type CheckOutcome = 'pass' | 'fail' | 'could-not-run' | 'not-applicable';
export type CheckCommand = { executable: string; args: string[] } | { shell: string };
export interface ConfiguredCheck {
  id: 'test' | 'build' | 'lint' | 'typecheck'; command?: CheckCommand;
  timeoutMs?: number; result?: 'exit-code' | 'json'; notApplicable?: string; inputs?: string[]; knownFailure?: string;
}
export interface VerificationPolicy { source: FileProof; commands: string[]; checks?: ConfiguredCheck[] }
export const proofOf = (path: string): FileProof => ({ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
const RUNNER = join(dirname(fileURLToPath(import.meta.url)), 'verificationProcess.ts');
// Node's supervisor timer clamps larger delays to 1 ms. The synchronous outer
// timeout supports the additional cleanup grace without that timer limit.
const MAX_TIMER_TIMEOUT_MS = 2 ** 31 - 1;
const SUPERVISOR_CLEANUP_GRACE_MS = 15000;
export function commandText(command: CheckCommand): string {
  return 'shell' in command ? command.shell : [command.executable, ...command.args].map(x => JSON.stringify(x)).join(' ');
}
export function verificationPolicy(context: WorkExecutionContext, absent?: Set<string>): VerificationPolicy {
  const work = resolveWork(context.workKey), repository = workCodePath(work, '.asdf-verification.json').path;
  // The repository's own policy wins; one kept in the work's ASDF folder serves
  // repositories that should not carry an ASDF file.
  const own = workArtifactPath(work, '.asdf-verification.json');
  const configured = stat(repository) ? repository : stat(own) ? own : null;
  if (!stat(repository)) absent?.add(repository);
  if (configured) {
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(configured, 'utf8')); } catch { fail('ASDF_ENGINE_CHECK_POLICY', 'configured verification policy is not JSON'); }
    const v = record(raw, ['schemaVersion', 'kind', 'checks'], 'verification policy');
    if (v.schemaVersion !== 2 || v.kind !== 'verification-policy' || !Array.isArray(v.checks) || !v.checks.length) fail('ASDF_ENGINE_CHECK_POLICY', 'use a version-2 verification-policy with actual checks');
    const ids = new Set<string>();
    for (const raw of v.checks) {
      const c = record(raw, ['id', 'command', 'timeoutMs', 'result', 'notApplicable', 'inputs', 'knownFailure'], 'configured check');
      if (!['test', 'build', 'lint', 'typecheck'].includes(c.id) || ids.has(c.id)) fail('ASDF_ENGINE_CHECK_POLICY', 'use distinct test/build/lint/typecheck bindings');
      ids.add(c.id);
      if (c.notApplicable !== undefined) {
        bodyText(c.notApplicable, 'not-applicable reason');
        if (c.id === 'test' || c.command !== undefined || c.result !== undefined || c.timeoutMs !== undefined || c.inputs !== undefined || c.knownFailure !== undefined) fail('ASDF_ENGINE_CHECK_POLICY', 'test remains mandatory; not-applicable cannot carry a command');
        continue;
      }
      const command = record(c.command, ['executable', 'args', 'shell'], 'configured command');
      if (command.shell !== undefined) {
        string(command.shell, 'shell command');
        if (command.executable !== undefined || command.args !== undefined) fail('ASDF_ENGINE_CHECK_POLICY', 'choose shell or executable/args, not both');
      } else {
        string(command.executable, 'executable');
        if (!Array.isArray(command.args) || command.args.some((x: unknown) => typeof x !== 'string' || /[\0\r\n]/.test(x))) fail('ASDF_ENGINE_CHECK_POLICY', 'command args must be literal strings');
      }
      if (!Number.isSafeInteger(c.timeoutMs) || c.timeoutMs < 1 || c.timeoutMs > MAX_TIMER_TIMEOUT_MS
        || !Number.isSafeInteger(c.timeoutMs + SUPERVISOR_CLEANUP_GRACE_MS) || !['exit-code', 'json'].includes(c.result)) fail('ASDF_ENGINE_CHECK_POLICY', `configure result and timeoutMs (1..${MAX_TIMER_TIMEOUT_MS})`);
      if (c.knownFailure !== undefined) bodyText(c.knownFailure, 'exact known baseline failure');
      if (c.inputs !== undefined) {
        if (!Array.isArray(c.inputs)) fail('ASDF_ENGINE_CHECK_POLICY', 'inputs must be repository-relative paths');
        for (const path of c.inputs) safeRelative(path, 'verification input');
      }
    }
    if (!ids.has('test')) fail('ASDF_ENGINE_CHECK_POLICY', 'configured policy must include the actual final test command');
    return { source: proofOf(configured), commands: v.checks.filter((c: ConfiguredCheck) => c.command).map((c: ConfiguredCheck) => commandText(c.command!)), checks: v.checks };
  }
  absent?.add(own);
  const path = workCodePath(work, 'package.json').path;
  let v: any;
  try { v = JSON.parse(readFileSync(path, 'utf8')); } catch { fail('ASDF_ENGINE_CHECK_POLICY', `add the repository's test commands as .asdf-verification.json in the repository or in this work's ASDF folder (${own}), or a package.json test script; no tools were installed`); }
  if (!v.scripts || typeof v.scripts.test !== 'string' || !v.scripts.test.trim()) fail('ASDF_ENGINE_CHECK_POLICY', 'repository final-test policy is missing');
  const names = ['build', 'test', 'lint', 'typecheck'].filter(k => typeof v.scripts[k] === 'string' && v.scripts[k].trim());
  return { source: proofOf(path), commands: names.map(k => k === 'test' ? 'npm test' : `npm run ${k}`) };
}
export function policyChecks(policy: VerificationPolicy): ConfiguredCheck[] {
  return policy.checks ?? policy.commands.map(command => ({ id: command === 'npm test' ? 'test' : command.slice(8) as ConfiguredCheck['id'],
    command: { shell: command }, timeoutMs: 600000, result: 'exit-code' }));
}
// The read set includes dirty/untracked files, so an unchanged HEAD alone cannot
// reuse results after edits. Git metadata is observed by the execution owner.
export interface VerificationSources {
  files: FileProof[]; absentGitMetadata: string[]; bindings: { path: string; physicalPath: string }[];
}
export function verificationSources(work: WorkContext, checks: ConfiguredCheck[]): VerificationSources {
  const context = workExecutionContext(work), paths = new Set<string>([RUNNER, fileURLToPath(import.meta.url), process.execPath]), codePaths = new Set<string>();
  const externalBindings = new Map<string, string>();
  const result = git(context.codeRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (result.code !== 0) fail('ASDF_ENGINE_CHECK_POLICY', 'cannot fingerprint the actual repository verification sources');
  for (const path of result.out.split('\0').filter(Boolean)) {
    const actual = resolve(context.codeRoot, path);
    if (stat(actual)?.isFile() || stat(actual)?.isSymbolicLink()) codePaths.add(actual);
  }
  for (const check of checks) {
    for (const path of check.inputs ?? []) codePaths.add(resolve(context.codeRoot, path));
    if (check.command && 'executable' in check.command) {
      if (isAbsolute(check.command.executable) && stat(check.command.executable)?.isFile()) {
        const actual = physical(check.command.executable, 'ASDF_ENGINE_CHECK_POLICY');
        paths.add(actual); externalBindings.set(check.command.executable, actual);
      }
      for (const arg of check.command.args) {
        if (arg.startsWith('-')) continue;
        const path = resolve(context.codeRoot, arg);
        if (stat(path)?.isFile()) {
          if (inside(context.codeRoot, path)) codePaths.add(path);
          else paths.add(physical(path, 'ASDF_ENGINE_CHECK_POLICY'));
        }
      }
    }
  }
  const batch = workCodePaths(work, [...codePaths]);
  batch.paths.forEach(p => paths.add(p.path));
  return { files: [...new Set([...paths].map(p => physical(p, 'ASDF_ENGINE_CHECK_POLICY')))].sort().map(proofOf), absentGitMetadata: batch.absentGitMetadata,
    bindings: [...batch.paths.map(p => ({ path: p.requestedPath, physicalPath: p.path })),
      ...[...externalBindings].map(([path, physicalPath]) => ({ path, physicalPath }))].sort((a, b) => a.path.localeCompare(b.path)) };
}
export function executeVerification(work: WorkContext, ticket: ActionTicket, scope: 'task' | 'final', taskNumber: number, base: string): FileProof {
  if (canonical(ticket.subject) !== canonical({ kind: 'work', key: work.key }) || !['task', 'final'].includes(scope)
    || !Number.isSafeInteger(taskNumber) || taskNumber <= 0) fail('ASDF_ENGINE_BINDING', 'exact work/attempt/test scope is required');
  const context = workExecutionContext(work); requireBaseline(context);
  if (git(context.codeRoot, ['merge-base', '--is-ancestor', base, context.head]).code !== 0) fail('ASDF_ENGINE_EVIDENCE_STALE', 'verification base must be an actual ancestor of current HEAD');
  const runId = randomUUID();
  let policy: VerificationPolicy;
  try { policy = verificationPolicy(context); }
  catch (error) {
    const configured = workCodePath(work, '.asdf-verification.json').path, own = workArtifactPath(work, '.asdf-verification.json');
    const fallback = workCodePath(work, 'package.json').path;
    const policySource = [configured, own, fallback].map(path => stat(path)?.isFile() ? proofOf(path) : null).find(Boolean) ?? null;
    const log = workArtifactPath(work, 'evidence', `verification-${runId}-unavailable.log`), reason = (error as Error).message;
    atomicText(log, `COMMAND=NOT_RUN\nEXIT=UNAVAILABLE\nHEAD=${context.head}\nOUTCOME=could-not-run\n${reason}\n`);
    const path = workArtifactPath(work, 'evidence', `verification-${runId}-unavailable.json`);
    atomicJson(path, { schemaVersion: 2, kind: 'verification-unavailable', subject: ticket.subject, stageId: ticket.stageId,
      attemptId: ticket.attemptId, actionId: ticket.actionId, inputs: ticket.inputs, head: context.head, base, codeRoot: context.codeRoot,
      branch: context.branch, outcome: 'could-not-run', reason, policy: policySource, log: proofOf(log) });
    return proofOf(path);
  }
  const checks = policyChecks(policy).filter(c => scope === 'final' || c.id === 'test');
  const sources = verificationSources(work, checks), runs: any[] = [];
  for (const check of checks) {
    if (check.notApplicable) {
      runs.push({ id: check.id, outcome: 'not-applicable', reason: check.notApplicable }); continue;
    }
    const command = commandText(check.command!);
    const r = spawnSync(process.execPath, [RUNNER, JSON.stringify({ command: check.command, cwd: shellWorkingDirectory(context.codeRoot), timeoutMs: check.timeoutMs })],
      { encoding: 'utf8', windowsHide: true, timeout: check.timeoutMs! + SUPERVISOR_CLEANUP_GRACE_MS, maxBuffer: 16 * 1024 * 1024 });
    let captured: any;
    try {
      captured = record(JSON.parse(r.stdout), ['exitCode', 'signal', 'output', 'error', 'timedOut', 'overflow', 'truncated', 'launchError'], 'process result');
    } catch { captured = { exitCode: null, output: r.stdout ?? '', error: r.stderr ?? '', launchError: r.error?.message ?? 'supervisor did not deliver a result' }; }
    let outcome: CheckOutcome = 'pass', reason = 'Command completed successfully.';
    if (captured.launchError || captured.timedOut || captured.overflow || captured.exitCode === null || r.error || r.status !== 0) {
      outcome = 'could-not-run'; reason = captured.timedOut ? 'Command timed out.' : captured.overflow ? 'Command output exceeded its limit.' : captured.launchError ?? 'Command result was unavailable.';
    } else if (captured.exitCode !== 0) { outcome = 'fail'; reason = `Command exited ${captured.exitCode}.`; }
    else if (check.result === 'json') {
      try {
        const value = record(JSON.parse(captured.output), ['outcome', 'reason', 'findings'], 'tool result');
        if (!['pass', 'fail'].includes(value.outcome) || !Array.isArray(value.findings)
          || value.findings.some((x: unknown) => typeof x !== 'string') || value.outcome === 'pass' && value.findings.length) throw new Error('invalid tool result');
        outcome = value.outcome; reason = bodyText(value.reason, 'tool result reason');
      } catch { outcome = 'could-not-run'; reason = 'Command output did not match its configured JSON result schema.'; }
    }
    const logPath = workArtifactPath(work, 'evidence', `verification-${runId}-${check.id}.log`);
    atomicText(logPath, `$ ${command}\nCOMMAND=${command}\n${captured.output ?? ''}\n${captured.error ?? ''}\nExit code: ${captured.exitCode}\nEXIT=${captured.exitCode ?? 'UNAVAILABLE'}\nOUTCOME=${outcome}\n${reason}\n`);
    runs.push({ id: check.id, command, exitCode: captured.exitCode, outcome, reason, recorded: true, log: proofOf(logPath), process: captured,
      ...(check.knownFailure && outcome === 'fail' ? { knownFailure: check.knownFailure } : {}) });
  }
  const after = workExecutionContext(work);
  let stale = false;
  try { stale = after.head !== context.head || canonical(verificationPolicy(after)) !== canonical(policy) || sources.files.some(p => proofOf(p.path).sha256 !== p.sha256)
    || sources.bindings.some(p => physical(p.path, 'ASDF_ENGINE_CHECK_POLICY') !== p.physicalPath) || sources.absentGitMetadata.some(p => stat(p)); }
  catch { stale = true; }
  const outcome = stale || runs.some(r => r.outcome === 'could-not-run') ? 'could-not-run' : runs.some(r => r.outcome === 'fail') ? 'fail' : 'pass';
  const reason = stale ? 'HEAD, verification policy or source files changed during the actual checks; this is not reusable evidence.' : 'Actual repository checks completed.';
  const receipt = { schemaVersion: 2, kind: 'test-execution', runId, subject: ticket.subject, inputs: ticket.inputs, stageId: ticket.stageId, attemptId: ticket.attemptId,
    actionId: ticket.actionId, scope, head: context.head, base, codeRoot: context.codeRoot, branch: context.branch, taskNumber, policy, sources: sources.files,
    pathBindings: sources.bindings, absentGitMetadata: sources.absentGitMetadata, runs, outcome, reason };
  const capture = workArtifactPath(work, 'engine', 'sources', `verification-${runId}.json`);
  atomicJson(capture, { schemaVersion: 2, kind: 'verification-capture', result: receipt });
  const path = workArtifactPath(work, 'evidence', `verification-${runId}.json`);
  atomicJson(path, { ...receipt, source: proofOf(capture) });
  return proofOf(path);
}
