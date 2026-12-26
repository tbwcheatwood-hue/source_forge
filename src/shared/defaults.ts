import type { AppSettings } from './contracts';

export const DEFAULT_LM_STUDIO_URL = 'http://127.0.0.1:1234/v1';
export const DEFAULT_TEMU_BORG_URL = 'http://127.0.0.1:8080/v1';

export const DEFAULT_SETTINGS: AppSettings = {
  provider: 'lmstudio',
  providers: {
    lmstudio: {
      baseUrl: DEFAULT_LM_STUDIO_URL,
      apiKey: '',
      model: '',
      contextTokens: 8192,
      temperature: 0,
      supportsVision: false,
    },
    temuborg: {
      baseUrl: DEFAULT_TEMU_BORG_URL,
      apiKey: '',
      model: '',
      contextTokens: 8192,
      temperature: 0,
      supportsVision: false,
    },
  },
  bridge: {
    command: '',
    writeEnabled: false,
    allowedOperations: [],
  },
  agent: {
    maxIterations: 10,
    maxMinutes: 12,
    maxToolCalls: 36,
    maxOutputTokens: 2048,
  },
  subagents: {
    enabled: false,
    maxConcurrent: 1,
    timeoutMs: 90000,
    maxSteps: 6,
    returnBudgetTokens: 700,
  },
  appearance: { theme: 'dark' },
  visionEnabled: false,
  onboardingComplete: false,
};

export const SUPPORTED_OPERATIONS = ['lint', 'format_check', 'type_check', 'test', 'build'] as const;

export function providerLabel(kind: keyof typeof DEFAULT_SETTINGS.providers): string {
  return kind === 'lmstudio' ? 'LM Studio' : 'Temu Borg';
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}
