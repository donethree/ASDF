import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { withSettingsGuard, settingsPath } from '../../scripts/lib/settings.ts';
import { runCli } from '../../scripts/lib/cli.ts';
const marker = settingsPath() + '.held';
if (process.argv[2] === 'hold') {
  withSettingsGuard(() => {
    writeFileSync(marker, 'held');
    process.stdout.write('holding\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    rmSync(marker);
  });
} else if (process.argv[2] === 'stage') {
  const file = settingsPath() + '.display.json';
  writeFileSync(file, JSON.stringify({ title: 'Updated display' }));
  const result = runCli(['item-set', '-Id', '42', '-File', file]);
  console.log(JSON.stringify({ code: result.exitCode, observedHeld: existsSync(marker) }));
} else {
  withSettingsGuard(() => console.log(JSON.stringify({ guarded: true, observedHeld: existsSync(marker) })));
}
