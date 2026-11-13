// Work identity/storage only. The engine owns lifecycle transitions; this
// module creates/resolves records and exposes an internal persistence seam.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { artifactPath } from './artifacts.ts';
import { getItem, getItems, STAGES } from './itemStore.ts';
import { getLocalConfig, validateGitIdentity } from './localConfig.ts';
import { atomicJson, cleanupPrepared, inside, physical, renamePrepared, stat, withDirectoryGuard } from './localState.ts';
import { readRecordVersion, type RecordVersion } from './recordVersion.ts';
import { adoWorkspaceRecords, branchPrefix, contextPath, validateContextPath, withSettingsGuard } from './settings.ts';
import { AsdfError, fail, isObject, same } from './util.ts';
import { resolveGitWorkspace, sameGitIdentity, type GitIdentity } from './workspaces.ts';
import type { ProfileId } from './workflowTypes.ts';

export type WorkRef = { kind: 'ado'; org: string; id: number } | { kind: 'local'; uuid: string };
export interface WorkLifecycle {
  stage: (typeof STAGES)[number];
  resumeStage: (typeof STAGES)[number] | null;
}
export interface WorkCheckout {
  codeRoot: string;
  physicalPath: string;
  branch: string;
  reason: string;
  recordedAt: string;
  head: string | null;
}
export interface WorkRepository {
  workspacePath: string;
  workspacePhysicalPath: string;
  identity: GitIdentity;
  checkout: WorkCheckout | null;
}
export type WorkDelivery =
  | { mode: 'local'; deliveryOutcome: null | 'reviewed-local-branch';
      branch: string | null; head: string | null; evidence: string[] }
  | { mode: 'pr'; provider: 'ado'; repository: { org: string; project: string; name: string };
      prId: number | null };

interface CommonWorkContext {
  key: string;
  artifactRoot: string;
  schemaVersion: RecordVersion;
  title: string;
  profile: ProfileId | null;
  lifecycle: WorkLifecycle;
  repository: WorkRepository | null;
  delivery: WorkDelivery;
}
export type WorkContext =
  | (CommonWorkContext & { ref: { kind: 'ado'; org: string; id: number }; legacyId: number })
  | (CommonWorkContext & { ref: { kind: 'local'; uuid: string }; legacyId?: never });
export interface LocalWorkInput {
  title: string;
  profile?: ProfileId;
  workspacePath?: string;
  delivery?: 'local' | 'pr';
  parent?: WorkRef;
}
export interface LocalWorkRecord {
  schemaVersion: 2;
  key: string;
  ref: { kind: 'local'; uuid: string };
  title: string;
  profile: ProfileId | null;
  lifecycle: WorkLifecycle;
  repository: WorkRepository | null;
  delivery: WorkDelivery;
  createdAt: string;
  relations?: { parent?: WorkRef; children?: WorkRef[] };
}
export type WorkTarget = number | WorkContext;

export function parseWorkRef(key: string): WorkRef {
  if (typeof key !== 'string') fail('ASDF_WORK_REFERENCE', 'use ado:<org>:<positive-number> or local:<uuid>');
  const ado = /^ado:([A-Za-z0-9][A-Za-z0-9._-]*):([1-9]\d*)$/.exec(key);
  if (ado && Number.isSafeInteger(Number(ado[2]))) return { kind: 'ado', org: ado[1].toLowerCase(), id: Number(ado[2]) };
  const local = /^local:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(key);
  if (local) return { kind: 'local', uuid: local[1].toLowerCase() };
  fail('ASDF_WORK_REFERENCE', 'use ado:<org>:<positive-number> or local:<uuid>');
}

function checkLocalPath(path: string, context: string): void {
  if (stat(path)?.isSymbolicLink() || !inside(context, physical(path, 'ASDF_ARTIFACT_PATH'))) {
    fail('ASDF_ARTIFACT_PATH', `local work path ${path} must be inside ${context} without links; restore the original unlinked path without modifying the linked target`);
  }
}

function localRecordRecovery(file: string): string {
  return `Restore the complete record at ${file} from a backup. If abandoning this entry, first confirm it has no checkout reservation or retained work, then manually move ${dirname(file)} outside ${dirname(dirname(file))}; ASDF has not removed it`;
}

// The context folder itself does not move while one command runs.
const physicalContexts = new Map<string, string>();
function physicalContext(): string {
  const configured = validateContextPath(contextPath()), known = physicalContexts.get(configured);
  if (known !== undefined) return known;
  const actual = physical(configured, 'ASDF_ARTIFACT_PATH');
  if (stat(configured)) physicalContexts.set(configured, actual);
  return actual;
}
function localRoot(key: string): string {
  const ref = parseWorkRef(key);
  if (ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'a local record needs a local key');
  const context = physicalContext();
  const root = join(context, 'local', ref.uuid);
  // Record paths are not aliases: a link to another work must never route writes.
  // The context is already physical, so a chain below it with no link (junctions
  // included) stays inside it; lstat alone proves that, without a realpath each.
  for (const path of [join(context, 'local'), root, join(root, 'work.json')]) {
    if (stat(path)?.isSymbolicLink()) checkLocalPath(path, context);
  }
  return root;
}

export function workArtifactPath(work: WorkTarget, ...parts: string[]): string {
  if (typeof work === 'number') return artifactPath(work, ...parts);
  const current = refreshWork(work);
  if (current.ref.kind === 'ado') return artifactPath(current.legacyId!, ...parts);
  const root = current.artifactRoot;
  const requested = resolve(root, ...parts);
  const actual = physical(requested, 'ASDF_ARTIFACT_PATH');
  if (!inside(root, requested) || !inside(root, actual)) fail('ASDF_ARTIFACT_PATH', 'path is outside this work artifact folder');
  return actual;
}

function validateLocal(input: unknown, key: string): LocalWorkRecord {
  if (!isObject(input) || readRecordVersion(input, 'ASDF_WORK_INVALID', 'local work') !== 2) {
    fail('ASDF_WORK_INVALID', 'local work requires schemaVersion 2');
  }
  const ref = parseWorkRef(key);
  if (ref.kind !== 'local' || input.key !== key || !isObject(input.ref) || input.ref.kind !== 'local' || input.ref.uuid !== ref.uuid
    || 'legacyId' in input || 'id' in input || 'ado' in input) fail('ASDF_WORK_INVALID', 'local record identity does not match its path');
  if (typeof input.title !== 'string' || !input.title.trim() || !['feature', 'bugfix', 'refactor', 'express', null].includes(input.profile)
    || !isObject(input.lifecycle) || !STAGES.includes(input.lifecycle.stage)
    || !(input.lifecycle.resumeStage === null || STAGES.includes(input.lifecycle.resumeStage))
    || typeof input.createdAt !== 'string' || !Number.isFinite(Date.parse(input.createdAt))) fail('ASDF_WORK_INVALID', 'invalid local work metadata');
  const repository = input.repository;
  if (repository !== null) {
    if (!isObject(repository) || !['workspacePath', 'workspacePhysicalPath'].every(k => typeof repository[k] === 'string' && isAbsolute(repository[k]))) {
      fail('ASDF_WORK_INVALID', 'invalid recorded workspace');
    }
    try { validateGitIdentity(repository.identity); }
    catch (error) { fail('ASDF_WORK_INVALID', (error as Error).message); }
    const checkout = repository.checkout;
    if (checkout !== null && (!isObject(checkout) || !['codeRoot', 'physicalPath'].every(k => typeof checkout[k] === 'string' && isAbsolute(checkout[k]))
      || !['branch', 'reason', 'recordedAt'].every(k => typeof checkout[k] === 'string' && checkout[k].trim())
      || !(checkout.head === null || typeof checkout.head === 'string' && /^[0-9a-f]{40,64}$/.test(checkout.head)))) {
      fail('ASDF_WORK_INVALID', 'invalid recorded checkout');
    }
  }
  const delivery = input.delivery;
  if (!isObject(delivery)) fail('ASDF_WORK_INVALID', 'invalid delivery');
  if (delivery.mode === 'pr') {
    if (repository?.identity?.provider !== 'ado' || delivery.provider !== 'ado' || !isObject(delivery.repository)
      || !['org', 'project', 'name'].every(k => delivery.repository[k] === repository.identity[k])
      || !(delivery.prId === null || Number.isSafeInteger(delivery.prId) && delivery.prId > 0)) fail('ASDF_WORK_INVALID', 'PR delivery needs a genuine ADO repository/PR identity');
  } else if (delivery.mode !== 'local' || ![null, 'reviewed-local-branch'].includes(delivery.deliveryOutcome)
    || !(delivery.branch === null || typeof delivery.branch === 'string') || !(delivery.head === null || typeof delivery.head === 'string')
    || !Array.isArray(delivery.evidence) || !delivery.evidence.every((entry: unknown) => typeof entry === 'string')) {
    fail('ASDF_WORK_INVALID', 'invalid local delivery metadata');
  }
  if (delivery.mode === 'local') {
    if (['pr-open', 'pr-feedback', 'pr-ready', 'merging', 'merged'].includes(input.lifecycle.stage)
      || ['pr-open', 'pr-feedback', 'pr-ready', 'merging', 'merged'].includes(input.lifecycle.resumeStage)) {
      fail('ASDF_WORK_INVALID', 'local delivery cannot claim a PR or merge lifecycle');
    }
    if (input.relations !== undefined) {
      if (!isObject(input.relations) || Object.keys(input.relations).some(k => !['parent', 'children'].includes(k))) fail('ASDF_WORK_INVALID', 'invalid local-keyed relations');
      const refs = [...(input.relations.parent ? [input.relations.parent] : []), ...(input.relations.children ?? [])];
      if (input.relations.children !== undefined && !Array.isArray(input.relations.children)) fail('ASDF_WORK_INVALID', 'local child relations must be WorkRefs');
      for (const ref of refs) {
        if (!isObject(ref) || ref.kind !== 'local' || !/^local:[0-9a-f-]{36}$/.test(`local:${ref.uuid}`)
          || parseWorkRef(`local:${ref.uuid}`).kind !== 'local') fail('ASDF_WORK_INVALID', 'local relations require genuine local WorkRefs, never numeric aliases');
      }
    }
    if (delivery.deliveryOutcome === 'reviewed-local-branch' || input.lifecycle.stage === 'done') {
      if (delivery.deliveryOutcome !== 'reviewed-local-branch' || !repository?.checkout || delivery.branch !== repository.checkout.branch
        || typeof delivery.head !== 'string' || !/^[0-9a-f]{40,64}$/.test(delivery.head)
        || delivery.evidence.some((path: string) => !path.trim())) fail('ASDF_WORK_INVALID', 'local completion needs the retained branch and commit');
    }
  }
  return input as unknown as LocalWorkRecord;
}

function readLocal(key: string): LocalWorkRecord {
  const file = join(localRoot(key), 'work.json');
  if (!stat(file)) fail('ASDF_WORK_NOT_FOUND', `missing canonical local record ${file}. ${localRecordRecovery(file)}`);
  let input: unknown;
  try { input = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { fail('ASDF_WORK_INVALID', `cannot read canonical local record ${file}: ${(error as Error).message}. ${localRecordRecovery(file)}`); }
  try { return validateLocal(input, key); }
  catch (error) {
    if (!(error instanceof AsdfError)) throw error;
    fail(error.code, `invalid canonical local record ${file}: ${error.message}. ${localRecordRecovery(file)}`);
  }
}

function localContext(record: LocalWorkRecord): WorkContext {
  return { key: record.key, ref: record.ref, schemaVersion: 2, artifactRoot: localRoot(record.key),
    title: record.title, profile: record.profile, repository: record.repository, delivery: record.delivery, lifecycle: record.lifecycle };
}

export function resolveWork(key: string): WorkContext {
  const ref = parseWorkRef(key);
  if (ref.kind === 'local') return localContext(readLocal(`local:${ref.uuid}`));
  const state = getItem(ref.id);
  if (!same(state.org, ref.org)) fail('ASDF_ID_CLASH', `${ref.id} is already tracked for org ${state.org}`);
  if (state.id !== ref.id) fail('ASDF_WORK_INVALID', 'ADO record ID does not match its folder');
  const repo = state.repo;
  const repository: WorkRepository | null = repo?.clonePath && repo.org && repo.project && repo.name ? {
    workspacePath: repo.clonePath, workspacePhysicalPath: repo.clonePath,
    identity: { provider: 'ado', org: repo.org, project: repo.project, name: repo.name, origin: null },
    checkout: repo.worktreePath ? { codeRoot: repo.worktreePath, physicalPath: repo.worktreePath,
      branch: repo.branch, reason: repo.checkoutRecord?.reason ?? 'Legacy recorded checkout',
      recordedAt: repo.checkoutRecord?.recordedAt ?? '', head: repo.checkoutRecord?.head ?? null } : null,
  } : null;
  return { key: `ado:${ref.org}:${ref.id}`, ref, legacyId: ref.id, artifactRoot: artifactPath(ref.id),
    schemaVersion: readRecordVersion(state, 'ASDF_ITEM_STATE_INVALID', 'ADO work'), title: state.title,
    profile: state.profile ?? null, lifecycle: { stage: state.stage, resumeStage: state.resumeStage ?? null }, repository,
    delivery: { mode: 'pr', provider: 'ado', repository: { org: repo?.org ?? state.org, project: repo?.project ?? state.project, name: repo?.name ?? '' },
      prId: state.ado?.prId ?? null } };
}

export function resolveWorkRepository(workspacePath: string): WorkRepository {
  if (typeof workspacePath !== 'string' || !isAbsolute(workspacePath)) fail('ASDF_WORK_INVALID', 'choose an explicit configured absolute workspace');
  branchPrefix();
  const requested = physical(workspacePath, 'ASDF_EXECUTION_CONTEXT');
  const local = getLocalConfig()?.workspaces.find(w => physical(w.path, 'ASDF_EXECUTION_CONTEXT') === requested);
  const ado = local ? null : adoWorkspaceRecords().find(w => physical(w.path, 'ASDF_EXECUTION_CONTEXT') === requested);
  if (!local && !ado) fail('ASDF_WORK_INVALID', 'workspace is not in local or ADO configuration');
  const actual = resolveGitWorkspace(workspacePath);
  if (local && (actual.physicalPath !== local.physicalPath || !sameGitIdentity(local.identity, actual))) {
    fail('ASDF_EXECUTION_CONTEXT', 'configured local workspace identity changed');
  }
  if (ado && (actual.identity.provider !== 'ado' || !same(ado.org, actual.identity.org)
    || !same(ado.project, actual.identity.project) || !same(ado.repo, actual.identity.name))) {
    fail('ASDF_EXECUTION_CONTEXT', 'configured ADO workspace identity changed');
  }
  return { workspacePath: actual.path, workspacePhysicalPath: actual.physicalPath, identity: actual.identity, checkout: null };
}

export function createLocalWork(input: LocalWorkInput): WorkContext {
  return createLocal(input);
}

// Internal intake identity seam: the durable engine request selects the UUID,
// and canonical replay must carry its original request association.
export function createIntakeLocalWork(input: LocalWorkInput, requestId: string): WorkContext {
  const ref = parseWorkRef(`local:${requestId}`);
  if (ref.kind !== 'local') fail('ASDF_WORK_INVALID', 'local request UUID required');
  return createLocal(input, ref.uuid);
}

function createLocal(input: LocalWorkInput, requestId?: string): WorkContext {
  return withSettingsGuard(() => {
    if (!isObject(input) || typeof input.title !== 'string' || !input.title.trim()
      || (input.profile !== undefined && !['feature', 'bugfix', 'refactor', 'express'].includes(input.profile))
      || (input.delivery !== undefined && !['local', 'pr'].includes(input.delivery))
      || Object.keys(input).some(k => !['title', 'profile', 'workspacePath', 'delivery', 'parent'].includes(k))) {
      fail('ASDF_WORK_INVALID', 'local work needs a title and supported explicit profile/delivery');
    }
    let parent: WorkRef | undefined;
    if (input.parent !== undefined) {
      if (!isObject(input.parent) || input.parent.kind !== 'local') fail('ASDF_WORK_INVALID', 'a local parent must be an actual local WorkRef');
      parent = resolveWork(`local:${input.parent.uuid}`).ref;
    }
    const repository = input.workspacePath === undefined ? null : resolveWorkRepository(input.workspacePath);
    const identity = repository?.identity;
    const delivery: WorkDelivery = input.delivery === 'pr'
      ? identity?.provider === 'ado'
        ? { mode: 'pr', provider: 'ado', repository: { org: identity.org, project: identity.project, name: identity.name }, prId: null }
        : fail('ASDF_WORK_INVALID', 'PR delivery is supported only for ADO Git repositories')
      : { mode: 'local', deliveryOutcome: null, branch: null, head: null, evidence: [] };
    for (let attempt = 0; attempt < 20; attempt++) {
      const uuid = requestId ?? randomUUID();
      const key = `local:${uuid}`;
      const root = localRoot(key);
      if (stat(root)) {
        if (!requestId) continue;
        const prior = readLocal(key) as LocalWorkRecord & { intakeRequestId?: string };
        if (prior.intakeRequestId !== requestId || prior.title !== input.title.trim() || prior.profile !== (input.profile ?? null)
          || JSON.stringify(prior.repository) !== JSON.stringify(repository) || JSON.stringify(prior.delivery) !== JSON.stringify(delivery)) {
          fail('ASDF_WORK_COLLISION', 'recorded local request identity belongs to different work; reconcile it without another creation');
        }
        return localContext(prior);
      }
      const record: LocalWorkRecord = { schemaVersion: 2, key, ref: { kind: 'local', uuid }, title: input.title.trim(),
        profile: input.profile ?? null, repository, delivery, lifecycle: { stage: 'tracked', resumeStage: null }, createdAt: new Date().toISOString(),
        ...(parent ? { relations: { parent } } : {}), ...(requestId ? { intakeRequestId: requestId } : {}) };
      validateLocal(record, key);
      mkdirSync(dirname(root), { recursive: true });
      // A stopped process may leave staging behind, but never a canonical
      // reservation. Sibling directories keep publication on one filesystem.
      const context = dirname(dirname(root));
      const pending = join(context, '.local-work-pending');
      checkLocalPath(pending, context);
      mkdirSync(pending, { recursive: true });
      const staged = mkdtempSync(join(pending, 'work-'));
      let failure: unknown;
      try {
        atomicJson(join(staged, 'work.json'), record);
        // The settings guard serializes creators; also preserve entries
        // introduced externally, including empty directories rename can replace.
        if (stat(localRoot(key))) continue;
        try { renamePrepared(staged, root, { exclusive: true }); }
        catch (error) {
          failure = error;
          if (['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))
            && stat(localRoot(key))) continue;
          throw error;
        }
        return localContext(record);
      } catch (error) { failure = error; throw error; }
      finally { cleanupPrepared(staged, failure, true); }
    }
    fail('ASDF_WORK_COLLISION', 'could not reserve a unique local work folder');
  });
}

export function refreshWork(work: WorkContext): WorkContext {
  const current = resolveWork(work.key);
  if (current.artifactRoot !== work.artifactRoot || JSON.stringify(current.ref) !== JSON.stringify(work.ref)) {
    fail('ASDF_WORK_INVALID', 'work identity/context changed; refresh the work reference');
  }
  return current;
}

export function localWorks(): WorkContext[] {
  const context = physical(validateContextPath(contextPath()), 'ASDF_ARTIFACT_PATH');
  const folder = join(context, 'local');
  if (!stat(folder)) return [];
  checkLocalPath(folder, context);
  return readdirSync(folder, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink())
    .map(e => {
      const key = `local:${e.name}`;
      try { parseWorkRef(key); }
      catch (error) {
        if (!(error instanceof AsdfError) || error.code !== 'ASDF_WORK_REFERENCE') throw error;
        const file = join(folder, e.name, 'work.json');
        fail(error.code, `malformed canonical local directory ${join(folder, e.name)}; its name must be the work UUID. ${localRecordRecovery(file)}`);
      }
      return resolveWork(key);
    });
}

// Shared checkout inventory keeps local keys out of every numeric item API.
export function workCheckouts(): { key: string; stage: string; codeRoot: string }[] {
  return [
    ...getItems().filter(i => i.repo?.worktreePath || i.repo?.checkoutMode === 'source' && i.repo?.clonePath)
      .map(i => ({ key: `ado:${String(i.org).toLowerCase()}:${i.id}`, stage: i.stage, codeRoot: i.repo.worktreePath || i.repo.clonePath })),
    ...localWorks().filter(w => w.repository?.checkout).map(w => ({ key: w.key, stage: w.lifecycle.stage, codeRoot: w.repository!.checkout!.codeRoot })),
  ];
}

export function withLocalWorkGuard<T>(work: WorkContext, action: () => T): T {
  return withSettingsGuard(() => {
    const current = refreshWork(work);
    if (current.ref.kind !== 'local') fail('ASDF_WORK_REFERENCE', 'local storage guard needs local work');
    const guard = workArtifactPath(current, '.work-guard');
    return withDirectoryGuard(guard, action);
  });
}

/** @internal Read/validation seam. Only workRecordStore persists existing local projections. */
export const internalWorkStore = {
  readLocal,
  validateLocal,
};
