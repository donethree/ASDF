// MCP is supplied by the current host, not an HTTP client or a saved server
// prefix. Every call retains its original return before normalization.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from './localState.ts';
import { fingerprint, verifyProof, matchIntakeItem } from './engineEvidence.ts';
import { requestLocation, workLocation, enginePath, readSnapshot } from './engineStore.ts';
import { runEngine } from './engine.ts';
import { browseRequest, browsePage, parseProcess, parseItem, type Connection, type CurrentUser, type ProcessObservation, type IntakePreview } from './backlogIntake.ts';
import { canonical, hashContent } from './harness.ts';
import { fail, AsdfError } from './util.ts';
import { record, parseProof, type FileProof, type ActionTicket } from './engineTypes.ts';
import type { WatchSource } from './watchScopes.ts';
import type { Invocation } from './controller.ts';
import { resolveWork } from './work.ts';
import { workExecutionContext } from './execution.ts';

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
  if (found.length !== 1) fail('ASDF_PROVIDER_CAPABILITY', `one actual ${operation} binding is required; discovered ${found.length}`);
  return found[0];
}
export function argumentsFor(c: McpCapability, values: Record<string, unknown>) {
  const args = { ...c.fixed };
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || Array.isArray(value) && value.length === 0) continue;
    const argument = c.parameters[key as keyof McpCapability['parameters']];
    if (key === 'org' && !argument) continue;
    if (!argument) fail('ASDF_PROVIDER_CAPABILITY', `${c.id} has no supported argument for ${key}`);
    if (key === 'fields' && !['object', 'name-value-array'].includes(c.fieldFormat ?? '')) fail('ASDF_PROVIDER_CAPABILITY', 'actual fields wire format is required');
    if (Object.hasOwn(args, argument)) fail('ASDF_PROVIDER_CAPABILITY', `conflicting actual argument ${argument}`);
    args[argument] = key === 'fields' && c.fieldFormat === 'name-value-array'
      ? Object.entries(value as Record<string, unknown>).map(([name, value]) => ({ name, value })) : value;
  }
  return args;
}
async function call(runtime: McpRuntime, root: string, capability: McpCapability, values: Record<string, unknown>, scope: WatchSource) {
  const args = argumentsFor(capability, values), returned = await runtime.call(capability, args, root);
  const observerId = randomUUID(), id = returned.nativeCallId ?? observerId;
  const path = join(root, `mcp-${observerId}.json`);
  atomicJson(path, { schemaVersion: 2, kind: 'mcp-call-capture', observerId, callId: id,
    callIdSource: returned.nativeCallId ? 'native' : 'observer', capability, arguments: args, original: returned });
  const selectedScope = { org: scope.org, project: scope.project, scope: scope.scope };
  if (canonical(returned.scope) !== canonical(selectedScope) || returned.connection.org !== scope.org
    || returned.connection.id !== capability.connectionId || !Number.isFinite(Date.parse(returned.observedAt))) {
    throw Object.assign(new AsdfError('ASDF_PROVIDER_SCOPE', 'actual call connection/scope differs from its transport and selected destination'),
      { returnedId: (returned.result as any)?.id ?? (returned.result as any)?.returnedId, original: fingerprint(path) });
  }
  try { return { value: runtime.normalize(capability, returned), original: fingerprint(path), id, returned }; }
  catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { original: fingerprint(path),
      returnedId: (returned.result as any)?.id ?? (returned.result as any)?.returnedId });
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
  const raw = record(processCall.value, ['revision', 'complete', 'levels', 'types', 'areas', 'iterations'], 'actual process result');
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
  let identity: FileProof | undefined, items: FileProof | undefined;
  if (!v.existing) {
    const identityCall = await call(runtime, l.root, select(bound, 'current-user'), { org: v.scope.org }, v.scope);
    const currentUser = identityCall.value as CurrentUser;
    if (!create?.assignmentFormats?.includes(currentUser.assignment?.format)) fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'the actual create capability has no supported exact current-principal assignment mapping');
    const capture = save(l.root, 'current-user-capture', { schemaVersion: 2, kind: 'mcp-current-user-result', operation: 'current-user',
      connection: identityCall.returned.connection, callId: identityCall.id, observedAt: identityCall.returned.observedAt, complete: true, currentUser });
    identity = save(l.root, 'current-user', { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-current-user',
      observationId: randomUUID(), connection: identityCall.returned.connection, scope: identityCall.returned.scope,
      processId: process.observationId, processRevision: process.revision, observedAt: identityCall.returned.observedAt,
      complete: true, currentUser, source: { kind: 'mcp-result', operation: 'current-user', callId: identityCall.id, capture } });
    save(l.root, 'identity-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original: identityCall.original, observation: identity, capture });
  }
  const selectedId = v.existing?.id ?? v.draft?.parent?.id;
  let draft = v.draft;
  if (selectedId) {
    const read = await call(runtime, l.root, select(bound, 'items'), { org: v.scope.org, project: v.scope.project, id: selectedId }, v.scope);
    const actual = read.value as { complete: boolean; items: { id: number }[] };
    items = save(l.root, 'items', { schemaVersion: 2, runtimeCapability: 'asdf-backlog-v2', kind: 'backlog-items',
      observationId: randomUUID(), connection: read.returned.connection, scope: read.returned.scope,
      observedAt: read.returned.observedAt, source: { kind: 'mcp-result', callId: read.id }, ...actual });
    const item = actual.items.find(i => i.id === selectedId);
    if (!item) fail('ASDF_INTAKE_STALE', 'the actual selected item is absent');
    draft = v.existing ? { existing: item } : { ...v.draft, parent: item };
  }
  const source = save(l.root, 'preview', { schemaVersion: 2, kind: 'intake-preview', subject: snapshot.subject, process: processProof,
    ...(items ? { items } : {}), ...(identity ? { identity } : {}), draft });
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
  if (snapshot?.plan.mode !== 'request' || !snapshot.plan.intake) fail('ASDF_INTAKE_REQUEST', 'exact admitted preview required');
  const p = snapshot.plan.intake.preview;
  if (!['create-ado-work', 'link-ado-parent'].includes(effect.operation)) fail('ASDF_PROVIDER_CAPABILITY', `unsupported actual operation ${effect.operation}`);
  const capabilities = (await runtime.discover()).filter(c => c.connectionId === p.connection.id);
  const capability = select(capabilities, effect.operation as McpCapability['operation'], effect.target.capabilityId);
  const values = effect.operation === 'create-ado-work'
    ? { org: p.destination.org, project: p.destination.project, type: p.type, fields: effect.inputs.fields, parentId: effect.target.parentId }
    : (await linkArguments(effect, runtime, capabilities, p, refreshIdentity)).values;
  const args = argumentsFor(capability, values);
  runtime.validate?.(capability, args);
  if (p.mode === 'create') {
    const user = select(capabilities, 'current-user');
    if (refreshIdentity) {
      const preview = JSON.parse(readFileSync(verifyProof(requestLocation(effect.subject.id), effect.inputs.preview as FileProof), 'utf8'));
      const identity = JSON.parse(readFileSync(verifyProof(requestLocation(effect.subject.id), preview.identity), 'utf8'));
      verifyProof(requestLocation(effect.subject.id), identity.source.capture);
      const refreshed = await call(runtime, requestLocation(effect.subject.id).root, user, { org: p.destination.org }, p.destination);
      if (canonical(refreshed.value) !== canonical(identity.currentUser)) fail('ASDF_INTAKE_IDENTITY_BINDING', 'actual current principal/assignment changed; no provider mutation was started');
    }
  }
}
export async function providerEffectBridge(i: Invocation, reconcile: boolean, runtime: McpRuntime): Promise<FileProof> {
  const effect = i.ticket.effect!;
  if (effect.subject.kind === 'work') return providerPREffectBridge(i, reconcile, runtime);
  const l = requestLocation(effect.subject.id), snapshot = readSnapshot(l)!;
  if (snapshot.plan.mode !== 'request' || !snapshot.plan.intake) fail('ASDF_INTAKE_REQUEST', 'exact admitted preview required');
  const p = snapshot.plan.intake.preview, capabilities = (await runtime.discover()).filter(c => c.connectionId === p.connection.id);
  const previous = snapshot.effects[effect.effectId];
  if (reconcile && previous?.source) {
    const retained = JSON.parse(readFileSync(verifyProof(l, previous.source), 'utf8'));
    if (retained.result?.scopeMismatch === true) fail('ASDF_PROVIDER_SCOPE', 'the actual returned ID belongs to an unexpected connection/scope; resolve that exact captured call before any lookup or retry in the requested organization');
  }
  const operation = reconcile ? 'read-effect' : effect.operation;
  if (!['read-effect', 'create-ado-work', 'link-ado-parent'].includes(operation)) fail('ASDF_PROVIDER_CAPABILITY', `unsupported actual operation ${operation}`);
  const id = snapshot.effects[effect.effectId]?.returnedId ?? effect.target.id;
  if (reconcile && !id) fail('ASDF_ENGINE_EFFECT_PENDING', 'no returned provider ID or uniquely queryable effect identity; verify the created item before any retry');
  const capability = select(capabilities, operation as McpCapability['operation'], reconcile ? undefined : effect.target.capabilityId);
  const link = !reconcile && effect.operation === 'link-ado-parent'
    ? await linkArguments(effect, runtime, capabilities, p, false) : null;
  const values = reconcile ? { org: p.destination.org, project: p.destination.project, id }
    : effect.operation === 'create-ado-work' ? { org: p.destination.org, project: p.destination.project, type: p.type, fields: effect.inputs.fields,
      parentId: effect.target.parentId } : link!.values;
  const verifySources = () => {
    const preview = JSON.parse(readFileSync(verifyProof(l, effect.inputs.preview as FileProof), 'utf8'));
    verifyProof(l, preview.process);
    if (preview.items) verifyProof(l, preview.items);
    const identity = preview.identity ? JSON.parse(readFileSync(verifyProof(l, preview.identity), 'utf8')) : null;
    if (identity) verifyProof(l, identity.source.capture);
    return identity;
  };
  const identity = verifySources();
  if (p.mode === 'create') {
    const refreshed = await call(runtime, l.root, select(capabilities, 'current-user'), { org: p.destination.org }, p.destination);
    const current = refreshed.value as CurrentUser;
    const samePrincipal = identity && current?.scheme === identity.currentUser.scheme && current?.id === identity.currentUser.id;
    if (!samePrincipal || !reconcile && effect.operation === 'create-ado-work' && canonical(current) !== canonical(identity.currentUser)) {
      fail('ASDF_INTAKE_IDENTITY_BINDING', 'actual current principal/assignment changed; no new provider mutation was invoked');
    }
    if (!reconcile && effect.operation === 'create-ado-work' && !capability.assignmentFormats?.includes(current.assignment.format)) {
      fail('ASDF_INTAKE_IDENTITY_UNVERIFIED', 'the current create capability no longer supports the exact observed assignment token');
    }
  }
  verifySources();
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
      result: { scopeMismatch: e.code === 'ASDF_PROVIDER_SCOPE', failure: { code: e.code ?? 'ASDF_PROVIDER_NORMALIZATION', message: e.message, original } },
      source: { kind: 'provider-result', id: observationId, observedAt, complete: true } });
    save(l.root, 'effect-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original, observation: proof });
    return proof;
  }
  const result = returned.value as any;
  // The normalizer may supply an actual uncertainty envelope. Never erase an ID.
  let outcome = result?.outcome ?? 'confirmed', item = result?.outcome ? result.result : result?.item ?? result;
  const returnedId = result?.outcome ? result.returnedId ?? id : item?.id ?? id;
  if (outcome === 'confirmed' && p.mode === 'create') {
    if (canonical(identity.connection) !== canonical(returned.returned.connection)
      || canonical(result.assignedIdentity) !== canonical({ scheme: identity.currentUser.scheme, id: identity.currentUser.id })) {
      outcome = 'uncertain'; item = null;
    } else {
      // The adapter resolved the actual immutable identity reference, not its
      // display label. The preview's observed accepted token stays exact.
      item = { ...item, assignee: identity.currentUser.assignment.value, assignedToMe: true };
    }
  }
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
  const child = (childRead.value as any)?.complete === true && (childRead.value as any).items?.find((r: any) => r.id === effect.target.id);
  const parent = (parentRead.value as any)?.complete === true && (parentRead.value as any).items?.find((r: any) => r.id === effect.target.parentId);
  if (!child || !parent) fail('ASDF_PROVIDER_CAPABILITY', 'complete exact current child and parent reads are required before a relation mutation');
  const actual = parseItem(child, p.destination), actualParent = parseItem(parent, p.destination);
  matchIntakeItem(p, actual, effect.target.id, actual.parentId);
  if (actual.parentId !== null && actual.parentId !== effect.target.parentId || actualParent.type !== p.parent?.type) {
    fail('ASDF_INTAKE_PARENT', 'current relation/parent type differs from the authorized hierarchy; no link mutation was started');
  }
  const alreadyLinked = actual.parentId === effect.target.parentId
    ? { ...childRead, value: { item: actual, assignedIdentity: (childRead.value as any).assignedIdentity } } : null;
  const parentUrl = (parentRead.value as any).url;
  if (c.relationFormat === 'revision-update' && typeof parentUrl !== 'string') {
    fail('ASDF_PROVIDER_CAPABILITY', 'revision link needs the actual parent URL from the selected provider read; no URL is invented');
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
  const binding = (effect.target.binding ?? s.prTarget) as NonNullable<typeof s.prTarget>;
  if (work.delivery.mode !== 'pr' || !binding) fail('ASDF_PROVIDER_CAPABILITY', 'observe the actual PR source/target with controller pr-target before any native PR mutation');
  verifyProof(l, binding.source);
  const execution = workExecutionContext(work);
  if (binding.sourceHead !== execution.head || binding.sourceRefName !== `refs/heads/${execution.branch}`) fail('ASDF_ENGINE_EVIDENCE_STALE', 'refresh the actual native source/target before delivery');
  const capabilities = (await runtime.discover()).filter(c => c.connectionId === binding.connectionId);
  const previous = s.effects[effect.effectId];
  if (reconcile && previous?.source) {
    const raw = JSON.parse(readFileSync(verifyProof(l, previous.source), 'utf8'));
    if (raw.result?.scopeMismatch) fail('ASDF_PROVIDER_SCOPE', 'the returned PR identity belongs to a foreign scope; preserve that call instead of reading an equal ID here');
  }
  const id = previous?.returnedId ?? effect.target.prId;
  if (reconcile && (!Number.isSafeInteger(id) || Number(id) < 1)) fail('ASDF_ENGINE_EFFECT_PENDING', 'no actual returned PR ID; reconcile the original creation outcome without creating by title');
  const capability = select(capabilities, reconcile ? 'read-effect' : effect.operation as 'create-pr' | 'merge-pr');
  select(capabilities, 'read-effect');
  const values = { org: work.delivery.repository.org, project: work.delivery.repository.project, repository: binding.repositoryId,
    ...(reconcile || effect.operation === 'merge-pr' ? { id } : { sourceRef: binding.sourceRefName, targetRef: binding.targetRefName, title: work.title }) };
  return { work, l, binding, capability, values, args: argumentsFor(capability, values), id };
}
async function providerPREffectBridge(i: Invocation, reconcile: boolean, runtime: McpRuntime): Promise<FileProof> {
  const effect = i.ticket.effect!, { work, l, capability, values, id } = await prEffectArguments(effect, runtime, reconcile);
  if (work.delivery.mode !== 'pr') fail('ASDF_PROVIDER_CAPABILITY', 'actual PR delivery required');
  const scope: WatchSource = { ...work.delivery.repository, scope: { kind: 'project', areaPaths: [] } };
  let returned;
  try { returned = await call(runtime, l.root, capability, values, scope); }
  catch (error) {
    if ((error as any).code === 'ASDF_NATIVE_TOOL_NEEDED') throw error;
    const e = error as any, observedAt = new Date().toISOString(), observerId = randomUUID();
    const original = e.original ?? save(l.root, 'pr-call-failure', { schemaVersion: 2, kind: 'mcp-call-failure',
      capability, observedAt, code: e.code ?? null, message: e.message });
    const proof = save(l.root, 'pr-effect-result', { schemaVersion: 2, kind: 'effect-observation', subject: effect.subject,
      effectId: effect.effectId, operation: effect.operation, outcome: 'uncertain', returnedId: e.returnedId ?? id ?? null,
      result: { scopeMismatch: e.code === 'ASDF_PROVIDER_SCOPE', failure: { code: e.code, message: e.message, original } },
      source: { kind: 'provider-result', id: observerId, observedAt, complete: true } });
    save(l.root, 'pr-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original, observation: proof });
    return proof;
  }
  const normalized = returned.value as any, result = normalized.outcome ? normalized.result : normalized;
  const outcome = normalized.outcome ?? (effect.operation === 'merge-pr' && result?.status !== 'completed' ? 'uncertain' : 'confirmed');
  const proof = save(l.root, 'pr-effect-result', { schemaVersion: 2, kind: 'effect-observation', subject: effect.subject,
    effectId: effect.effectId, operation: effect.operation, outcome, returnedId: normalized.returnedId ?? result?.id ?? id ?? null,
    result, source: { kind: 'provider-result', id: returned.id, observedAt: returned.returned.observedAt, complete: true } });
  save(l.root, 'pr-normalization', { schemaVersion: 2, kind: 'mcp-normalization', original: returned.original, observation: proof });
  return proof;
}
