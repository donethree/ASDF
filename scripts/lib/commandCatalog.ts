// The public commands in one table. Help text, the `expected` input of an
// argument error and the `next` command in every reply all come from here, so
// the skills' playbooks and the CLI cannot drift apart
// (tests/skill-playbooks.test.ts runs the playbooks against these parsers).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Directive, Subject } from './engineTypes.ts';

export const PLUGIN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const ENTRY = `node "${join(PLUGIN_ROOT, 'asdf.js')}"`;

export interface CommandSpec {
  group: 'engine' | 'controller' | 'cli'; op: string; summary: string;
  args?: string; input?: Record<string, unknown> | null; replies?: string; routine?: boolean;
  // The JSON fields the command accepts; its parser reads this list.
  fields?: string[];
}
const WORK = { kind: 'work', key: '<work key>' };
const NATIVE = { agents: ['<agent types this session has>'], skills: ['<skill names this session has>'], instructionExecutor: 'general-purpose' };

export const COMMANDS: CommandSpec[] = [
  { group: 'controller', op: 'start', fields: ['intentId', 'title', 'entry', 'description', 'acceptanceCriteria', 'sessionStart', 'tracking', 'profile', 'delivery', 'workspacePath', 'ado', 'featureCache', 'native'], routine: true, summary: 'Start new work from the intake answers, in one step.',
    input: { intentId: '<new uuid>', title: '<title>', entry: "<the person's whole message>", description: '<human-readable scope>', acceptanceCriteria: '<acceptance criteria, optional>', sessionStart: '<the ASDF_NATIVE_SESSION_START object>',
      tracking: '<local|ado>', profile: '<feature|bugfix|refactor|express>', delivery: '<local|pr>', workspacePath: '<repository folder, optional>',
      ado: { team: '<team>', type: '<work item type>', parent: { id: '<feature id>' } }, featureCache: { team: '<team>', items: ['<features you read, optional>'] } },
    replies: 'local: started, with the first stage. Azure DevOps: question, the Create preview to ask the person.' },
  { group: 'controller', op: 'select-session', fields: ['subject', 'observation', 'sessionStart', 'entry'], routine: true, summary: 'Tie existing work to this conversation.',
    input: { subject: WORK, sessionStart: '<the ASDF_NATIVE_SESSION_START object>', entry: "<the person's whole message>" } },
  { group: 'controller', op: 'children', fields: ['subject', 'children', 'native'], routine: true, summary: 'Create or reconcile the approved Feature children using intake.',
    input: { subject: WORK, children: '<optional creation list from the approved breakdown>' } },
  { group: 'controller', op: 'prepare', fields: ['subject', 'base', 'native', 'target'], routine: true, summary: 'Start the next stage and get its worker.',
    input: { subject: WORK, native: NATIVE },
    replies: 'prepared: run the task tool with its agent and prompt (keep the ASDF_INVOCATION= and ASDF_RESULT_CAPTURE= lines).' },
  { group: 'controller', op: 'reconcile', fields: ['subject', 'base', 'native', 'target'], routine: true, summary: 'Record what the worker or the last step returned and get the next step.',
    input: { subject: WORK } },
  { group: 'controller', op: 'report', fields: ['subject', 'actionId', 'result', 'native'], routine: true, summary: "Hand in a worker's final reply, or the result of an Azure DevOps write.",
    input: { subject: WORK, actionId: '<action id>', result: "<the worker's final reply, or {\"outcome\":\"confirmed\",\"id\":<returned id>}>" } },
  { group: 'controller', op: 'respond', fields: ['subject', 'questionId', 'targetHash', 'decision', 'answer', 'capture', 'native'], routine: true, summary: "Record the person's answer to an open question.",
    input: { subject: WORK, questionId: '<question id>', decision: '<one of the question choices>', answer: "<the person's words>" } },
  { group: 'controller', op: 'verify', fields: ['subject', 'native'], routine: true, summary: "Run ASDF's own verification: the work's recorded build and test commands.",
    input: { subject: WORK },
    replies: 'The next step. A pass, or a check that could not run (noted), moves on to self-review; a real failure goes back to implementation.' },
  { group: 'controller', op: 'run', fields: ['subject', 'base', 'native', 'target'], routine: true, summary: 'Run the step that changes Azure DevOps, git or the local work folder.',
    input: { subject: WORK }, replies: 'ado-write: call its tool with its arguments, then controller report.' },
  { group: 'controller', op: 'check', fields: ['subject', 'signals', 'complete', 'timer', 'native'], routine: true, summary: 'Report what you read in Azure DevOps (PR state, work item state, comments).',
    input: { subject: WORK, signals: { pr: { id: '<pr id>', status: '<active|completed|abandoned>', reviewers: [{ name: '<name>', vote: '<10|5|0|-5|-10>', isRequired: '<true|false>' }],
      build: '<succeeded|failed|running|none>', mergeConflicts: '<true|false>', threads: [{ id: '<thread id>', status: '<active|fixed|closed|...>', lastComment: { author: '<name>', text: '<text>' } }],
      head: '<source commit>', mergeCommit: '<merge commit or null>' } } } },
  { group: 'controller', op: 'watch', fields: ['workKey', 'operation', 'scheduleId', 'intervalMinutes', 'rootWorkKey'], routine: true, summary: 'Keep the timer that re-checks waiting work.',
    input: { workKey: '<work key>', operation: '<prepare|bind|stop>', scheduleId: '<schedule id, for bind>' },
    replies: 'prepare: the timer to create. bind: scheduled. stop: the schedule to stop.' },
  { group: 'controller', op: 'recover-not-invoked', fields: ['subject', 'actionId'], routine: true, summary: 'Release a prepared worker that was never started.',
    input: { subject: WORK, actionId: '<action id>' } },
  { group: 'controller', op: 'bind-session', summary: 'Record a session start for work.', input: { subject: WORK, threadId: '<uuid or null>', capture: '<capture proof>' } },
  { group: 'controller', op: 'user-captures', summary: "List this session's recorded messages.", input: { sessionId: '<session id>' } },
  { group: 'controller', op: 'session-handoff', summary: 'Hand off to a recorded session.', input: { selection: '<selection token>' } },
  { group: 'controller', op: 'classify', summary: 'Record eligibility facts for work.', input: { subject: WORK, values: { '<fact>': '<true|false>' }, capture: '<capture proof>' } },
  { group: 'controller', op: 'enroll', summary: 'Finish enrolling a request whose work was created.', input: { requestId: '<request id>', workKey: '<work key>', values: {}, capture: '<capture proof>' } },
  { group: 'controller', op: 'capture-user', summary: 'Hook: keep a user prompt.', input: { prompt: '<userPromptSubmitted payload>' } },
  { group: 'controller', op: 'capture-timer', summary: 'Hook: keep a timer prompt.', input: { prompt: '<userPromptSubmitted payload>' } },
  { group: 'controller', op: 'capture-tool', summary: 'Hook: keep a tool result.', input: { toolName: '<postToolUse payload>' } },
  { group: 'controller', op: 'capture-session', summary: 'Hook: keep a session start.', input: { sessionId: '<sessionStart payload>' } },
  { group: 'controller', op: 'review-prepare', fields: ['subject', 'base', 'native', 'target'], summary: 'No-op: reviews are their own stages.', input: { subject: WORK } },
  { group: 'engine', op: 'next', routine: true, summary: 'Where the work stands and what comes next (read-only).', args: '-Work <key> | -Request <id>', input: null },
  { group: 'engine', op: 'status', routine: true, summary: 'The full state of the work (read-only).', args: '-Work <key> | -Request <id>', input: null },
  { group: 'engine', op: 'resume', routine: true, summary: 'Continue paused or blocked work.', args: '-Work <key>', input: null },
  { group: 'engine', op: 'adopt', summary: 'Compatibility no-op: documents are always read as edited.', args: '-Work <key>', input: null },
  { group: 'engine', op: 'recover', summary: 'Finish an interrupted engine update.', args: '-Work <key> | -Request <id>', input: null },
  { group: 'engine', op: 'reopen', routine: true, summary: 'Run a finished stage again, keeping its work.', args: '-Work <key>', input: { stageId: '<stage>', reason: "<the person's words>" } },
  { group: 'engine', op: 'open', summary: 'Open existing work in the engine.', input: { eventId: '<new uuid>', work: '<work key>' } },
  { group: 'engine', op: 'compile', summary: 'Change the workflow profile of open work.', input: { eventId: '<new uuid>', work: '<work key>', expectedRevision: '<revision>', selection: { profile: '<profile>', options: { delivery: '<local|pr>' } } } },
  { group: 'engine', op: 'start', summary: 'Start an emitted ticket (the controller does this).', input: { '<ticket fields>': '' } },
  { group: 'engine', op: 'report', summary: 'Submit a raw engine event (the controller does this).', input: { '<event fields>': '' } },
  { group: 'engine', op: 'decide', summary: 'Submit a raw decision event (the controller does this).', input: { '<event fields>': '' } },
  { group: 'engine', op: 'observe', summary: 'Submit a raw observation event (the controller does this).', input: { '<event fields>': '' } },
  { group: 'engine', op: 'pause', summary: 'Pause work.', args: '-Work <key>', input: { schemaVersion: 2, eventId: '<new uuid>', expectedRevision: '<revision>', reason: '<why>', source: '<proof>' } },
  { group: 'engine', op: 'verify', summary: 'Run the recorded verification (the controller does this).', input: { '<verification fields>': '' } },
  { group: 'cli', op: 'session-catalog', routine: true, summary: 'List recorded sessions and the work they belong to.', input: null },
  { group: 'cli', op: 'session-prepare', routine: true, summary: 'Prepare to resume the chosen session.', args: '-Selection "<selection>"', input: null },
];

export function commandSpec(group: CommandSpec['group'], op: string): CommandSpec | undefined {
  return COMMANDS.find(c => c.group === group && c.op === op);
}
export function fieldsOf(op: string): string[] {
  const spec = commandSpec('controller', op);
  if (!spec?.fields) throw new Error(`controller ${op} has no field list`);
  return spec.fields;
}
export function commandLine(spec: CommandSpec): string {
  const prefix = `${ENTRY}${spec.group === 'cli' ? '' : ` ${spec.group}`} ${spec.op}`;
  return `${prefix}${spec.args ? ` ${spec.args}` : ''}${spec.input ? " -Json '<json>'" : ''}`;
}
export function helpFor(group: CommandSpec['group'], op: string): string | null {
  const spec = commandSpec(group, op);
  if (!spec) return null;
  return [spec.summary, `  ${commandLine(spec)}`,
    ...(spec.input ? [`  <json>: ${JSON.stringify(spec.input)}`] : []),
    ...(spec.replies ? [`  Replies: ${spec.replies}`] : []),
    "  Input can also come from -File <path> or -File - (stdin). Fill the <...> parts; leave out optional fields you don't have."].join('\n');
}
export function groupHelp(group: 'engine' | 'controller'): string {
  return [`ASDF ${group}. Every reply names the next command in "next".`,
    ...COMMANDS.filter(c => c.group === group).map(c => `  ${c.op.padEnd(20)} ${c.summary}${c.routine ? '' : ' (not needed day to day)'}`),
    `Details for one command: ${ENTRY} ${group} <command> --help`].join('\n');
}
export function expectedFor(group: CommandSpec['group'], op: string) {
  const spec = commandSpec(group, op);
  return spec ? { usage: commandLine(spec), ...(spec.input ? { input: spec.input } : {}) } : undefined;
}

export interface Next { command: string; input?: Record<string, unknown>; ask?: { prompt: string; choices: string[] }; say?: string }
const json = (group: 'engine' | 'controller', op: string) => `${ENTRY} ${group} ${op} -Json`;
const flagsOf = (subject: Subject) => subject.kind === 'work' ? `-Work ${subject.key}` : `-Request ${subject.id}`;

const VERIFY = (subject: Subject, say: string): Next => ({ command: json('controller', 'verify'), input: { subject },
  say: `${say} It runs the build and tests recorded for this work, so give the command a wait as long as the build.` });
// The exact next command for a directive. null means nothing to run: the work
// is done, or it waits on a person or a timer with nothing to ask.
export function nextFor(subject: Subject, d: Directive | null | undefined): Next | null {
  if (!d) return null;
  switch (d.kind) {
    case 'create-children': return { command: json('controller', 'children'), input: { subject } };
    case 'run-stage':
      if (d.stageId === 'verification' && !d.ticket.effect) return VERIFY(subject, 'Verification is ASDF\'s own step; no worker runs it.');
      return d.ticket.effect ? { command: json('controller', 'run'), input: { subject } }
        : { command: json('controller', 'prepare'), input: { subject, native: NATIVE },
          say: 'Then run the task tool with the reply\'s agent and prompt, and controller reconcile when it returns.' };
    case 'ask':
      return { command: json('controller', 'prepare'), input: { subject, native: NATIVE }, say: 'This opens the question to ask the person.' };
    case 'wait': {
      const q = d.question;
      if (q && d.stageId === 'pr-review') return { command: json('controller', 'check'), input: { subject, signals: { pr: '<what the PR, its threads and its builds read>' } },
        say: 'The PR waits on its reviewers and builds. To look now, read the PR, its active threads and its builds (pipelines_build on refs/pull/<id>/merge) and report them; the controller reply also sets its timer if it has none. If the person asks for changes, controller respond with decision change.' };
      if (q) return { command: json('controller', 'respond'), input: { subject, questionId: q.id, decision: `<${q.choices.join('|')}>`, answer: "<the person's words>" },
        ask: { prompt: q.prompt, choices: q.choices } };
      if (d.stageId === 'verification') return VERIFY(subject, 'A verification run was interrupted or is still going; this finishes it.');
      if (d.stageId === 'close-out') return { command: json('controller', 'check'), input: { subject, signals: { pbis: '<current child IDs, parent IDs and state categories>' } },
        say: 'Waiting for the recorded child items to be delivered; read their current ADO states before checking again.' };
      return { command: json('controller', 'reconcile'), input: { subject }, say: 'When the running worker returns.' };
    }
    case 'reconcile':
      return { command: json('controller', 'reconcile'), input: { subject } };
    case 'blocked':
      if (d.retry) return { command: json('controller', 'respond'), input: { subject, questionId: d.retry.questionId, decision: 'retry', answer: "<the person's words>" },
        say: d.reason, ask: { prompt: `${d.reason} Retry?`, choices: ['retry'] } };
      return { command: `${ENTRY} engine resume ${flagsOf(subject)}`, say: `${d.reason} Resume once the person says it is resolved.` };
    case 'paused':
      return { command: `${ENTRY} engine resume ${flagsOf(subject)}`, say: `${d.reason} Resume when the person asks.` };
    case 'error':
      return d.retry ? { command: json('controller', 'respond'), input: { subject, questionId: d.retry.questionId, decision: 'retry', answer: "<the person's words>" }, say: d.message }
        : { command: `${ENTRY} engine status ${flagsOf(subject)}`, say: d.message };
    case 'done':
      return null;
  }
}
