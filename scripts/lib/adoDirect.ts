// Azure DevOps steps as exact tool calls. ASDF never calls Azure DevOps itself:
// the agent calls these tools with these arguments and reports what came back,
// which is taken as given. A write that may already have happened is looked up,
// never repeated.
import type { EffectRecord, WorkflowSnapshot, Subject } from './engineTypes.ts';
import { getConfig } from './settings.ts';
import { resolveWork, type WorkContext } from './work.ts';
import { workExecutionContext } from './execution.ts';
import { git, isObject } from './util.ts';

type Effect = Omit<EffectRecord, 'status' | 'returnedId' | 'source'>;
export interface AdoCall { tool: string; arguments: Record<string, unknown> }
export interface AdoWrite {
  call: AdoCall; say: string; before?: string[]; fill?: Record<string, string>;
  // Identifies this call in the tool-result hook, so a lost reply keeps its ID.
  match: { tool: string; args: Record<string, unknown>; tag?: string };
}

export function mcpServer(org: string): string | null {
  try {
    const config = getConfig();
    return (config?.orgs ?? []).find((o: { org: string }) => o.org.toLowerCase() === org.toLowerCase())?.mcpServer ?? null;
  } catch { return null; }
}
const toolName = (server: string | null, name: string) => server ? `${server}-${name}` : name;
const fieldList = (fields: Record<string, unknown>) => Object.entries(fields).map(([name, value]) => ({ name, value,
  ...(['System.Description', 'Microsoft.VSTS.Common.AcceptanceCriteria'].includes(name) ? { format: 'Markdown' } : {}) }));

function defaultTarget(work: WorkContext): string {
  const root = work.repository?.workspacePath;
  const head = root ? git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']) : null;
  const name = head && head.code === 0 ? head.out.trim().replace(/^origin\//, '') : '';
  return `refs/heads/${name || 'main'}`;
}
function prTarget(work: WorkContext, snapshot: WorkflowSnapshot) {
  if (work.delivery.mode !== 'pr') throw new Error('PR steps belong to PR-delivered work');
  return { repo: work.delivery.repository, server: mcpServer(work.delivery.repository.org),
    id: work.delivery.prId ?? snapshot.pr?.id ?? null };
}

export function writeFor(subject: Subject, snapshot: WorkflowSnapshot, effect: Effect, options: { targetRefName?: string } = {}): AdoWrite {
  if (snapshot.plan.mode === 'request') {
    const i = snapshot.plan.intake;
    if (!i) throw new Error('confirm the work item preview first');
    const p = i.preview, step = p.recipe[i.step], server = p.mcpServer ?? mcpServer(p.destination.org), project = p.destination.project;
    if (effect.operation === 'create-ado-work') {
      const feature = step.role === 'feature', type = feature ? p.newFeature!.type : p.type, title = feature ? p.newFeature!.title : p.title;
      const tool = toolName(server, 'wit_work_item_write');
      return { call: { tool, arguments: { action: 'create', project, workItemType: type, fields: fieldList(step.fields) } },
        say: `Create the ${type} "${title}" in ${p.destination.label}, then report the ID it returns.`,
        match: { tool, args: { action: 'create', workItemType: type }, tag: p.tag } };
    }
    if (effect.operation === 'link-ado-parent') {
      const parentId = step.parentFromStep !== undefined ? i.featureId : step.parentId, tool = toolName(server, 'wit_work_item_link_write');
      return { call: { tool, arguments: { action: 'link', project, id: i.returnedId, linkToId: parentId, linkType: 'parent' } },
        say: `Put ${i.returnedId} under its parent ${parentId}, then report the result.`,
        match: { tool, args: { action: 'link', id: i.returnedId, linkToId: parentId } } };
    }
    throw new Error(`${effect.operation} is not an Azure DevOps write`);
  }
  if (subject.kind !== 'work') throw new Error('this step belongs to work');
  const work = resolveWork(subject.key), { repo, server, id } = prTarget(work, snapshot);
  const tool = toolName(server, 'repo_pull_request_write');
  if (effect.operation === 'create-pr') {
    const execution = workExecutionContext(work), source = `refs/heads/${execution.branch}`;
    const named = options.targetRefName?.trim();
    const target = named ? (named.startsWith('refs/') ? named : `refs/heads/${named}`) : snapshot.prTarget?.targetRefName ?? defaultTarget(work);
    return { call: { tool, arguments: { action: 'create', repositoryId: repo.name, project: repo.project, sourceRefName: source,
      targetRefName: target, title: work.title, description: '<fill>', ...(work.ref.kind === 'ado' ? { workItems: String(work.ref.id) } : {}) } },
    before: [`git -C "${execution.codeRoot}" push -u origin ${execution.branch}`],
    fill: { description: 'Write it from the repository PR template, if there is one, and the verification and self-review results (at most 4000 characters).' },
    say: `Push ${execution.branch}, create the PR into ${target.replace('refs/heads/', '')}, then report the PR ID it returns.`,
    match: { tool, args: { action: 'create', sourceRefName: source } } };
  }
  if (effect.operation === 'merge-pr') {
    return { call: { tool, arguments: { action: 'update', repositoryId: repo.name, project: repo.project, pullRequestId: id,
      autoComplete: true, mergeStrategy: 'Squash', deleteSourceBranch: true, transitionWorkItems: true } },
    say: `Set PR ${id} to complete automatically when its policies pass (use a merge strategy the repository allows), then report. ASDF records the merge when a check reads it completed.`,
    match: { tool, args: { action: 'update', pullRequestId: id } } };
  }
  throw new Error(`${effect.operation} is not an Azure DevOps write`);
}

// How to find out whether a write whose reply was lost already happened.
export function lookupFor(subject: Subject, snapshot: WorkflowSnapshot, effect: Effect): { reads: AdoCall[]; say: string } {
  if (snapshot.plan.mode === 'request' && snapshot.plan.intake) {
    const i = snapshot.plan.intake, p = i.preview, server = p.mcpServer ?? mcpServer(p.destination.org), project = p.destination.project;
    if (effect.operation === 'link-ado-parent') return { reads: [{ tool: toolName(server, 'wit_work_item'), arguments: { action: 'get', id: i.returnedId, expand: 'Relations' } }],
      say: 'If the item already has its parent, report {"outcome":"confirmed","id":<item id>}; otherwise {"outcome":"not-applied"}.' };
    const feature = p.recipe[i.step]?.role === 'feature', type = feature ? p.newFeature!.type : p.type;
    return { reads: [{ tool: toolName(server, 'wit_query'), arguments: { action: 'wiql', project,
      wiql: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] CONTAINS '${p.tag}' AND [System.WorkItemType] = '${type}'` } }],
    say: 'Report the ID the query finds as {"outcome":"confirmed","id":<id>}; if it finds nothing, report {"outcome":"not-applied"}.' };
  }
  if (subject.kind !== 'work') throw new Error('this step belongs to work');
  const work = resolveWork(subject.key), { repo, server, id } = prTarget(work, snapshot), tool = toolName(server, 'repo_pull_request');
  if (effect.operation === 'create-pr') {
    const branch = workExecutionContext(work).branch;
    return { reads: [{ tool, arguments: { action: 'list', repositoryId: repo.name, project: repo.project, sourceRefName: `refs/heads/${branch}`, status: 'All' } }],
      say: 'Report the PR the list returns as {"outcome":"confirmed","id":<pr id>}; if there is none, report {"outcome":"not-applied"}.' };
  }
  return { reads: [{ tool, arguments: { action: 'get', repositoryId: repo.name, project: repo.project, pullRequestId: id } }],
    say: 'When the PR is completed, report {"outcome":"confirmed","id":<pr id>,"status":"completed","mergeCommit":"<commit>"}; while it is still active, check again later with controller check.' };
}

export interface WriteResult { outcome: 'confirmed' | 'uncertain' | 'not-applied'; id: number | null; result: Record<string, unknown> }
// What a watch reads on each tick: the PR, its threads and its builds while a
// PR is open, otherwise the work item and its comments.
export function readsFor(work: WorkContext): { reads: AdoCall[]; report: string } {
  if (work.delivery.mode === 'pr' && work.delivery.prId) {
    const repo = work.delivery.repository, server = mcpServer(repo.org), args = { repositoryId: repo.name, project: repo.project, pullRequestId: work.delivery.prId };
    return { reads: [{ tool: toolName(server, 'repo_pull_request'), arguments: { action: 'get', ...args } },
      { tool: toolName(server, 'repo_pull_request_thread'), arguments: { action: 'list', ...args, status: 'Active' } },
      // PR builds run on the PR's merge branch, one per pipeline.
      { tool: toolName(server, 'pipelines_build'), arguments: { action: 'list', project: repo.project, repositoryId: repo.name,
        branchName: `refs/pull/${work.delivery.prId}/merge`, queryOrder: 'QueueTimeDescending', top: 20 } }],
    report: 'signals.pr: {id, status, reviewers:[{vote,isRequired}], build, buildFailures, mergeConflicts, threads:[{id,status,lastComment:{author,text}}], head, mergeCommit}.'
      + ' build is from the newest build of each pipeline: failed if any failed or partially succeeded, running if any has not finished,'
      + ' succeeded if all succeeded, none if there are no builds. For each failed build read'
      + ` ${toolName(server, 'pipelines_build')} {"action":"get_status","project":${JSON.stringify(repo.project)},"buildId":<its id>}`
      + ' and add {buildId, pipeline, errors:[<its error and failed test messages>]} to buildFailures' };
  }
  if (work.ref.kind === 'ado') {
    const server = mcpServer(work.ref.org), project = work.delivery.mode === 'pr' ? work.delivery.repository.project : undefined;
    return { reads: [{ tool: toolName(server, 'wit_work_item'), arguments: { action: 'get', id: work.ref.id, expand: 'Relations' } },
      { tool: toolName(server, 'wit_work_item'), arguments: { action: 'list_comments', workItemId: work.ref.id, ...(project ? { project } : {}), top: 20 } }],
    report: 'signals.workItem: {stateCategory, assignedToMe, parentId}; signals.hld: {comments:[{author,text,createdAt}], stateCategory}' };
  }
  return { reads: [], report: '' };
}
// The agent's report, or a raw tool result, as an outcome and returned ID.
export function writeResult(raw: unknown): WriteResult {
  let v: any = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = { text: raw }; } }
  if (!isObject(v)) v = { value: v };
  const body: any = isObject(v.result) && v.outcome === undefined ? v.result : v;
  const outcome = ['confirmed', 'uncertain', 'not-applied'].includes(body.outcome) ? body.outcome : 'confirmed';
  const candidates = [body.id, body.returnedId, body.pullRequestId, body.workItem?.id, Array.isArray(body.value) ? body.value[0]?.id : undefined];
  const found = candidates.map(Number).find(n => Number.isSafeInteger(n) && n > 0);
  return { outcome, id: found ?? null, result: body };
}
const sameArg = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();
// Does a tool call the hook saw match this issued write?
export function matchesWrite(match: AdoWrite['match'], toolName_: unknown, args: unknown): boolean {
  if (typeof toolName_ !== 'string' || toolName_.toLowerCase() !== match.tool.toLowerCase()) return false;
  let a: any = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return false; } }
  if (!isObject(a)) return false;
  if (!Object.entries(match.args).every(([k, v]) => sameArg(a[k], v))) return false;
  return !match.tag || JSON.stringify(a.fields ?? '').includes(match.tag);
}
