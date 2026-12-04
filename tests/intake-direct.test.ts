// Direct intake: `controller start` takes every answer at once, the agent makes
// the Azure DevOps calls itself, and every reply names the next command.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { newContext, sampleConfig, proofFixture } from './helpers.ts';
import { setConfig } from '../scripts/lib/settings.ts';
import { runControllerCli, captureToolResult } from '../scripts/lib/controller.ts';
import { resolveWork } from '../scripts/lib/work.ts';
import { readIntakeCache } from '../scripts/lib/intakeCache.ts';
import { intakeContext } from '../scripts/lib/intakeContext.ts';
import { breakdownChildren } from '../scripts/lib/backlogIntake.ts';

const ENTRY = join(import.meta.dirname, '..', 'asdf.js');
async function cli(op: string, input: unknown) {
  const r = await runControllerCli([op, '-Json', JSON.stringify(input)]);
  const value = JSON.parse(r.output);
  if (r.exitCode) throw Object.assign(new Error(r.output), value);
  return value;
}
function adoContext() {
  const ctx = newContext(), config: any = sampleConfig([ctx.workspace]);
  config.orgs[0].projects[0].watchScopes = [{ kind: 'team', team: 'Blob Store' }];
  config.workItemTypes = { parent: ['Product Backlog Item'], task: ['Task', 'Bug'], feature: ['Feature'] };
  config.adoIdentity = 'jdoe@contoso.test';
  setConfig(config);
  return ctx;
}
const created = (id: number) => ({ outcome: 'confirmed', id });

it('accepts harmless extra context in a child creation list', () => {
  const plan = breakdownChildren({ team: 'Blob Store', summary: 'The approved plan', items: [
    { key: 'read', title: 'Read metadata', description: 'Read metadata without writes.', notes: 'Source-backed delivery' },
    { key: 'write', title: 'Write metadata', description: 'Use the observed metadata.', dependsOn: ['read'] },
  ] });
  assert.equal(plan.items[0].description, 'Read metadata without writes.');
  assert.equal(plan.items[0].profile, 'feature');
  assert.deepEqual(plan.items[1].dependsOn, ['read']);
});

it('starts local work in one call and records the intake stage without a worker', async () => {
  const ctx = newContext();
  const r = await cli('start', { intentId: randomUUID(), title: 'Tidy the retry helper', entry: 'Please tidy the retry helper.',
    tracking: 'local', profile: 'refactor', delivery: 'local' });
  assert.equal(r.subject.kind, 'work');
  assert.match(r.workKey, /^local:/);
  assert.equal(r.status, 'run-stage');
  assert.equal(r.directive.stageId, 'investigation');
  assert.match(r.next.command, /controller prepare -Json$/);
  const work = resolveWork(r.workKey);
  const request = JSON.parse(readFileSync(join(work.artifactRoot, 'request.json'), 'utf8'));
  assert.equal(request.entry, 'Please tidy the retry helper.');
  assert.equal(request.profile, 'refactor');
  assert.equal(readIntakeCache().lastDestination?.local, true);
  void ctx;
});

it('creates an Azure DevOps item under a chosen Feature with one confirmation and exact calls', async () => {
  const ctx = adoContext(), intentId = randomUUID();
  const asked = await cli('start', { intentId, title: 'Add region to cache key', entry: 'Cache keys need the region.', tracking: 'ado',
    profile: 'feature', workspacePath: ctx.workspace, ado: { team: 'Blob Store', parent: { id: 4100, title: 'Cache latency' } },
    featureCache: { team: 'Blob Store', items: [{ id: 4100, fields: { 'System.Title': 'Cache latency', 'System.AreaPath': 'Storage\\Blob' } }] } });
  assert.equal(asked.status, 'question');
  assert.match(asked.next.ask.prompt, /Create this Product Backlog Item in contoso\/Storage: team Blob Store\?/);
  assert.match(asked.next.ask.prompt, /Parent: 4100: Cache latency/);
  assert.match(asked.next.ask.prompt, /Assigned to: jdoe@contoso\.test/);
  assert.match(asked.next.ask.prompt, /Area: Storage\\Blob/);
  const question = asked.directive.question;
  const write = await cli('respond', { subject: asked.subject, questionId: question.id, decision: 'create', answer: 'yes' });
  assert.equal(write.status, 'ado-write');
  assert.equal(write.tool, 'ado-contoso-wit_work_item_write');
  assert.equal(write.arguments.action, 'create');
  assert.equal(write.arguments.workItemType, 'Product Backlog Item');
  const tags = write.arguments.fields.find((f: any) => f.name === 'System.Tags').value;
  assert.equal(tags, `asdf-${intentId.replace(/-/g, '').slice(0, 8)}`);
  assert.match(write.next.command, /controller report -Json$/);
  const link = await cli('report', { subject: write.subject, actionId: write.actionId, result: created(501) });
  assert.equal(link.status, 'ado-write');
  assert.equal(link.tool, 'ado-contoso-wit_work_item_link_write');
  assert.deepEqual([link.arguments.id, link.arguments.linkToId, link.arguments.linkType], [501, 4100, 'parent']);
  const done = await cli('report', { subject: link.subject, actionId: link.actionId, result: created(501) });
  assert.equal(done.workKey, 'ado:contoso:501');
  assert.equal(done.status, 'run-stage');
  const work = resolveWork('ado:contoso:501');
  assert.equal((work.repository?.identity as { name?: string } | undefined)?.name, 'Storage');
  const request = JSON.parse(readFileSync(join(work.artifactRoot, 'request.json'), 'utf8'));
  assert.deepEqual([request.ado.id, request.ado.parentId, request.entry], [501, 4100, 'Cache keys need the region.']);
  assert.equal(readIntakeCache().features?.['contoso/storage/blob store']?.items[0].title, 'Cache latency');
});

it('creates a new Feature first and puts the item under the ID that step returned', async () => {
  adoContext();
  const asked = await cli('start', { intentId: randomUUID(), title: 'Measure cache misses', tracking: 'ado', profile: 'feature',
    ado: { team: 'Blob Store', parent: { create: { title: 'Cache observability' } } } });
  assert.match(asked.next.ask.prompt, /Parent: a new Feature "Cache observability"/);
  const feature = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'create' });
  assert.equal(feature.arguments.workItemType, 'Feature');
  const item = await cli('report', { subject: feature.subject, actionId: feature.actionId, result: created(900) });
  assert.equal(item.arguments.workItemType, 'Product Backlog Item');
  const link = await cli('report', { subject: item.subject, actionId: item.actionId, result: created(901) });
  assert.deepEqual([link.arguments.id, link.arguments.linkToId], [901, 900]);
  const done = await cli('report', { subject: link.subject, actionId: link.actionId, result: created(901) });
  assert.equal(done.workKey, 'ado:contoso:901');
  const request = JSON.parse(readFileSync(join(resolveWork(done.workKey).artifactRoot, 'request.json'), 'utf8'));
  assert.equal(request.ado.parentId, 900);
});

it('publishes human-readable scope and acceptance criteria, not the intake invocation', async () => {
  adoContext();
  const entry = '/asdf:intake https://dev.azure.com/contoso/Storage/_workitems/edit/4100';
  const description = '## Scope\nInclude the region in cache keys without changing existing expiration behavior.';
  const acceptanceCriteria = '- Identical keys in different regions do not collide.';
  const asked = await cli('start', { intentId: randomUUID(), title: 'Region-aware cache', entry,
    description, acceptanceCriteria, tracking: 'ado', profile: 'feature', ado: { team: 'Blob Store', parent: { id: 4100 } } });
  assert.ok(asked.next.ask.prompt.includes(description), 'the confirmation shows the content that will be published');
  const write = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'create' });
  assert.deepEqual(write.arguments.fields.find((f: { name: string }) => f.name === 'System.Description'),
    { name: 'System.Description', value: description, format: 'Markdown' });
  assert.deepEqual(write.arguments.fields.find((f: { name: string }) => f.name === 'Microsoft.VSTS.Common.AcceptanceCriteria'),
    { name: 'Microsoft.VSTS.Common.AcceptanceCriteria', value: acceptanceCriteria, format: 'Markdown' });
  const link = await cli('report', { subject: write.subject, result: created(502) });
  const done = await cli('report', { subject: link.subject, result: created(502) });
  const request = JSON.parse(readFileSync(join(resolveWork(done.workKey).artifactRoot, 'request.json'), 'utf8'));
  assert.equal(request.scope, description);
  assert.equal(request.acceptanceCriteria, acceptanceCriteria);
  assert.equal(request.entry, entry, 'the original invocation remains provenance, not scope');
});

it('inherits a selected parent\'s iteration and assignee before unrelated team defaults', async () => {
  const ctx = newContext(), config: any = sampleConfig([ctx.workspace]);
  config.orgs[0].projects[0].watchScopes = [{ kind: 'team', team: 'Blob Store' }];
  config.workItemTypes = { parent: ['Product Backlog Item'], task: ['Task', 'Bug'], feature: ['Feature'] };
  setConfig(config);
  const asked = await cli('start', { intentId: randomUUID(), title: 'Child with inherited destination', tracking: 'ado', profile: 'feature',
    ado: { team: 'Blob Store', parent: { id: 4100, title: 'Parent', areaPath: 'Storage\\Area', iterationPath: 'Storage\\2026\\Q4', assignee: 'owner@contoso.test' } } });
  const write = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'create' });
  const fields = Object.fromEntries(write.arguments.fields.map((f: { name: string; value: unknown }) => [f.name, f.value]));
  assert.equal(fields['System.IterationPath'], 'Storage\\2026\\Q4');
  assert.equal(fields['System.AssignedTo'], 'owner@contoso.test');
  assert.equal(fields['System.Description'], 'Child with inherited destination');
});

it('approving a Feature creates its described children through intake and records their dependencies', async () => {
  const ctx = adoContext();
  const asked = await cli('start', { intentId: randomUUID(), title: 'Cache isolation', tracking: 'ado', profile: 'feature',
    workspacePath: ctx.workspace, ado: { team: 'Blob Store', existing: { id: 4100, type: 'Feature' } } });
  const selected = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'select' });
  const subject = selected.subject, work = resolveWork(selected.workKey);
  await cli('prepare', { subject, native: { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose' } });
  const document = proofFixture(work.artifactRoot, 'breakdown.md', '# Cache isolation\nRead region metadata, then use it for cache writes.\n');
  const plan = proofFixture(work.artifactRoot, 'breakdown-children.json', {
    team: 'Blob Store', assignee: 'jdoe@contoso.test', areaPath: 'Storage\\Blob', iterationPath: 'Storage\\2026\\Q4',
    items: [
      { key: 'read', title: 'Read region metadata', description: 'Read the current region without changing cache behavior.',
        acceptanceCriteria: '- Missing region is reported explicitly.', profile: 'feature', workspacePath: ctx.workspace },
      { key: 'write', title: 'Region-aware cache writes', description: 'Use the region metadata in cache keys.',
        profile: 'feature', workspacePath: ctx.workspace, dependsOn: ['read'] },
    ],
  });
  const ready = await cli('report', { subject, result: { outcome: 'complete', outputs: [document.path, plan.path] } });
  assert.equal(ready.directive.kind, 'wait', 'no child is created before approval');
  const first = await cli('respond', { subject, questionId: ready.directive.question.id, decision: 'approve', answer: 'Create these children.' });
  assert.equal(first.status, 'ado-write');
  assert.equal(first.arguments.action, 'create');
  const fields = Object.fromEntries(first.arguments.fields.map((f: { name: string; value: unknown }) => [f.name, f.value]));
  assert.equal(fields['System.Description'], 'Read the current region without changing cache behavior.');
  assert.equal(fields['System.IterationPath'], 'Storage\\2026\\Q4');
  assert.equal(fields['System.AssignedTo'], 'jdoe@contoso.test');
  const lost = await cli('run', { subject });
  assert.equal(lost.status, 'lookup', 'resuming the parent reconciles its unfinished child write');
  const linkA = await cli('report', { subject: first.subject, actionId: first.actionId, result: created(501) });
  assert.equal(linkA.arguments.linkToId, 4100);
  const second = await cli('report', { subject: linkA.subject, actionId: linkA.actionId, result: created(501) });
  assert.equal(second.status, 'ado-write');
  assert.equal(second.arguments.fields.find((f: { name: string }) => f.name === 'System.Title').value, 'Region-aware cache writes');
  const linkB = await cli('report', { subject: second.subject, actionId: second.actionId, result: created(502) });
  const complete = await cli('report', { subject: linkB.subject, actionId: linkB.actionId, result: created(502) });
  assert.equal(complete.workKey, 'ado:contoso:501', 'only the dependency-free child is selected');
  const parentState = JSON.parse(readFileSync(join(work.artifactRoot, 'state.json'), 'utf8'));
  const parentWorkflow = JSON.parse(readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.deepEqual(parentState.ado.pbis, [{ id: 501, waitsFor: [] }, { id: 502, waitsFor: [501] }]);
  assert.deepEqual(parentWorkflow.children.ids, [501, 502]);
  assert.equal(parentWorkflow.children.completed, false);
  const resumed = await cli('run', { subject });
  assert.equal(resumed.status, 'wait');
  assert.doesNotMatch(resumed.next?.say ?? '', /running worker/);
});

it('looks a lost write up by its tag instead of creating it twice, and runs it again only when it never happened', async () => {
  adoContext();
  const intentId = randomUUID();
  const asked = await cli('start', { intentId, title: 'Bound the region list', tracking: 'ado', profile: 'bugfix', ado: { team: 'Blob Store', parent: null } });
  const write = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'create' });
  assert.equal(write.arguments.workItemType, 'Bug');
  const again = await cli('run', { subject: write.subject });
  assert.equal(again.status, 'lookup');
  assert.equal(again.reads[0].tool, 'ado-contoso-wit_query');
  assert.match(again.reads[0].arguments.wiql, new RegExp(`asdf-${intentId.replace(/-/g, '').slice(0, 8)}`));
  const retried = await cli('report', { subject: write.subject, actionId: write.actionId, result: { outcome: 'not-applied' } });
  assert.equal(retried.status, 'ado-write');
  assert.notEqual(retried.actionId, write.actionId);
  const done = await cli('report', { subject: retried.subject, actionId: retried.actionId, result: created(733) });
  assert.equal(done.workKey, 'ado:contoso:733');
});

it('an approved existing child is enrolled without a create or a second confirmation', async () => {
  adoContext();
  const asked = await cli('start', { intentId: randomUUID(), title: 'Existing deliveries', tracking: 'ado', profile: 'feature',
    ado: { team: 'Blob Store', existing: { id: 4100, type: 'Feature' } } });
  const selected = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'select' });
  const subject = selected.subject, work = resolveWork(selected.workKey);
  await cli('prepare', { subject, native: { agents: ['general-purpose'], skills: [], instructionExecutor: 'general-purpose' } });
  const document = proofFixture(work.artifactRoot, 'breakdown.md', '# Deliveries\nKeep the existing readiness work.\n');
  const plan = proofFixture(work.artifactRoot, 'breakdown-children.json', { team: 'Blob Store', items: [
    { id: 503, key: 'existing', title: 'Existing readiness work', description: 'Preserve the existing scope.', dependsOn: [] },
  ] });
  const ready = await cli('report', { subject, result: { outcome: 'complete', outputs: [document.path, plan.path] } });
  const result = await cli('respond', { subject, questionId: ready.directive.question.id, decision: 'approve' });
  assert.equal(result.status, 'wait');
  assert.equal(resolveWork('ado:contoso:503').title, 'Existing readiness work');
  const snapshot = JSON.parse(readFileSync(join(work.artifactRoot, 'workflow.json'), 'utf8'));
  assert.deepEqual(snapshot.children.ids, [503]);
  assert.equal(snapshot.children.completed, false);
});

it('replaces the preview and profile when start runs again with edited answers before Create, and keeps it on a plain replay', async () => {
  adoContext();
  const intentId = randomUUID(), base = { intentId, tracking: 'ado', ado: { team: 'Blob Store', parent: null } };
  const first = await cli('start', { ...base, title: 'First title', profile: 'feature' });
  const replay = await cli('start', { ...base, title: 'First title', profile: 'feature' });
  assert.equal(replay.directive.question.id, first.directive.question.id);
  const changed = await cli('start', { ...base, title: 'Edited title', profile: 'bugfix' });
  assert.equal(changed.subject.id, first.subject.id);
  assert.match(changed.next.ask.prompt, /Create this Bug in .*\nTitle: Edited title/);
  const write = await cli('respond', { subject: changed.subject, questionId: changed.directive.question.id, decision: 'create' });
  assert.equal(write.arguments.workItemType, 'Bug');
  const done = await cli('report', { subject: write.subject, actionId: write.actionId, result: created(655) });
  assert.equal(resolveWork(done.workKey).profile, 'bugfix');
  const after = await cli('start', { ...base, title: 'Too late to edit', profile: 'feature' });
  assert.equal(after.workKey, 'ado:contoso:655');
});

it('keeps the ID an issued call returned when the tool-result hook sees it', async () => {
  adoContext();
  const asked = await cli('start', { intentId: randomUUID(), title: 'Hook keeps the ID', tracking: 'ado', profile: 'feature', ado: { team: 'Blob Store' } });
  const write = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'create' });
  assert.equal(captureToolResult({ sessionId: 's', toolName: 'some-other-tool', toolArgs: {}, toolResult: { textResultForLlm: '{"id":1}' } }), null);
  const captured = captureToolResult({ sessionId: 's', toolName: write.tool, toolArgs: write.arguments,
    toolResult: { textResultForLlm: JSON.stringify({ id: 812, fields: { 'System.Title': 'Hook keeps the ID' } }) } });
  assert.equal(captured?.kind, 'write');
  const done = await cli('report', captured!.next!.input);
  assert.equal(done.workKey, 'ado:contoso:812');
});

it('continues tracked work instead of creating it again', async () => {
  adoContext();
  const asked = await cli('start', { intentId: randomUUID(), title: 'Already tracked', tracking: 'ado', profile: 'feature', ado: { team: 'Blob Store' } });
  const write = await cli('respond', { subject: asked.subject, questionId: asked.directive.question.id, decision: 'create' });
  await cli('report', { subject: write.subject, actionId: write.actionId, result: created(640) });
  const resumed = await cli('start', { intentId: randomUUID(), title: 'Already tracked', tracking: 'ado', profile: 'feature',
    ado: { team: 'Blob Store', existing: { id: 640 } } });
  assert.equal(resumed.workKey, 'ado:contoso:640');
  assert.notEqual(resumed.status, 'question');
});

it('reports a watch timer for ended work as stopped and offers nothing to watch on unwaiting work', async () => {
  newContext();
  const started = await cli('start', { intentId: randomUUID(), title: 'Nothing to watch', tracking: 'local', profile: 'express' });
  const watch = await cli('watch', { workKey: started.workKey, operation: 'prepare' });
  assert.equal(watch.status, 'manual');
  const tick = await cli('check', { subject: started.subject, timer: { watchId: randomUUID(), generation: 3 }, signals: {} });
  assert.equal(tick.status, 'stopped');
});

it('answers help, argument errors and stdin input with the exact command', async () => {
  newContext();
  const group = await runControllerCli(['--help']);
  assert.match(group.output, /start\s+Start new work from the intake answers/);
  const one = await runControllerCli(['start', '--help']);
  assert.match(one.output, /controller start -Json '<json>'/);
  assert.match(one.output, /"intentId"/);
  const bad = await runControllerCli(['start', '-File']);
  assert.equal(bad.exitCode, 1);
  const error = JSON.parse(bad.output);
  assert.equal(error.error, 'ASDF_CONTROLLER_ARGUMENT');
  assert.match(error.expected.usage, /controller start -Json/);
  const engineHelp = spawnSync(process.execPath, [ENTRY, 'engine', 'next', '--help'], { encoding: 'utf8', env: process.env });
  assert.match(engineHelp.stdout, /engine next -Work <key> \| -Request <id>/);
  const piped = spawnSync(process.execPath, [ENTRY, 'controller', 'start', '-File', '-'], { encoding: 'utf8', env: process.env,
    input: JSON.stringify({ intentId: randomUUID(), title: 'From stdin', tracking: 'local', profile: 'express' }) });
  assert.equal(piped.status, 0, piped.stdout + piped.stderr);
  assert.match(JSON.parse(piped.stdout).workKey, /^local:/);
});

it('gives the session the intake answers it can offer without a lookup', () => {
  const ctx = adoContext();
  const known = intakeContext(join(ctx.workspace, 'src'));
  assert.deepEqual(known.profiles, ['feature', 'bugfix', 'refactor', 'express']);
  assert.equal(known.teams[0].team, 'Blob Store');
  assert.equal(known.teams[0].features, null);
  assert.equal(known.teams[0].readFeatures?.[0].tool, 'ado-contoso-wit_backlog');
  assert.equal(known.workspace?.repo, 'Storage');
  assert.equal(known.adoIdentity, 'jdoe@contoso.test');
  assert.ok(!existsSync(join(ctx.context, 'cache', 'intake.json')));
});
