// Capture is observation, not permission or lifecycle admission.
import { captureWarning } from '../scripts/lib/nativeHookInput.ts';
try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { captureToolResult } = await import('../scripts/lib/controller.ts');
  const captured = captureToolResult(JSON.parse(input));
  const context = !captured ? null
    : captured.kind === 'user-response' ? `ASDF kept the form response at ${captured.proof.path}; record the answer with controller respond.`
    : captured.kind === 'started' ? 'The ASDF worker is still running in the background. Read it with read_agent when it finishes; ASDF records its final reply then. Do not start it again.'
    : captured.kind === 'write' ? `ASDF kept what this call returned. Next: ${captured.next!.command} '${JSON.stringify(captured.next!.input)}' (add "result" only if the call failed or you are unsure it happened).`
    : `ASDF kept the worker's reply at ${captured.proof.path}. Run controller reconcile for that subject; no new worker is needed.`;
  process.stdout.write(JSON.stringify(context ? { additionalContext: context } : {}) + '\n');
} catch (error) {
  captureWarning(error);
  process.stdout.write(JSON.stringify({ additionalContext: 'ASDF capture warning: automatic recording failed. The original tool result is unchanged.' }) + '\n');
}
