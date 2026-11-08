import host from './provider-host.ts';
export default { provider: { ...host.provider,
  async discover() { return (await host.provider.discover()).filter(c => c.operation !== 'current-user'); },
} };
