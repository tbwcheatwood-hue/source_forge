import type { AppSettings, AppEvent, Workspace } from '../src/shared/contracts';

export function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    provider: 'lmstudio',
    providers: {
      lmstudio: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', model: 'fake-model', contextTokens: 8192, temperature: 0, supportsVision: false },
      temuborg: { baseUrl: 'http://127.0.0.1:2/v1', apiKey: '', model: 'fake-model', contextTokens: 8192, temperature: 0, supportsVision: false },
    },
    bridge: { command: '', writeEnabled: false, allowedOperations: [] },
    agent: { maxIterations: 5, maxMinutes: 5, maxToolCalls: 10, maxOutputTokens: 4096 },
    subagents: { enabled: true, maxConcurrent: 1, timeoutMs: 90000 },
    appearance: { theme: 'dark' },
    visionEnabled: false,
    onboardingComplete: true,
    ...overrides,
  };
}

export function makeWorkspace(dir: string, id = 'ws_test'): Workspace {
  const now = new Date().toISOString();
  return {
    id,
    name: 'Test Project',
    path: dir,
    kind: 'folder',
    hasGit: false,
    gitBranch: null,
    createdAt: now,
    lastOpenedAt: now,
  };
}

export function silentEvents(): { events: AppEvent[]; emit: (event: AppEvent) => void } {
  const events: AppEvent[] = [];
  return { events, emit: (event) => { events.push(event); } };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
