import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { newContext } from './helpers.ts';
import { loadSetup, prepareSetupSave, saveSetup } from '../scripts/lib/setupState.ts';

it('offline setup neither creates, validates nor reads old phase templates, including malformed JSON', () => {
  const ctx = newContext();
  const file = join(ctx.context, 'custom-instructions', 'org-contoso', 'project-storage', 'repo-storage', 'instructions.json');
  for (const bytes of [null, '{malformed old phases', '{"schemaVersion":99,"phases":"wrong"}']) {
    if (bytes !== null) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); }
    const loaded = loadSetup({ settingsFile: ctx.settings, mcpFile: join(dirname(ctx.settings), 'mcp.json'),
      copilotSettingsFile: join(dirname(ctx.settings), 'copilot.json') });
    const plan = prepareSetupSave(loaded);
    assert.equal(plan.loaded.snapshots.some(s => s.path === file), false);
    assert.equal(plan.writes.some(s => s.path === file), false);
    saveSetup(plan);
    assert.equal(existsSync(file), bytes !== null);
    if (bytes !== null) assert.equal(readFileSync(file, 'utf8'), bytes);
  }
});
