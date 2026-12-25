import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { ProviderService } from '../src/main/services/providers';
import type { AppSettings } from '../src/shared/contracts';

describe('ProviderService defaults', { concurrency: 1 }, () => {
  it('status() returns a result object for the configured LM Studio endpoint', async () => {
    const getSettings = (): AppSettings => ({
      provider: 'lmstudio',
      providers: {
        lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', apiKey: '', model: 'test', contextTokens: 8192, temperature: 0, supportsVision: false },
        temuborg: { baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '', model: 'test', contextTokens: 8192, temperature: 0, supportsVision: false },
      },
      bridge: { command: '', writeEnabled: false, allowedOperations: [] },
      agent: { maxIterations: 5, maxMinutes: 5, maxToolCalls: 10, maxOutputTokens: 4096 },
      appearance: { theme: 'dark' },
      visionEnabled: false,
      onboardingComplete: true,
    });
    const svc = new ProviderService(getSettings, () => {});
    const st = await svc.status('lmstudio');
    assert.ok(st, 'status should return a result object from the service');
    assert.strictEqual(typeof st, 'object');
    assert.ok('endpoint' in st || 'kind' in st || 'detail' in st, 'result object should be a ConnectionTest shape');
  });
});
