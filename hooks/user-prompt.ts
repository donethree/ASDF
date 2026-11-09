// Capture the original host payload without changing the person's message.
import { captureWarning } from '../scripts/lib/nativeHookInput.ts';
try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { captureUserPrompt } = await import('../scripts/lib/controller.ts');
  captureUserPrompt(JSON.parse(input));
} catch (error) { captureWarning(error); }
process.stdout.write('{}\n');
