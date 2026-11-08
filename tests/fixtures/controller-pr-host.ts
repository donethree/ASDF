// The fixture provider's PR state is persisted locally, never sent to ADO.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { proofFixture } from '../helpers.ts';
import host from './controller-host.ts';
import { resolveWork } from '../../scripts/lib/work.ts';
export default {
  ...host,
  async effect(i: any, reconcile: boolean) {
    const e = i.ticket.effect;
    if (reconcile) throw new Error('This fixture journey has no uncertain effect');
    if (!['create-pr', 'merge-pr'].includes(e.operation)) throw new Error('Wrong selected provider operation');
    const result = { provider: 'ado', repository: e.target.repository, id: 404, sourceHead: e.inputs.head,
      status: e.operation === 'create-pr' ? 'active' : 'completed', mergeCommit: e.operation === 'create-pr' ? null : e.inputs.head };
    proofFixture(i.directive.context.artifactRoot, 'fixture-pr.json', result);
    return proofFixture(i.directive.context.artifactRoot, `fixture-effect-${e.operation}.json`, { schemaVersion: 2,
      kind: 'effect-observation', subject: e.subject, effectId: e.effectId, operation: e.operation,
      outcome: 'confirmed', returnedId: 404, result, source: { kind: 'provider-result', id: `fixture-${e.operation}`,
        observedAt: new Date().toISOString(), complete: true } });
  },
  async observation(subject: any) {
    const work = resolveWork(subject.key), pr = JSON.parse(readFileSync(join(work.artifactRoot, 'fixture-pr.json'), 'utf8'));
    const snapshot = { id: 404, repository: pr.repository, head: pr.sourceHead, status: 'active', mergeCommit: null,
      reviewers: [{ id: 'actual-fixture-reviewer', vote: 10, isRequired: true }],
      policies: [{ id: 'actual-fixture-policy', status: 'approved', required: true }], build: 'succeeded', threads: [], mergeConflicts: false };
    return { original: snapshot, observation: { schemaVersion: 2, kind: 'provider-observation', subject, provider: 'ado',
      target: { repository: pr.repository, prId: 404 }, revision: 12, observedAt: new Date().toISOString(), complete: true,
      signals: { pr: snapshot } } };
  },
};
