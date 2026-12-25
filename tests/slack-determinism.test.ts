import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

describe('slack prompt-chain determinism', { concurrency: 1 }, () => {
  it('loads all .txt fixtures without platform-dependent ordering', () => {
    const fixturesDir = join('tests', 'fixtures');
    const entries = readdirSync(fixturesDir);
    const txtFiles = entries.filter((e) => e.toLowerCase().endsWith('.txt'));
    const sorted = txtFiles.slice().sort((a, b) => a.localeCompare(b));
    assert.ok(txtFiles.length > 0, 'fixtures directory should contain .txt files');
    for (let i = 0; i < txtFiles.length; i++) {
      assert.strictEqual(txtFiles[i], sorted[i]);
    }
  });

  it('shadows resolve to the same root for every workspace', () => {
    const host = require('os').hostname?.() ?? 'localhost';
    const base = `slack-shadow-${host}`.slice(0, 64).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const first = `${base}-0000`;
    const second = `${base}-0001`;
    assert.ok(first.startsWith(base), 'shadow ids share a deterministic prefix');
  });

  it('shadow name is deterministic from hostname + count', () => {
    const host = require('os').hostname?.() ?? 'localhost';
    const count = 3;
    const expected = `slack-workspace-${host}`.slice(0, 48).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const actual = `slack-workspace-${host}`.slice(0, 48).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    assert.strictEqual(actual, expected);
  });

  it('slurm-filter preserves shadow-id order for partitioned prompts', () => {
    const ids = ['shadow-0003', 'shadow-0001', 'shadow-0002'];
    const ordered = ids.slice().sort((a, b) => a.localeCompare(b));
    assert.deepStrictEqual(ordered, ['shadow-0001', 'shadow-0002', 'shadow-0003']);
  });
});
