import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { inside, object } from './artifacts.ts';
import { fail } from './util.ts';

export type CliExecutable = { executable: string; prefixArgs: string[] };
export function resolveCopilotExecutable(env: NodeJS.ProcessEnv = process.env, platform = process.platform): CliExecutable {
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  for (const part of path.split(platform === 'win32' ? ';' : delimiter).filter(Boolean)) {
    const folder = part.replace(/^"|"$/g, '');
    const native = join(folder, platform === 'win32' ? 'copilot.exe' : 'copilot');
    try {
      const st = lstatSync(native);
      if (st.isFile() || st.isSymbolicLink() && statSync(native).isFile()
        || platform === 'win32' && !st.isDirectory()) return { executable: resolve(native), prefixArgs: [] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail('ASDF_CLI_UNSUPPORTED', `cannot inspect ${native}: ${(error as Error).message}`);
    }
    if (platform !== 'win32' || !existsSync(join(folder, 'copilot.cmd'))) continue;
    const pkg = join(folder, 'node_modules', '@github', 'copilot');
    try {
      const manifest = object(JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')));
      const bin = typeof manifest.bin === 'string' ? manifest.bin : object(manifest.bin).copilot;
      if (typeof bin !== 'string' || !inside(resolve(pkg), resolve(pkg, bin))) fail('ASDF_CLI_UNSUPPORTED', 'npm CLI entry escapes package');
      const entry = realpathSync.native(resolve(pkg, bin));
      if (!inside(realpathSync.native(pkg), entry) || !statSync(entry).isFile()) fail('ASDF_CLI_UNSUPPORTED', 'invalid npm CLI entry');
      return { executable: process.execPath, prefixArgs: [entry] };
    } catch (error) {
      fail('ASDF_CLI_UNSUPPORTED', `unsupported copilot launcher at ${folder}: ${(error as Error).message}`);
    }
  }
  fail('ASDF_CLI_NOT_FOUND', 'install Copilot CLI and put its executable on PATH');
}
