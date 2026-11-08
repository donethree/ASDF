// Numeric identity creation and lookup, below public adapters and the journal.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { branchPrefix, contextPath, getConfig, withSettingsGuard } from './settings.ts';
import { fail, now, oneOf, prop, readJson, same, stamp, toList, writeJson, type Json } from './util.ts';
import { readRecordVersion } from './recordVersion.ts';
import { uuid } from './localState.ts';

export const STAGES = [
  'tracked', 'awaiting-parent', 'new', 'awaiting-answers', 'answers-received', 'awaiting-approval', 'approved',
  'awaiting-pbis', 'pbis-done',
  'implementing', 'self-review', 'pr-open', 'pr-feedback', 'pr-ready', 'merging', 'merged', 'done', 'blocked', 'paused',
] as const;

// Legacy stage classification used by history/compatibility readers.
export const STAGE_PRIORITY: Readonly<Record<string, number>> = {
  'pr-feedback': 1, 'pr-ready': 2, 'merged': 2, 'pbis-done': 2, 'implementing': 3, 'self-review': 3,
  'approved': 4, 'answers-received': 5, 'new': 6,
};

const KINDS = ['parent', 'task', 'feature'];

// A folder-safe slug: accents dropped, lower case, dashes between words, at most 40 characters cut at a word.
export function slugify(title: string): string {
  let slug = title.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length > 40) {
    const cut = slug.substring(0, 41).lastIndexOf('-');
    slug = (cut > 0 ? slug.substring(0, cut) : slug.substring(0, 40)).replace(/^-+|-+$/g, '');
  }
  return slug || 'item';
}

export function itemPath(id: number): string | null {
  const context = contextPath();
  let names: string[];
  try {
    names = readdirSync(context, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return null;
  }
  const name = names.filter((n) => n.startsWith(`${id}-`)).sort()[0];
  return name === undefined ? null : join(context, name);
}

export function getItem(id: number): Json {
  const path = itemPath(id);
  if (!path || !existsSync(join(path, 'state.json'))) fail('ASDF_ITEM_NOT_FOUND', String(id));
  const state = readJson(join(path, 'state.json'));
  readRecordVersion(state, 'ASDF_ITEM_STATE_INVALID', `item ${id}`);
  return state;
}

// Every tracked item, or those at one of the given stages.
export function getItems(stages: string[] = []): Json[] {
  const context = contextPath();
  if (!existsSync(context)) return [];
  const folders = readdirSync(context, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d+-/.test(e.name))
    .map((e) => e.name)
    .sort();
  const items: Json[] = [];
  for (const folder of folders) {
    const file = join(context, folder, 'state.json');
    if (!existsSync(file)) continue;
    const state = readJson(file);
    readRecordVersion(state, 'ASDF_ITEM_STATE_INVALID', file);
    if (stages.length === 0 || oneOf(state.stage, stages)) items.push(state);
  }
  return items;
}

export interface NewItem {
  org: string;
  project: string;
  id: number;
  kind: string;
  type: string;
  title: string;
  parentId?: number | null;
  now?: string | Date;
}

// Roles may be recorded after a historical caller already tracked the child.
export function managedChildReason(item: Json, items: Json[]): string | null {
  const unstarted = (item.stage === undefined || oneOf(item.stage, ['tracked', 'new', 'awaiting-parent']))
    && !item.ado?.prId && !item.repo?.worktreePath
    && !item.hld?.roundPostedAt && !item.hld?.approvalRequestedAt && !item.hld?.version;
  for (const other of items) {
    if (!same(other.org, item.org) || other.id === item.id) continue;
    const ado = prop(other, 'ado');
    const roles: [string, Json][] = [['HLD', prop(ado, 'hldId')], ['Review', prop(ado, 'reviewId')], ['implementation', prop(ado, 'implIds')]];
    for (const [role, ids] of roles) {
      if (toList(ids).some((id) => String(id) === String(item.id))) return `${item.id} is the ${role} task of item ${other.id}`;
    }
    if (unstarted && same(item.kind, 'task') && same(other.kind, 'parent') && !oneOf(other.stage, ['done', 'paused'])
      && String(prop(prop(item, 'ado'), 'parentId')) === String(other.id)) {
      return `${item.id} belongs to tracked parent ${other.id}`;
    }
  }
  if (same(item.kind, 'task') && prop(prop(item, 'ado'), 'parentId') && /^(HLD|Design|Breakdown)\b/i.test(String(item.title))) {
    return `${item.id} is a design task, not an independent development item`;
  }
  return null;
}

export function newItem(input: NewItem): Json {
  return withSettingsGuard(() => createItem(input));
}

// Only new intake enrollment carries this association. Existing records keep
// their historical fields and version; retries cannot adopt another creator.
export function newIntakeItem(input: NewItem, requestId: string): Json {
  if (!uuid(requestId)) fail('ASDF_BAD_ARGUMENT', 'exact intake request UUID required');
  return withSettingsGuard(() => createItem(input, requestId));
}

function createItem(input: NewItem, intakeRequestId?: string): Json {
  const { org, project, id, type, title } = input;
  const kind = KINDS.find((k) => same(k, input.kind));
  if (!kind) fail('ASDF_BAD_ARGUMENT', `-Kind must be parent, task or feature, not '${input.kind}'`);
  const existing = itemPath(id) ? getItem(id) : null;
  if (existing) {
    // Work item ids are unique per org only, and item folders are named by id.
    if (existing.org && !same(existing.org, org)) {
      fail('ASDF_ID_CLASH', `${id} is already tracked for org ${existing.org}; ASDF can't also track ${org} item ${id}`);
    }
    if (intakeRequestId && existing.intakeRequestId !== intakeRequestId) {
      fail('ASDF_INTAKE_ENROLLMENT_CONFLICT', 'this provider ID was enrolled by another request; preserve it and reconcile the exact work');
    }
  }
  const candidate = { ...(existing ?? input), kind, ado: { ...existing?.ado, parentId: input.parentId ?? existing?.ado?.parentId } };
  const managed = managedChildReason(candidate, getItems());
  if (managed) fail('ASDF_OWN_TASK', `${managed}; ASDF never tracks it as an item of its own`);
  if (existing) return existing;
  const slug = slugify(title);
  const prefix = branchPrefix();
  const path = join(contextPath(), `${id}-${slug}`);
  for (const sub of ['diagrams', 'reviews']) mkdirSync(join(path, sub), { recursive: true });
  // A Feature is never built itself, so it has no branch; its PBIs do.
  const branch = prefix && kind !== 'feature' ? `${prefix}/${id}-${slug}` : null;
  const state = {
    schemaVersion: 2, id, org, project, kind, route: null, size: null, type, ...(intakeRequestId ? { intakeRequestId } : {}),
    title, slug, stage: 'tracked', resumeStage: null, lastReason: null,
    ado: { parentId: input.parentId ?? null, hldId: null, hldOwned: false, reviewId: null, implIds: [], prId: null, pbis: [] },
    repo: { name: null, org: null, project: null, clonePath: null, worktreePath: null, branch },
    hld: { version: 0, roundPostedAt: null, approvalRequestedAt: null, approvedBy: null, approvedAt: null, closedAt: null },
    blocker: { workItemId: null, commentAt: null, reason: null },
    stats: { stageEnteredAt: { tracked: stamp(now(input.now)) }, questionRounds: 0, prRounds: 0 },
  };
  writeJson(join(path, 'state.json'), state);
  return getItem(id);
}
