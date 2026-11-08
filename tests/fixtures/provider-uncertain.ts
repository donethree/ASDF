import host from './provider-host.ts';
export default { provider: { ...host.provider,
  async call(capability: any, args: any, root: string) {
    const actual = await host.provider.call(capability, args, root);
    return capability.operation === 'create-ado-work'
      ? { ...actual, result: { outcome: 'uncertain', returnedId: 96, result: null } } : actual;
  },
  normalize(capability: any, call: any) {
    return capability.operation === 'create-ado-work' ? call.result : host.provider.normalize(capability, call);
  },
} };
