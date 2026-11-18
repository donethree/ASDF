import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { atomicJson, atomicText, stat, physical, inside } from './localState.ts';
import { workExecutionContext, shellWorkingDirectory, type WorkExecutionContext } from './execution.ts';
import { resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import { string, bodyText, type FileProof, type ActionTicket } from './engineTypes.ts';
import { fail, git, isObject } from './util.ts';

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
function object(value: unknown, label: string): Record<string, any> {
  if (!isObject(value)) fail('ASDF_ENGINE_CHECK_POLICY', `${label} must be an object; check the verification configuration`);
  return value;
}
function repositoryFile(context: WorkExecutionContext, name: string): string {
  const requested = join(context.codeRoot, name), path = physical(requested, 'ASDF_ENGINE_CHECK_POLICY');
  if (!inside(context.codeRoot, path)) fail('ASDF_ENGINE_CHECK_POLICY', 'verification configuration points outside the work checkout; choose a file inside it');
  return path;
}
export function verificationPolicy(context: WorkExecutionContext, absent?: Set<string>): VerificationPolicy {
  const work = resolveWork(context.workKey), repository = repositoryFile(context, '.asdf-verification.json');
  // The repository's own policy wins; one kept in the work's ASDF folder serves
  // repositories that should not carry an ASDF file.
  const own = workArtifactPath(work, '.asdf-verification.json');
  const configured = stat(repository) ? repository : stat(own) ? own : null;
  if (!stat(repository)) absent?.add(repository);
  if (configured) {
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(configured, 'utf8')); } catch { fail('ASDF_ENGINE_CHECK_POLICY', 'fix the verification configuration’s JSON before running its checks'); }
    const v = object(raw, 'verification policy');
    if (!Array.isArray(v.checks)) fail('ASDF_ENGINE_CHECK_POLICY', 'add a checks list to the verification configuration');
    const ids = new Set<string>();
    for (const raw of v.checks) {
      const c = object(raw, 'configured check');
      if (!['test', 'build', 'lint', 'typecheck'].includes(c.id) || ids.has(c.id)) fail('ASDF_ENGINE_CHECK_POLICY', 'use distinct test/build/lint/typecheck bindings');
      ids.add(c.id);
      if (c.notApplicable !== undefined) {
        bodyText(c.notApplicable, 'not-applicable reason');
        continue;
      }
      const command = object(c.command, 'configured command');
      if (command.shell !== undefined) {
        string(command.shell, 'shell command');
        if (command.executable !== undefined || command.args !== undefined) fail('ASDF_ENGINE_CHECK_POLICY', 'choose shell or executable/args, not both');
      } else {
        string(command.executable, 'executable');
        if (!Array.isArray(command.args) || command.args.some((x: unknown) => typeof x !== 'string' || /[\0\r\n]/.test(x))) fail('ASDF_ENGINE_CHECK_POLICY', 'command args must be literal strings');
      }
      c.timeoutMs ??= 600000;
      c.result ??= 'exit-code';
      if (!Number.isSafeInteger(c.timeoutMs) || c.timeoutMs < 1 || c.timeoutMs > MAX_TIMER_TIMEOUT_MS
        || !Number.isSafeInteger(c.timeoutMs + SUPERVISOR_CLEANUP_GRACE_MS) || !['exit-code', 'json'].includes(c.result)) fail('ASDF_ENGINE_CHECK_POLICY', `configure result and timeoutMs (1..${MAX_TIMER_TIMEOUT_MS})`);
      if (c.knownFailure !== undefined) bodyText(c.knownFailure, 'known failure');
    }
    return { source: proofOf(configured), commands: v.checks.filter((c: ConfiguredCheck) => c.command && !c.notApplicable)
      .map((c: ConfiguredCheck) => commandText(c.command!)), checks: v.checks };
  }
  absent?.add(own);
  const path = repositoryFile(context, 'package.json');
  let v: any = null;
  if (stat(path)) {
    try { v = JSON.parse(readFileSync(path, 'utf8')); } catch { fail('ASDF_ENGINE_CHECK_POLICY', 'package.json is not readable JSON; fix it or check the work manually'); }
  }
  const names = ['build', 'test', 'lint', 'typecheck'].filter(k => typeof v?.scripts?.[k] === 'string' && v.scripts[k].trim());
  if (names.length) return { source: proofOf(path), commands: names.map(k => k === 'test' ? 'npm test' : `npm run ${k}`) };
  return baselinePolicy(work) ?? (v ? { source: proofOf(path), commands: [] } : { source: { path, sha256: '0'.repeat(64) }, commands: [], checks: [] });
}
// With nothing else configured, the build and test commands the checkout's
// baseline already ran are the work's recorded commands. The baseline ran them
// with no limit, so they get an hour each here.
function baselinePolicy(work: WorkContext): VerificationPolicy | null {
  const file = workArtifactPath(work, 'baseline.json');
  let b: any;
  try { b = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  const commands = [['build', b?.buildCommand], ['test', b?.testCommand]].filter(([, c]) => typeof c === 'string' && c.trim()) as [ConfiguredCheck['id'], string][];
  if (!commands.some(([id]) => id === 'build')) return null;
  return { source: proofOf(file), commands: commands.map(([, c]) => c),
    checks: commands.map(([id, c]) => ({ id, command: { shell: c }, timeoutMs: BASELINE_TIMEOUT_MS, result: 'exit-code' as const })) };
}
const BASELINE_TIMEOUT_MS = 3600000;
export function policyChecks(policy: VerificationPolicy): ConfiguredCheck[] {
  return policy.checks ?? policy.commands.map(command => ({ id: command === 'npm test' ? 'test' : command.slice(8) as ConfiguredCheck['id'],
    command: { shell: command }, timeoutMs: 600000, result: 'exit-code' }));
}
export interface VerificationSources {
  files: FileProof[]; absentGitMetadata: string[]; bindings: { path: string; physicalPath: string }[];
}
export function verificationSources(_work: WorkContext, _checks: ConfiguredCheck[]): VerificationSources {
  return { files: [], absentGitMetadata: [], bindings: [] };
}
export function executeVerification(work: WorkContext, ticket: ActionTicket, scope: 'task' | 'final', taskNumber: number, base: string): FileProof {
  if (ticket.subject.kind !== 'work' || ticket.subject.key !== work.key || !['task', 'final'].includes(scope)) {
    fail('ASDF_ENGINE_BINDING', 'choose this work and a task or final check before running verification');
  }
  const context = workExecutionContext(work);
  const runId = randomUUID();
  let policy: VerificationPolicy;
  try { policy = verificationPolicy(context); }
  catch (error) {
    const configured = repositoryFile(context, '.asdf-verification.json'), own = workArtifactPath(work, '.asdf-verification.json');
    const fallback = repositoryFile(context, 'package.json');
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
  // Whether tracked files matched HEAD, so a later run at the same HEAD can reuse this one.
  const status = git(context.codeRoot, ['status', '--porcelain', '--untracked-files=no']), clean = status.code === 0 && !status.out.trim();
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
      captured = object(JSON.parse(r.stdout), 'process result');
    } catch { captured = { exitCode: null, output: r.stdout ?? '', error: r.stderr ?? '', launchError: r.error?.message ?? 'supervisor did not deliver a result' }; }
    let outcome: CheckOutcome = 'pass', reason = 'Command completed successfully.';
    if (captured.launchError || captured.timedOut || captured.overflow || !Number.isInteger(captured.exitCode) || r.error || r.status !== 0) {
      outcome = 'could-not-run'; reason = captured.timedOut ? 'Command timed out.' : captured.overflow ? 'Command output exceeded its limit.' : captured.launchError ?? 'Command result was unavailable.';
    } else if (captured.exitCode !== 0) { outcome = 'fail'; reason = `Command exited ${captured.exitCode}.`; }
    else if (check.result === 'json') {
      try {
        const value = object(JSON.parse(captured.output), 'tool result');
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
  const outcome = !runs.length || runs.some(r => r.outcome === 'could-not-run') ? 'could-not-run' : runs.some(r => r.outcome === 'fail') ? 'fail' : 'pass';
  const reason = runs.length ? 'Repository checks completed.' : 'No checks are configured for this scope; check manually or continue with the next step.';
  const receipt = { schemaVersion: 2, kind: 'test-execution', runId, subject: ticket.subject, inputs: ticket.inputs, stageId: ticket.stageId, attemptId: ticket.attemptId,
    actionId: ticket.actionId, scope, head: context.head, base, codeRoot: context.codeRoot, branch: context.branch, clean, taskNumber, policy, sources: sources.files,
    pathBindings: sources.bindings, absentGitMetadata: sources.absentGitMetadata, runs, outcome, reason };
  const capture = workArtifactPath(work, 'engine', 'sources', `verification-${runId}.json`);
  atomicJson(capture, { schemaVersion: 2, kind: 'verification-capture', result: receipt });
  const path = workArtifactPath(work, 'evidence', `verification-${runId}.json`);
  atomicJson(path, { ...receipt, source: proofOf(capture) });
  return proofOf(path);
}
