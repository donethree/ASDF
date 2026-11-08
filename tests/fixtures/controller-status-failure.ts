// Fail the actual derived rename after the owner commits the report.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import host from './controller-host.ts';
export default {
  ...host,
  async executeInstructions(i: any) {
    const result = await host.executeInstructions(i);
    const original = fs.renameSync;
    fs.renameSync = ((from: any, to: any) => {
      if (String(to).endsWith('status.json')) throw Object.assign(new Error(`Controlled derived status rename failure: ${from} -> ${to}`), { code: 'EPERM' });
      return original(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    return result;
  },
};
