import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/db';
import { decodeSettingsFromStorage, defaultSettings, deepMerge, encodeSettingsForStorage, sanitizeSettings } from '../src/main/services/settings';
import { makeSettings } from './helpers';

describe('Settings persistence', { concurrency: 1 }, () => {
  it('defaults subagents to OFF and keeps stored values across a database reopen', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-settings-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'source-forge.db');
    const encrypt = (value: string) => (value ? `enc:${Buffer.from(value).toString('base64')}` : '');
    const decrypt = (value: string) => (value.startsWith('enc:') ? Buffer.from(value.slice(4), 'base64').toString('utf8') : '');

    const first = new Store(dbPath);
    const saved = makeSettings({
      subagents: { enabled: true, maxConcurrent: 2, timeoutMs: 45000, maxSteps: 4, returnBudgetTokens: 500 },
      providers: {
        ...makeSettings().providers,
        lmstudio: { ...makeSettings().providers.lmstudio, apiKey: 'secret-key' },
      },
    });
    first.setMeta('settings', encodeSettingsForStorage(saved, encrypt));
    assert.match(first.getMeta('settings') ?? '', /enc:/, 'the API key is encrypted at rest');
    first.close();

    const second = new Store(dbPath);
    t.after(() => second.close());
    const loaded = decodeSettingsFromStorage(second.getMeta('settings'), decrypt);
    assert.ok(loaded);
    assert.equal(loaded.subagents.enabled, true);
    assert.equal(loaded.subagents.maxConcurrent, 2);
    assert.equal(loaded.subagents.maxSteps, 4);
    assert.equal(loaded.subagents.returnBudgetTokens, 500);
    assert.equal(loaded.providers.lmstudio.apiKey, 'secret-key');

    // Saving the operator toggle OFF persists too.
    second.setMeta('settings', encodeSettingsForStorage({ ...loaded, subagents: { ...loaded.subagents, enabled: false } }, encrypt));
    const reloaded = decodeSettingsFromStorage(second.getMeta('settings'), decrypt);
    assert.equal(reloaded?.subagents.enabled, false);
  });

  it('uses default settings when nothing is stored and clamps out-of-range values', () => {
    assert.equal(decodeSettingsFromStorage(null, (v) => v), null);
    assert.equal(defaultSettings().subagents.enabled, false);

    const raw = JSON.stringify({
      subagents: { enabled: 'yes', maxConcurrent: 99, timeoutMs: 1, maxSteps: 99, returnBudgetTokens: 1 },
      agent: { maxIterations: 999, maxMinutes: 0, maxToolCalls: 0, maxOutputTokens: 999999 },
      providers: { lmstudio: { contextTokens: 10, baseUrl: 'example.test/v1' } },
    });
    const sanitized = sanitizeSettings(deepMerge(defaultSettings(), JSON.parse(raw)));
    assert.equal(sanitized.subagents.enabled, true);
    assert.equal(sanitized.subagents.maxConcurrent, 3);
    assert.equal(sanitized.subagents.timeoutMs, 5000);
    assert.equal(sanitized.subagents.maxSteps, 8);
    assert.equal(sanitized.subagents.returnBudgetTokens, 200);
    assert.equal(sanitized.agent.maxIterations, 30);
    assert.equal(sanitized.agent.maxMinutes, 1);
    assert.equal(sanitized.agent.maxToolCalls, 1);
    assert.equal(sanitized.agent.maxOutputTokens, 16384);
    assert.equal(sanitized.providers.lmstudio.contextTokens, 2048);
    assert.equal(sanitized.providers.lmstudio.baseUrl, 'http://example.test/v1');
    assert.deepEqual(decodeSettingsFromStorage('{not json', (v) => v), null);
  });

  it('recovers defaults when an IPC settings patch nulls a section', () => {
    const patch = { providers: { lmstudio: null }, bridge: null, agent: null, appearance: null, subagents: null };
    const sanitized = sanitizeSettings(deepMerge(defaultSettings(), patch));
    assert.equal(sanitized.providers.lmstudio.baseUrl, 'http://127.0.0.1:1234/v1');
    assert.equal(sanitized.bridge.writeEnabled, false);
    assert.deepEqual(sanitized.bridge.allowedOperations, []);
    assert.equal(sanitized.agent.maxIterations, defaultSettings().agent.maxIterations);
    assert.equal(sanitized.appearance.theme, 'dark');
    assert.equal(sanitized.subagents.enabled, false);
  });

  it('sanitizes a patch without mutating the previous settings object', () => {
    const base = makeSettings({ subagents: { enabled: true, maxConcurrent: 9, timeoutMs: 1, maxSteps: 9, returnBudgetTokens: 1 } });
    const next = sanitizeSettings(deepMerge(base, { agent: { ...base.agent, maxIterations: 4 } }));
    assert.equal(next.subagents.maxConcurrent, 3);
    assert.equal(base.subagents.maxConcurrent, 9, 'the previous settings object stays unchanged');
    assert.notEqual(next.subagents, base.subagents);
  });
});
