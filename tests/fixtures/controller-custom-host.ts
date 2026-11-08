import { proofFixture } from '../helpers.ts';
export default {
  workers: {
    async 'team:only-intake'(i: any) {
      if (!i.context.some((c: any) => c.name === 'team:only-skill')) throw new Error('Selected skill instructions were not supplied');
      const proof = proofFixture(i.directive.context.artifactRoot, 'request.json', { schemaVersion: 2,
        kind: 'custom-intake', executedWorker: 'team:only-intake', scope: 'Only the selected custom contract.' });
      return { text: JSON.stringify({ outcome: 'complete', outputs: [proof], evidence: [], indexes: [] }) };
    },
  },
};
