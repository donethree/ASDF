// Capture is observation, not permission or lifecycle admission.
import { captureWarning } from '../scripts/lib/nativeHookInput.ts';
try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { captureToolResult } = await import('../scripts/lib/controller.ts');
  const captured = captureToolResult(JSON.parse(input));
  process.stdout.write(JSON.stringify(captured ? { additionalContext: captured.kind === 'user-response'
    ? `ASDF retained the original form response at ${captured.proof.path}. It is available through controller user-captures; controller respond validates any decision.`
    : `ASDF retained the actual selected result at ${captured.proof.path}. Run controller reconcile for that subject; no new worker is needed.` } : {}) + '\n');
} catch (error) {
  captureWarning(error);
  process.stdout.write(JSON.stringify({ additionalContext: 'ASDF capture warning: automatic recording failed. The original tool result is unchanged.' }) + '\n');
}
