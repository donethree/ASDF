// A bounded child supervisor keeps slow repository tools outside engine guards.
// It terminates only its own command tree and never changes the user's environment.
import { spawn, spawnSync } from 'node:child_process';

// Large output is trimmed, never fatal: each stream keeps its beginning and its
// end, and the command's own exit code decides the outcome.
const HEAD = 128 * 1024, TAIL = 384 * 1024;
const input = JSON.parse(process.argv[2]);
const command = input.command;
let timedOut = false, launchError: string | null = null;
const child = command.shell !== undefined
  ? spawn(command.shell, { cwd: input.cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(command.executable, command.args, { cwd: input.cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
function stop() {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}
function lane() {
  let head = Buffer.alloc(0), tail: Buffer[] = [], tailBytes = 0, omitted = 0;
  return {
    add(value: Buffer) {
      if (head.length < HEAD) {
        const room = HEAD - head.length;
        head = Buffer.concat([head, value.subarray(0, room)]);
        value = value.subarray(room);
      }
      if (!value.length) return;
      tail.push(value); tailBytes += value.length;
      while (tailBytes > TAIL) {
        const extra = tailBytes - TAIL, first = tail[0];
        if (first.length <= extra) { tail.shift(); tailBytes -= first.length; omitted += first.length; }
        else { tail[0] = first.subarray(extra); tailBytes -= extra; omitted += extra; }
      }
    },
    get omitted() { return omitted; },
    text() {
      return head.toString() + (omitted ? `\n[... ${omitted} bytes of output omitted ...]\n` : '') + Buffer.concat(tail).toString();
    },
  };
}
const out = lane(), err = lane();
child.stdout?.on('data', (data: Buffer) => out.add(data));
child.stderr?.on('data', (data: Buffer) => err.add(data));
child.on('error', e => { launchError = e.message; });
const timer = setTimeout(() => { timedOut = true; stop(); }, input.timeoutMs);
child.on('close', (exitCode, signal) => {
  clearTimeout(timer);
  process.stdout.write(JSON.stringify({ exitCode, signal, output: out.text(), error: err.text(), timedOut, overflow: false,
    truncated: out.omitted + err.omitted > 0, launchError }));
});
