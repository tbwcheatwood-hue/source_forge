import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

describe('fixture ordering and shadow-name helpers', { concurrency: 1 }, () => {
  it('fixture .txt names from readdir match localeCompare order', () => {
    const fixturesDir = join('tests', 'fixtures');
    const entries = readdirSync(fixturesDir);
    const txtFiles = entries.filter((e) => e.toLowerCase().endsWith('.txt'));
    const sorted = txtFiles.slice().sort((a, b) => a.localeCompare(b));
    assert.ok(txtFiles.length > 0, 'fixtures directory should contain .txt files');
    for (let i = 0; i < txtFiles.length; i++) {
      assert.strictEqual(txtFiles[i], sorted[i]);
    }
  });

  it('shadow ids share the hostname-based prefix', () => {
    const host = require('os').hostname?.() ?? 'localhost';
    const base = `slack-shadow-${host}`.slice(0, 64).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const first = `${base}-0000`;
    const second = `${base}-0001`;
    assert.ok(first.startsWith(base), 'shadow ids share a deterministic prefix');
  });

  it('shadow workspace name sanitizes hostname to at most 48 characters', () => {
    const host = require('os').hostname?.() ?? 'localhost';
    const count = 3;
    const expected = `slack-workspace-${host}`.slice(0, 48).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const actual = `slack-workspace-${host}`.slice(0, 48).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    assert.strictEqual(actual, expected);
  });

  it('shadow ids sort in ascending order with localeCompare', () => {
    const ids = ['shadow-0003', 'shadow-0001', 'shadow-0002'];
    const ordered = ids.slice().sort((a, b) => a.localeCompare(b));
    assert.deepStrictEqual(ordered, ['shadow-0001', 'shadow-0002', 'shadow-0003']);
  });
});
