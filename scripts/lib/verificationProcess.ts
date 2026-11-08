// A bounded child supervisor keeps slow repository tools outside engine guards.
// It terminates only its own command tree and never changes the user's environment.
import { spawn, spawnSync } from 'node:child_process';

const MAX_OUTPUT = 1024 * 1024;
const input = JSON.parse(process.argv[2]);
const command = input.command;
let output = '', error = '', timedOut = false, overflow = false, launchError: string | null = null;
const child = command.shell !== undefined
  ? spawn(command.shell, { cwd: input.cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(command.executable, command.args, { cwd: input.cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
function stop() {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}
function collect(value: Buffer, lane: 'out' | 'err') {
  if (overflow) return;
  if (Buffer.byteLength(output) + Buffer.byteLength(error) + value.length > MAX_OUTPUT) {
    overflow = true; stop(); return;
  }
  if (lane === 'out') output += value.toString(); else error += value.toString();
}
child.stdout?.on('data', data => collect(data, 'out'));
child.stderr?.on('data', data => collect(data, 'err'));
child.on('error', e => { launchError = e.message; });
const timer = setTimeout(() => { timedOut = true; stop(); }, input.timeoutMs);
child.on('close', (exitCode, signal) => {
  clearTimeout(timer);
  process.stdout.write(JSON.stringify({ exitCode, signal, output, error, timedOut, overflow, launchError }));
});
