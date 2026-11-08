import host from './provider-host.ts';
export default { provider: { ...host.provider,
  async call(capability: any, args: any, root: string) {
    const actual = await host.provider.call(capability, args, root);
    return capability.operation === 'create-ado-work' ? { ...actual,
      connection: { ...actual.connection, org: 'another-org' }, scope: { ...actual.scope, org: 'another-org' },
      result: { ...(actual.result as object), org: 'another-org' } } : actual;
  },
} };
