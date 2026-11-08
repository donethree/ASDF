import host from './controller-host.ts';
import { proofFixture } from '../helpers.ts';
export default {
  ...host,
  async executeInstructions(i: any) {
    const returned = await host.executeInstructions(i), result = JSON.parse(returned.text);
    result.evidence.push(proofFixture(i.directive.context.artifactRoot, 'worker-human.json', {
      schemaVersion: 2, kind: 'human-decision', decision: 'approve', workerClaim: true,
    }));
    return { text: JSON.stringify(result) };
  },
};
