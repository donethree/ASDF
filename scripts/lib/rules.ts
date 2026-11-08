import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, hashContent, BUILTIN_STAGES } from './harness.ts';
import { inside, physical, stat } from './localState.ts';
import { contextPath, validateContextPath } from './settings.ts';
import { validateGitIdentity } from './localConfig.ts';
import { resolveGitWorkspace, sameGitIdentity, type GitIdentity } from './workspaces.ts';
import { refreshWork, resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import { record, bodyText, string, parseCapturedUser, parseProof, type FileProof, type EngineEvent, type WorkflowSnapshot } from './engineTypes.ts';
import { proofOf } from './verification.ts';
import { applyEngineEvent } from './engine.ts';
import { adapterEvent, captureAdapterSource } from './engineAdapters.ts';
import { readTransition, transitions, workLocation, type EngineLocation, type EngineStorageIO } from './engineStore.ts';
import type { CompiledStage } from './workflowTypes.ts';
import { stagesOf, type AdmittedEvent } from './engineTransitions.ts';
import { fail } from './util.ts';

export type RuleScope = { kind: 'org'; id: string } | { kind: 'team'; org: string; id: string } | { kind: 'repository'; repository: GitIdentity };
export interface RuleTarget { kind: 'rule-pack'; packId: string; scope: RuleScope }
export interface RuleProposal { packId: string; scope: RuleScope; stages: string[]; key: string; text: string; rationale: string; supersedes: string[]; sourceDecision: FileProof }
export interface ResolvedRule {
  id: string; key: string; text: string; scope: RuleScope; stages: string[];
  contentHash: string; source: FileProof; decision: FileProof;
}
export interface RuleResolution {
  schemaVersion: 2; rules: ResolvedRule[]; conflicts: { key: string; ruleIds: string[] }[];
  sources: FileProof[]; hash: string;
}
function invalid(reason: string): never { return fail('ASDF_RULE_INVALID', reason); }
function packId(value: unknown): string {
  const text = string(value, 'rule pack ID');
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(text)) invalid('pack IDs must be lowercase safe identifiers');
  return text;
}
export function parseRuleScope(value: unknown): RuleScope {
  const v = record(value, ['kind', 'id', 'org', 'repository'], 'rule scope');
  if (v.kind === 'repository') {
    if (v.id !== undefined || v.org !== undefined) invalid('repository scope needs only its actual Git identity');
    validateGitIdentity(v.repository);
    return { kind: v.kind, repository: v.repository };
  }
  if (!['org', 'team'].includes(v.kind) || v.repository !== undefined) invalid('unknown explicit rule scope');
  string(v.id, 'scope ID');
  if (v.kind === 'org') {
    if (v.org !== undefined) invalid('org scope needs only its ID');
    return { kind: 'org', id: v.id };
  }
  return { kind: 'team', id: v.id, org: string(v.org, 'team organization ID') };
}
export function parseRuleTarget(value: unknown): RuleTarget {
  const v = record(value, ['kind', 'packId', 'scope'], 'authorized rule target');
  if (v.kind !== 'rule-pack') invalid('shared writes are limited to a typed rule-pack target');
  return { kind: 'rule-pack', packId: packId(v.packId), scope: parseRuleScope(v.scope) };
}
function scopeKey(scope: RuleScope): unknown {
  if (scope.kind !== 'repository') return scope.kind === 'org' ? { kind: 'org', id: scope.id.toLowerCase() }
    : { kind: 'team', id: scope.id.toLowerCase(), org: scope.org.toLowerCase() };
  const r = scope.repository;
  return { kind: 'repository', repository: r.provider === 'ado' ? { provider: r.provider, org: r.org.toLowerCase(), project: r.project.toLowerCase(), name: r.name.toLowerCase() }
    : r.provider === 'github' ? { provider: r.provider, owner: r.owner.toLowerCase(), name: r.name.toLowerCase() }
    : r.provider === 'originless' ? { provider: r.provider, commonDir: r.commonDir } : r };
}
const sameScope = (a: RuleScope, b: RuleScope) => canonical(scopeKey(a)) === canonical(scopeKey(b));
export function rulePackPath(targetValue: RuleTarget): string {
  const target = parseRuleTarget(targetValue), root = physical(validateContextPath(contextPath()), 'ASDF_RULE_PATH');
  const path = resolve(root, 'rules', 'packs', `${target.packId}-${hashContent(canonical(scopeKey(target.scope)))}.json`);
  if (!inside(root, path) || physical(path, 'ASDF_RULE_PATH') !== path) invalid('rule pack path must retain its exact unlinked context target');
  return path;
}
function policy(workValue: WorkContext, reads?: Map<string, string>, absent?: Set<string>) {
  const work = refreshWork(workValue);
  if (canonical(work.repository?.identity) !== canonical(workValue.repository?.identity)) invalid('rule resolution needs the actual recorded repository identity');
  if (work.repository && !sameGitIdentity(work.repository.identity, resolveGitWorkspace(work.repository.workspacePath))) invalid('rule membership requires the current genuine repository identity');
  const path = join(physical(validateContextPath(contextPath()), 'ASDF_RULE_PATH'), 'workflow-config.json');
  if (!stat(path)) { absent?.add(path); return { work, memberships: [] as { repository: GitIdentity; scopes: RuleScope[]; packs: string[] }[], sources: [] as FileProof[] }; }
  if (physical(path, 'ASDF_RULE_PATH') !== path) invalid('rule membership configuration cannot alias another path');
  const source = proofOf(path);
  reads?.set(path, source.sha256);
  const v = record(JSON.parse(readFileSync(path, 'utf8')), ['schemaVersion', 'ruleMemberships'], 'workflow rule configuration');
  if (v.schemaVersion !== 2 || !Array.isArray(v.ruleMemberships)) invalid('use version-2 explicit ruleMemberships');
  const memberships = v.ruleMemberships.map((raw: unknown) => {
    const m = record(raw, ['repository', 'scopes', 'packs'], 'rule membership');
    validateGitIdentity(m.repository);
    if (!Array.isArray(m.scopes) || !Array.isArray(m.packs)) invalid('explicit scopes and packs are required');
    const scopes = m.scopes.map(parseRuleScope), packs = m.packs.map(packId);
    if (new Set(scopes.map((s: RuleScope) => canonical(scopeKey(s)))).size !== scopes.length || new Set(packs).size !== packs.length) invalid('duplicate membership scope/pack');
    for (const s of scopes) if (s.kind === 'repository' && !sameScope(s, { kind: 'repository', repository: m.repository })) invalid('repository membership scope differs from its genuine identity');
    return { repository: m.repository as GitIdentity, scopes, packs };
  }).filter((m: { repository: GitIdentity }) => work.repository && sameScope({ kind: 'repository', repository: m.repository }, { kind: 'repository', repository: work.repository.identity }));
  if (memberships.length > 1) invalid('conflicting explicit membership records for the same repository');
  return { work, memberships, sources: [source] };
}
function authorize(work: WorkContext, target: RuleTarget, reads?: Map<string, string>) {
  const p = policy(work, reads);
  if (!p.memberships.some(m => m.packs.includes(target.packId) && m.scopes.some((s: RuleScope) => sameScope(s, target.scope)))) invalid('unknown pack or scope; configure explicit repository/org/team membership first');
}
function proposal(value: unknown): RuleProposal {
  const v = record(value, ['packId', 'scope', 'stages', 'key', 'text', 'rationale', 'supersedes', 'sourceDecision'], 'candidate proposal');
  packId(v.packId); parseRuleScope(v.scope); string(v.key, 'rule conflict key');
  bodyText(v.text, 'exact rule content'); bodyText(v.rationale, 'rule rationale');
  parseProof(v.sourceDecision);
  if (!Array.isArray(v.stages) || !v.stages.length || new Set(v.stages).size !== v.stages.length || v.stages.some((s: unknown) => typeof s !== 'string' || !/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/.test(s))) invalid('rule stages must be exact distinct stage IDs');
  if (!Array.isArray(v.supersedes) || new Set(v.supersedes).size !== v.supersedes.length || v.supersedes.some((id: unknown) => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))) invalid('supersedes must name distinct actual rule IDs');
  return v as RuleProposal;
}
function candidatePath(work: WorkContext, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) invalid('candidate identity must be its exact SHA-256');
  return workArtifactPath(work, 'engine', 'rules', `${hash}.json`);
}
function candidate(work: WorkContext, hash: string, verify: (proof: FileProof) => void) {
  const path = candidatePath(work, hash), proof = proofOf(path);
  verify(proof);
  const v = record(JSON.parse(readFileSync(path, 'utf8')), ['schemaVersion', 'kind', 'subject', 'hash', 'proposal', 'approval', 'promotedAt'], 'rule candidate');
  if (v.schemaVersion !== 2 || v.kind !== 'rule-candidate' || v.hash !== hash || canonical(v.subject) !== canonical({ kind: 'work', key: work.key })
    || hashContent(canonical(proposal(v.proposal))) !== hash) invalid('candidate content/scope changed; its stale approval cannot apply');
  const location = workLocation(work);
  const created = readTransition(location, `candidate-${hash}`);
  if (!created || created.status !== 'committed') invalid('candidate has no engine creation authority');
  const latest = transitions(location).filter(t => t.status === 'committed').flatMap(t => t.images).filter(i => i.path === path).at(-1);
  if (!latest || latest.afterHash !== proof.sha256) invalid('candidate/approval changed outside its engine journal');
  return { value: v, path, proof };
}
function pack(target: RuleTarget, reads?: Map<string, string>, absent?: Set<string>): { path: string; value: any; proof: FileProof | null } {
  const path = rulePackPath(target);
  if (!stat(path)) { absent?.add(path); return { path, proof: null, value: { schemaVersion: 2, kind: 'rule-pack', target, rules: [], authority: null } }; }
  const proof = proofOf(path); reads?.set(path, proof.sha256);
  const v = record(JSON.parse(readFileSync(path, 'utf8')), ['schemaVersion', 'kind', 'target', 'rules', 'authority'], 'rule pack');
  if (v.schemaVersion !== 2 || v.kind !== 'rule-pack' || v.target?.packId !== target.packId
    || !sameScope(parseRuleTarget(v.target).scope, target.scope) || !Array.isArray(v.rules)) invalid('rule pack differs from its selected exact scope');
  const authority = record(v.authority, ['workKey', 'eventId'], 'rule pack authority');
  const location = workLocation(resolveWork(authority.workKey)), transition = readTransition(location, authority.eventId);
  if (!transition || transition.status !== 'committed' || !transition.images.some(i => i.path === path && i.afterHash === proof.sha256)) invalid('rule pack changed outside its engine journal');
  const ids = new Set<string>();
  for (const raw of v.rules) {
    const r = record(raw, ['id', 'key', 'text', 'stages', 'scope', 'status', 'candidateHash', 'decision', 'history', 'source'], 'standing rule');
    bodyText(r.text, 'rule content'); string(r.key, 'rule key'); parseRuleScope(r.scope); parseProof(r.decision); parseProof(r.source);
    if (!sameScope(r.scope, target.scope) || !Array.isArray(r.stages) || !Array.isArray(r.history) || !['active', 'superseded', 'revoked'].includes(r.status)
      || ids.has(r.id) || r.id !== ruleId(r as RuleProposal)) invalid('invalid or changed standing rule');
    ids.add(r.id);
    for (const p of [r.decision, r.source] as FileProof[]) {
      const context = physical(validateContextPath(contextPath()), 'ASDF_RULE_PATH');
      const actual = physical(p.path, 'ASDF_RULE_PATH');
      if (!inside(context, actual) || actual !== p.path || proofOf(actual).sha256 !== p.sha256) invalid('standing rule source/decision changed; restore its exact journal evidence');
      reads?.set(p.path, p.sha256);
    }
    const decision = JSON.parse(readFileSync(r.decision.path, 'utf8')), content = JSON.parse(readFileSync(r.source.path, 'utf8'));
    if (decision.schemaVersion !== 2 || decision.kind !== 'rule-decision' || decision.operation !== 'adopt' || decision.candidateHash !== r.candidateHash
      || content.schemaVersion !== 2 || content.kind !== 'rule-source' || content.ruleId !== r.id || content.key !== r.key || content.text !== r.text || !sameScope(content.scope, r.scope)
      || canonical(content.stages) !== canonical(r.stages) || canonical(content.decision) !== canonical(r.decision)) invalid('standing rule source does not match its exact adopted content/scope');
    parseCapturedUser(decision.source);
  }
  return { path, proof, value: v };
}
const ruleId = (p: Pick<RuleProposal, 'scope' | 'stages' | 'key' | 'text'>) => hashContent(canonical({ scope: scopeKey(p.scope), stages: [...p.stages].sort(), key: p.key, text: p.text }));
export function resolveRules(work: WorkContext, stage: Pick<CompiledStage, 'id'> | null, reads?: Map<string, string>, absent?: Set<string>): RuleResolution {
  const p = policy(work, reads, absent), rules: ResolvedRule[] = [], sources = [...p.sources];
  for (const m of p.memberships) for (const scope of m.scopes) for (const packId of m.packs) {
    const content = pack({ kind: 'rule-pack', packId, scope }, reads, absent);
    if (!content.proof) continue;
    sources.push(content.proof);
    for (const r of content.value.rules) if (r.status === 'active' && (!stage || r.stages.includes(stage.id))) rules.push({
      id: r.id, key: r.key, text: r.text, stages: r.stages, scope: r.scope, contentHash: hashContent(r.text), source: r.source, decision: r.decision,
    });
  }
  rules.sort((a, b) => ['org', 'team', 'repository'].indexOf(a.scope.kind) - ['org', 'team', 'repository'].indexOf(b.scope.kind) || a.id.localeCompare(b.id));
  const conflicts = ruleConflicts(rules);
  return { schemaVersion: 2, rules, conflicts, sources, hash: hashContent(canonical({ rules, conflicts, sources })) };
}
function ruleConflicts(rules: ResolvedRule[]): RuleResolution['conflicts'] {
  const conflicts: RuleResolution['conflicts'] = [];
  for (const key of [...new Set(rules.map(r => r.key))]) {
    const matching = rules.filter(r => r.key === key);
    if (matching.some((a, index) => matching.slice(index + 1).some(b => a.text !== b.text && a.stages.some(s => b.stages.includes(s))))) conflicts.push({ key, ruleIds: matching.map(r => r.id) });
  }
  return conflicts;
}
export function rulesForStage(resolution: RuleResolution, stageId: string): RuleResolution {
  const rules = resolution.rules.filter(r => r.stages.includes(stageId));
  const conflicts = ruleConflicts(rules);
  return { ...resolution, rules, conflicts, hash: hashContent(canonical({ rules, conflicts, sources: resolution.sources })) };
}
export function proposeRule(work: WorkContext, value: RuleProposal): { hash: string; path: string } {
  const p = proposal(value), target: RuleTarget = { kind: 'rule-pack', packId: p.packId, scope: p.scope };
  authorize(work, target);
  const hash = hashContent(canonical(p)), source = captureAdapterSource(work, { schemaVersion: 2, kind: 'rule-candidate-input', subject: { kind: 'work', key: work.key }, proposal: p, hash });
  applyEngineEvent(work, adapterEvent(work, 'rule-operation', { operation: 'candidate', candidateHash: hash, target, source }, `candidate-${hash}`));
  return { hash, path: candidatePath(work, hash) };
}
export function approveRule(work: WorkContext, hash: string, source: FileProof) {
  const c = candidate(work, hash, () => {}), target: RuleTarget = { kind: 'rule-pack', packId: c.value.proposal.packId, scope: c.value.proposal.scope };
  return applyEngineEvent(work, adapterEvent(work, 'rule-operation', { operation: 'approve', candidateHash: hash, target, source }, `rule-approve-${hash}-${source.sha256}`));
}
export function promoteRule(work: WorkContext, hash: string, storage?: EngineStorageIO) {
  const location = workLocation(work), old = readTransition(location, `rule-promote-${hash}`);
  if (old) return applyEngineEvent(work, old.event as EngineEvent, { storage });
  const c = candidate(work, hash, () => {}), target: RuleTarget = { kind: 'rule-pack', packId: c.value.proposal.packId, scope: c.value.proposal.scope };
  const event = adapterEvent(work, 'rule-operation', { operation: 'promote', candidateHash: hash, target, source: c.proof }, `rule-promote-${hash}`);
  return applyEngineEvent(work, event, { storage });
}
export function revokeRules(work: WorkContext, id: string, ruleIds: string[], source: FileProof) {
  const raw = JSON.parse(readFileSync(source.path, 'utf8')), target: RuleTarget = { kind: 'rule-pack', packId: id, scope: parseRuleScope(raw.scope) };
  return applyEngineEvent(work, adapterEvent(work, 'rule-operation', { operation: 'revoke', target, ruleIds, source }, `rule-revoke-${source.sha256}`));
}
export function refreshRules(work: WorkContext, source: FileProof) {
  return applyEngineEvent(work, adapterEvent(work, 'rules-refresh', { source }));
}
export function admitRulesRefresh(location: EngineLocation, snapshot: WorkflowSnapshot, source: FileProof, verify: (proof: FileProof) => string): RuleResolution {
  if (!location.work || Object.values(snapshot.stages).some(a => ['running', 'awaiting-input', 'awaiting-approval', 'revising'].includes(a.state))) invalid('reconcile the current worker/decision before explicitly refreshing standing guidance');
  const rules = resolveRules(location.work, null, location.readSet, location.absentPaths);
  const v = record(JSON.parse(readFileSync(verify(source), 'utf8')), ['schemaVersion', 'kind', 'subject', 'rulesHash', 'application', 'source'], 'explicit rules refresh');
  if (v.schemaVersion !== 2 || v.kind !== 'rule-refresh' || canonical(v.subject) !== canonical(snapshot.subject) || v.rulesHash !== rules.hash || v.application !== 'guidance-only') invalid('refresh must bind exact guidance content and explicitly retain the approved scope; scope changes use the design revision owner');
  parseCapturedUser(v.source);
  return rules;
}
export function admitRuleOperation(location: EngineLocation, snapshot: WorkflowSnapshot, event: Extract<EngineEvent, { kind: 'rule-operation' }>,
  at: string, verify: (proof: FileProof) => string): Partial<AdmittedEvent> {
  const work = location.work;
  if (!work) invalid('rules require a genuine work/repository identity');
  const target = parseRuleTarget(event.target);
  authorize(work, target, location.readSet);
  const raw = record(JSON.parse(readFileSync(verify(event.source), 'utf8')), event.operation === 'candidate'
    ? ['schemaVersion', 'kind', 'subject', 'proposal', 'hash'] : event.operation === 'promote'
      ? ['schemaVersion', 'kind', 'subject', 'hash', 'proposal', 'approval', 'promotedAt']
      : ['schemaVersion', 'kind', 'subject', 'operation', 'candidateHash', 'ruleIds', 'packId', 'scope', 'source'], 'rule operation source');
  if (raw.schemaVersion !== 2 || canonical(raw.subject) !== canonical(snapshot.subject)) invalid('rule source differs from the exact work');
  if (event.operation === 'candidate') {
    const p = proposal(raw.proposal), hash = hashContent(canonical(p));
    if (raw.kind !== 'rule-candidate-input' || raw.hash !== hash || event.candidateHash !== hash || p.packId !== target.packId || !sameScope(p.scope, target.scope)) invalid('candidate target/content identity mismatch');
    if (p.stages.some(id => !BUILTIN_STAGES.includes(id as any) && !stagesOf(snapshot.plan).some(s => s.id === id))) invalid('candidate names an unregistered stage');
    const correction = record(JSON.parse(readFileSync(verify(p.sourceDecision), 'utf8')), ['schemaVersion', 'kind', 'subject', 'source', 'questionId', 'targetHash', 'decision', 'answer'], 'candidate source decision');
    if (correction.schemaVersion !== 2 || !['rule-correction', 'human-decision'].includes(correction.kind) || canonical(correction.subject) !== canonical(snapshot.subject)) invalid('candidate requires its actual scoped correction/decision source');
    parseCapturedUser(correction.source);
    return { records: [{ path: candidatePath(work, hash), value: { schemaVersion: 2, kind: 'rule-candidate', subject: snapshot.subject, hash, proposal: p, approval: null, promotedAt: null } }] };
  }
  if (event.operation === 'approve' || event.operation === 'revoke') {
    if (raw.kind !== 'rule-decision' || raw.operation !== (event.operation === 'approve' ? 'adopt' : 'revoke') || raw.packId !== target.packId || !sameScope(parseRuleScope(raw.scope), target.scope)) invalid('generic code/PR approval is not explicit adoption of exact rule content/scope');
    parseCapturedUser(raw.source);
  }
  if (event.operation === 'revoke') {
    if (!Array.isArray(event.ruleIds) || !event.ruleIds.length || canonical(event.ruleIds) !== canonical(raw.ruleIds)) invalid('revocation needs its exact explicitly decided rule IDs');
    const content = pack(target, location.readSet, location.absentPaths);
    for (const id of event.ruleIds) {
      const r = content.value.rules.find((r: any) => r.id === id && r.status === 'active');
      if (!r) invalid('revocation names a missing/inactive rule');
      r.status = 'revoked'; r.history.push({ operation: 'revoke', at, source: event.source });
    }
    content.value.authority = { workKey: work.key, eventId: event.eventId };
    content.value.target = target;
    return { sharedRecords: [{ target, path: content.path, value: content.value }] };
  }
  const c = candidate(work, event.candidateHash!, proof => { verify(proof); }), p = proposal(c.value.proposal);
  verify(p.sourceDecision);
  if (p.packId !== target.packId || !sameScope(p.scope, target.scope)) invalid('candidate scope differs from the authorized shared target');
  if (event.operation === 'approve') {
    if (raw.candidateHash !== c.value.hash) invalid('decision is for different candidate content/scope');
    c.value.approval = { hash: c.value.hash, source: event.source, at: raw.source.observedAt };
    return { records: [{ path: c.path, value: c.value }] };
  }
  if (event.operation !== 'promote' || raw.kind !== 'rule-candidate' || !c.value.approval || c.value.approval.hash !== c.value.hash) invalid('candidate stays inactive until its exact recorded adoption');
  const approval = c.value.approval;
  const decision = JSON.parse(readFileSync(verify(parseProof(approval.source)), 'utf8'));
  if (decision.kind !== 'rule-decision' || decision.operation !== 'adopt' || decision.candidateHash !== c.value.hash || !sameScope(parseRuleScope(decision.scope), target.scope)) invalid('candidate changed or its approval source is stale');
  parseCapturedUser(decision.source);
  const content = pack(target, location.readSet, location.absentPaths), id = ruleId(p);
  for (const old of p.supersedes) {
    const existing = content.value.rules.find((r: any) => r.id === old && r.status === 'active');
    if (!existing) invalid('supersession must name actual active rule content in this exact pack');
    existing.status = 'superseded'; existing.history.push({ operation: 'supersede', by: id, at, source: approval.source });
  }
  const existing = content.value.rules.find((r: any) => r.id === id);
  if (existing && existing.status !== 'active') invalid('revoked/superseded content requires a new explicitly revised rule, not silent revival');
  const ruleSource = { schemaVersion: 2, kind: 'rule-source', ruleId: id, key: p.key, text: p.text, stages: p.stages, scope: p.scope, decision: approval.source };
  const sourcePath = candidatePath(work, hashContent(canonical({ ruleId: id, decision: approval.source })));
  const sourceProof = { path: sourcePath, sha256: hashContent(JSON.stringify(ruleSource, null, 2) + '\n') };
  if (!existing) content.value.rules.push({ id, key: p.key, text: p.text, stages: p.stages, scope: p.scope, status: 'active',
    candidateHash: c.value.hash, decision: approval.source, source: sourceProof, history: [{ operation: 'promote', at, source: approval.source }] });
  else existing.history.push({ operation: 'equivalent-adoption', candidateHash: c.value.hash, at, source: approval.source });
  content.value.authority = { workKey: work.key, eventId: event.eventId };
  content.value.target = target;
  c.value.promotedAt = at;
  return { records: [{ path: c.path, value: c.value }, ...(!existing ? [{ path: sourcePath, value: ruleSource }] : [])],
    sharedRecords: [{ target, path: content.path, value: content.value }] };
}
