// Intake from the person's answers. Configuration says which backlogs exist and
// what their work item types are; the answers say where the work goes. Nothing
// here reads Azure DevOps: the agent makes the ADO calls and reports what they
// returned, taken as given.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextPath, getConfig } from './settings.ts';
import { scopeKey, normalizeConfig, type WatchSource } from './watchScopes.ts';
import { canonical, hashContent } from './harness.ts';
import { bodyText, string, type Selection } from './engineTypes.ts';
import type { ProfileId } from './workflowTypes.ts';
import { AsdfError, fail, isObject } from './util.ts';
import { runEngine } from './engine.ts';
import { enginePath, requestLocation, readSnapshot } from './engineStore.ts';
import { atomicJson } from './localState.ts';
import { fingerprint } from './engineEvidence.ts';
import { newItem, newIntakeItem } from './itemStore.ts';
import { resolveWork, createIntakeLocalWork, type WorkContext } from './work.ts';
import { teamKey, type FeatureRow } from './intakeCache.ts';

export interface Destination extends WatchSource { id: string; label: string }
export interface Connection { id: string; org: string }
export interface BacklogItem {
  org: string; project: string; id: number; revision: number; type: string; title: string; parentId: number | null;
  assignee: string; assignedToMe: boolean; areaPath: string; iterationPath: string; fields: Record<string, unknown>;
}
export interface RecipeStep {
  operation: 'create-ado-work' | 'link-ado-parent' | 'adopt-ado-work'; capabilityId: string | null;
  fields: Record<string, unknown>; parentId: number | null; relation: string | null;
  // A new Feature is created first; the item links to the ID that step returned.
  role?: 'feature' | 'item'; parentFromStep?: number;
}
export interface IntakePreview {
  levelId: string; type: string; title: string; parent: BacklogItem | null;
  assignee: string; areaPath: string; iterationPath: string; fields: Record<string, unknown>;
  mode: 'create' | 'existing'; destination: Destination; connection: Connection; processId: string;
  kind: 'feature' | 'parent' | 'task'; existing: BacklogItem | null; recipe: RecipeStep[];
  newFeature?: { title: string; type: string; fields: Record<string, unknown> } | null; tag?: string; mcpServer?: string | null;
}
export interface IntakeState {
  preview: IntakePreview; source: import('./engineTypes.ts').FileProof; authorized: boolean; step: number;
  returnedId: number | null; results: import('./engineTypes.ts').FileProof[]; preexistingWork: boolean;
  featureId?: number | null;
}

export function destination(source: WatchSource): Destination {
  string(source.org, 'organization'); string(source.project, 'project');
  const scope = source.scope;
  if (scope.kind === 'team') string(scope.team, 'team');
  return { org: source.org, project: source.project, scope, id: hashContent(canonical({ org: source.org.toLowerCase(), project: source.project.toLowerCase(), scope: scopeKey(scope) })),
    label: `${source.org}/${source.project}: ${scope.kind === 'team' ? `team ${scope.team}` : `project (${scope.areaPaths.join('; ') || 'all areas'})`}` };
}
export function intakeRoots(): { schemaVersion: 2; destinations: Destination[]; configurationError: string | null } {
  let destinations: Destination[] = [], configurationError: string | null = null;
  const file = join(contextPath(), 'asdf.config.json');
  if (existsSync(file)) {
    try {
      const config = normalizeConfig(JSON.parse(readFileSync(file, 'utf8')));
      destinations = config.orgs.flatMap(o => o.projects.flatMap(p => p.watchScopes.map(scope =>
        destination({ org: o.org, project: p.project, scope }))));
    } catch (error) { configurationError = (error as Error).message; }
  }
  return { schemaVersion: 2, destinations, configurationError };
}

export interface StartAdo {
  team: string; project?: string; type?: string;
  parent?: { id: number; title?: string; areaPath?: string; iterationPath?: string; assignee?: string } | { create: { title: string } } | null;
  existing?: { id: number; title?: string; type?: string; parentId?: number | null };
  areaPath?: string; iterationPath?: string; assignee?: string;
}
export interface Known { features: FeatureRow[]; teamDefaults?: { areaPath?: string; iterationPath?: string }; adoIdentity?: string }

export interface BreakdownChild {
  key: string; title: string; description: string; acceptanceCriteria?: string;
  profile: ProfileId; workspacePath?: string; dependsOn: string[]; id?: number;
}
export interface BreakdownChildren {
  team: string; assignee?: string; areaPath?: string; iterationPath?: string; items: BreakdownChild[];
}
export function breakdownChildren(value: unknown): BreakdownChildren {
  if (!isObject(value)) fail('ASDF_INTAKE_INVALID', 'the child creation list needs a team and items');
  const v = value;
  if (!Array.isArray(v.items) || !v.items.length) fail('ASDF_INTAKE_INVALID', 'list the child deliveries in the approved breakdown');
  const items: BreakdownChild[] = v.items.map((raw: unknown) => {
    if (!isObject(raw)) fail('ASDF_INTAKE_INVALID', 'describe each child delivery');
    const c = raw;
    const profile = c.profile ?? 'feature';
    if (!['feature', 'bugfix', 'refactor', 'express'].includes(profile)) fail('ASDF_INTAKE_INVALID', 'choose a supported child profile');
    if (c.id !== undefined && (!Number.isSafeInteger(c.id) || c.id < 1)) fail('ASDF_INTAKE_INVALID', 'an existing child needs its ADO ID');
    if (c.dependsOn !== undefined && !Array.isArray(c.dependsOn)) fail('ASDF_INTAKE_INVALID', 'child dependencies are delivery keys');
    return { ...c, key: string(c.key, 'delivery key'), title: string(c.title, 'child title'),
      description: bodyText(c.description, 'child description'), profile, dependsOn: c.dependsOn ?? [] };
  });
  const keys = new Set(items.map(c => c.key)), remaining = new Set(keys);
  if (keys.size !== items.length || items.some(c => c.dependsOn.some(k => !keys.has(k)))) fail('ASDF_INTAKE_INVALID', 'use unique child keys and dependencies from this breakdown');
  while (remaining.size) {
    const ready = items.filter(c => remaining.has(c.key) && c.dependsOn.every(k => !remaining.has(k)));
    if (!ready.length) fail('ASDF_INTAKE_INVALID', 'child dependencies contain a cycle');
    for (const c of ready) remaining.delete(c.key);
  }
  return { ...v, team: string(v.team, 'team'), items };
}

export function teamDestination(team: string, project?: string): Destination & { mcpServer: string | null } {
  const config = getConfig();
  if (!config) fail('ASDF_INTAKE_CONFIG', 'Azure DevOps tracking needs ASDF setup (asdf.config.json); choose local tracking or run setup');
  const all = intakeRoots().destinations.filter(d => d.scope.kind === 'team');
  const found = all.filter(d => (d.scope as { team: string }).team.toLowerCase() === team.toLowerCase()
    && (project === undefined || d.project.toLowerCase() === project.toLowerCase()));
  if (found.length !== 1) fail('ASDF_INTAKE_TEAM', found.length ? 'two configured teams share that name; add "project" to ado'
    : `no configured team named ${team}; configured teams: ${all.map(d => `${d.project}/${(d.scope as { team: string }).team}`).join(', ') || 'none'}`);
  const org = (config.orgs as { org: string; mcpServer?: string }[]).find(o => o.org.toLowerCase() === found[0].org.toLowerCase());
  return { ...found[0], mcpServer: org?.mcpServer ?? null };
}
// The preview of what will be created, built from the answers, configuration
// and what intake remembers. The person confirms it before anything is written.
export function directPreview(intentId: string, title: string, description: string | undefined, profile: string, ado: StartAdo, known: Known,
  acceptanceCriteria?: string): IntakePreview {
  const config = getConfig(), dest = teamDestination(ado.team, ado.project);
  const types = config.workItemTypes as { parent: string[]; task: string[]; feature: string[] };
  const type = ado.existing?.type ?? ado.type
    ?? (profile === 'bugfix' ? types.task.find(t => /bug/i.test(t)) ?? types.parent[0] : types.parent[0]);
  const kind = types.feature.some(t => t.toLowerCase() === type.toLowerCase()) ? 'feature'
    : types.task.some(t => t.toLowerCase() === type.toLowerCase()) ? 'task'
      : types.parent.some(t => t.toLowerCase() === type.toLowerCase()) ? 'parent'
        : fail('ASDF_INTAKE_TYPE', `${type} is not a configured work item type (${[...types.parent, ...types.task, ...types.feature].join(', ')})`);
  const item = (id: number, t: string, name: string, extra: Partial<BacklogItem> = {}): BacklogItem => ({ org: dest.org, project: dest.project, id, revision: 1,
    type: t, title: name, parentId: null, assignee: '', assignedToMe: false, areaPath: '', iterationPath: '', fields: {}, ...extra });
  const tag = `asdf-${intentId.replace(/-/g, '').slice(0, 8)}`, connection = { id: dest.mcpServer ?? 'ado', org: dest.org };
  const base = { destination: destination(dest), connection, processId: 'config', mcpServer: dest.mcpServer, tag };
  if (ado.existing) {
    const id = Number(ado.existing.id);
    if (!Number.isSafeInteger(id) || id < 1) fail('ASDF_INTAKE_INVALID', 'existing work needs its numeric ID');
    const existing = item(id, type, ado.existing.title ?? title, { parentId: ado.existing.parentId ?? null });
    return { ...base, mode: 'existing', levelId: kind, kind, type, title: existing.title, parent: null, assignee: '', areaPath: '', iterationPath: '',
      fields: {}, existing, newFeature: null,
      recipe: [{ operation: 'adopt-ado-work', capabilityId: null, fields: {}, parentId: existing.parentId, relation: null }] };
  }
  const p = ado.parent ?? null;
  let parent: BacklogItem | null = null, newFeature: IntakePreview['newFeature'] = null;
  if (p && 'id' in p) {
    const id = Number(p.id);
    if (!Number.isSafeInteger(id) || id < 1) fail('ASDF_INTAKE_INVALID', 'the parent needs its numeric ID');
    const row = known.features.find(f => f.id === id);
    parent = item(id, types.feature[0] ?? 'Feature', p.title ?? row?.title ?? `Feature ${id}`,
      { areaPath: p.areaPath ?? row?.areaPath ?? '', iterationPath: p.iterationPath ?? row?.iterationPath ?? '',
        assignee: p.assignee ?? row?.assignedTo ?? '' });
  }
  const areaPath = ado.areaPath ?? parent?.areaPath ?? known.teamDefaults?.areaPath ?? '';
  const iterationPath = ado.iterationPath ?? (parent?.iterationPath || known.teamDefaults?.iterationPath) ?? '';
  const assignee = ado.assignee ?? (parent?.assignee || known.adoIdentity) ?? '';
  const common = { 'System.Tags': tag, ...(areaPath ? { 'System.AreaPath': areaPath } : {}), ...(assignee ? { 'System.AssignedTo': assignee } : {}) };
  const fields: Record<string, unknown> = { 'System.Title': title, ...common, ...(iterationPath ? { 'System.IterationPath': iterationPath } : {}),
    'System.Description': description?.trim() ? description : title,
    ...(acceptanceCriteria?.trim() ? { 'Microsoft.VSTS.Common.AcceptanceCriteria': acceptanceCriteria } : {}) };
  const recipe: RecipeStep[] = [];
  if (p && 'create' in p) {
    const featureTitle = string(p.create?.title, 'new feature title');
    newFeature = { title: featureTitle, type: types.feature[0] ?? 'Feature', fields: { 'System.Title': featureTitle, ...common } };
    recipe.push({ operation: 'create-ado-work', capabilityId: null, fields: newFeature.fields, parentId: null, relation: null, role: 'feature' });
  }
  recipe.push({ operation: 'create-ado-work', capabilityId: null, fields, parentId: null, relation: null, role: 'item' });
  if (parent) recipe.push({ operation: 'link-ado-parent', capabilityId: null, fields: {}, parentId: parent.id, relation: 'parent' });
  if (newFeature) recipe.push({ operation: 'link-ado-parent', capabilityId: null, fields: {}, parentId: null, relation: 'parent', parentFromStep: 0 });
  recipe.push({ operation: 'adopt-ado-work', capabilityId: null, fields: {}, parentId: parent?.id ?? null, relation: null });
  return { ...base, mode: 'create', levelId: kind, kind, type, title, parent, assignee, areaPath, iterationPath, fields, existing: null, newFeature, recipe };
}
export function teamOf(preview: IntakePreview): string {
  return preview.destination.scope.kind === 'team' ? teamKey(preview.destination.org, preview.destination.project, preview.destination.scope.team) : preview.destination.id;
}

export type IntakeFactResolver = (work: WorkContext) => NonNullable<Selection['options']['facts']>;
export function executeLocalIntake(requestId: string, factsForWork?: IntakeFactResolver): { workKey: string } {
  const location = requestLocation(requestId), s = readSnapshot(location);
  if (!s || s.plan.mode !== 'request' || s.plan.tracking !== 'local' || !s.plan.selection) fail('ASDF_INTAKE_REQUEST', 'open this explicit local request/profile');
  if (s.plan.resolvedWork) return { workKey: s.plan.resolvedWork };
  const e = Object.values(s.effects).find(e => e.operation === 'create-local-work' && ['prepared', 'uncertain'].includes(e.status));
  if (!e || e.target.workKey !== `local:${requestId}`) {
    fail('ASDF_ENGINE_EFFECT_PENDING', 'start the local creation for this request, then continue it without creating another item');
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

// Enrollment is its own step after the ADO writes. If it was interrupted, it
// reuses the ID the create returned, never the title.
export function adoptIntake(requestId: string, factsForWork?: IntakeFactResolver): { workKey: string } {
  const location = requestLocation(requestId), s = readSnapshot(location);
  if (!s || s.plan.mode !== 'request' || !s.plan.intake) fail('ASDF_INTAKE_REQUEST', 'open and confirm this work-item request before enrollment');
  if (s.plan.resolvedWork) return { workKey: s.plan.resolvedWork };
  const intake = s.plan.intake, p = intake.preview;
  const e = Object.values(s.effects).find(e => e.operation === 'adopt-ado-work' && ['prepared', 'uncertain'].includes(e.status));
  if (!e || !intake.authorized || !intake.returnedId) fail('ASDF_ENGINE_EFFECT_PENDING', 'confirm creation and parent linking, then start enrollment of that work item');
  const input = { org: p.destination.org, project: p.destination.project, id: intake.returnedId, kind: p.kind,
    type: p.existing?.type ?? p.type, title: p.existing?.title ?? p.title,
    parentId: p.existing ? p.existing.parentId : intake.featureId ?? p.parent?.id ?? null };
  if (intake.preexistingWork) newItem(input);
  else newIntakeItem(input, requestId);
  const work = resolveWork(`ado:${input.org}:${input.id}`);
  if (!intake.preexistingWork) {
    const selection = factsForWork && s.plan.selection ? { ...s.plan.selection, options: { ...s.plan.selection.options, facts: factsForWork(work) } } : s.plan.selection;
    invoke('open', enginePath(location, 'enrollment-open.json'), { eventId: `intake-open-${e.effectId}`, work: work.key, selection });
  }
  const proof = enginePath(location, 'enrollment-result.json');
  atomicJson(proof, { schemaVersion: 2, kind: 'effect-observation', subject: s.subject, effectId: e.effectId, operation: e.operation,
    outcome: 'confirmed', returnedId: input.id, result: input, source: { kind: 'local-result', id: work.key, observedAt: new Date().toISOString(), complete: true } });
  const a = s.stages[e.stageId];
  invoke('report', enginePath(location, 'enrollment-report.json'), { schemaVersion: 2, eventId: `intake-adopt-${e.effectId}`, subject: s.subject,
    expectedRevision: s.revision, graphHash: s.plan.graphHash, stageId: e.stageId, attemptId: a.attemptId, actionId: a.actionId,
    kind: 'effect-result', effectId: e.effectId, outcome: 'confirmed', returnedId: input.id, source: fingerprint(proof) });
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
