import type { AppSettings, ProviderKind } from '../../shared/contracts';
import { DEFAULT_SETTINGS, SUPPORTED_OPERATIONS } from '../../shared/defaults';
import { clamp } from '../util';

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isRecord(base) || !isRecord(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isRecord(out[key]) && isRecord(value)) out[key] = deepMerge(out[key], value);
    else if (Array.isArray(value)) out[key] = value.slice();
    else out[key] = value;
  }
  return out as T;
}

/** Clamp and normalize settings so stored or patched values are always safe. */
export function sanitizeSettings(input: AppSettings): AppSettings {
  const s = input;
  const raw = s as unknown as Record<string, unknown>;
  s.provider = s.provider === 'temuborg' ? 'temuborg' : 'lmstudio';
  const rawProviders = isRecord(raw.providers) ? raw.providers : {};
  s.providers = {} as AppSettings['providers'];
  for (const kind of ['lmstudio', 'temuborg'] as ProviderKind[]) {
    const fallback = DEFAULT_SETTINGS.providers[kind];
    const incoming = isRecord(rawProviders[kind]) ? rawProviders[kind] : {};
    const p = deepMerge({ ...fallback }, incoming);
    s.providers[kind] = p;
    const baseUrl = typeof p.baseUrl === 'string' && p.baseUrl.trim() ? p.baseUrl.trim() : fallback.baseUrl;
    p.baseUrl = /^https?:\/\//i.test(baseUrl) ? baseUrl.replace(/\/+$/, '') : `http://${baseUrl.replace(/\/+$/, '')}`;
    p.apiKey = typeof p.apiKey === 'string' ? p.apiKey : '';
    p.model = typeof p.model === 'string' ? p.model : '';
    p.contextTokens = clamp(Number(p.contextTokens), 2048, 131072);
    p.temperature = Math.min(1.5, Math.max(0, Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0));
    p.supportsVision = Boolean(p.supportsVision);
  }
  const rawBridge = isRecord(raw.bridge) ? raw.bridge : {};
  s.bridge = deepMerge({ ...DEFAULT_SETTINGS.bridge, allowedOperations: [...DEFAULT_SETTINGS.bridge.allowedOperations] }, rawBridge);
  const rawAgent = isRecord(raw.agent) ? raw.agent : {};
  s.agent = deepMerge({ ...DEFAULT_SETTINGS.agent }, rawAgent);
  s.bridge.command = typeof s.bridge.command === 'string' ? s.bridge.command.trim() : '';
  s.bridge.writeEnabled = Boolean(s.bridge.writeEnabled);
  s.bridge.allowedOperations = Array.from(new Set((Array.isArray(s.bridge.allowedOperations) ? s.bridge.allowedOperations : []).filter((o) => (SUPPORTED_OPERATIONS as readonly string[]).includes(o))));
  s.agent.maxIterations = clamp(Number(s.agent.maxIterations), 1, 30);
  s.agent.maxMinutes = clamp(Number(s.agent.maxMinutes), 1, 60);
  s.agent.maxToolCalls = clamp(Number(s.agent.maxToolCalls), 1, 100);
  s.agent.maxOutputTokens = clamp(Number(s.agent.maxOutputTokens), 256, 16384);
  // Copy the section so sanitizing a patch never mutates the previous settings object.
  const rawSubagents = isRecord(raw.subagents) ? raw.subagents : {};
  s.subagents = deepMerge({ ...DEFAULT_SETTINGS.subagents }, rawSubagents);
  // Subagents are an optional enhancement. Default OFF and stay OFF unless the operator turns them on.
  s.subagents.enabled = s.subagents.enabled === undefined ? false : Boolean(s.subagents.enabled);
  s.subagents.maxConcurrent = clamp(Number(s.subagents.maxConcurrent), 1, 3);
  s.subagents.timeoutMs = clamp(Number(s.subagents.timeoutMs), 5000, 600000);
  s.subagents.maxSteps = clamp(Number(s.subagents.maxSteps ?? DEFAULT_SETTINGS.subagents.maxSteps), 1, 8);
  s.subagents.returnBudgetTokens = clamp(Number(s.subagents.returnBudgetTokens ?? DEFAULT_SETTINGS.subagents.returnBudgetTokens), 200, 4000);
  const rawAppearance = isRecord(raw.appearance) ? raw.appearance : {};
  s.appearance = deepMerge({ ...DEFAULT_SETTINGS.appearance }, rawAppearance);
  s.appearance.theme = s.appearance.theme === 'light' ? 'light' : s.appearance.theme === 'system' ? 'system' : 'dark';
  s.visionEnabled = Boolean(s.visionEnabled);
  s.onboardingComplete = Boolean(s.onboardingComplete);
  return s;
}

/** Serialize settings for storage, encrypting provider API keys with the supplied function. */
export function encodeSettingsForStorage(input: AppSettings, encrypt: (value: string) => string): string {
  const clone = JSON.parse(JSON.stringify(input)) as AppSettings;
  for (const kind of ['lmstudio', 'temuborg'] as const) {
    clone.providers[kind].apiKey = encrypt(input.providers[kind].apiKey);
  }
  return JSON.stringify(clone);
}

/** Load settings from a stored payload, decrypting API keys and applying defaults and limits. */
export function decodeSettingsFromStorage(raw: string | null, decrypt: (value: string) => string): AppSettings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { providers?: Record<string, { apiKey?: string }> };
    if (parsed?.providers) {
      for (const kind of ['lmstudio', 'temuborg'] as const) {
        const provider = parsed.providers[kind];
        if (provider && typeof provider.apiKey === 'string') provider.apiKey = decrypt(provider.apiKey);
      }
    }
    return sanitizeSettings(deepMerge(DEFAULT_SETTINGS, parsed));
  } catch {
    return null;
  }
}

/** Default settings with no stored payload. */
export function defaultSettings(): AppSettings {
  return sanitizeSettings(deepMerge(DEFAULT_SETTINGS, {}));
}
