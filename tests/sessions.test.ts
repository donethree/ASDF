import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { it } from 'node:test';
import { join } from 'node:path';
import { readBinding, sessionPath } from '../scripts/lib/sessions.ts';
import { itemPath, newItem } from '../scripts/lib/items.ts';
import { sessionFixture } from './session-fixtures.ts';
import { newContext, newFolder } from './helpers.ts';

for (const version of [1, 2]) it(`reads version ${version} reserved/confirmed history without writes`, () => {
  const f = sessionFixture(), file = sessionPath(42, 'binding.json');
  for (const provisioning of ['reserved', 'confirmed']) {
    const bytes = JSON.stringify({ ...f.binding, schemaVersion: version, provisioning });
    writeFileSync(file, bytes);
    assert.equal(readBinding(42)?.schemaVersion, version);
    assert.equal(readBinding(42)?.provisioning, provisioning);
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
});
it('rejects malformed/unsupported bindings and escaped history without rewriting it', () => {
  const f = sessionFixture(), file = sessionPath(42, 'binding.json');
  for (const bytes of ['{broken', 'null', JSON.stringify({ ...f.binding, schemaVersion: 99 }),
    JSON.stringify({ ...f.binding, item: { ...f.binding.item, id: '42' } })]) {
    writeFileSync(file, bytes);
    assert.throws(() => readBinding(42), { code: 'ASDF_SESSION_STATE_INVALID' });
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
  newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Export' });
  symlinkSync(newFolder('outside'), join(itemPath(42)!, 'session'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readBinding(42), { code: 'ASDF_ARTIFACT_PATH' });
});
