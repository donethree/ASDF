// sessionStart hook: injects the ASDF bootstrap (using-asdf) and its paths into every Copilot session.
// Prints exactly one JSON object and always exits 0; any failure falls back to the not-initialized text.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.ASDF_PLUGIN_ROOT || dirname(dirname(fileURLToPath(import.meta.url)));
const SETUP_COMMAND = `node "${join(root, 'asdf.js')}" --init`;
const NOT_INITIALIZED = `ASDF is not initialized. Run ${SETUP_COMMAND} manually before any ASDF work.`;

async function captureInput(): Promise<{ capture: string | null; observation: unknown } | null> {
  if (process.stdin.isTTY) return null;
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const payload = JSON.parse(input);
    const { selectedConversation, sessionStartPayload } = await import('../scripts/lib/engineNativeChat.ts');
    const { getSettings } = await import('../scripts/lib/settings.ts');
    if (!getSettings()) return null;
    sessionStartPayload(payload);
    if (!selectedConversation(payload.sessionId ?? payload.session_id)) return { capture: null, observation: payload };
    const { captureSessionStart } = await import('../scripts/lib/controller.ts');
    return { capture: captureSessionStart(payload).proof.path, observation: payload };
  } catch {
    return null;
  }
}

async function contextLine(): Promise<string> {
  try {
    const settings = await import(pathToFileURL(join(root, 'scripts', 'lib', 'settings.ts')).href);
    const current = settings.getSettings();
    return current ? `asdf-context: ${current.contextPath}` : NOT_INITIALIZED;
  } catch {
    return NOT_INITIALIZED;
  }
}

// The using-asdf skill without its frontmatter.
function bootstrap(): string {
  try {
    const skill = readFileSync(join(root, 'skills', 'using-asdf', 'SKILL.md'), 'utf8');
    return skill.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
  } catch {
    return '';
  }
}

// What intake already knows, so the first form needs no lookups.
async function intakeLine(cwd: unknown): Promise<string | null> {
  try {
    const { getSettings } = await import('../scripts/lib/settings.ts');
    if (!getSettings()) return null;
    const { intakeContext } = await import('../scripts/lib/intakeContext.ts');
    return `ASDF_INTAKE=${JSON.stringify(intakeContext(typeof cwd === 'string' && cwd ? cwd : process.cwd()))}`;
  } catch {
    return null;
  }
}

const nativeCapture = await captureInput();
const intake = await intakeLine((nativeCapture?.observation as { cwd?: unknown } | undefined)?.cwd);
const lines = [
  'ASDF is active.',
  `ASDF plugin root: ${root}`,
  `ASDF engine: node "${join(root, 'asdf.js')}"`,
  `ASDF CLI: node "${join(root, 'scripts', 'asdf.ts')}" <command> (compatibility only)`,
  `ASDF setup: ${SETUP_COMMAND} (run manually in a terminal, not as a skill)`,
  await contextLine(),
  ...(nativeCapture ? [`ASDF_NATIVE_SESSION_START=${JSON.stringify(nativeCapture.observation)}`] : []),
  ...(nativeCapture?.capture ? [`ASDF native sessionStart capture: ${nativeCapture.capture} (bind only the explicitly selected work)`] : []),
  ...(intake ? [intake] : []),
  '',
  bootstrap(),
];
process.stdout.write(JSON.stringify({ additionalContext: lines.join('\n') }) + '\n');
