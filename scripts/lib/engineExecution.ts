import { readFileSync } from 'node:fs';
import { workExecutionContext, requireBaseline } from './execution.ts';
import { enginePath, readBytes, type EngineLocation } from './engineStore.ts';
import { parseProof, record, string, type EngineEvent, type FileProof } from './engineTypes.ts';
import { sameValue, type AdmittedEvent } from './engineTransitions.ts';
import { fail, git, parseJson } from './util.ts';
import { readRecordVersion } from './recordVersion.ts';

export function admitExecutionRecord(location: EngineLocation, event: Extract<EngineEvent, { kind: 'execution-record' }>,
  at: string, read: (location: EngineLocation, proof: FileProof) => unknown,
  verify: (location: EngineLocation, proof: FileProof) => string): Partial<AdmittedEvent> {
  const work = location.work;
  if (!work) fail('ASDF_ENGINE_BINDING', 'execution results require actual work');
  const v = record(read(location, event.source), ['schemaVersion', 'kind', 'operation', 'workKey', 'runId', 'context', 'record', 'runs'], 'actual execution observation');
  if (v.schemaVersion !== 2 || v.kind !== 'execution-observation' || v.operation !== event.operation || v.workKey !== work.key) fail('ASDF_ENGINE_EVIDENCE', 'execution record differs from its actual work/run');
  string(v.runId, 'actual execution run ID');
  const context = workExecutionContext(work);
  if (!sameValue(v.context, { codeRoot: context.codeRoot, branch: context.branch, head: context.head })) fail('ASDF_ENGINE_EXECUTION_CHANGED', 'execution result must bind the actual current checkout');
  if (!Array.isArray(v.runs)) fail('ASDF_ENGINE_EVIDENCE', 'actual command runs are required');
  for (const raw of v.runs) {
    const run = record(raw, ['command', 'exitCode', 'log'], 'executed command');
    string(run.command, 'actual executed command');
    if (!Number.isInteger(run.exitCode)) fail('ASDF_ENGINE_EVIDENCE', 'actual command exit code is required');
    const log = readFileSync(verify(location, parseProof(run.log)), 'utf8');
    if (!log.includes(`$ ${run.command}\n`) || !log.includes(`Exit code: ${run.exitCode}`)) fail('ASDF_ENGINE_EVIDENCE', 'execution receipt does not match its actual command/log/exit');
  }
  if (event.operation === 'task-result') {
    const r = record(v.record, ['taskNumber', 'base', 'head', 'testCommand', 'exitCode', 'knownFailure'], 'actual task test result');
    const baseline = requireBaseline(context);
    if (!Number.isSafeInteger(r.taskNumber) || r.taskNumber <= 0 || r.head !== context.head || !v.runs.length
      || r.testCommand !== v.runs[0].command || r.exitCode !== v.runs[0].exitCode
      || git(context.codeRoot, ['merge-base', '--is-ancestor', r.base, context.head]).code !== 0) fail('ASDF_ENGINE_TASK_REQUIRED', 'task results require their actual number/current range/command and exit');
    if (r.exitCode !== 0 && (baseline.passed || typeof r.knownFailure !== 'string' || !r.knownFailure.trim())) fail('ASDF_ENGINE_TEST_REQUIRED', 'new test failures cannot become task completion');
    const path = enginePath(location, 'sdd', 'ledger.md'), prior = readBytes(path) ?? '';
    const outcome = r.exitCode === 0 ? 'pass' : `known baseline failure: ${r.knownFailure.trim()}`;
    const line = `Task ${r.taskNumber}: complete (commits ${r.base.slice(0, 7)}..${r.head.slice(0, 7)}, tests: ${r.testCommand} → ${outcome})`;
    return { execution: context, legacyProjection: { stage: work.lifecycle.stage }, textRecords: [{
      path, text: prior.includes(line) ? prior : prior + `- ${at} ${line}\n`,
    }] };
  }
  const file = enginePath(location, 'baseline.json'), bytes = readBytes(file);
  const previous = bytes === null ? null : parseJson(bytes);
  const r = record(v.record, ['owner', 'workKey', 'codeRoot', 'branch', 'head', 'buildCommand', 'testCommand', 'log', 'exitCode', 'passed', 'at'], 'actual baseline result');
  if (r.codeRoot !== context.codeRoot || r.branch !== context.branch || r.head !== context.head
    || typeof r.buildCommand !== 'string' || !r.buildCommand.trim()) fail('ASDF_BASELINE_REQUIRED', 'baseline binds the actual checkout and commands');
  if (event.operation === 'baseline-start') {
    if (r.exitCode !== null || r.passed !== false || v.runs.length) fail('ASDF_ENGINE_EVIDENCE', 'baseline start is not command completion');
  } else {
    if (!previous || previous.runId !== v.runId || previous.exitCode !== null || !Number.isInteger(r.exitCode)
      || r.passed !== (r.exitCode === 0) || !v.runs.length || !sameValue(v.runs.map((run: any) => run.command),
        [r.buildCommand, ...(r.testCommand === undefined || v.runs.length === 1 ? [] : [r.testCommand])])) fail('ASDF_BASELINE_REQUIRED', 'record only the actual started baseline and its executed commands');
  }
  const value = { ...previous, ...r, runId: v.runId };
  if (previous === null) value.schemaVersion = 2;
  else if (previous.schemaVersion !== undefined) value.schemaVersion = readRecordVersion(previous, 'ASDF_BASELINE_REQUIRED', 'baseline');
  return { execution: context, legacyProjection: { stage: work.lifecycle.stage }, records: [{ path: file, value }] };
}
