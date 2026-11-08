import host from './provider-host.ts';
export default { provider: { ...host.provider,
  async discover() {
    return (await host.provider.discover()).map(c => c.operation === 'create-ado-work' ? { ...c, connectionId: 'other-transport' } : c);
  },
} };
