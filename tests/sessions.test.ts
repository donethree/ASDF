import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { getItem, itemPath, newItem } from '../scripts/lib/items.ts';
import { fixtureItem as setItem, fixtureStage as setItemStage } from './helpers.ts';
import { lockItem } from '../scripts/lib/lock.ts';
import { confirmBinding, readBinding, reserveBinding } from '../scripts/lib/sessions.ts';
import { newContext, newFolder } from './helpers.ts';

describe('persistent session bindings', () => {
  beforeEach(() => {
    newContext();
    newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Export ../ not a path' });
    setItemStage(42, 'new');
    lockItem(42, 'owner');
  });

  it('reserves one stable identity without changing workflow state', () => {
    const first = reserveBinding(42, 'owner');
    setItem(42, { title: 'renamed' });
    assert.deepEqual(reserveBinding(42, 'owner'), first);
    assert.match(first.sessionId, /^[a-f0-9-]{36}$/);
    assert.equal(first.provisioning, 'reserved');
    assert.equal(first.schemaVersion, 2);
    assert.equal(getItem(42).stage, 'new');
    assert.equal(readBinding(42)?.item.id, 42);
    assert.equal(confirmBinding(42, 'owner', first.sessionId).provisioning, 'confirmed');
  });

  it('does not replace a corrupt binding', () => {
    reserveBinding(42, 'owner');
    const file = join(itemPath(42)!, 'session', 'binding.json');
    writeFileSync(file, '{broken');
    assert.throws(() => reserveBinding(42, 'owner'), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), '{broken');
  });

  for (const schemaVersion of [1, 2]) {
    it(`confirms version ${schemaVersion} bindings without converting them`, () => {
      const first = reserveBinding(42, 'owner');
      const file = join(itemPath(42)!, 'session', 'binding.json');
      writeFileSync(file, JSON.stringify({ ...first, schemaVersion }));
      assert.equal(confirmBinding(42, 'owner', first.sessionId).schemaVersion, schemaVersion);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).schemaVersion, schemaVersion);
    });
  }

  it('does not interpret a JSON null binding as absent history', () => {
    reserveBinding(42, 'owner');
    const file = join(itemPath(42)!, 'session', 'binding.json');
    writeFileSync(file, 'null');
    assert.throws(() => reserveBinding(42, 'owner'), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), 'null');
  });

  it('does not overwrite unknown-version bindings during confirmation', () => {
    const first = reserveBinding(42, 'owner');
    const file = join(itemPath(42)!, 'session', 'binding.json');
    writeFileSync(file, JSON.stringify({ ...first, schemaVersion: 99 }));
    const before = readFileSync(file, 'utf8');
    assert.throws(() => confirmBinding(42, 'owner', first.sessionId), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), before);
  });

  it('rejects another item identity and another session confirmation', () => {
    const first = reserveBinding(42, 'owner');
    assert.throws(() => confirmBinding(42, 'owner', '00000000-0000-4000-8000-000000000000'), { code: 'ASDF_SESSION_STATE_INVALID' });
    const file = join(itemPath(42)!, 'session', 'binding.json');
    writeFileSync(file, JSON.stringify({ ...first, item: { ...first.item, org: 'fabrikam' } }));
    assert.throws(() => readBinding(42), { code: 'ASDF_SESSION_STATE_INVALID' });
  });

  it('preserves the same binding across changed legacy operation owners', () => {
    const first = reserveBinding(42, 'other');
    assert.deepEqual(reserveBinding(42, 'resumed'), first);
    assert.equal(readBinding(42)?.sessionId, first.sessionId);
  });

  it('rejects a session junction escaping the item', () => {
    const outside = newFolder('outside');
    symlinkSync(outside, join(itemPath(42)!, 'session'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => reserveBinding(42, 'owner'), { code: 'ASDF_ARTIFACT_PATH' });
  });

  it('rejects a directory substituted for a record', () => {
    mkdirSync(join(itemPath(42)!, 'session', 'binding.json'), { recursive: true });
    assert.throws(() => readBinding(42), { code: 'ASDF_SESSION_STATE_INVALID' });
  });
});
