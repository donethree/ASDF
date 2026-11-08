// postToolUse observes general-purpose task returns; subagentStop does not.
import { captureToolResult } from '../scripts/lib/controller.ts';
let input = '';
for await (const chunk of process.stdin) input += chunk;
try {
  const captured = captureToolResult(JSON.parse(input));
  process.stdout.write(JSON.stringify(captured ? { additionalContext: `ASDF retained the actual selected result at ${captured.proof.path}. Run controller reconcile for that subject; no new worker is needed.` } : {}) + '\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ additionalContext: `ASDF could not retain the selected result: ${(error as Error).message}. Reconcile this invocation before another dispatch.` }) + '\n');
}
