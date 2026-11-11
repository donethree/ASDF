// MCP is supplied by the current host, not an HTTP client or a saved server
// prefix. Every call retains its original return before normalization.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from './localState.ts';
import { fingerprint, verifyProof } from './engineEvidence.ts';
import { requestLocation, workLocation, enginePath, readSnapshot } from './engineStore.ts';
import { runEngine } from './engine.ts';
import { browseRequest, browsePage, parseProcess, parseItem, type Connection, type CurrentUser, type ProcessObservation, type IntakePreview } from './backlogIntake.ts';
import { fail, AsdfError, isObject } from './util.ts';
import { record, parseProof, type FileProof, type ActionTicket } from './engineTypes.ts';
import type { WatchSource } from './watchScopes.ts';
import type { Invocation } from './controller.ts';
import { resolveWork } from './work.ts';
import { workExecutionContext } from './execution.ts';
import { adoUrl } from './setupInputs.ts';

export interface McpCapability {
  id: string; connectionId: string;
  operation: 'process' | 'page' | 'items' | 'current-user' | 'create-ado-work' | 'link-ado-parent' | 'read-effect' | 'create-pr' | 'merge-pr' | 'pr-target';
  parameters: Partial<Record<'org' | 'project' | 'type' | 'fields' | 'id' | 'parentId' | 'relation' | 'level' | 'cursor' | 'breadcrumb'
    | 'repository' | 'sourceRef' | 'targetRef' | 'title' | 'description' | 'updates', string>>;
  fixed: Record<string, unknown>;
  fields?: string[]; fieldFormat?: 'object' | 'name-value-array'; assignmentFormats?: CurrentUser['assignment']['format'][];
  parent?: boolean; relation?: string;
  relationFormat?: 'link' | 'revision-update';
}
export interface McpCall {
  connection: Connection; scope: WatchSource; observedAt: string; nativeCallId?: string; result: unknown; original?: unknown;
}
export interface McpRuntime {
  discover(): Promise<McpCapability[]>;
  validate?(capability: McpCapability, arguments_: Record<string, unknown>): void;
  call(capability: McpCapability, arguments_: Record<string, unknown>, artifactRoot: string): Promise<McpCall>;
  normalize(capability: McpCapability, call: McpCall): unknown;
}
function select(capabilities: McpCapability[], operation: McpCapability['operation'], id?: unknown) {
  const found = capabilities.filter(c => c.operation === operation && (id === undefined || c.id === id));
  if (found.length !== 1) fail('ASDF_PROVIDER_CAPABILITY', `choose one tool for ${operation}; found ${found.length}`);
  return found[0];
}
export function validateProviderTarget(value: any, target: Record<string, unknown>): void {
  const body = value?.data ?? value, entity = body?.outcome ? body.result : body?.item ?? body;
  const rows = Array.isArray(body) ? body : Array.isArray(body?.result) ? body.result
    : body?.items ?? body?.value ?? body?.workItems ?? body?.result?.items ?? body?.result?.value ?? body?.result?.workItems;
  const nodes = [value, body, entity, body?.result, body?.target, body?.signals?.pr, body?.signals?.workItem, ...(Array.isArray(rows) ? rows : [])]
    .filter(node => node && typeof node === 'object');
  const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const differs = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string'
    && a.toLowerCase() !== b.toLowerCase();
  const projectDiffers = (a: unknown) => typeof a === 'string' && typeof target.project === 'string'
    && guid.test(a) === guid.test(target.project) && differs(a, target.project);
  const repositoryId = target.repositoryId ?? (typeof target.repository === 'string'
    && (guid.test(target.repository) || typeof target.repositoryName === 'string' && target.repository !== target.repositoryName) ? target.repository : undefined);
  const repositoryName = target.repositoryName ?? (repositoryId === undefined ? target.repository : undefined);
  const repositoryDiffers = (id: unknown, name: unknown, alias?: unknown) => differs(id, repositoryId) || differs(name, repositoryName)
    || typeof alias === 'string' && [repositoryId, repositoryName].filter(expected => typeof expected === 'string').length > 0
      && [repositoryId, repositoryName].filter(expected => typeof expected === 'string').every(expected => differs(alias, expected));
  const reject = (message: string): never => {
    throw Object.assign(new AsdfError('ASDF_PROVIDER_SCOPE', `${message}; read the selected item or PR before continuing`),
      { returnedTarget: value });
  };
  for (const node of nodes) {
    if ([node.org, node.scope?.org, node.connection?.org, node.repository?.org].some(org => differs(org, target.org))
      || [node.project, node.project?.name, node.project?.id, node.scope?.project, node.fields?.['System.TeamProject'],
        node.repository?.project, node.repository?.project?.name, node.repository?.project?.id].some(projectDiffers)) {
      reject('this result is for another organization or project');
    }
    if (Number.isSafeInteger(target.id) && [node.id, node.pullRequestId, node.prId, node.returnedId]
      .some(id => Number.isSafeInteger(id) && id !== target.id)) reject('this result is for another work item or PR');
    if (repositoryDiffers(node.repositoryId ?? node.repository?.id, node.repository?.name,
      typeof node.repository === 'string' ? node.repository : undefined)) {
      reject('this result is for another repository');
    }
    if (typeof node.sourceRefName === 'string' && typeof target.sourceRef === 'string' && node.sourceRefName !== target.sourceRef
      || typeof node.targetRefName === 'string' && typeof target.targetRef === 'string' && node.targetRefName !== target.targetRef) {
      reject('this result is for another source or target branch');
    }
    for (const url of [node.url, node._links?.self?.href]) {
      if (typeof url !== 'string') continue;
      let parsed: ReturnType<typeof adoUrl>;
      try { parsed = adoUrl(url); } catch { continue; }
      if (differs(parsed.org, target.org) || parsed.parts[0] && !parsed.parts[0].startsWith('_') && projectDiffers(parsed.parts[0])) {
        reject('this result is for another organization or project');
      }
      const itemId = url.match(/\/(?:workItems|pullRequests)\/([1-9]\d*)(?:[/?#]|$)/i)?.[1];
      if (itemId && Number.isSafeInteger(target.id) && Number(itemId) !== target.id) reject('this result is for another work item or PR');
      const repositoryAt = parsed.parts.findIndex(part => ['_git', 'repositories'].includes(part));
      const repository = repositoryAt < 0 ? undefined : parsed.parts[repositoryAt + 1];
      if (repository && repositoryDiffers(parsed.parts[repositoryAt] === 'repositories' ? repository : undefined,
        parsed.parts[repositoryAt] === '_git' ? repository : undefined)) reject('this result is for another repository');
    }
  }
}
export function argumentsFor(c: McpCapability, values: Record<string, unknown>) {
  const args = { ...c.fixed };
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || Array.isArray(value) && value.length === 0) continue;
    const argument = c.parameters[key as keyof McpCapability['parameters']];
    if (key === 'org' && !argument) continue;
    if (!argument) fail('ASDF_PROVIDER_CAPABILITY', `${c.id} has no supported argument for ${key}`);
    if (key === 'fields' && !['object', 'name-value-array'].includes(c.fieldFormat ?? '')) fail('ASDF_PROVIDER_CAPABILITY', 'choose the tool’s fields format before creating the item');
    if (Object.hasOwn(args, argument)) fail('ASDF_PROVIDER_CAPABILITY', `argument ${argument} is set twice; keep one value`);
    args[argument] = key === 'fields' && c.fieldFormat === 'name-value-array'
      ? Object.entries(value as Record<string, unknown>).map(([name, value]) => ({ name, value })) : value;
  }
  return args;
}
async function call(runtime: McpRuntime, root: string, capability: McpCapability, values: Record<string, unknown>, scope: WatchSource,
  target: Record<string, unknown> = {}) {
  const args = argumentsFor(capability, values), returned = await runtime.call(capability, args, root);
  const observerId = randomUUID(), id = returned.nativeCallId ?? observerId;
  const path = join(root, `mcp-${observerId}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'mcp-call-capture', observerId, callId: id,
    callIdSource: returned.nativeCallId ? 'native' : 'observer', capability, arguments: args, original: returned });
  try {
    validateProviderTarget(returned, { ...values, ...target, org: scope.org, project: scope.project });
    const value = runtime.normalize(capability, returned);
    validateProviderTarget(value, { ...values, ...target, org: scope.org, project: scope.project });
    return { value, original: fingerprint(path), id, returned: { ...returned,
      connection: returned.connection ?? { id: capability.connectionId, org: scope.org },
      scope: returned.scope ?? scope, observedAt: returned.observedAt ?? new Date().toISOString() } };
  }
  catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { original: fingerprint(path),
      returnedId: (returned.result as any)?.returnedId ?? (returned.result as any)?.id
        ?? (returned.result as any)?.pullRequestId ?? (returned.result as any)?.result?.id ?? (returned.result as any)?.result?.pullRequestId });
  }
}
function save(root: string, name: string, value: unknown) {
  const path = join(root, `${name}-${randomUUID()}.json`);
  atomicJson(path, value); return fingerprint(path);
}
export async function intakeBridge(input: unknown, runtime: McpRuntime): Promise<any> {
  const v = record(input, ['requestId', 'operation', 'scope', 'levelId', 'breadcrumb', 'cursor', 'draft', 'existing'], 'public intake operation');
  if (!['browse', 'preview'].includes(v.operation)) fail('ASDF_PROVIDER_CAPABILITY', 'choose browse or preview');
  const l = requestLocation(v.requestId), snapshot = readSnapshot(l);
  if (!snapshot || snapshot.plan.mode !== 'request') fail('ASDF_INTAKE_REQUEST', 'open one bounded request first');
  const capabilities = await runtime.discover();
  const processCall = await call(runtime, l.root, select(capabilities, 'process'), { org: v.scope.org, project: v.scope.project }, v.scope);
  const bound = capabilities.filter(c => c.connectionId === processCall.returned.connection.id);
  if (!isObject(processCall.value)) fail('ASDF_INTAKE_INVALID', 'the process result needs an object; read the project process again');
  const raw = Object.fromEntries(['revision', 'complete', 'levels', 'types', 'areas', 'iterations']
    .filter(key => Object.hasOwn(processCall.value as object, key)).map(key => [key, (processCall.value as any)[key]]));
  const creates = bound.filter(c => c.operation === 'create-ado-work'), links = bound.filter(c => c.operation === 'link-ado-parent');
  const create = creates.length === 1 ? creates[0] : undefined, link = links.length === 1 ? links[0] : undefined;
  const process: ProcessObservation = parseProcess({ schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2',
    kind: 'backlog-process', observationId: randomUUID(), ...raw, connection: processCall.returned.connection, scope: processCall.returned.scope,
    observedAt: processCall.returned.observedAt, source: { kind: 'mcp-result', callId: processCall.id },
    capabilities: { ...(create ? { create: { id: create.id, fields: create.fields ?? [], parent: create.parent === true } } : {}),
      ...(link ? { linkParent: { id: link.id, relation: link.relation } } : {}) } });
  const processProof = save(l.root, 'process', process);
  if (v.operation === 'browse') {
    const request = browseRequest(process, v.levelId, v.breadcrumb ?? [], v.cursor ?? null);
    const page = await call(runtime, l.root, select(bound, 'page'), { org: v.scope.org, project: v.scope.project, level: v.levelId,
      cursor: request.cursor, breadcrumb: request.breadcrumb }, v.scope);
    return browsePage(process, request, { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-page',
      observationId: randomUUID(), request, connection: page.returned.connection, observedAt: page.returned.observedAt,
      source: { kind: 'mcp-result', callId: page.id }, ...(page.value as object) });
  }
  let items: FileProof | undefined;
  const selectedId = v.existing?.id ?? v.draft?.parent?.id;
  let draft = v.draft;
  if (selectedId) {
    const read = await call(runtime, l.root, select(bound, 'items'), { org: v.scope.org, project: v.scope.project, id: selectedId }, v.scope);
    const actual = read.value as { complete: boolean; items: { id: number }[] };
    items = save(l.root, 'items', { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-items',
      observationId: randomUUID(), connection: read.returned.connection, scope: read.returned.scope,
      observedAt: read.returned.observedAt, source: { kind: 'mcp-result', callId: read.id }, ...actual });
    const item = actual.items.find(i => i.id === selectedId);
    if (!item) fail('ASDF_INTAKE_STALE', 'the selected item was not returned; read that item again');
    draft = v.existing ? { existing: item } : { ...v.draft, parent: item };
  }
  const source = save(l.root, 'preview', { schemaVersion: 2, kind: 'intake-preview', subject: snapshot.subject, process: processProof,
    ...(items ? { items } : {}), draft });
  const path = enginePath(l, 'preview-submit.json'), eventId = randomUUID();
  atomicJson(path, { schemaVersion: 2, eventId, subject: snapshot.subject, expectedRevision: snapshot.revision,
    graphHash: snapshot.plan.graphHash, stageId: 'workflow', attemptId: 'workflow', actionId: 'workflow', kind: 'intake-preview', source });
  const result = runEngine(['observe', '-File', path]);
  if (result.exitCode) throw Object.assign(new Error(result.output), JSON.parse(result.output));
  return { mutation: JSON.parse(result.output), directive: JSON.parse(runEngine(['next', '-Request', v.requestId]).output) };
}
export async function preflightProviderEffect(effect: NonNullable<ActionTicket['effect']>, runtime: McpRuntime, refreshIdentity = false) {
  if (effect.subject.kind === 'work') {
    const { capability, args } = await prEffectArguments(effect, runtime, false);
    runtime.validate?.(capability, args);
    return;
  }
  const snapshot = readSnapshot(requestLocation(effect.subject.id));
  if (snapshot?.plan.mode !== 'request' || !snapshot.plan.intake) fail('ASDF_INTAKE_REQUEST', 'prepare the work-item preview before creating or linking it');
  const p = snapshot.plan.intake.preview;
  if (!['create-ado-work', 'link-ado-parent'].includes(effect.operation)) fail('ASDF_PROVIDER_CAPABILITY', `choose work-item creation or parent linking instead of ${effect.operation}`);
  const capabilities = (await runtime.discover()).filter(c => c.connectionId === p.connection.id);
  const capability = select(capabilities, effect.operation as McpCapability['operation'], effect.target.capabilityId);
  const values = effect.operation === 'create-ado-work'
    ? { org: p.destination.org, project: p.destination.project, type: p.type, fields: effect.inputs.fields, parentId: effect.target.parentId }
    : (await linkArguments(effect, runtime, capabilities, p, refreshIdentity)).values;
  const args = argumentsFor(capability, values);
  runtime.validate?.(capability, args);
}
export async function providerEffectBridge(i: Invocation, reconcile: boolean, runtime: McpRuntime): Promise<FileProof> {
  const effect = i.ticket.effect!;
  if (effect.subject.kind === 'work') return providerPREffectBridge(i, reconcile, runtime);
  const l = requestLocation(effect.subject.id), snapshot = readSnapshot(l)!;
  if (snapshot.plan.mode !== 'request' || !snapshot.plan.intake) fail('ASDF_INTAKE_REQUEST', 'prepare the work-item preview before creating or linking it');
  const p = snapshot.plan.intake.preview, capabilities = (await runtime.discover()).filter(c => c.connectionId === p.connection.id);
  const previous = snapshot.effects[effect.effectId];
  if (reconcile && previous?.source) {
    const retained = JSON.parse(readFileSync(verifyProof(l, previous.source), 'utf8'));
    validateProviderTarget(retained.result?.returnedTarget, { ...p.destination });
  }
  const operation = reconcile ? 'read-effect' : effect.operation;
  if (!['read-effect', 'create-ado-work', 'link-ado-parent'].includes(operation)) fail('ASDF_PROVIDER_CAPABILITY', `choose a work-item read, creation or parent link instead of ${operation}`);
  const id = snapshot.effects[effect.effectId]?.returnedId ?? effect.target.id;
  if (reconcile && !id) fail('ASDF_ENGINE_EFFECT_PENDING', 'the work-item ID is missing; read the created item and reconcile it before another write');
  const capability = select(capabilities, operation as McpCapability['operation'], reconcile ? undefined : effect.target.capabilityId);
  const link = !reconcile && effect.operation === 'link-ado-parent'
    ? await linkArguments(effect, runtime, capabilities, p, false) : null;
  const values = reconcile ? { org: p.destination.org, project: p.destination.project, id }
    : effect.operation === 'create-ado-work' ? { org: p.destination.org, project: p.destination.project, type: p.type, fields: effect.inputs.fields,
      parentId: effect.target.parentId } : link!.values;
  let returned;
  try { returned = link?.alreadyLinked ?? await call(runtime, l.root, capability, values, p.destination); }
  catch (error) {
    if ((error as any).code === 'ASDF_NATIVE_TOOL_NEEDED') throw error;
    const e = error as any, observationId = randomUUID(), observedAt = new Date().toISOString();
    const actualId = e.returnedId ?? id ?? null;
    const original = e.original ?? save(l.root, 'effect-call-error', { schemaVersion: 2, kind: 'mcp-call-failure', capability,
      observationId, observedAt, returnedId: actualId, code: e.code ?? null, message: e.message });
    const proof = save(l.root, 'effect-result', { schemaVersion: 2, kind: 'effect-observation', subject: effect.subject,
      effectId: effect.effectId, operation: effect.operation, outcome: 'uncertain', returnedId: actualId,
      result: { scopeMismatch: e.code === 'ASDF_PROVIDER_SCOPE', ...(e.returnedTarget ? { returnedTarget: e.returnedTarget } : {}),
        failure: { code: e.code ?? 'ASDF_PROVIDER_NORMALIZATION', message: e.message, original } },
      source: { kind: 'provider-result', id: observationId, observedAt, complete: true } });
    save(l.root, 'effect-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original, observation: proof });
    return proof;
  }
  const result = returned.value as any;
  const outcome = result?.outcome ?? (result == null ? 'uncertain' : 'confirmed'), item = result?.outcome ? result.result : result?.item ?? result;
  const returnedId = (result?.outcome ? result.returnedId ?? item?.id ?? id : item?.id ?? id) ?? null;
  if (outcome === 'confirmed' && (!Number.isSafeInteger(returnedId) || Number(returnedId) < 1)) {
    fail('ASDF_ENGINE_EFFECT_PENDING', 'the work-item result has no ID; read the created item and reconcile it before another write');
  }
  validateProviderTarget(item, { org: p.destination.org, project: p.destination.project, id });
  const proof = save(l.root, 'effect-result', { schemaVersion: 2, kind: 'effect-observation', subject: effect.subject,
    effectId: effect.effectId, operation: effect.operation, outcome, returnedId, result: item,
    source: { kind: 'provider-result', id: returned.id, observedAt: returned.returned.observedAt, complete: true } });
  save(l.root, 'effect-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original: returned.original, observation: proof });
  return parseProof(proof);
}
async function linkArguments(effect: NonNullable<ActionTicket['effect']>, runtime: McpRuntime, capabilities: McpCapability[],
  p: IntakePreview, refresh: boolean) {
  const c = select(capabilities, 'link-ado-parent', effect.target.capabilityId);
  const common = { org: p.destination.org, project: p.destination.project, id: effect.target.id };
  if (!refresh && c.relationFormat !== 'revision-update') return { values: { ...common, parentId: effect.target.parentId, relation: effect.target.relation }, alreadyLinked: null };
  const root = requestLocation((effect.subject as { id: string }).id).root, reader = select(capabilities, 'items');
  const childRead = await call(runtime, root, reader, common, p.destination);
  const parentRead = await call(runtime, root, reader, { ...common, id: effect.target.parentId }, p.destination);
  const child = (childRead.value as any)?.items?.find((r: any) => r.id === effect.target.id);
  const parent = (parentRead.value as any)?.items?.find((r: any) => r.id === effect.target.parentId);
  if (!child || !parent) fail('ASDF_PROVIDER_CAPABILITY', 'read the selected child and parent before linking them');
  const actual = parseItem(child, p.destination), actualParent = parseItem(parent, p.destination);
  if (actual.parentId !== null && actual.parentId !== effect.target.parentId || actualParent.type !== p.parent?.type) {
    fail('ASDF_INTAKE_PARENT', 'the item has another parent or the parent has another type; choose the intended hierarchy before linking');
  }
  const alreadyLinked = actual.parentId === effect.target.parentId
    ? { ...childRead, value: { item: actual, assignedIdentity: (childRead.value as any).assignedIdentity } } : null;
  const parentUrl = (parentRead.value as any).url;
  if (c.relationFormat === 'revision-update' && typeof parentUrl !== 'string') {
    fail('ASDF_PROVIDER_CAPABILITY', 'the parent result has no work-item URL; read that parent before linking');
  }
  const values = c.relationFormat === 'revision-update' ? { ...common, updates: [
    { op: 'Test', path: '/rev', value: actual.revision },
    { op: 'Add', path: '/relations/-', value: { rel: effect.target.relation, url: parentUrl } },
  ] } : { ...common, parentId: effect.target.parentId, relation: effect.target.relation };
  return { values, alreadyLinked };
}
async function prEffectArguments(effect: NonNullable<ActionTicket['effect']>, runtime: McpRuntime, reconcile: boolean) {
  if (effect.subject.kind !== 'work' || !['create-pr', 'merge-pr'].includes(effect.operation)) fail('ASDF_PROVIDER_CAPABILITY', 'this is not a selected native PR effect');
  const work = resolveWork(effect.subject.key), l = workLocation(work), s = readSnapshot(l)!;
  if (work.delivery.mode !== 'pr') fail('ASDF_PROVIDER_CAPABILITY', 'choose PR delivery for this work before creating or merging a PR');
  const binding = (effect.target.binding ?? s.prTarget ?? {
    connectionId: effect.target.connectionId, repositoryId: effect.target.repositoryId ?? work.delivery.repository.name,
    sourceRefName: effect.target.sourceRefName ?? effect.target.sourceRef,
    targetRefName: effect.target.targetRefName ?? effect.target.targetRef,
  }) as Partial<NonNullable<typeof s.prTarget>>;
  if (!reconcile && effect.operation === 'create-pr') {
    const execution = workExecutionContext(work);
    binding.sourceRefName ??= `refs/heads/${execution.branch}`;
    if (!binding.targetRefName) fail('ASDF_PROVIDER_CAPABILITY', 'choose the PR target branch with controller pr-target before creating the PR');
    if (binding.sourceRefName !== `refs/heads/${execution.branch}`) fail('ASDF_PROVIDER_SCOPE', 'the selected PR source is another branch; choose this work’s source branch before delivery');
  }
  const capabilities = (await runtime.discover()).filter(c => !binding.connectionId || c.connectionId === binding.connectionId);
  const previous = s.effects[effect.effectId];
  if (reconcile && previous?.source) {
    const raw = JSON.parse(readFileSync(verifyProof(l, previous.source), 'utf8'));
    validateProviderTarget(raw.result?.returnedTarget, { ...work.delivery.repository, repository: binding.repositoryId,
      repositoryId: binding.repositoryId !== work.delivery.repository.name ? binding.repositoryId : undefined,
      repositoryName: work.delivery.repository.name, sourceRef: binding.sourceRefName, targetRef: binding.targetRefName });
  }
  const id = previous?.returnedId ?? effect.target.prId ?? work.delivery.prId;
  if ((reconcile || effect.operation === 'merge-pr') && (!Number.isSafeInteger(id) || Number(id) < 1)) {
    fail('ASDF_ENGINE_EFFECT_PENDING', 'the PR ID is missing; read the created PR and reconcile it before another write');
  }
  const capability = select(capabilities, reconcile ? 'read-effect' : effect.operation as 'create-pr' | 'merge-pr');
  select(capabilities, 'read-effect');
  const values = { org: work.delivery.repository.org, project: work.delivery.repository.project, repository: binding.repositoryId,
    ...(reconcile || effect.operation === 'merge-pr' ? { id } : { sourceRef: binding.sourceRefName, targetRef: binding.targetRefName, title: work.title }) };
  return { work, l, binding, capability, values, args: argumentsFor(capability, values), id };
}
async function providerPREffectBridge(i: Invocation, reconcile: boolean, runtime: McpRuntime): Promise<FileProof> {
  const effect = i.ticket.effect!, { work, l, binding, capability, values, id } = await prEffectArguments(effect, runtime, reconcile);
  if (work.delivery.mode !== 'pr') fail('ASDF_PROVIDER_CAPABILITY', 'choose PR delivery for this work before creating or merging a PR');
  const scope: WatchSource = { ...work.delivery.repository, scope: { kind: 'project', areaPaths: [] } };
  let returned;
  try { returned = await call(runtime, l.root, capability, values, scope, {
    repositoryId: binding.repositoryId !== work.delivery.repository.name ? binding.repositoryId : undefined, repositoryName: work.delivery.repository.name,
    sourceRef: binding.sourceRefName, targetRef: binding.targetRefName }); }
  catch (error) {
    if ((error as any).code === 'ASDF_NATIVE_TOOL_NEEDED') throw error;
    const e = error as any, observedAt = new Date().toISOString(), observerId = randomUUID();
    const original = e.original ?? save(l.root, 'pr-call-failure', { schemaVersion: 2, kind: 'mcp-call-failure',
      capability, observedAt, code: e.code ?? null, message: e.message });
    const proof = save(l.root, 'pr-effect-result', { schemaVersion: 2, kind: 'effect-observation', subject: effect.subject,
      effectId: effect.effectId, operation: effect.operation, outcome: 'uncertain', returnedId: e.returnedId ?? id ?? null,
      result: { scopeMismatch: e.code === 'ASDF_PROVIDER_SCOPE', ...(e.returnedTarget ? { returnedTarget: e.returnedTarget } : {}),
        failure: { code: e.code, message: e.message, original } },
      source: { kind: 'provider-result', id: observerId, observedAt, complete: true } });
    save(l.root, 'pr-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original, observation: proof });
    return proof;
  }
  const normalized = returned.value as any, result = normalized?.outcome ? normalized.result : normalized;
  const outcome = result == null || effect.operation === 'merge-pr' && result?.status !== 'completed'
    ? 'uncertain' : normalized?.outcome ?? 'confirmed';
  const returnedId = normalized?.returnedId ?? result?.id ?? result?.pullRequestId ?? id ?? null;
  if (outcome === 'confirmed' && (!Number.isSafeInteger(returnedId) || Number(returnedId) < 1)) {
    fail('ASDF_ENGINE_EFFECT_PENDING', 'the PR result has no ID; read the created PR and reconcile it before another write');
  }
  const proof = save(l.root, 'pr-effect-result', { schemaVersion: 2, kind: 'effect-observation', subject: effect.subject,
    effectId: effect.effectId, operation: effect.operation, outcome, returnedId,
    result, source: { kind: 'provider-result', id: returned.id, observedAt: returned.returned.observedAt, complete: true } });
  save(l.root, 'pr-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original: returned.original, observation: proof });
  return proof;
}
