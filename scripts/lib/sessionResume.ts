import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { optionalJson, uuid } from './artifacts.ts';
import { contextPath } from './settings.ts';
import { canonical, hashContent } from './harness.ts';
import { inside, physical } from './localState.ts';
import { getItem, STAGES } from './itemStore.ts';
import { listRuns } from './sessions.ts';
import { getSessionStatus } from './sessionStatus.ts';
import { readWorkerClaim } from './workerLease.ts';
import { loadWorkflow } from './engine.ts';
import { resolveWork, workArtifactPath, type WorkContext } from './work.ts';
import { verifyWorkRepository } from './execution.ts';
import { resolveCopilotExecutable, type CliExecutable } from './copilotProcess.ts';
import { readLocalPRWatch } from './localPRWatch.ts';
import { fail, isObject, same } from './util.ts';

export type SessionAvailability = 'verified' | 'unverified' | 'reserved' | 'export-only' | 'unavailable' | 'unreadable';
export interface SessionAssociation {
  workKey: string; title: string; stage: string; artifactRoot: string;
  item: { id: number; org: string; project: string } | null;
  parentWorkKey: string | null; rootWorkKey: string;
  feature: { id: number; title: string } | null;
  pbi: { id: number; title: string } | null;
}
export interface SessionCatalogRow {
  selection: string; association: SessionAssociation | null;
  mode: 'persistent' | 'interactive' | 'history';
  nativeSessionId: string | null; threadId: string | null; targetId: string | null;
  availability: SessionAvailability; reason: string; cwd: string | null;
}
export interface SessionCatalog {
  schemaVersion: 2; complete: boolean; rows: SessionCatalogRow[];
  targets: { id: string; nativeSessionId: string; selections: string[] }[];
  diagnostics: { path: string; code: string; message: string }[];
}
export interface ResumeTarget { selection: string; nativeSessionId: string; cwd: string; targetId: string; workKey: string }
export type HandoffResult =
  | { status: 'command-only'; switched: false; command: string; reason: string }
  | { status: 'launched'; switched: false; nativeSessionId: string; exitCode: number }
  | { status: 'switched'; switched: true; nativeSessionId: string }
  | { status: 'failed'; switched: false; reason: string; exitCode?: number | null };
export type SessionHost =
  | { kind: 'terminal'; executable?: CliExecutable }
  | { kind: 'in-session' | 'app' }
  | { kind: 'native-action'; switch(target: ResumeTarget): Promise<{ confirmed: boolean; nativeSessionId: string }> };

function nativeHome(): string {
  return physical(resolve(process.env.COPILOT_HOME || join(homedir(), '.copilot')), 'ASDF_SESSION_NATIVE_UNAVAILABLE');
}
function nativeAvailable(id: string): boolean {
  const home = nativeHome(), root = join(home, 'session-state', id);
  if (!inside(home, physical(root, 'ASDF_SESSION_NATIVE_UNAVAILABLE'))) fail('ASDF_SESSION_NATIVE_UNAVAILABLE', 'native history path escaped the selected host home');
  const file = join(root, 'events.jsonl');
  if (!inside(root, physical(file, 'ASDF_SESSION_NATIVE_UNAVAILABLE'))) fail('ASDF_SESSION_NATIVE_UNAVAILABLE', 'native event history escaped its session directory');
  try {
    return statSync(file).isFile() && readFileSync(file).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function hostMapping(work: WorkContext): { nativeSessionId: string; threadId: string | null; cwd: string } | null {
  const v = optionalJson(workArtifactPath(work, 'session', 'host.json'));
  if (v === null) return null;
  if (!isObject(v) || v.schemaVersion !== 2 || v.kind !== 'host-session' || v.backend !== 'copilot-cli'
    || v.workKey !== work.key || !uuid(v.nativeSessionId) || !(v.threadId === null || uuid(v.threadId)) || !isObject(v.source)) {
    fail('ASDF_SESSION_MAPPING_INVALID', 'host mapping needs the supported version-2 observed native identity, separate from the ASDF thread');
  }
  const source = v.source, id = v.nativeSessionId;
  const observed = source.kind === 'sessionStart' && (source.sessionId === id || source.session_id === id)
    && (source.sessionId === undefined || source.sessionId === id) && (source.session_id === undefined || source.session_id === id)
    && ['startup', 'resume', 'new'].includes(source.source)
    || source.kind === 'environment' && source.name === 'COPILOT_AGENT_SESSION_ID' && source.value === id;
  if (!observed || typeof source.cwd !== 'string' || !source.cwd || !Number.isFinite(Date.parse(source.timestamp))) {
    fail('ASDF_SESSION_MAPPING_INVALID', 'native identity must come from a recorded sessionStart payload or COPILOT_AGENT_SESSION_ID observation');
  }
  return { nativeSessionId: id.toLowerCase(), threadId: v.threadId, cwd: source.cwd };
}
function directories(root: string): string[] {
  try { return readdirSync(root).filter(name => { const s = lstatSync(join(root, name)); return s.isDirectory() || s.isSymbolicLink(); }).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
export function getSessionCatalog(): SessionCatalog {
  const context = physical(contextPath(), 'ASDF_SESSION_CATALOG'), home = nativeHome();
  const result: SessionCatalog = { schemaVersion: 2, complete: true, rows: [], targets: [], diagnostics: [] };
  const blocked = new Set<string>();
  let uncertainRecords = false;
  const diagnose = (path: string, error: unknown) => {
    const e = error as { code?: string; message?: string };
    result.complete = false;
    result.diagnostics.push({ path, code: e.code ?? 'ASDF_SESSION_CATALOG_UNREADABLE', message: e.message ?? String(error) });
    result.rows.push({ selection: hashContent(canonical({ context, path })), association: null, mode: 'history',
      nativeSessionId: null, threadId: null, targetId: null, availability: 'unreadable', reason: e.message ?? String(error), cwd: null });
  };
  const candidates: { root: string; local: boolean; name: string }[] = [];
  try {
    for (const name of directories(context).filter(n => /^\d+-/.test(n))) candidates.push({ root: join(context, name), local: false, name });
    for (const name of directories(join(context, 'local'))) candidates.push({ root: join(context, 'local', name), local: true, name });
  } catch (error) { diagnose(context, error); }
  for (const candidate of candidates) {
    try {
      if (!inside(context, physical(candidate.root, 'ASDF_SESSION_CATALOG'))) fail('ASDF_SESSION_CATALOG', 'work history escaped the context');
      const file = join(candidate.root, candidate.local ? 'work.json' : 'state.json');
      const raw = optionalJson(file);
      if (!isObject(raw) || !STAGES.includes(raw.stage ?? raw.lifecycle?.stage)) fail('ASDF_SESSION_CATALOG', `unreadable/unsupported work record: ${file}`);
      const key = candidate.local ? `local:${candidate.name}` : `ado:${raw.org}:${raw.id}`;
      const work = resolveWork(key);
      if (work.artifactRoot !== physical(candidate.root, 'ASDF_SESSION_CATALOG')) fail('ASDF_SESSION_CATALOG', 'duplicate/colliding work identity');
      const snapshot = loadWorkflow(work).snapshot;
      const mapping = hostMapping(work);
      const status = work.ref.kind === 'ado' ? getSessionStatus(work.legacyId!) : null;
      const binding = status?.binding ?? null;
      const claim = work.ref.kind === 'ado' ? readWorkerClaim(work.legacyId!) : null;
      const runs = work.ref.kind === 'ado' ? listRuns(work.legacyId!) : [];
      if (claim) blocked.add(claim.sessionId.toLowerCase());
      for (const run of runs) if (['reserved', 'starting', 'running', 'recovery-needed'].includes(run.state)
        || run.termination === 'unknown' || run.endedAt === null) blocked.add(run.request.sessionId.toLowerCase());
      const watch = status?.liveWatch ?? null;
      const localWatch = work.ref.kind === 'local' ? readLocalPRWatch(work) : null;
      const parentWorkKey = work.ref.kind === 'ado' && raw.ado?.parentId ? `ado:${work.ref.org}:${raw.ado.parentId}`
        : raw.relations?.parent?.kind === 'local' ? `local:${raw.relations.parent.uuid}` : null;
      const related = (id: unknown) => {
        if (work.ref.kind !== 'ado' || !Number.isSafeInteger(id) || Number(id) <= 0) return null;
        try {
          const item = getItem(Number(id));
          return same(item.org, raw.org) && same(item.project, raw.project) ? item : null;
        } catch (error) { if ((error as { code?: string }).code === 'ASDF_ITEM_NOT_FOUND') return null; throw error; }
      };
      const parent = related(raw.ado?.parentId);
      const pbi = work.ref.kind === 'ado' ? raw.kind === 'parent' ? raw : raw.kind === 'task' && parent?.kind === 'parent' ? parent : null : null;
      const ancestor = pbi ? related(pbi.ado?.parentId) : parent;
      const feature = work.ref.kind === 'ado' ? raw.kind === 'feature' ? raw : ancestor?.kind === 'feature' ? ancestor : null : null;
      const association: SessionAssociation = { workKey: work.key, title: work.title, stage: work.lifecycle.stage,
        artifactRoot: work.artifactRoot, item: work.ref.kind === 'ado' ? { id: work.legacyId!, org: work.ref.org, project: raw.project } : null,
        parentWorkKey, feature: feature ? { id: feature.id, title: feature.title } : null, pbi: pbi ? { id: pbi.id, title: pbi.title } : null,
        rootWorkKey: localWatch?.rootWorkKey ?? (watch ? `ado:${work.ref.kind === 'ado' ? work.ref.org : ''}:${watch.rootItemId}`
          : feature ? `ado:${raw.org}:${feature.id}` : parentWorkKey ?? work.key) };
      const seed = { context, home, work: raw, association, snapshot, binding, mapping, watch, localWatch };
      const add = (mode: SessionCatalogRow['mode'], native: string | null, threadId: string | null, reserved = false) => {
        // Historical persistent workers used the artifact root before a repository was selected.
        const cwd = work.repository?.checkout?.codeRoot ?? work.repository?.workspacePath ?? mapping?.cwd
          ?? (mode === 'persistent' ? work.artifactRoot : null);
        const hasExport = existsSync(workArtifactPath(work, 'session', 'transcript.md'));
        const available = native ? nativeAvailable(native) : false;
        const availability: SessionAvailability = reserved ? 'reserved' : available ? 'verified'
          : hasExport ? 'export-only' : native ? 'unavailable' : 'unverified';
        const targetId = native && availability === 'verified' ? hashContent(canonical({ home, backend: 'copilot-cli', native })) : null;
        result.rows.push({ selection: hashContent(canonical({ ...seed, mode, native, threadId, cwd })), association,
          mode, nativeSessionId: native, threadId, targetId, availability, cwd,
          reason: availability === 'verified' ? 'Verified native identity and readable local event history'
            : availability === 'reserved' ? 'Reserved binding is not a confirmed native session'
            : availability === 'unverified' ? 'ASDF thread/work has no verified native session mapping'
            : 'Native history is missing/unavailable; an export is not a native resume target' });
      };
      if (binding) add('persistent', binding.sessionId.toLowerCase(), null, binding.provisioning !== 'confirmed');
      if (watch || localWatch) {
        const thread = watch?.threadId ?? localWatch?.threadId;
        if (!uuid(thread)) fail('ASDF_SESSION_CATALOG', 'invalid local watch thread identity');
        add('interactive', mapping?.threadId === thread ? mapping.nativeSessionId : null, thread);
      } else if (mapping) add('interactive', mapping.nativeSessionId, mapping.threadId);
      if (!binding && !watch && !localWatch && !mapping) add('history', null, null);
    } catch (error) { uncertainRecords = true; diagnose(candidate.root, error); }
  }
  for (const row of result.rows) if (row.nativeSessionId && (blocked.has(row.nativeSessionId) || uncertainRecords)) {
    row.reason = blocked.has(row.nativeSessionId) ? 'Active/uncertain historical worker uses this native conversation; reconcile its termination first'
      : 'Unreadable history prevents proving safe attachment; restore or inspect the diagnosed records first';
    row.targetId = null;
  }
  for (const row of result.rows) if (row.targetId && row.nativeSessionId) {
    const existing = result.targets.find(t => t.id === row.targetId);
    if (existing) existing.selections.push(row.selection);
    else result.targets.push({ id: row.targetId, nativeSessionId: row.nativeSessionId, selections: [row.selection] });
  }
  return result;
}
export function prepareResume(selection: string): ResumeTarget {
  const row = getSessionCatalog().rows.find(r => r.selection === selection);
  if (!row || !row.association) fail('ASDF_SESSION_SELECTION_STALE', 'selection is stale or unknown; select a fresh exact catalog token');
  if (/worker|safe attachment/.test(row.reason)) fail('ASDF_SESSION_ATTACHMENT_UNCERTAIN', row.reason);
  if (row.availability !== 'verified' || !row.nativeSessionId || !row.targetId || !row.cwd) fail('ASDF_SESSION_NATIVE_UNAVAILABLE', row.reason);
  const work = resolveWork(row.association.workKey);
  if (work.repository) verifyWorkRepository(work.repository, row.cwd, work.repository.checkout?.physicalPath ?? work.repository.workspacePhysicalPath);
  if (!statSync(row.cwd).isDirectory()) fail('ASDF_SESSION_NATIVE_UNAVAILABLE', 'selected native working directory is unavailable');
  return { selection, nativeSessionId: row.nativeSessionId, targetId: row.targetId, cwd: row.cwd, workKey: work.key };
}
function resumeCommand(target: ResumeTarget): string {
  const quoted = target.cwd.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''");
  return `copilot -C '${quoted}' --resume ${target.nativeSessionId}`;
}
function checkResumeCapabilities(executable: CliExecutable): void {
  const result = spawnSync(executable.executable, [...executable.prefixArgs, '--no-auto-update', '--help'],
    { encoding: 'utf8', timeout: 30_000, maxBuffer: 2 * 1024 * 1024, shell: false });
  if (result.error || result.status !== 0 || !result.stdout.includes('--resume') || !/-C\b/.test(result.stdout)) {
    fail('ASDF_CLI_UNSUPPORTED', `exact native resume capability could not be verified: ${result.error?.message ?? result.stderr}`);
  }
}
export async function handoffSession(selection: string | null, host: SessionHost): Promise<HandoffResult | 'cancelled'> {
  if (selection === null) return 'cancelled';
  try {
    let target = prepareResume(selection);
    if (host.kind === 'in-session' || host.kind === 'app' || host.kind === 'terminal' && (process.env.COPILOT_AGENT_SESSION_ID || process.env.ASDF_WORKER_REQUEST)) {
      return { status: 'command-only', switched: false, command: resumeCommand(target),
        reason: 'No supported native switch action is available here. No conversation was switched or client launched.' };
    }
    if (host.kind === 'native-action') {
      const response = await host.switch(target);
      return response.confirmed && response.nativeSessionId === target.nativeSessionId
        ? { status: 'switched', switched: true, nativeSessionId: target.nativeSessionId }
        : { status: 'failed', switched: false, reason: 'Host did not confirm the exact selected native conversation switch' };
    }
    if (host.kind !== 'terminal') fail('ASDF_CLI_UNSUPPORTED', 'unsupported session host');
    const executable = host.executable ?? resolveCopilotExecutable();
    checkResumeCapabilities(executable);
    target = prepareResume(selection);
    return await new Promise<HandoffResult>(complete => {
      const child = spawn(executable.executable, [...executable.prefixArgs, '-C', target.cwd, '--resume', target.nativeSessionId],
        { cwd: target.cwd, stdio: 'inherit', shell: false });
      child.once('error', error => complete({ status: 'failed', switched: false, reason: error.message }));
      child.once('close', (code, signal) => complete(code === 0
        ? { status: 'launched', switched: false, nativeSessionId: target.nativeSessionId, exitCode: code }
        : { status: 'failed', switched: false, exitCode: code, reason: `Interactive client exited ${code ?? signal}` }));
    });
  } catch (error) { return { status: 'failed', switched: false, reason: (error as Error).message }; }
}
export async function runSessionPicker(): Promise<{ exitCode: number; result: HandoffResult | 'cancelled' }> {
  const catalog = getSessionCatalog();
  catalog.rows.forEach((r, i) => process.stdout.write(`${i + 1}. ${r.association?.title ?? 'Unreadable work'} — ${r.availability}: ${r.reason}\n`));
  if (!catalog.rows.length) process.stdout.write('No recorded work/session associations.\n');
  process.stdout.write('Choose a row (or :cancel): ');
  // Read one byte at a time: readline may consume input intended for the
  // inherited interactive client when selection and that input arrive together.
  const byte = Buffer.alloc(1), bytes: number[] = [];
  while (true) {
    const size = readSync(0, byte, 0, 1, null);
    if (!size || byte[0] === 10) break;
    bytes.push(byte[0]);
    if (bytes.length > 1024) fail('ASDF_SESSION_SELECTION_STALE', 'selection input is too long');
  }
  const answer = Buffer.from(bytes).toString('utf8').trim();
  if (!answer || answer === ':cancel' || answer === 'cancel') return { exitCode: 130, result: 'cancelled' };
  const index = /^[1-9]\d*$/.test(answer) ? Number(answer) - 1 : -1;
  if (!Number.isSafeInteger(index) || !catalog.rows[index]) fail('ASDF_SESSION_SELECTION_STALE', 'select an available row from this catalog');
  const result = await handoffSession(catalog.rows[index].selection, { kind: 'terminal' });
  return { exitCode: result === 'cancelled' ? 130 : result.status === 'failed' ? 1 : 0, result };
}
