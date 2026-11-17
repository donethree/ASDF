// Executable host boundary fixture; the controller and engine are not mocked.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { recordWorkCheckout } from '../../scripts/lib/sourceBranch.ts';
import { runBaseline } from '../../scripts/lib/sdd.ts';
import { resolveWork } from '../../scripts/lib/work.ts';
import { proofFixture, git } from '../helpers.ts';
export default {
  async executeInstructions(invocation: any) {
    const d = invocation.directive, root = d.context.artifactRoot;
    if (!invocation.context.some((c: any) => c.kind === 'instruction')) throw new Error('Required context not delivered');
    if (d.stageId === 'checkout' && !d.context.repository.checkout) {
      recordWorkCheckout(resolveWork(d.context.key), d.context.repository.workspacePath, 'Actual selected fixture source checkout');
      runBaseline(resolveWork(d.context.key), '', 'npm test', 'npm run typecheck');
    }
    if (['design-review', 'self-review'].includes(d.stageId)) {
      for (const proof of d.inputs) readFileSync(proof.path);
      return { text: JSON.stringify({ verdict: 'pass', findings: [],
        report: '# Controlled selected review\nNo unresolved findings in these exact fixture inputs.\n' }) };
    }
    // The PR gate's repair worker: keep what it was handed, then hand the PR back to its votes.
    if (d.stageId === 'pr-review') {
      proofFixture(root, 'fixture-pr-repair-context.json', { prFeedback: invocation.context.find((c: any) => c.kind === 'pr-feedback')?.text ?? null });
      return { text: JSON.stringify({ outcome: 'ready-for-approval', outputs: [], evidence: [], indexes: [] }) };
    }
    const sections: Record<string, string> = {
      scope: '## Scope\nReturn the bounded answer.\n## Acceptance criteria\nR-answer: Answer remains 42.\n',
      hld: '## Intent\nBounded answer.\n## Requirements\nR-answer.\n## Design\nKeep the answer.\n## Compatibility\nExisting callers.\n## Verification\nActual acceptance test.\n',
      'contract-requirements': '## Boundaries\nPublic answer.\n## Requirements\nPreserve 42.\n',
      'nfr-requirements': '## Requirements\nPreserve the result.\n## Sources\nExisting contract.\n',
      'contract-design': '## Design\nKeep answer.\n## Compatibility\nUnchanged.\n## Verification\nAcceptance.\n',
      'nfr-design': '## Design\nNo new mechanism.\n## Verification\nAcceptance.\n',
    };
    const outputs = d.outputs.filter((o: any) => o.type !== 'approval').map((o: any) =>
      proofFixture(root, o.relativePath, o.id === 'request' ? { schemaVersion: 2, kind: 'scoped-request', scope: 'Return 42', acceptance: ['R-answer'] }
        : o.id === 'implementation' ? { schemaVersion: 2, tasks: [1] }
        : o.id === 'plan' ? '# Plan\n## Task 1: Bounded answer\nKeep the answer and verify it.\n'
        : `# ${o.id}\n${sections[o.id] ?? 'Actual controlled stage output.\n'}`));
    const indexes = outputs.map((proof: any) => {
      const o = d.outputs.find((o: any) => o.path === proof.path);
      const entities: any[] = o.id === 'request' || o.id === 'scope' ? [{ id: 'R-answer', kind: 'requirement' }]
        : o.id === 'hld' ? [{ id: 'design:answer', kind: 'design', target: { kind: 'artifact', artifactId: o.id, ...proof } }]
        : o.id === 'plan' ? [{ id: 'task:1', kind: 'task', target: { kind: 'artifact', artifactId: o.id, ...proof } }]
        : o.id === 'implementation' ? [{ id: 'code:answer', kind: 'code', target: {} }]
        : o.id === 'analysis' ? [{ id: 'source:answer', kind: 'source', target: { kind: 'git-source',
          path: join(d.context.repository.workspacePath, 'app.js'),
          head: git('-C', d.context.repository.workspacePath, 'rev-parse', 'HEAD'),
          sha256: createHash('sha256').update(readFileSync(join(d.context.repository.workspacePath, 'app.js'))).digest('hex') } }] : [];
      if (o.id === 'implementation') {
        const hash = (name: string) => createHash('sha256').update(readFileSync(join(d.context.repository.checkout.codeRoot, name))).digest('hex');
        entities[0].target = { kind: 'code', path: join(d.context.repository.checkout.codeRoot, 'app.js'),
          sha256: hash('app.js') } as any;
        entities.push({ id: 'test:answer', kind: 'test', target: { kind: 'code',
          path: join(d.context.repository.checkout.codeRoot, 'acceptance.test.js'), sha256: hash('acceptance.test.js') } } as any);
      }
      const targets = o.id === 'verification' ? [
        ...(d.policy?.eligibility.route === 'full' ? ['design:answer', 'task:1'] : []), 'code:answer', 'test:answer',
      ] : entities.filter((e: any) => e.kind !== 'requirement').map((e: any) => e.id);
      return proofFixture(root, `evidence/index-${o.id}.json`, { schemaVersion: 2, kind: 'evidence-index', subject: d.subject,
        stageId: d.stageId, artifact: { ...proof, id: o.id, type: o.type }, entities, claims: [],
        coverage: targets.length ? [{ requirementId: 'R-answer', status: 'covered', targets, sources: [] }] : [] });
    });
    return { text: JSON.stringify({ outcome: d.stageId === 'breakdown' ? 'ready-for-approval' : 'complete',
      outputs, evidence: [], indexes, ...(d.stageId === 'implementation' ? { tasks: [1] } : {}) }) };
  },
  async review(invocation: any, request: any) {
    for (const proof of [...invocation.directive.inputs, ...request.outputs]) readFileSync(proof.path);
    if (git('-C', invocation.execution?.codeRoot ?? invocation.directive.context.repository.workspacePath, 'rev-parse', 'HEAD') !== request.head) throw new Error('Wrong review HEAD');
    return { text: JSON.stringify({ verdict: 'pass', findings: [], report: '# Controlled review\nNo unresolved findings in these exact fixture inputs.\n' }) };
  },
};
