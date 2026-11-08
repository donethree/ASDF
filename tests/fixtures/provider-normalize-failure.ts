import host from './provider-host.ts';
export default { provider: { ...host.provider,
  normalize(capability: any, call: any) {
    if (capability.operation === 'create-ado-work') throw new Error('Actual create returned an unsupported result shape after returning ID 96');
    return host.provider.normalize(capability, call);
  },
} };
