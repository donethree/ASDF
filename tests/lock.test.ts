import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { artifactPath } from '../scripts/lib/artifacts.ts';
import { newItem } from '../scripts/lib/items.ts';
import { heartbeat, lockItem, unlockItem } from '../scripts/lib/lock.ts';
import { CLI, newContext, runCli } from './helpers.ts';

const START = new Date('2026-10-20T08:00:00Z');

describe('legacy lock compatibility', () => {
  beforeEach(() => {
    newContext();
    newItem({ org: 'contoso', project: 'Storage', id: 1, kind: 'parent', type: 'Product Backlog Item', title: 'A' });
  });

  it('does not create operation lock files', () => {
    assert.equal(lockItem(1, 'a', START).acquired, true);
    assert.equal(existsSync(artifactPath(1, '.lock')), false);
  });

  it('accepts ownerless legacy commands without acquiring or recovering ownership', () => {
    writeFileSync(artifactPath(1, '.lock'), JSON.stringify({ owner: 'old-session', heartbeatAt: START.toISOString() }));
    const before = readFileSync(artifactPath(1, '.lock'), 'utf8');
    assert.equal(runCli('lock', '-Id', '1').json.acquired, true);
    assert.equal(runCli('heartbeat', '-Id', '1').code, 0);
    assert.equal(runCli('unlock', '-Id', '1').code, 0);
    assert.equal(readFileSync(artifactPath(1, '.lock'), 'utf8'), before);
  });

  it('accepts a changed or missing operation owner without recovery', () => {
    lockItem(1, 'a', START);
    assert.equal(lockItem(1, 'b').acquired, true);
    assert.equal(heartbeat(1, 'b'), true);
    assert.equal(unlockItem(1, 'b').removed, false);
    assert.equal(heartbeat(1), true);
  });

  it('does not make competing sessions acquire exclusive ownership', async () => {
    const lock = (owner: string) => promisify(execFile)(process.execPath, [CLI, 'lock', '-Id', '1', '-Owner', owner], { env: process.env });
    const results = await Promise.all([lock('pass-1'), lock('pass-2')]);
    const winners = results.filter(({ stdout }) => JSON.parse(stdout).acquired);
    assert.equal(winners.length, 2);
  });
});
