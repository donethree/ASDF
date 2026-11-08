// Capture the original host payload without changing the person's message.
import { captureUserPrompt } from '../scripts/lib/controller.ts';
let input = '';
for await (const chunk of process.stdin) input += chunk;
try { captureUserPrompt(JSON.parse(input)); process.stdout.write('{}\n'); }
catch (error) { process.stderr.write(`ASDF could not retain this user message: ${(error as Error).message}\n`); process.exitCode = 1; }
