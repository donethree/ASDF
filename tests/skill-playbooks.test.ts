// The skills' playbooks are the commands agents run without --help. Every one
// must name a catalog command and send JSON that command accepts, every routine
// command must have a playbook, and the intake playbooks must run as written.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { newContext, sampleConfig } from './helpers.ts';
import { setConfig } from '../scripts/lib/settings.ts';
import { runControllerCli } from '../scripts/lib/controller.ts';
import { COMMANDS, commandSpec, fieldsOf } from '../scripts/lib/commandCatalog.ts';

const SKILLS = ['using-asdf', 'intake', 'controller', 'sessions', 'live-continuation'];
interface Playbook { skill: string; text: string; group: 'engine' | 'controller' | 'cli'; op: string; json: string | null }
function playbooks(): Playbook[] {
  return SKILLS.flatMap(skill => {
    const source = readFileSync(join(import.meta.dirname, '..', 'skills', skill, 'SKILL.md'), 'utf8');
    return [...source.matchAll(/`node "<root>\\asdf\.js" ([^`]+)`/g)].filter(m => !m[1].startsWith('--')).map(m => {
      const [first, second] = m[1].split(' ');
      const group = first === 'engine' || first === 'controller' ? first : 'cli';
      const json = /-Json '(.*)'$/.exec(m[1])?.[1] ?? null;
      return { skill, text: m[1], group, op: group === 'cli' ? first : second, json };
    });
  });
}
// The playbook JSON with its <placeholders> filled: a placeholder string takes
// its first listed option, a bare placeholder takes a value of its kind.
function fill(json: string, values: Record<string, unknown> = {}): any {
  const text = json.replace(/''/g, "'");
  let out = '', inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' && text[i - 1] !== '\\') inString = !inString;
    if (c === '<') {
      const end = text.indexOf('>', i), name = text.slice(i + 1, end);
      const given = Object.hasOwn(values, name) ? values[name] : undefined;
      if (inString) out += JSON.stringify(given !== undefined ? String(given) : name.includes('|') ? name.split('|')[0] : 'x').slice(1, -1);
      else out += JSON.stringify(given !== undefined ? given : name === 'subject' ? { kind: 'work', key: `local:${randomUUID()}` }
        : name.includes('|') ? JSON.parse(name.split('|')[0]) : 1);
      i = end;
      continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

it('names only catalog commands, with JSON each command accepts', () => {
  const all = playbooks();
  assert.ok(all.length > 20, `found ${all.length} playbook commands`);
  for (const p of all) {
    const spec = commandSpec(p.group, p.op);
    assert.ok(spec, `${p.skill}: ${p.text} is not a catalog command`);
    if (!p.json) continue;
    const input = fill(p.json);
    const allowed = p.group === 'controller' ? fieldsOf(p.op) : Object.keys(spec!.input ?? {});
    for (const key of Object.keys(input)) assert.ok(allowed.includes(key), `${p.skill}: ${p.op} does not take "${key}"`);
  }
});

it('has a playbook for every routine command', () => {
  const covered = new Set(playbooks().map(p => `${p.group} ${p.op}`));
  for (const c of COMMANDS.filter(c => c.routine)) assert.ok(covered.has(`${c.group} ${c.op}`), `no playbook runs ${c.group} ${c.op}`);
});

function startPlaybook(tracking: 'local' | 'ado') {
  const p = playbooks().find(p => p.skill === 'intake' && p.op === 'start' && p.json?.includes(`"tracking":"${tracking}"`));
  assert.ok(p, `the intake skill has a ${tracking} start playbook`);
  return p!;
}
async function run(op: string, input: any) {
  const r = await runControllerCli([op, '-Json', JSON.stringify(input)]);
  assert.equal(r.exitCode, 0, r.output);
  return JSON.parse(r.output);
}

it('runs the local intake playbook as written, into the main loop', async () => {
  const ctx = newContext();
  const input = fill(startPlaybook('local').json!, { 'new uuid': randomUUID(), title: 'Playbook local', ASDF_NATIVE_SESSION_START: null,
    'repository folder, for pr': ctx.workspace });
  delete input.sessionStart;
  const reply = await run('start', input);
  assert.match(reply.workKey, /^local:/);
  assert.match(reply.next.command, /asdf\.js" controller prepare -Json$/);
  const loop = playbooks().find(p => p.skill === 'controller' && p.op === 'prepare');
  assert.deepEqual(Object.keys(fill(loop!.json!)).sort(), Object.keys(reply.next.input).sort());
});

it('runs the Azure DevOps intake playbook as written, through the Create preview', async () => {
  const ctx = newContext(), config: any = sampleConfig([ctx.workspace]);
  config.orgs[0].projects[0].watchScopes = [{ kind: 'team', team: 'Blob Store' }];
  config.workItemTypes = { parent: ['Product Backlog Item'], task: ['Task', 'Bug'], feature: ['Feature'] };
  setConfig(config);
  const input = fill(startPlaybook('ado').json!, { 'new uuid': randomUUID(), title: 'Playbook ADO', ASDF_NATIVE_SESSION_START: null,
    'ASDF_INTAKE.workspace.path': ctx.workspace, team: 'Blob Store', type: 'Product Backlog Item', 'feature id': 4100 });
  delete input.sessionStart;
  const asked = await run('start', input);
  assert.equal(asked.status, 'question');
  const respond = playbooks().find(p => p.skill === 'intake' && p.op === 'respond')!;
  const write = await run('respond', fill(respond.json!, { subject: asked.subject, 'directive.question.id': asked.directive.question.id,
    'create|cancel': 'create' }));
  assert.equal(write.status, 'ado-write');
  const report = playbooks().find(p => p.skill === 'intake' && p.op === 'report')!;
  const link = await run('report', fill(report.json!, { subject: write.subject, actionId: write.actionId, 'the ID it returned': 4321 }));
  assert.equal(link.arguments.linkToId, 4100);
  const done = await run('report', fill(report.json!, { subject: link.subject, actionId: link.actionId, 'the ID it returned': 4321 }));
  assert.equal(done.workKey, 'ado:contoso:4321');
});
