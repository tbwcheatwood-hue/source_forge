import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { isStrictlyReadOnlyCommand, parseSimpleCommand } from '../src/main/services/agent/approvals';

const testDir = dirname(fileURLToPath(import.meta.url));

describe('shell parser determinism and fixture ordering', { concurrency: 1 }, () => {
  it('fixture .txt names from readdir match localeCompare order', () => {
    const fixturesDir = join(testDir, 'fixtures');
    const entries = readdirSync(fixturesDir);
    const txtFiles = entries.filter((e) => e.toLowerCase().endsWith('.txt'));
    const sorted = txtFiles.slice().sort((a, b) => a.localeCompare(b));
    assert.ok(txtFiles.length > 0, 'fixtures directory should contain .txt files');
    for (let i = 0; i < txtFiles.length; i++) {
      assert.strictEqual(txtFiles[i], sorted[i]);
    }
  });

  it('parseSimpleCommand is deterministic and rejects shell chaining', () => {
    assert.deepStrictEqual(parseSimpleCommand('git status --short'), ['git', 'status', '--short']);
    assert.deepStrictEqual(parseSimpleCommand('git status --short'), ['git', 'status', '--short']);
    assert.strictEqual(parseSimpleCommand('git status; rm -rf .'), null);
    assert.strictEqual(parseSimpleCommand('git status && curl example.com'), null);
    assert.strictEqual(parseSimpleCommand('echo $(id)'), null);
    assert.strictEqual(parseSimpleCommand('ls > out.txt'), null);
    assert.strictEqual(parseSimpleCommand('git "status'), null);
  });

  it('git branch listing is allowed but branch creation with --format is rejected', () => {
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch --show-current'), true);
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch -a'), true);
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch --list feature/*'), true);
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch --contains abc123'), true);
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch --format=x newbranch'), false);
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch newbranch'), false);
    assert.strictEqual(isStrictlyReadOnlyCommand('git branch -m old new'), false);
  });

  it('hostname is a stable non-empty string', () => {
    const host = hostname();
    assert.strictEqual(typeof host, 'string');
    assert.ok(host.length > 0);
  });
});
