// The ASDF CLI: node scripts/asdf.ts <command> [-Name value ...]. Parameter names are case-insensitive.
// Success prints JSON and exits 0. Failure prints {"error":"<CODE>","message":"..."} and exits 1.
import { readFileSync } from 'node:fs';
import { runEngine } from './engine.ts';
import { codePath, executionContext, workCodePath, workExecutionContext } from './execution.ts';
import { phaseInstructions, repositoryPhaseInstructions } from './customInstructions.ts';
import { getItem, getItems, itemPath, newItem, setItem, setItemRepo, setItemStage } from './items.ts';
import { heartbeat, lockItem, unlockItem } from './lock.ts';
import { getQueue, getQueueReport } from './queue.ts';
import { completeWorker, failWorker, recoverSession, validateRequest, validateWorkerRequest } from './sessions.ts';
import { getSessions, getSessionStatus, refreshSessionStatus } from './sessionStatus.ts';
import { withItemGuard } from './workerLease.ts';
import { findRepoSkills } from './repoSkills.ts';
import { ledgerAdd, reviewPackage, runBaseline, taskBrief, taskDone, taskStart } from './sdd.ts';
import { recordCheckout, sourceFallback, recordWorkCheckout, workSourceFallback } from './sourceBranch.ts';
import { getConfig, getSettings, memoryPath, setConfig, setSettings, settingsPath, withSettingsGuard } from './settings.ts';
import { invokeSignals } from './signals.ts';
import { AsdfError, fail, type Json } from './util.ts';
import { assignmentQuery, discoveryQuery, discoverySources, nextIdPage } from './discovery.ts';
import { recordAutomationEvent } from './automationLog.ts';
import { reserveWorktreePath, reserveWorkWorktreePath } from './worktreePaths.ts';
import { createLocalWork, resolveWork, withLocalWorkGuard, type WorkTarget } from './work.ts';
import { getLocalConfig, setLocalConfig } from './localConfig.ts';
import { readLiveWatch } from './liveWatch.ts';
import { beginLiveInteraction, bindLiveSchedule, checkDesignRequest, consumeDesignFeedback, enterLiveCheck,
  finishLiveCheck, observeDesignDriver, prepareLiveWait, publishDesignRequest, readDesignFeedback,
  recordDesignFeedback, recordLiveInteraction, selectLiveChild, stopLiveWatch, suspendLiveWatch } from './liveContinuation.ts';
import { consumeLocalDesignFeedback, readLocalDesignFeedback, receiveLocalDesignFeedback, recordLocalDesignFeedback, observeLocalDesignDriver } from './liveContinuation.ts';
import { applyEngineEvent } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { fingerprint } from './engineEvidence.ts';

type Params = Record<string, Json>;

interface Command {
  required?: string[];
  optional?: string[];
  // Parameters that take a whole number.
  numbers?: string[];
  work?: boolean;
  // The parameter that the JSON document named by -File becomes.
  file?: string;
  run: (p: Params) => unknown;
  exitCode?: (result: Json) => number;
}

const withPath = (item: Json): Json => ({ ...item, path: itemPath(item.id) });
const selectedWork = (p: Params): WorkTarget => p.Work === undefined ? p.Id : resolveWork(p.Work);

export const COMMANDS: Record<string, Command> = {
  'settings': {
    run: () => {
      const settings = getSettings();
      return { settingsPath: settingsPath(), initialized: Boolean(settings), contextPath: settings ? settings.contextPath : null };
    },
  },
  'settings-set': { required: ['ContextPath'], run: (p) => setSettings(p.ContextPath) },
  'live-info': { required: ['Id'], numbers: ['Id'], run: (p) => readLiveWatch(p.Id) },
  'live-prepare': { required: ['Id', 'ThreadId', 'RootId'], optional: ['Owner'], numbers: ['Id', 'RootId'],
    run: (p) => prepareLiveWait(p.Id, p.Owner, p.ThreadId, p.RootId) },
  'live-bind': { required: ['Id', 'WatchId', 'Generation', 'ScheduleId'], optional: ['Owner'], numbers: ['Id', 'Generation', 'ScheduleId'],
    run: (p) => bindLiveSchedule(p.Id, p.Owner, { watchId: p.WatchId, generation: p.Generation }, p.ScheduleId) },
  'live-enter': { required: ['Id', 'WatchId', 'Generation'], optional: ['Owner'], numbers: ['Id', 'Generation'],
    run: (p) => enterLiveCheck(p.Id, { watchId: p.WatchId, generation: p.Generation }, p.Owner) },
  'live-finish': { required: ['Id', 'WatchId', 'Generation', 'ReadsSucceeded'], optional: ['ScheduleMissing', 'Owner'], numbers: ['Id', 'Generation'],
    run: (p) => {
      if (!['true', 'false'].includes(p.ReadsSucceeded)) fail('ASDF_BAD_ARGUMENT', 'ReadsSucceeded must be true or false');
      if (p.ScheduleMissing !== undefined && !['true', 'false'].includes(p.ScheduleMissing)) fail('ASDF_BAD_ARGUMENT', 'ScheduleMissing must be true or false');
      return finishLiveCheck(p.Id, { watchId: p.WatchId, generation: p.Generation }, p.Owner, p.ReadsSucceeded === 'true', undefined, p.ScheduleMissing === 'true');
    } },
  'live-suspend': { required: ['Id', 'WatchId', 'Generation'], optional: ['Owner'], numbers: ['Id', 'Generation'],
    run: (p) => suspendLiveWatch(p.Id, { watchId: p.WatchId, generation: p.Generation }, p.Owner) },
  'live-stop': { required: ['Id', 'WatchId', 'Generation'], optional: ['Owner'], numbers: ['Id', 'Generation'],
    run: (p) => stopLiveWatch(p.Id, { watchId: p.WatchId, generation: p.Generation }, p.Owner) },
  'live-interaction': { required: ['Id', 'WatchId', 'Generation', 'File'], optional: ['Owner'], numbers: ['Id', 'Generation'], file: 'Interaction',
    run: (p) => beginLiveInteraction(p.Id, { watchId: p.WatchId, generation: p.Generation }, p.Owner, p.Interaction) },
  'live-recorded': { required: ['Id', 'WatchId', 'Generation', 'InteractionId', 'CommentId'], optional: ['Owner'], numbers: ['Id', 'Generation', 'CommentId'],
    run: (p) => recordLiveInteraction(p.Id, { watchId: p.WatchId, generation: p.Generation }, p.Owner, p.InteractionId, p.CommentId) },
  'design-request': { required: ['Id', 'File', 'Version', 'RequestedAt'], optional: ['Owner'], numbers: ['Id', 'Version'], file: 'Expected',
    run: (p) => publishDesignRequest(p.Id, p.Owner, p.Expected, p.Version, p.RequestedAt) },
  'design-request-check': { required: ['Id', 'File', 'Version', 'RequestedAt'], optional: ['Owner'], numbers: ['Id', 'Version'], file: 'Expected',
    run: (p) => checkDesignRequest(p.Id, p.Owner, p.Expected, p.Version, p.RequestedAt) },
  'design-feedback-info': { work: true, optional: ['Owner'], run: (p) => {
    const target = selectedWork(p);
    return typeof target === 'number' || target.ref.kind === 'ado' ? readDesignFeedback(typeof target === 'number' ? target : target.legacyId!, p.Owner) : readLocalDesignFeedback(target);
  } },
  'design-feedback-recorded': { required: ['Id', 'InteractionId', 'CommentId'], optional: ['Owner'], numbers: ['Id', 'CommentId'],
    run: (p) => recordDesignFeedback(p.Id, p.Owner, p.InteractionId, p.CommentId) },
  'design-feedback-consume': { work: true, required: ['FeedbackId', 'Summary'], optional: ['Owner', 'File'], file: 'Resolution',
    run: (p) => {
      const target = selectedWork(p), source = p.File ? fingerprint(p.File) : undefined;
      if (typeof target === 'number' || target.ref.kind === 'ado') return consumeDesignFeedback(typeof target === 'number' ? target : target.legacyId!, p.Owner, p.FeedbackId, p.Summary, source);
      if (!source) fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'local feedback consumption requires -File with its actual captured resolution');
      return consumeLocalDesignFeedback(target, p.FeedbackId, p.Summary, source);
    } },
  'local-feedback-receive': { required: ['Work', 'File'], file: 'Source', run: p => receiveLocalDesignFeedback(resolveWork(p.Work), fingerprint(p.File)) },
  'local-feedback-recorded': { required: ['Work', 'FeedbackId', 'File'], file: 'Source', run: p => recordLocalDesignFeedback(resolveWork(p.Work), p.FeedbackId, fingerprint(p.File)) },
  'work-relations': { work: true, required: ['Role', 'File'], file: 'Source', run: p => {
    const target = selectedWork(p), work = typeof target === 'number' ? resolveWork(`ado:${getItem(target).org}:${target}`) : target;
    const source = captureAdapterSource(work, p.Source);
    return applyEngineEvent(work, adapterEvent(work, 'work-relation', { role: p.Role, source }, `relations-${source.sha256}`));
  } },
  'task-effect': { work: true, required: ['File'], file: 'Source', run: p => {
    const target = selectedWork(p), work = typeof target === 'number' ? resolveWork(`ado:${getItem(target).org}:${target}`) : target;
    const source = captureAdapterSource(work, p.Source);
    return applyEngineEvent(work, adapterEvent(work, 'task-effect', { source }, `task-effect-${source.sha256}`));
  } },
  'design-effect': { work: true, required: ['Operation', 'File'], file: 'Source', run: p => {
    const target = selectedWork(p), work = typeof target === 'number' ? resolveWork(`ado:${getItem(target).org}:${target}`) : target;
    const source = captureAdapterSource(work, p.Source);
    return applyEngineEvent(work, adapterEvent(work, 'design-operation', { operation: p.Operation, source }, `design-${p.Operation}-${source.sha256}`));
  } },
  'design-role': { work: true, required: ['Mode'], optional: ['Owner', 'File'], file: 'Driver',
    run: (p) => {
      const target = selectedWork(p), source = p.File ? fingerprint(p.File) : undefined;
      if (typeof target === 'number' || target.ref.kind === 'ado') return observeDesignDriver(typeof target === 'number' ? target : target.legacyId!, p.Owner, p.Mode, source);
      if (!source) fail('ASDF_ENGINE_TYPED_OPERATION_REQUIRED', 'local design-role requires -File with its actual captured local-design-driver choice');
      return observeLocalDesignDriver(target, p.Mode, source);
    } },
  'live-child': { required: ['Id', 'File'], optional: ['Visited'], numbers: ['Id'], file: 'Children',
    run: (p) => selectLiveChild(p.Id, p.Children, p.Visited ? String(p.Visited).split(',').map(Number) : []) },
  'config': { run: () => getConfig() },
  'config-set': { required: ['File'], file: 'Config', run: (p) => setConfig(p.Config) },
  'local-config': { run: () => getLocalConfig() },
  'local-config-set': { required: ['File'], file: 'Config', run: (p) => setLocalConfig(p.Config) },
  'work-new': { required: ['File'], file: 'WorkInput', run: (p) => createLocalWork(p.WorkInput) },
  'work': { required: ['Work'], run: (p) => resolveWork(p.Work) },
  'automation-log': {
    required: ['PassId', 'Action'],
    optional: ['Id', 'Org', 'Project', 'Team', 'Stage', 'From', 'To', 'Outcome', 'Reason', 'ErrorCode'],
    numbers: ['Id'],
    run: (p) => recordAutomationEvent({ passId: p.PassId, action: p.Action, itemId: p.Id,
      org: p.Org, project: p.Project, team: p.Team, stage: p.Stage, from: p.From, to: p.To,
      outcome: p.Outcome, reason: p.Reason, errorCode: p.ErrorCode }),
    exitCode: (result) => result.written ? 0 : 1,
  },
  'discovery-sources': { run: () => discoverySources() },
  'discovery-query': { required: ['Index', 'File'], optional: ['AfterId'], numbers: ['Index', 'AfterId'], file: 'Filters',
    run: (p) => discoveryQuery(p.Index, p.Filters, p.AfterId) },
  'assignment-query': { required: ['Org', 'Project', 'File'], optional: ['AfterId'], numbers: ['AfterId'], file: 'Ids',
    run: (p) => assignmentQuery(p.Org, p.Project, p.Ids, p.AfterId) },
  'query-page': { required: ['File', 'AfterId', 'PageSize'], numbers: ['AfterId', 'PageSize'], file: 'Ids',
    run: (p) => nextIdPage(p.Ids, p.AfterId, p.PageSize) },
  'item-new': {
    required: ['Org', 'Project', 'Id', 'Kind', 'Type', 'Title'], optional: ['ParentId', 'Now'], numbers: ['Id', 'ParentId'],
    run: (p) => newItem({ org: p.Org, project: p.Project, id: p.Id, kind: p.Kind, type: p.Type, title: p.Title, parentId: p.ParentId, now: p.Now }),
  },
  'item': { required: ['Id'], numbers: ['Id'], run: (p) => withPath(getItem(p.Id)) },
  'items': { optional: ['Stage'], run: (p) => getItems(p.Stage ? String(p.Stage).split(',').map((s) => s.trim()).filter(Boolean) : []).map(withPath) },
  'item-set': { required: ['Id', 'File'], optional: ['Owner'], numbers: ['Id'], file: 'Patch', run: (p) => setItem(p.Id, p.Patch) },
  'item-repo': {
    required: ['Id', 'Name'], optional: ['Org', 'Project', 'Owner'], numbers: ['Id'],
    run: (p) => setItemRepo(p.Id, p.Name, p.Org, p.Project),
  },
  'memory-path': { required: ['Org', 'Project', 'Repo'], run: (p) => ({ path: memoryPath(p.Org, p.Project, p.Repo) }) },
  'phase-instructions': {
    required: ['Phase'], optional: ['Id', 'Org', 'Project', 'Repo'], numbers: ['Id'],
    run: (p) => {
      const hasRepository = ['Org', 'Project', 'Repo'].some(key => p[key] !== undefined);
      if (p.Id !== undefined && !hasRepository) return phaseInstructions(p.Id, p.Phase);
      if (p.Id !== undefined || !['Org', 'Project', 'Repo'].every(key => typeof p[key] === 'string' && p[key].trim())) {
        fail('ASDF_BAD_ARGUMENT', 'phase-instructions needs either -Id or all of -Org -Project -Repo, not both');
      }
      return repositoryPhaseInstructions({ org: p.Org, project: p.Project, name: p.Repo }, p.Phase);
    },
  },
  'worktree-path': { work: true, optional: ['Owner'], run: (p) => p.Work === undefined ? reserveWorktreePath(p.Id, p.Owner) : reserveWorkWorktreePath(resolveWork(p.Work)) },
  'source-fallback': { work: true, required: ['BaseRef', 'Reason'], optional: ['Owner'],
    run: (p) => p.Work === undefined ? sourceFallback(p.Id, p.Owner, p.BaseRef, p.Reason) : workSourceFallback(resolveWork(p.Work), p.BaseRef, p.Reason) },
  'checkout-record': { work: true, required: ['Path', 'Reason'], optional: ['Owner'],
    run: (p) => p.Work === undefined ? recordCheckout(p.Id, p.Owner, p.Path, p.Reason) : recordWorkCheckout(resolveWork(p.Work), p.Path, p.Reason) },
  'baseline': { work: true, required: ['BuildCommand'], optional: ['TestCommand', 'Owner'],
    run: (p) => runBaseline(selectedWork(p), p.Owner, p.BuildCommand, p.TestCommand) },
  'execution-context': { work: true, optional: ['Owner'], run: (p) => p.Work === undefined ? executionContext(p.Id, p.Owner) : workExecutionContext(resolveWork(p.Work)) },
  'code-path': { work: true, required: ['Path'], optional: ['Owner'], run: (p) => p.Work === undefined ? codePath(p.Id, p.Owner, p.Path) : workCodePath(resolveWork(p.Work), p.Path) },
  'stage': {
    required: ['Id', 'Stage'], optional: ['Reason', 'WorkItemId', 'Now', 'Owner', 'File'], numbers: ['Id', 'WorkItemId'], file: 'Event',
    run: (p) => setItemStage(p.Id, p.Stage, p.Reason, p.WorkItemId, p.Now, p.Event),
  },
  'signals': {
    required: ['Id', 'File'], optional: ['Now', 'Owner'], numbers: ['Id'], file: 'Signals',
    run: (p) => invokeSignals(p.Id, p.Signals, p.Now, p.Owner),
  },
  'queue': { optional: ['Now'], run: (p) => getQueue(p.Now) },
  'queue-report': { optional: ['Now'], run: (p) => getQueueReport(p.Now) },
  'sessions': { run: () => getSessions() },
  'session-info': { required: ['Id'], numbers: ['Id'], run: (p) => getSessionStatus(p.Id) },
  'worker-request': { required: ['Id', 'RunId', 'Owner'], numbers: ['Id'], run: (p) => validateWorkerRequest(p.Id, p.RunId, p.Owner) },
  'worker-complete': { required: ['Id', 'RunId', 'Owner', 'File'], numbers: ['Id'], file: 'Result', run: (p) => completeWorker(p.Id, p.RunId, p.Owner, p.Result) },
  'worker-fail': { required: ['Id', 'RunId', 'Owner', 'File'], numbers: ['Id'], file: 'Result', run: (p) => failWorker(p.Id, p.RunId, p.Owner, p.Result) },
  'session-recover': {
    required: ['Id', 'RunId', 'Action', 'Reason'], optional: ['ProcessesStopped'], numbers: ['Id'],
    run: (p) => {
      if (p.ProcessesStopped !== undefined && !['true', 'false'].includes(p.ProcessesStopped)) fail('ASDF_BAD_ARGUMENT', '-ProcessesStopped must be true or false');
      return recoverSession(p.Id, p.RunId, p.Action, p.Reason, p.ProcessesStopped === 'true');
    },
  },
  'lock': { required: ['Id'], optional: ['Now', 'Owner'], numbers: ['Id'], run: (p) => lockItem(p.Id, p.Owner, p.Now) },
  'heartbeat': { required: ['Id'], optional: ['Now', 'Owner'], numbers: ['Id'], run: (p) => heartbeat(p.Id, p.Owner, p.Now) },
  'unlock': { required: ['Id'], optional: ['Owner'], numbers: ['Id'], run: (p) => unlockItem(p.Id, p.Owner) },
  'repo-skills': { required: ['RepoPath', 'Kind'], run: (p) => findRepoSkills(p.RepoPath, p.Kind) },
  'task-brief': {
    work: true, required: ['PlanPath', 'TaskNumber'], optional: ['Owner'], numbers: ['TaskNumber'],
    run: (p) => ({ path: taskBrief(selectedWork(p), p.PlanPath, p.TaskNumber) }),
  },
  'review-package': {
    work: true, required: ['RepoPath', 'Base', 'Head'], optional: ['Owner'],
    run: (p) => ({ path: reviewPackage(selectedWork(p), p.RepoPath, p.Base, p.Head, p.Owner) }),
  },
  'ledger-add': { work: true, required: ['Text'], optional: ['Now', 'Owner'], run: (p) => ({ line: ledgerAdd(selectedWork(p), p.Text, p.Now) }) },
  'task-start': {
    work: true, required: ['PlanPath', 'TaskNumber', 'RepoPath'], optional: ['Owner'], numbers: ['TaskNumber'],
    run: (p) => taskStart(selectedWork(p), p.PlanPath, p.TaskNumber, p.RepoPath, p.Owner),
  },
  'task-done': {
    work: true, required: ['TaskNumber', 'Base', 'RepoPath', 'TestCommand'], optional: ['KnownFailure', 'Owner'], numbers: ['TaskNumber'],
    run: (p) => taskDone(selectedWork(p), p.TaskNumber, p.Base, p.RepoPath, p.TestCommand, p.Owner, p.KnownFailure),
    exitCode: (result) => (result.recorded ? 0 : result.exitCode),
  },
};

function readJsonFile(path: string): Json {
  let text: string;
  try {
    text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    fail('ASDF_BAD_ARGUMENT', `cannot read -File ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail('ASDF_BAD_ARGUMENT', `-File ${path} is not valid JSON`);
  }
}

// The command's parameters from "-Name value" pairs, with names in the command's own spelling.
export function parseArgs(name: string, command: Command, tokens: string[]): Params {
  const known = [...(command.required ?? []), ...(command.optional ?? []), ...(command.work ? ['Id', 'Work'] : [])];
  const params: Params = {};
  for (let i = 0; i < tokens.length; i += 2) {
    const flag = /^-([A-Za-z]\w*)$/.exec(tokens[i]);
    if (!flag) fail('ASDF_BAD_ARGUMENT', `expected -Name value, got '${tokens[i]}'`);
    if (i + 1 >= tokens.length) fail('ASDF_MISSING_ARGUMENT', `no value for -${flag[1]}`);
    const param = known.find((k) => k.toLowerCase() === flag[1].toLowerCase());
    if (!param) fail('ASDF_BAD_ARGUMENT', flag[1].toLowerCase() === 'file' ? `${name} does not take -File` : `${name} has no parameter -${flag[1]}`);
    if (command.work && param in params) fail('ASDF_BAD_ARGUMENT', `duplicate -${param}`);
    params[param] = tokens[i + 1];
  }
  for (const param of command.required ?? []) {
    if (!(param in params)) fail('ASDF_MISSING_ARGUMENT', `-${param}`);
  }
  if (command.work && (('Id' in params) === ('Work' in params))) fail('ASDF_BAD_ARGUMENT', 'use exactly one -Id <number> or -Work <key>');
  for (const param of [...(command.numbers ?? []), ...(command.work ? ['Id'] : [])]) {
    if (!(param in params)) continue;
    if (!/^\s*-?\d+\s*$/.test(params[param])) fail('ASDF_BAD_ARGUMENT', `-${param} must be a whole number, not '${params[param]}'`);
    params[param] = Number(params[param]);
    if (command.work && param === 'Id' && (!Number.isSafeInteger(params.Id) || params.Id <= 0)) fail('ASDF_BAD_ARGUMENT', '-Id must be a positive safe integer');
  }
  if (command.file && params.File !== undefined) params[command.file] = readJsonFile(params.File);
  return params;
}

export function runCli(argv: string[]): { exitCode: number; output: string } {
  if (argv[0] === 'engine') return runEngine(argv.slice(1));
  try {
    const [name, ...tokens] = argv;
    if (!name) fail('ASDF_MISSING_ARGUMENT', `a command: ${Object.keys(COMMANDS).join(', ')}`);
    if (!Object.hasOwn(COMMANDS, name)) fail('ASDF_UNKNOWN_COMMAND', name);
    const command = COMMANDS[name];
    const params = parseArgs(name, command, tokens);
    let workerOwner: string | undefined;
    if (process.env.ASDF_WORKER_REQUEST) {
      const raw = readJsonFile(process.env.ASDF_WORKER_REQUEST);
      const request = validateRequest(raw?.item?.id, raw);
      validateWorkerRequest(request.item.id, request.runId, request.owner);
      if (name === 'automation-log' && params.PassId !== request.passId) fail('ASDF_BAD_ARGUMENT', 'automation-log must use the current worker request.passId, not its owner or session ID');
      workerOwner = request.owner;
    }
    const mutates = ['ledger-add', 'task-brief'].includes(name);
    let operationApplied = false;
    const invoke = () => {
      const value = command.run(params);
      if (['stage', 'item-set', 'item-repo', 'signals'].includes(name) && !(name === 'signals' && (value as Json).processed === false)) {
        operationApplied = true;
        refreshSessionStatus(params.Id, name === 'signals' ? new Date(params.Now ?? Date.now()).toISOString() : undefined, workerOwner ?? params.Owner);
      }
      return value;
    };
    let result: unknown;
    try {
      result = mutates ? withSettingsGuard(() => {
        const work = command.work ? selectedWork(params) : params.Id;
        if (typeof work === 'number') return withItemGuard(work, invoke);
        return work.ref.kind === 'ado' ? withItemGuard(work.legacyId!, invoke) : withLocalWorkGuard(work, invoke);
      }) : invoke();
    }
    catch (error) {
      if (!operationApplied) throw error;
      return { exitCode: 1, output: JSON.stringify({ error: 'ASDF_SESSION_STATUS_FAILED',
        message: error instanceof Error ? error.message : String(error), operationApplied: true }) };
    }
    return { exitCode: command.exitCode?.(result) ?? 0, output: JSON.stringify(result ?? null) };
  } catch (error) {
    const code = error instanceof AsdfError ? error.code : 'ASDF_INTERNAL';
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, output: JSON.stringify({ error: code, message,
      ...((error as any)?.operationApplied ? { operationApplied: true, result: (error as any).result } : {}) }) };
  }
}
