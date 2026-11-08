import host from './provider-host.ts';
export default { provider: {
  ...host.provider,
  normalize(capability: any, call: any) {
    const result = host.provider.normalize(capability, call);
    return capability.operation === 'create-ado-work'
      ? { ...result, assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'different-immutable-owner' } } : result;
  },
} };
