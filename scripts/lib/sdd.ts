// SDD workspace helpers: the item folder's sdd/ holds task briefs, review packages, test logs and the ledger.
// Ports of Superpowers' sdd-workspace, task-brief, review-package, task-start and task-done.
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { executionContext, workExecutionContext, requireBaseline, shellWorkingDirectory } from './execution.ts';
import { workArtifactPath, resolveWork, type WorkContext, type WorkTarget } from './work.ts';
import { fail, git, now, readLines, stamp, writeJson, type Json } from './util.ts';
import { randomUUID } from 'node:crypto';
import { getItem } from './itemStore.ts';
import { applyEngineEvent } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { fingerprint } from './engineEvidence.ts';

function resolveRef(repoPath: string, ref: string): string {
  const result = git(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = result.out.trim().split(/\r?\n/)[0]?.trim();
  if (result.code !== 0 || !sha) fail('ASDF_BAD_REF', ref);
  return sha;
}

const artifactPath = workArtifactPath;
const execution = (work: WorkTarget, owner = '', path?: string) =>
  typeof work === 'number' ? executionContext(work, owner, path) : workExecutionContext(work, path);

export function sddPath(id: WorkTarget): string {
  const path = artifactPath(id, 'sdd');
  mkdirSync(path, { recursive: true });
  return path;
}

// A task runs from its "Task N" heading to the next Task heading, the next "## " heading, or the end.
// Headings inside ``` fences don't count, so templates in code blocks never cut a brief short.
export function taskBrief(id: WorkTarget, planPath: string, taskNumber: number): string {
  planPath = artifactPath(id, planPath);
  const thisTask = new RegExp(`^#+\\s+Task\\s+${taskNumber}(\\D|$)`, 'i');
  const brief: string[] = [];
  let inFence = false;
  let inTask = false;
  for (const line of readLines(planPath)) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    else if (!inFence) {
      if (/^#+\s+Task\s+\d+/i.test(line)) inTask = thisTask.test(line);
      else if (inTask && line.startsWith('## ')) inTask = false;
    }
    if (inTask) brief.push(line);
  }
  if (brief.length === 0) fail('ASDF_TASK_NOT_FOUND', `task ${taskNumber} in ${planPath}`);
  sddPath(id);
  const out = artifactPath(id, 'sdd', `task-${taskNumber}-brief.md`);
  writeFileSync(out, brief.join('\n') + '\n', 'utf8');
  return out;
}

// The commits, file stats and diff (10 lines of context) between two refs, for a reviewer.
export function reviewPackage(id: WorkTarget, repoPath: string, base: string, head: string, owner = ''): string {
  const context = execution(id, owner, repoPath);
  if (typeof id !== 'number') requireBaseline(context);
  repoPath = context.codeRoot;
  const b = resolveRef(repoPath, base);
  const h = resolveRef(repoPath, head);
  if (typeof id !== 'number' && id.ref.kind === 'local'
    && (h !== context.head || git(repoPath, ['merge-base', '--is-ancestor', b, h]).code !== 0)) {
    fail('ASDF_EXECUTION_CONTEXT', 'review the current local checkout HEAD from an ancestor commit');
  }
  const range = `${b}..${h}`;
  const checked = (args: string[]) => {
    const result = git(repoPath, args);
    if (result.code !== 0) fail('ASDF_GIT_FAILED', `git ${args[0]} failed: ${result.error.trim()}`);
    return result.out;
  };
  const sections = [
    checked(['log', '--no-color', '--oneline', range, '--']),
    checked(['diff', '--no-color', '--stat', range, '--']),
    checked(['diff', '--no-color', '-U10', range, '--']),
  ];
  if (typeof id !== 'number' && id.ref.kind === 'local' && execution(id, owner, repoPath).head !== h) {
    fail('ASDF_EXECUTION_CONTEXT', 'checkout HEAD changed during review preparation');
  }
  sddPath(id);
  const out = artifactPath(id, 'sdd', `review-${b.substring(0, 7)}..${h.substring(0, 7)}.diff`);
  writeFileSync(out, sections.map((s) => s.replace(/\n$/, '')).join('\n\n') + '\n', 'utf8');
  return out;
}

export function ledgerAdd(id: WorkTarget, text: string, at?: string | Date): string {
  if (/Task \d+: complete/i.test(text)) fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'record actual task completion through task-done/engine execution-record, not ledger-add');
  const line = `- ${stamp(now(at))} ${text}`;
  sddPath(id);
  appendFileSync(artifactPath(id, 'sdd', 'ledger.md'), line + '\n', 'utf8');
  return line;
}

export function taskStart(id: WorkTarget, planPath: string, taskNumber: number, repoPath: string, owner = ''): Json {
  const context = execution(id, owner, repoPath);
  requireBaseline(context);
  const brief = taskBrief(id, planPath, taskNumber);
  return { brief, base: context.head, context };
}

export function runBaseline(id: WorkTarget, owner: string, buildCommand: string, testCommand?: string): Json {
  const context = execution(id, owner);
  const cwd = shellWorkingDirectory(context.codeRoot);
  if (!buildCommand.trim() || (testCommand !== undefined && !testCommand.trim())) fail('ASDF_BAD_ARGUMENT', 'baseline commands must not be empty');
  const file = artifactPath(id, 'baseline.json');
  const log = artifactPath(id, 'baseline.log');
  // exitCode stays null until the run finishes, so an interrupted run is never mistaken for evidence.
  const record = { owner, ...(typeof id === 'number' ? {} : { workKey: id.key }), codeRoot: context.codeRoot, branch: context.branch, head: context.head,
    buildCommand, testCommand, log, exitCode: null as number | null, passed: false, at: stamp(now()) };
  const runId = randomUUID();
  executionRecord(id, 'baseline-start', runId, context, record, []);
  const fd = openSync(log, 'w');
  let exitCode = 0;
  const runs: { command: string; exitCode: number }[] = [];
  try {
    for (const command of [buildCommand, ...(testCommand === undefined ? [] : [testCommand])]) {
      execution(id, owner, cwd);
      writeSync(fd, `$ ${command}\n`);
      const result = spawnSync(command, { cwd, shell: true, stdio: ['ignore', fd, fd], windowsHide: true });
      if (result.error) writeSync(fd, `${result.error.message}\n`);
      exitCode = result.error ? 1 : (result.status ?? 1);
      writeSync(fd, `\nExit code: ${exitCode}\n`);
      runs.push({ command, exitCode });
      if (exitCode !== 0) break;
    }
  } finally { closeSync(fd); }
  const after = execution(id, owner, cwd);
  if (after.head !== context.head) fail('ASDF_EXECUTION_CONTEXT', 'baseline command changed HEAD; review repository initialization before continuing');
  record.exitCode = exitCode;
  record.passed = exitCode === 0;
  executionRecord(id, 'baseline-result', runId, context, record, runs.map(run => ({ ...run, log: capturedExecutionLog(id, runId, log) })));
  // A failing baseline is recorded as known failures; only new failures block later.
  return { exitCode, log, recorded: true, passed: record.passed };
}

// Verification is a command result, not an implementation-task completion.
// The engine wraps this actual process result in its attempt-bound receipt.
export function runVerificationCommand(work: WorkContext, base: string, command: string, logPath: string): {
  exitCode: number; log: string; recorded: boolean;
} {
  if (!command.trim()) fail('ASDF_BAD_ARGUMENT', 'verification command must not be empty');
  const context = workExecutionContext(work);
  requireBaseline(context);
  const b = resolveRef(context.codeRoot, base);
  if (git(context.codeRoot, ['merge-base', '--is-ancestor', b, context.head]).code !== 0) fail('ASDF_EXECUTION_CONTEXT', 'verification base must be an ancestor of current HEAD');
  const log = workArtifactPath(work, logPath);
  mkdirSync(workArtifactPath(work, 'evidence'), { recursive: true });
  const fd = openSync(log, 'w');
  let exitCode: number;
  try {
    writeSync(fd, `$ ${command}\n`);
    const result = spawnSync(command, { cwd: shellWorkingDirectory(context.codeRoot), shell: true, stdio: ['ignore', fd, fd], windowsHide: true });
    if (result.error) writeSync(fd, `${result.error.message}\n`);
    exitCode = result.error ? 1 : result.status ?? 1;
    writeSync(fd, `\nExit code: ${exitCode}\n`);
  } finally { closeSync(fd); }
  const after = workExecutionContext(work);
  if (after.head !== context.head) fail('ASDF_EXECUTION_CONTEXT', 'verification command changed HEAD');
  return { exitCode, log, recorded: exitCode === 0 };
}

// Runs the task's test command through the system shell. A pass is written to the ledger; so is a failure the caller
// matches to the recorded baseline's known failures. A clean baseline leaves no known failures to match.
export function taskDone(id: WorkTarget, taskNumber: number, base: string, repoPath: string, testCommand: string, owner: string,
  knownFailure?: string): Json {
  if (typeof testCommand !== 'string' || !testCommand.trim()) fail('ASDF_BAD_ARGUMENT', 'task test command must not be empty');
  const context = execution(id, owner, repoPath);
  const baseline = requireBaseline(context);
  if (knownFailure !== undefined) {
    if (!knownFailure.trim()) fail('ASDF_BAD_ARGUMENT', '-KnownFailure must name the matching baseline failures');
    if (baseline.passed) fail('ASDF_BASELINE_PASSED', 'the recorded baseline passed, so a failing task test is a new failure');
  }
  repoPath = shellWorkingDirectory(context.codeRoot);
  const b = resolveRef(repoPath, base);
  if (typeof id !== 'number' && id.ref.kind === 'local'
    && git(repoPath, ['merge-base', '--is-ancestor', b, context.head]).code !== 0) {
    fail('ASDF_EXECUTION_CONTEXT', 'task completion base must be an ancestor of the current local checkout HEAD');
  }
  sddPath(id);
  const log = artifactPath(id, 'sdd', `task-${taskNumber}-test.log`);
  const fd = openSync(log, 'w');
  let exitCode: number;
  try {
    writeSync(fd, `$ ${testCommand}\n`);
    const result = spawnSync(testCommand, { cwd: repoPath, shell: true, stdio: ['ignore', fd, fd], windowsHide: true });
    if (result.error) writeSync(fd, `${result.error.message}\n`);
    exitCode = result.error ? 1 : (result.status ?? 1);
    writeSync(fd, `\nExit code: ${exitCode}\n`);
  } finally {
    closeSync(fd);
  }
  let recorded = false;
  if (exitCode === 0 || knownFailure !== undefined) {
    execution(id, owner, repoPath);
    const h = resolveRef(repoPath, 'HEAD');
    const outcome = exitCode === 0 ? 'pass' : `known baseline failure: ${knownFailure!.trim()}`;
    // The line format both asdf:subagent-driven-development and asdf:executing-plans resume from.
    const runId = randomUUID();
    executionRecord(id, 'task-result', runId, context, { taskNumber, base: b, head: h, testCommand, exitCode, ...(knownFailure ? { knownFailure } : {}) },
      [{ command: testCommand, exitCode, log: capturedExecutionLog(id, runId, log) }]);
    recorded = true;
  }
  return { exitCode, log, recorded };
}

function capturedExecutionLog(work: WorkTarget, runId: string, log: string) {
  const path = workArtifactPath(work, 'evidence', `execution-${runId}.log`);
  mkdirSync(workArtifactPath(work, 'evidence'), { recursive: true });
  writeFileSync(path, readFileSync(log));
  return fingerprint(path);
}
function executionRecord(target: WorkTarget, operation: 'baseline-start' | 'baseline-result' | 'task-result', runId: string,
  context: { codeRoot: string; branch: string; head: string }, record: unknown, runs: unknown[]) {
  const work = typeof target === 'number' ? resolveWork(`ado:${getItem(target).org}:${target}`) : resolveWork(target.key);
  const source = captureAdapterSource(work, { schemaVersion: 2, kind: 'execution-observation', operation, workKey: work.key, runId,
    context: { codeRoot: context.codeRoot, branch: context.branch, head: context.head }, record, runs });
  return applyEngineEvent(work, adapterEvent(work, 'execution-record', { operation, source }, `${operation}-${runId}`));
}

export function planTaskNumbers(work: WorkTarget, planPath: string): number[] {
  let inFence = false;
  const tasks: number[] = [];
  for (const line of readLines(workArtifactPath(work, planPath))) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    const match = !inFence && /^#+\s+Task\s+([1-9]\d*)(\D|$)/i.exec(line);
    if (match) tasks.push(Number(match[1]));
  }
  if (!tasks.length || new Set(tasks).size !== tasks.length || tasks.some(n => !Number.isSafeInteger(n))) {
    fail('ASDF_TASK_NOT_FOUND', 'plan must contain distinct actual Task N sections in the existing SDD brief format');
  }
  return tasks;
}
