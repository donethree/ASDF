// The host supplies observed process/tool facts. These contracts never dispatch
// MCP calls, enumerate memberships, or treat a tool definition as provider data.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextPath } from './settings.ts';
import { scopeKey, normalizeConfig, type WatchSource } from './watchScopes.ts';
import { canonical, hashContent } from './harness.ts';
import { compilePlan } from './profiles.ts';
import { record, string, parseSelection, parseProof, type Selection, type FileProof } from './engineTypes.ts';
import { AsdfError, fail, isObject } from './util.ts';
import { runEngine } from './engine.ts';
import { enginePath, requestLocation, readSnapshot } from './engineStore.ts';
import { atomicJson } from './localState.ts';
import { fingerprint, prepareIntakeEnrollment } from './engineEvidence.ts';
import { newItem, newIntakeItem } from './itemStore.ts';
import { resolveWork, createIntakeLocalWork, type WorkContext } from './work.ts';

export interface Destination extends WatchSource { id: string; label: string }
export interface Connection { id: string; org: string }
export interface CurrentUser {
  scheme: 'ado-identity-id' | 'ado-subject-descriptor';
  id: string;
  assignment: { format: 'unique-name' | 'identity-id' | 'subject-descriptor'; value: string };
}
export interface CurrentUserCapture {
  schemaVersion: 2; kind: 'mcp-current-user-result'; operation: 'current-user';
  connection: Connection; callId: string; observedAt: string; complete: true; currentUser: CurrentUser;
}
export interface CurrentUserObservation {
  schemaVersion: 2; runtimeCapability: 'asdf-backlog-v2'; kind: 'backlog-current-user';
  observationId: string; connection: Connection; scope: WatchSource; processId: string; processRevision: string | number;
  observedAt: string; complete: true; currentUser: CurrentUser;
  source: { kind: 'mcp-result'; operation: 'current-user'; callId: string; capture: FileProof };
}
export interface CurrentUserEvidence { observation: CurrentUserObservation; capture: CurrentUserCapture }
export interface BacklogItem {
  org: string; project: string; id: number; revision: number; type: string; title: string; parentId: number | null;
  assignee: string; assignedToMe: boolean; areaPath: string; iterationPath: string; fields: Record<string, unknown>;
}
export interface ProcessType {
  name: string; kind: 'feature' | 'parent' | 'task';
  parent: { required: boolean; allowedTypes: string[] }; requiredFields: string[];
}
export interface ProcessObservation {
  schemaVersion: 2; runtimeCapability: 'asdf-backlog-v2'; kind: 'backlog-process';
  observationId: string; revision: string | number; observedAt: string; complete: true;
  connection: Connection; scope: WatchSource; source: { kind: 'mcp-result'; callId: string };
  levels: { id: string; types: string[] }[]; types: ProcessType[]; areas: string[]; iterations: string[];
  capabilities: { create?: { id: string; fields: string[]; parent: boolean };
    linkParent?: { id: string; relation: string } };
}
export interface BrowseRequest {
  scopeId: string; processId: string; levelId: string;
  breadcrumb: { id: number; type: string; title: string }[]; cursor: string | null;
}
export interface HierarchyPage {
  schemaVersion: 2; runtimeCapability: 'asdf-backlog-v2'; kind: 'backlog-page'; observationId: string;
  request: BrowseRequest; connection: Connection; observedAt: string; source: { kind: 'mcp-result'; callId: string };
  items: BacklogItem[]; end: 'complete' | 'more' | 'unknown'; nextCursor: string | null;
}
export interface CreationDraft {
  levelId: string; type: string; title: string; parent: BacklogItem | null;
  assignee: string; areaPath: string; iterationPath: string; fields: Record<string, unknown>;
}
export interface RecipeStep {
  operation: 'create-ado-work' | 'link-ado-parent' | 'adopt-ado-work'; capabilityId: string | null;
  fields: Record<string, unknown>; parentId: number | null; relation: string | null;
}
export interface IntakePreview extends CreationDraft {
  mode: 'create' | 'existing'; destination: Destination; connection: Connection; processId: string;
  kind: 'feature' | 'parent' | 'task'; existing: BacklogItem | null; recipe: RecipeStep[];
}
export interface IntakeState {
  preview: IntakePreview; source: FileProof; authorized: boolean; step: number;
  returnedId: number | null; results: FileProof[]; preexistingWork: boolean;
}

const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const strings = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v.trim()) || new Set(value).size !== value.length) {
    fail('ASDF_INTAKE_INVALID', `${label} needs distinct nonempty strings`);
  }
  return value;
};
function object(value: unknown, label: string): Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).some(k => ['__proto__', 'prototype', 'constructor'].includes(k))) {
    fail('ASDF_INTAKE_INVALID', `${label} needs an object`);
  }
  return value;
}
function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) fail('ASDF_INTAKE_INVALID', 'actual positive provider ID/revision required');
  return Number(value);
}
function observed(value: any): void {
  if (value.schemaVersion !== 2 || value.runtimeCapability !== 'asdf-backlog-v2'
    || !Number.isFinite(Date.parse(value.observedAt)) || !value.observationId) fail('ASDF_INTAKE_INVALID', 'versioned runtime observation required');
  const source = record(value.source, ['kind', 'callId'], 'MCP observation source');
  if (source.kind !== 'mcp-result') fail('ASDF_INTAKE_INVALID', 'actual MCP result required, not capability research');
  string(source.callId, 'actual host tool call identity');
}
export function destination(source: WatchSource): Destination {
  record(source, ['org', 'project', 'scope'], 'backlog scope');
  string(source.org, 'organization'); string(source.project, 'project');
  const scope = source.scope;
  record(scope, scope?.kind === 'team' ? ['kind', 'team'] : ['kind', 'areaPaths'], 'scope');
  if (scope.kind === 'team') string(scope.team, 'explicit team');
  else if (scope.kind === 'project') strings(scope.areaPaths, 'explicit area restrictions');
  else fail('ASDF_INTAKE_SCOPE', 'choose an explicit team or project scope');
  return { ...source, id: hashContent(canonical({ org: source.org.toLowerCase(), project: source.project.toLowerCase(), scope: scopeKey(scope) })),
    label: `${source.org}/${source.project}: ${scope.kind === 'team' ? `team ${scope.team}` : `project (${scope.areaPaths.join('; ') || 'all areas'})`}` };
}
export function intakeRoots(): { schemaVersion: 2; runtimeCapability: 'asdf-backlog-v2'; destinations: Destination[];
  actions: ({ kind: 'destination'; scopeId: string } | { kind: 'local' })[]; configurationError: string | null } {
  let destinations: Destination[] = [], configurationError: string | null = null;
  const file = join(contextPath(), 'asdf.config.json');
  if (existsSync(file)) {
    try {
      const config = normalizeConfig(JSON.parse(readFileSync(file, 'utf8')));
      destinations = config.orgs.flatMap(o => o.projects.flatMap(p => p.watchScopes.map(scope =>
        destination({ org: o.org, project: p.project, scope }))));
    } catch (error) { configurationError = (error as Error).message; }
  }
  return { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', destinations,
    actions: [...destinations.map(d => ({ kind: 'destination' as const, scopeId: d.id })), { kind: 'local' }], configurationError };
}
export function unavailableScope(scope: Destination, error: { capability: string; connectionId: string; message: string }) {
  return { kind: 'unavailable' as const, scopeId: scope.id, destination: scope, ...error };
}
export function parseProcess(input: unknown): ProcessObservation {
  const p = record(input, ['schemaVersion', 'runtimeCapability', 'kind', 'observationId', 'revision', 'observedAt', 'complete',
    'connection', 'scope', 'source', 'levels', 'types', 'areas', 'iterations', 'capabilities'], 'process observation');
  observed(p);
  if (p.kind !== 'backlog-process' || p.complete !== true || !(typeof p.revision === 'string' && p.revision.trim()
    || Number.isSafeInteger(p.revision) && p.revision >= 0)) fail('ASDF_INTAKE_INVALID', 'complete current process facts/revision required');
  const scope = destination(p.scope);
  connection(p.connection, scope);
  if (!Array.isArray(p.types) || !p.types.length || !Array.isArray(p.levels) || !p.levels.length) fail('ASDF_INTAKE_INVALID', 'observed types and levels required');
  const names = new Set<string>();
  for (const t of p.types) {
    record(t, ['name', 'kind', 'parent', 'requiredFields'], 'process type');
    string(t.name, 'actual item type');
    if (names.has(t.name) || !['feature', 'parent', 'task'].includes(t.kind)) fail('ASDF_INTAKE_INVALID', 'duplicate or unsupported process type');
    names.add(t.name);
    record(t.parent, ['required', 'allowedTypes'], 'observed parent rule');
    if (typeof t.parent.required !== 'boolean') fail('ASDF_INTAKE_INVALID', 'explicit process parent rule required');
    strings(t.parent.allowedTypes, 'allowed parent types'); strings(t.requiredFields, 'required process fields');
  }
  const levels = new Set<string>();
  for (const l of p.levels) {
    record(l, ['id', 'types'], 'backlog level'); string(l.id, 'actual backlog ID');
    if (levels.has(l.id) || !strings(l.types, 'level types').length || l.types.some((t: string) => !names.has(t))) {
      fail('ASDF_INTAKE_INVALID', 'invalid/duplicate process backlog level');
    }
    levels.add(l.id);
  }
  strings(p.areas, 'valid observed areas'); strings(p.iterations, 'valid observed iterations');
  record(p.capabilities, ['create', 'linkParent'], 'capabilities');
  if (p.capabilities.create) {
    record(p.capabilities.create, ['id', 'fields', 'parent'], 'create capability');
    string(p.capabilities.create.id, 'create capability identity');
    strings(p.capabilities.create.fields, 'supported creation fields');
    if (typeof p.capabilities.create.parent !== 'boolean') fail('ASDF_INTAKE_INVALID', 'explicit create-parent support required');
  }
  if (p.capabilities.linkParent) {
    record(p.capabilities.linkParent, ['id', 'relation'], 'parent capability');
    string(p.capabilities.linkParent.id, 'parent capability identity'); string(p.capabilities.linkParent.relation, 'observed relation semantics');
  }
  return p as ProcessObservation;
}
function connection(input: unknown, scope: WatchSource): void {
  const c = record(input, ['id', 'org'], 'observed connection scope');
  string(c.id, 'connection identity');
  if (c.org !== scope.org) fail('ASDF_INTAKE_SCOPE', 'actual connected organization differs from configured destination');
}
export function parseItem(input: unknown, scope: WatchSource): BacklogItem {
  const i = record(input, ['org', 'project', 'id', 'revision', 'type', 'title', 'parentId', 'assignee', 'assignedToMe',
    'areaPath', 'iterationPath', 'fields'], 'actual work item');
  positive(i.id); positive(i.revision);
  if (i.parentId !== null) positive(i.parentId);
  for (const k of ['type', 'title', 'assignee', 'areaPath', 'iterationPath']) string(i[k], k);
  if (i.org !== scope.org || i.project !== scope.project || typeof i.assignedToMe !== 'boolean') fail('ASDF_INTAKE_SCOPE', 'item needs actual scope and assignment');
  object(i.fields, 'item fields');
  return i as BacklogItem;
}
export function browseRequest(input: unknown, levelId: string, breadcrumb: BrowseRequest['breadcrumb'] = [], cursor: string | null = null): BrowseRequest {
  const p = parseProcess(input);
  if (!p.levels.some(l => l.id === levelId)) fail('ASDF_INTAKE_SCOPE', 'level is not in the selected process');
  for (const crumb of breadcrumb) {
    record(crumb, ['id', 'type', 'title'], 'breadcrumb'); positive(crumb.id);
    string(crumb.type, 'breadcrumb type'); string(crumb.title, 'breadcrumb title');
  }
  if (cursor !== null) string(cursor, 'opaque page cursor');
  return { scopeId: destination(p.scope).id, processId: p.observationId, levelId, breadcrumb, cursor };
}
export function browsePage(input: unknown, request: BrowseRequest, pageInput: unknown, identity?: unknown) {
  const p = parseProcess(input), page = record(pageInput, ['schemaVersion', 'runtimeCapability', 'kind', 'observationId', 'request',
    'connection', 'observedAt', 'source', 'items', 'end', 'nextCursor'], 'hierarchy page');
  observed(page);
  connection(page.connection, p.scope);
  if (!equal(page.connection, p.connection)) fail('ASDF_INTAKE_SCOPE', 'page came from another connection');
  if (!equal(request, browseRequest(p, request.levelId, request.breadcrumb, request.cursor)) || !equal(page.request, request)) {
    fail('ASDF_INTAKE_STALE', 'page does not match the selected scope/breadcrumb/cursor/process');
  }
  if (page.kind !== 'backlog-page' || !Array.isArray(page.items) || !['more', 'complete', 'unknown'].includes(page.end)
    || page.end === 'more' && (typeof page.nextCursor !== 'string' || !page.nextCursor.trim() || page.nextCursor === request.cursor)
    || page.end !== 'more' && page.nextCursor !== null) fail('ASDF_INTAKE_INVALID', 'explicit paging/completeness required');
  const allowed = p.levels.find(l => l.id === request.levelId)!.types, parentId = request.breadcrumb.at(-1)?.id;
  const items = page.items.map((raw: unknown) => parseItem(raw, p.scope));
  if (new Set(items.map(i => i.id)).size !== items.length || items.some(i => !allowed.includes(i.type)
    || parentId !== undefined && i.parentId !== parentId)) fail('ASDF_INTAKE_SCOPE', 'page items differ from the explicit hierarchy request');
  const creation = creationAvailability(p, identity);
  return { request, items, end: page.end as HierarchyPage['end'], creation,
    next: page.end === 'more' ? { ...request, cursor: page.nextCursor as string } : null,
    actions: [...items.map(i => ({ kind: 'select' as const, item: i })),
      ...items.flatMap(i => p.levels.filter(l => l.types.some(type => p.types.find(t => t.name === type)!.parent.allowedTypes.includes(i.type)))
        .map(l => ({ kind: 'browse' as const, request: browseRequest(p, l.id,
          [...request.breadcrumb, { id: i.id, type: i.type, title: i.title }]) }))),
      ...(creation.available ? allowed.map(type => ({ kind: 'create' as const, type, levelId: request.levelId })) : [])] };
}
function currentUserForCreation(process: ProcessObservation, input?: unknown): CurrentUser {
  if (input === undefined) fail('ASDF_INTAKE_IDENTITY_REQUIRED', 'Current user was not observed for this connection/process; owned creation is unavailable.');
  try {
    const evidence = record(input, ['observation', 'capture'], 'current-user evidence');
    const v = record(evidence.observation, ['schemaVersion', 'runtimeCapability', 'kind', 'observationId', 'connection', 'scope',
      'processId', 'processRevision', 'observedAt', 'complete', 'currentUser', 'source'], 'current-user observation');
    if (v.schemaVersion !== 2 || v.runtimeCapability !== 'asdf-backlog-v2' || v.kind !== 'backlog-current-user'
      || v.complete !== true || !Number.isFinite(Date.parse(v.observedAt))) {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'Owned creation requires a complete actual current-user observation.');
    }
    string(v.observationId, 'identity observation ID');
    if (!equal(v.connection, process.connection) || !equal(v.scope, process.scope)
      || v.processId !== process.observationId || v.processRevision !== process.revision
      || Date.parse(v.observedAt) < Date.parse(process.observedAt)) {
      fail('ASDF_INTAKE_IDENTITY_BINDING', 'Current-user identity belongs to another connection, scope or process observation; refresh it before creation.');
    }
    const source = record(v.source, ['kind', 'operation', 'callId', 'capture'], 'current-user source');
    if (source.kind !== 'mcp-result' || source.operation !== 'current-user') {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'Current-user identity must come from the actual provider connection, not a worker or directory-user guess.');
    }
    string(source.callId, 'current-user call ID');
    parseProof(source.capture);
    const captured = record(evidence.capture, ['schemaVersion', 'kind', 'operation', 'connection', 'callId', 'observedAt',
      'complete', 'currentUser'], 'captured current-user result');
    if (captured.schemaVersion !== 2 || captured.kind !== 'mcp-current-user-result' || captured.operation !== 'current-user'
      || captured.complete !== true || !equal(captured.connection, v.connection) || captured.callId !== source.callId
      || captured.observedAt !== v.observedAt || !equal(captured.currentUser, v.currentUser)) {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'Current-user identity or assignment token differs from its actual captured provider result.');
    }
    const current = record(v.currentUser, ['scheme', 'id', 'assignment'], 'provider current-user identity');
    if (!['ado-identity-id', 'ado-subject-descriptor'].includes(current.scheme)) {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'An actual immutable provider identity is required; display names are not identity keys.');
    }
    string(current.id, 'immutable provider current-user ID');
    const assignment = record(current.assignment, ['format', 'value'], 'observed wire assignment');
    if (!['unique-name', 'identity-id', 'subject-descriptor'].includes(assignment.format)
      || assignment.format === 'identity-id' && (current.scheme !== 'ado-identity-id' || assignment.value !== current.id)
      || assignment.format === 'subject-descriptor' && (current.scheme !== 'ado-subject-descriptor' || assignment.value !== current.id)) {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'Creation needs an observed provider-supported assignment token, not display text or an inferred alias.');
    }
    string(assignment.value, 'observed assignment token');
    return current as CurrentUser;
  } catch (error) {
    if (error instanceof AsdfError && error.code.startsWith('ASDF_INTAKE_IDENTITY_')) throw error;
    fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'Current-user evidence is invalid; owned creation is unavailable.');
  }
}
function creationAvailability(process: ProcessObservation, identity?: unknown):
  { available: true } | { available: false; code: string; message: string } {
  try { currentUserForCreation(process, identity); return { available: true }; }
  catch (error) {
    if (!(error instanceof AsdfError)) throw error;
    return { available: false, code: error.code, message: error.message };
  }
}
export function creationPreview(input: unknown, draftInput: unknown, identity?: unknown): IntakePreview {
  const p = parseProcess(input), d = record(draftInput, ['levelId', 'type', 'title', 'parent', 'assignee', 'areaPath', 'iterationPath', 'fields'], 'creation preview');
  for (const k of ['levelId', 'type', 'title', 'assignee', 'areaPath', 'iterationPath']) string(d[k], k);
  // Keep the provider-observed wire value verbatim. Display text, case folding
  // and branch/OS usernames cannot establish provider assignment identity.
  if (d.assignee !== currentUserForCreation(p, identity).assignment.value) {
    fail('ASDF_INTAKE_OWNERSHIP', 'Creation must assign the exact observed current-user identity; another assignee is not authorized.');
  }
  const t = p.types.find(t => t.name === d.type);
  if (!t || !p.levels.some(l => l.id === d.levelId && l.types.includes(t.name))) fail('ASDF_INTAKE_SCOPE', 'type is not supported at this process level');
  const parent = d.parent === null ? null : parseItem(d.parent, p.scope);
  if (t.parent.required && !parent || parent && !t.parent.allowedTypes.includes(parent.type)) fail('ASDF_INTAKE_PARENT', 'choose a parent permitted by the observed process');
  if (!p.areas.includes(d.areaPath) || !p.iterations.includes(d.iterationPath)
    || p.scope.scope.kind === 'project' && p.scope.scope.areaPaths.length
      && !p.scope.scope.areaPaths.some(a => d.areaPath === a || d.areaPath.startsWith(`${a}\\`))) {
    fail('ASDF_INTAKE_SCOPE', 'area/iteration is not valid in the observed destination');
  }
  const fields = object(d.fields, 'process field values');
  const builtins = { 'System.Title': d.title, 'System.AssignedTo': d.assignee, 'System.AreaPath': d.areaPath, 'System.IterationPath': d.iterationPath };
  if (Object.keys(fields).some(k => k in builtins)) fail('ASDF_INTAKE_FIELDS', 'do not override preview fields through custom fields');
  const all = { ...fields, ...builtins };
  if (t.requiredFields.some(k => !(k in all) || all[k as keyof typeof all] === null || all[k as keyof typeof all] === '')) {
    fail('ASDF_INTAKE_FIELDS', 'all observed required fields must be supplied before creation');
  }
  const create = p.capabilities.create;
  if (!create || Object.keys(all).some(k => !create.fields.includes(k)) || parent && !create.parent && !p.capabilities.linkParent) {
    fail('ASDF_INTAKE_CAPABILITY', 'no complete supported recipe preserves all preview fields and parent; no mutation authorized');
  }
  const recipe: RecipeStep[] = [{ operation: 'create-ado-work', capabilityId: create.id, fields: all,
    parentId: create.parent ? parent?.id ?? null : null, relation: null }];
  if (parent && !create.parent) recipe.push({ operation: 'link-ado-parent', capabilityId: p.capabilities.linkParent!.id,
    fields: {}, parentId: parent.id, relation: p.capabilities.linkParent!.relation });
  recipe.push({ operation: 'adopt-ado-work', capabilityId: null, fields: {}, parentId: parent?.id ?? null, relation: null });
  return { ...d, parent, fields, mode: 'create', destination: destination(p.scope), connection: p.connection,
    processId: p.observationId, kind: t.kind, existing: null, recipe } as IntakePreview;
}
export function existingPreview(input: unknown, itemInput: unknown): IntakePreview {
  const p = parseProcess(input), i = parseItem(itemInput, p.scope), t = p.types.find(t => t.name === i.type);
  if (!t) fail('ASDF_INTAKE_SCOPE', 'item type is unsupported in this process');
  if (!i.assignedToMe) fail('ASDF_INTAKE_OWNERSHIP', 'browsing is allowed; execution requires the selected item to be yours');
  return { mode: 'existing', destination: destination(p.scope), connection: p.connection, processId: p.observationId,
    kind: t.kind, levelId: p.levels.find(l => l.types.includes(i.type))!.id, type: i.type, title: i.title,
    parent: null, assignee: i.assignee, areaPath: i.areaPath, iterationPath: i.iterationPath, fields: i.fields, existing: i,
    recipe: [{ operation: 'adopt-ado-work', capabilityId: null, fields: {}, parentId: i.parentId, relation: null }] };
}
export function validateItemObservation(input: unknown, process: ProcessObservation): BacklogItem[] {
  const v = record(input, ['schemaVersion', 'runtimeCapability', 'kind', 'connection', 'scope', 'observationId', 'observedAt',
    'complete', 'source', 'items'], 'item observation');
  observed(v); connection(v.connection, process.scope);
  if (v.kind !== 'backlog-items' || v.complete !== true || !equal(v.connection, process.connection) || !equal(v.scope, process.scope)
    || !Array.isArray(v.items)) fail('ASDF_INTAKE_SCOPE', 'complete item read must match the actual destination and connection');
  return v.items.map((i: unknown) => parseItem(i, process.scope));
}
export function intakeProfile(input: unknown) {
  const selection = parseSelection(input), plan = compilePlan(selection.profile, selection.options);
  return { selection, policy: plan.policy };
}

export type IntakeFactResolver = (work: WorkContext) => NonNullable<Selection['options']['facts']>;
export function executeLocalIntake(requestId: string, factsForWork?: IntakeFactResolver): { workKey: string } {
  const location = requestLocation(requestId), s = readSnapshot(location);
  if (!s || s.plan.mode !== 'request' || s.plan.tracking !== 'local' || !s.plan.selection) fail('ASDF_INTAKE_REQUEST', 'open this explicit local request/profile');
  if (s.plan.resolvedWork) return { workKey: s.plan.resolvedWork };
  const e = Object.values(s.effects).find(e => e.operation === 'create-local-work' && ['prepared', 'uncertain'].includes(e.status));
  const next = runEngine(['next', '-Request', requestId]), d = JSON.parse(next.output);
  if (!e || e.target.workKey !== `local:${requestId}` || next.exitCode || d.kind !== 'reconcile' || d.id !== e.effectId) {
    fail('ASDF_ENGINE_EFFECT_PENDING', 'start/reconcile the exact local creation identity before execution');
  }
  const work = createIntakeLocalWork({ title: s.plan.title, profile: s.plan.selection.profile,
    delivery: s.plan.selection.options.delivery, ...(s.plan.workspacePath ? { workspacePath: s.plan.workspacePath } : {}) }, requestId);
  const selection = factsForWork ? { ...s.plan.selection, options: { ...s.plan.selection.options, facts: factsForWork(work) } } : s.plan.selection;
  invoke('open', enginePath(location, 'local-open.json'), { eventId: `local-open-${e.effectId}`, work: work.key, selection });
  const path = enginePath(location, 'local-result.json');
  atomicJson(path, { schemaVersion: 2, kind: 'effect-observation', subject: s.subject, effectId: e.effectId,
    operation: e.operation, outcome: 'confirmed', returnedId: work.key, result: {},
    source: { kind: 'local-result', id: work.key, observedAt: new Date().toISOString(), complete: true } });
  invoke('report', enginePath(location, 'local-report.json'), { schemaVersion: 2, eventId: `local-result-${e.effectId}`, subject: s.subject,
    expectedRevision: s.revision, graphHash: s.plan.graphHash, stageId: e.stageId, attemptId: e.attemptId, actionId: e.actionId,
    kind: 'effect-result', effectId: e.effectId, outcome: 'confirmed', returnedId: work.key, source: fingerprint(path) });
  return { workKey: work.key };
}

// Local enrollment is its own prepared effect, after all authorized provider
// steps. If it was interrupted, reuse the exact returned ID, never the title.
export function adoptIntake(requestId: string, factsForWork?: IntakeFactResolver): { workKey: string } {
  const location = requestLocation(requestId), s = readSnapshot(location);
  if (!s || s.plan.mode !== 'request' || !s.plan.intake) fail('ASDF_INTAKE_REQUEST', 'open and confirm this exact intake request');
  if (s.plan.resolvedWork) return { workKey: s.plan.resolvedWork };
  const intake = s.plan.intake, p = intake.preview;
  const e = Object.values(s.effects).find(e => e.operation === 'adopt-ado-work' && ['prepared', 'uncertain'].includes(e.status));
  if (!e || !intake.authorized || !intake.returnedId) fail('ASDF_ENGINE_EFFECT_PENDING', 'start the exact adoption effect after confirmed creation/relations');
  const status = runEngine(['next', '-Request', requestId]);
  const directive = JSON.parse(status.output);
  if (status.exitCode || directive.kind !== 'reconcile' || directive.id !== e.effectId) fail('ASDF_ENGINE_EFFECT_PENDING', 'reconcile the actual engine-owned adoption before enrollment');
  const result = prepareIntakeEnrollment(location, s);
  const input = { org: result.org, project: result.project, id: result.id, kind: p.kind, type: result.type, title: result.title, parentId: result.parentId };
  if (intake.preexistingWork) newItem(input);
  else newIntakeItem(input, requestId);
  const work = resolveWork(`ado:${result.org}:${result.id}`);
  if (!intake.preexistingWork) {
    const selection = factsForWork && s.plan.selection ? { ...s.plan.selection, options: { ...s.plan.selection.options, facts: factsForWork(work) } } : s.plan.selection;
    invoke('open', enginePath(location, 'enrollment-open.json'), { eventId: `intake-open-${e.effectId}`, work: work.key, selection });
  }
  const proof = enginePath(location, 'enrollment-result.json');
  atomicJson(proof, { schemaVersion: 2, kind: 'effect-observation', subject: s.subject, effectId: e.effectId, operation: e.operation,
    outcome: 'confirmed', returnedId: result.id, result, source: { kind: 'local-result', id: work.key, observedAt: new Date().toISOString(), complete: true } });
  const a = s.stages[e.stageId];
  invoke('report', enginePath(location, 'enrollment-report.json'), { schemaVersion: 2, eventId: `intake-adopt-${e.effectId}`, subject: s.subject,
    expectedRevision: s.revision, graphHash: s.plan.graphHash, stageId: e.stageId, attemptId: a.attemptId, actionId: a.actionId,
    kind: 'effect-result', effectId: e.effectId, outcome: 'confirmed', returnedId: result.id, source: fingerprint(proof) });
  return { workKey: work.key };
}
function invoke(operation: string, path: string, input: unknown): void {
  atomicJson(path, input);
  const r = runEngine([operation, '-File', path]);
  if (r.exitCode) {
    const error = JSON.parse(r.output);
    const subject = (input as any).subject ?? ((input as any).work ? { kind: 'work', key: (input as any).work } : undefined);
    throw Object.assign(new AsdfError(error.error, error.message), error, ...(subject ? [{ ownerSubject: subject }] : []));
  }
}
