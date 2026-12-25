import type {
  AppSettings,
  ConnectionTest,
  ModelCapabilities,
  ModelInfo,
  ProviderConfig,
  ProviderKind,
  ProviderModels,
} from '../../shared/contracts';
import { isLoopbackUrl, providerLabel } from '../../shared/defaults';
import { nowIso } from '../util';

export interface LlmTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | LlmContentPart[] | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamResult {
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
  usage?: Record<string, unknown>;
}

export class ProviderError extends Error {
  code: string;
  constructor(message: string, code = 'PROVIDER_ERROR') {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
  }
}

function normalizeBase(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) trimmed = `http://${trimmed}`;
  return trimmed;
}

function headers(cfg: ProviderConfig): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (cfg.apiKey.trim()) h.Authorization = `Bearer ${cfg.apiKey.trim()}`;
  return h;
}

function timeoutSignal(ms: number, outer?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([timeout, outer]) : timeout;
}

function explainFetchError(err: unknown, kind: ProviderKind, base: string): ProviderError {
  if (err instanceof ProviderError) return err;
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  const label = providerLabel(kind);
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new ProviderError(`${label} did not answer before the request timed out. The model may still be loading.`, 'TIMEOUT');
  }
  const code = e?.cause?.code ?? '';
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return new ProviderError(
      `Cannot reach ${label} at ${base}. Start ${label} and make sure its OpenAI-compatible server is enabled. (${code})`,
      'UNREACHABLE',
    );
  }
  return new ProviderError(`${label} request failed: ${e?.message ?? String(err)}`, 'PROVIDER_ERROR');
}

function explainHttpError(kind: ProviderKind, status: number, body: string, base: string): ProviderError {
  let detail = body.slice(0, 400).replace(/\s+/g, ' ').trim();
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string };
    detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? detail;
  } catch {
    /* keep raw short body */
  }
  const label = providerLabel(kind);
  if (status === 401 || status === 403) {
    return new ProviderError(`${label} rejected the credentials (HTTP ${status}). Check the API key in Settings. ${detail}`, 'AUTH');
  }
  if (status === 404) {
    return new ProviderError(`${label} returned HTTP 404 for ${base}. Check the endpoint and model id. ${detail}`, 'NOT_FOUND');
  }
  if (status === 400 && /context|token/i.test(detail)) {
    return new ProviderError(`${label} rejected the request because it exceeded the model context window. Lower the context budget or shorten the task. ${detail}`, 'CONTEXT');
  }
  if (status === 503 || /loading/i.test(detail)) {
    return new ProviderError(`${label} cannot serve the model right now (HTTP ${status}). It may still be loading. ${detail}`, 'UNAVAILABLE');
  }
  return new ProviderError(`${label} returned HTTP ${status}: ${detail || 'no error detail'}`, 'HTTP_ERROR');
}

export class ProviderService {
  constructor(
    private getSettings: () => AppSettings,
    private onCapabilities?: (cap: ModelCapabilities) => void,
  ) {}

  private cfg(kind: ProviderKind, modelOverride?: string): ProviderConfig {
    const base = this.getSettings().providers[kind];
    return { ...base, model: modelOverride ?? base.model };
  }

  async status(kind: ProviderKind, cfgOverride?: ProviderConfig): Promise<ConnectionTest> {
    const cfg = cfgOverride ? { ...this.cfg(kind), ...cfgOverride } : this.cfg(kind);
    const base = normalizeBase(cfg.baseUrl);
    const t0 = Date.now();
    const localRoute: ConnectionTest['localRoute'] = isLoopbackUrl(base) ? (kind === 'lmstudio' ? 'local' : 'loopback-gateway') : 'remote';
    let detail = '';
    try {
      if (kind === 'temuborg' && isLoopbackUrl(base)) {
        try {
          const healthRes = await fetch(new URL('/health', base).toString(), { signal: timeoutSignal(2500) });
          if (healthRes.ok) {
            const health = (await healthRes.json()) as { inference_backend?: { url?: string; status?: string } };
            const backend = health.inference_backend;
            if (backend?.url) {
              detail = `Gateway reports inference backend ${backend.url} (${backend.status ?? 'unknown'}).`;
              if (!isLoopbackUrl(backend.url)) {
                // A loopback gateway can still route to another machine; never claim local inference.
                return await this.finishStatus(kind, cfg, base, localRoute, t0, true, `Loopback gateway at ${base}, but its inference backend is ${backend.url}.`);
              }
              if (backend.url.replace(/\/+$/, '') !== base.replace(/\/+$/, '')) {
                detail += ' Model routing stays behind the gateway.';
              }
            }
          }
        } catch {
          /* /health is optional; /v1/models is authoritative */
        }
      }
      const res = await fetch(`${base}/models`, { headers: headers(cfg), signal: timeoutSignal(5000) });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const error = explainHttpError(kind, res.status, body, base);
        return {
          kind, ok: false, reachable: true, endpoint: base, localRoute, latencyMs: Date.now() - t0,
          error: error.message, detail: detail || 'Endpoint answered, but model listing failed.', checkedAt: nowIso(),
        };
      }
      const payload = (await res.json()) as { data?: unknown[] };
      const count = Array.isArray(payload.data) ? payload.data.length : 0;
      return await this.finishStatus(kind, cfg, base, localRoute, t0, true, `${count} model${count === 1 ? '' : 's'} listed. ${detail}`.trim());
    } catch (err) {
      const error = explainFetchError(err, kind, base);
      return {
        kind, ok: false, reachable: false, endpoint: base, localRoute, latencyMs: Date.now() - t0,
        error: error.message, detail: 'No connection could be established.', checkedAt: nowIso(),
      };
    }
  }

  private async finishStatus(
    kind: ProviderKind, cfg: ProviderConfig, base: string, localRoute: ConnectionTest['localRoute'], t0: number, ok: boolean, detail: string,
  ): Promise<ConnectionTest> {
    return { kind, ok, reachable: true, endpoint: base, localRoute, latencyMs: Date.now() - t0, error: null, detail, checkedAt: nowIso() };
  }

  async listModels(kind: ProviderKind, cfgOverride?: ProviderConfig): Promise<ProviderModels> {
    const cfg = cfgOverride ? { ...this.cfg(kind), ...cfgOverride } : this.cfg(kind);
    const base = normalizeBase(cfg.baseUrl);
    try {
      const res = await fetch(`${base}/models`, { headers: headers(cfg), signal: timeoutSignal(8000) });
      const body = await res.text();
      if (!res.ok) throw explainHttpError(kind, res.status, body, base);
      const payload = JSON.parse(body) as { data?: { id?: string; owned_by?: string }[] };
      const models: ModelInfo[] = (payload.data ?? []).filter((m) => m && typeof m.id === 'string').map((m) => ({ id: String(m.id), ownedBy: m.owned_by }));
      if (kind === 'lmstudio') {
        try {
          const nativeUrl = new URL('/api/v0/models', base).toString();
          const native = await fetch(nativeUrl, { headers: headers(cfg), signal: timeoutSignal(3000) });
          if (native.ok) {
            const meta = (await native.json()) as { data?: { id?: string; state?: string; type?: string; capabilities?: string[]; max_context_length?: number; loaded_context_length?: number }[] };
            const byId = new Map((meta.data ?? []).map((m) => [m.id ?? '', m]));
            for (const model of models) {
              const extra = byId.get(model.id);
              if (extra) {
                model.state = extra.state;
                model.type = extra.type;
                model.capabilities = extra.capabilities;
                model.contextLength = extra.loaded_context_length ?? extra.max_context_length;
              }
            }
          }
        } catch {
          /* metadata is an enhancement, not required for listing */
        }
      }
      return { kind, ok: true, endpoint: base, models, error: null };
    } catch (err) {
      const error = explainFetchError(err, kind, base);
      return { kind, ok: false, endpoint: base, models: [], error: error.message };
    }
  }

  private async postChat(
    kind: ProviderKind, cfg: ProviderConfig, body: Record<string, unknown>, signal: AbortSignal,
  ): Promise<Response> {
    const base = normalizeBase(cfg.baseUrl);
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: headers(cfg),
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw explainHttpError(kind, res.status, text, base);
      }
      return res;
    } catch (err) {
      throw explainFetchError(err, kind, base);
    }
  }

  async chatComplete(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[], opts: { maxTokens?: number; timeoutMs?: number; toolChoice?: 'auto' | 'none' } = {},
  ): Promise<StreamResult> {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      stream: false,
      temperature: cfg.temperature,
      max_tokens: opts.maxTokens ?? 512,
    };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = opts.toolChoice ?? 'auto';
    }
    const res = await this.postChat(kind, cfg, body, timeoutSignal(opts.timeoutMs ?? 120000));
    const payload = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[];
      usage?: Record<string, unknown>;
    };
    const choice = payload.choices?.[0];
    const msg = choice?.message ?? {};
    const toolCalls: LlmToolCall[] = (msg.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name ?? '',
      arguments: tc.function?.arguments ?? '',
    }));
    return { content: typeof msg.content === 'string' ? msg.content : '', toolCalls, finishReason: choice?.finish_reason ?? null, usage: payload.usage };
  }

  async chatStream(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal,
    onDelta: (delta: string) => void, opts: { maxTokens?: number } = {},
  ): Promise<StreamResult> {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      stream: true,
      temperature: cfg.temperature,
      max_tokens: opts.maxTokens ?? this.getSettings().agent.maxOutputTokens,
      stream_options: { include_usage: true },
    };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const res = await this.postChat(kind, cfg, body, timeoutSignal(1000 * 60 * 15, signal));
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      // Some OpenAI-compatible servers ignore stream=true. Use their JSON response, but do not claim streaming.
      const payload = (await res.json()) as { choices?: { message?: { content?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[] };
      const msg = payload.choices?.[0]?.message ?? {};
      if (msg.content) onDelta(msg.content);
      return {
        content: msg.content ?? '',
        toolCalls: (msg.tool_calls ?? []).map((tc, i) => ({ id: tc.id || `call_${i}`, name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '' })),
        finishReason: payload.choices?.[0]?.finish_reason ?? null,
      };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let finishReason: string | null = null;
    let usage: Record<string, unknown> | undefined;
    const partials = new Map<number, { id: string; name: string; arguments: string }>();
    const consumeLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return false;
      const data = trimmed.slice(5).trim();
      if (!data) return false;
      if (data === '[DONE]') return true;
      let evt: {
        choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[];
        usage?: Record<string, unknown>;
        error?: { message?: string } | string;
      };
      try {
        evt = JSON.parse(data);
      } catch {
        return false;
      }
      if (evt.error) {
        const message = typeof evt.error === 'string' ? evt.error : evt.error.message ?? 'Unknown stream error';
        throw new ProviderError(`${providerLabel(kind)} stream error: ${message}`, 'STREAM_ERROR');
      }
      if (evt.usage) usage = evt.usage;
      const choice = evt.choices?.[0];
      if (!choice) return false;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const index = typeof tc.index === 'number' ? tc.index : 0;
        const current = partials.get(index) ?? { id: '', name: '', arguments: '' };
        if (tc.id) current.id = tc.id;
        if (tc.function?.name) current.name += tc.function.name;
        if (tc.function?.arguments) current.arguments += tc.function.arguments;
        partials.set(index, current);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
      return false;
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (consumeLine(line)) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      }
      if (buffer.trim()) consumeLine(buffer);
    } catch (err) {
      if (signal.aborted) throw err;
      throw explainFetchError(err, kind, normalizeBase(cfg.baseUrl));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* reader may already be closed */
      }
    }
    return {
      content,
      toolCalls: Array.from(partials.entries())
        .sort(([a], [b]) => a - b)
        .map(([i, p]) => ({ id: p.id || `call_${i}_${Date.now()}`, name: p.name, arguments: p.arguments })),
      finishReason,
      usage,
    };
  }

  async probeModel(kind: ProviderKind, model: string): Promise<ModelCapabilities> {
    const cfg = this.cfg(kind, model);
    const label = providerLabel(kind);
    const steps: ModelCapabilities['steps'] = [];
    const step = async <T>(name: string, fn: () => Promise<{ ok: boolean; detail: string; value?: T }>): Promise<{ ok: boolean; detail: string; value?: T } | undefined> => {
      const t0 = Date.now();
      try {
        const r = await fn();
        steps.push({ name, ok: r.ok, detail: r.detail, ms: Date.now() - t0 });
        return r;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        steps.push({ name, ok: false, detail: message, ms: Date.now() - t0 });
        return undefined;
      }
    };
    const cap: ModelCapabilities = {
      provider: kind, model, listed: false, completionOk: false, toolCallOk: false, toolRoundTripOk: false,
      streamingOk: false, supportsVision: false, checked: false, verifiedAt: null, error: null, steps,
    };
    let confirmations = 0;

    const listed = await step('Model is listed', async () => {
      const models = await this.listModels(kind, cfg);
      if (!models.ok) return { ok: false, detail: models.error ?? 'Model list failed.' };
      const info = models.models.find((m) => m.id === model);
      if (info) {
        cap.supportsVision = info.type === 'vlm' || Boolean(info.capabilities?.includes('vision'));
        return { ok: true, detail: `${model}${info.state ? ` · state: ${info.state}` : ''}${info.type ? ` · type: ${info.type}` : ''}` };
      }
      return { ok: false, detail: `The endpoint at ${models.endpoint} does not list ${model}.` };
    });
    cap.listed = Boolean(listed?.ok);

    if (cap.listed) {
      const completion = await step('Completes a plain request', async () => {
        const r = await this.chatComplete(kind, cfg, [{ role: 'user', content: 'Reply with exactly: READY' }], [], { maxTokens: 24, timeoutMs: 180000 });
        const text = r.content.trim();
        if (!text) return { ok: false, detail: 'The model returned an empty response.' };
        if (/ready/i.test(text)) return { ok: true, detail: `Returned “${text.slice(0, 40)}”.` };
        return { ok: true, detail: `Returned text, but not READY: “${text.slice(0, 60)}”. Completion works; instruction following is weak.` };
      });
      cap.completionOk = Boolean(completion?.ok);

      const weatherTool: LlmTool = {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the current weather for a city. Always use this tool when asked about weather.',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string', description: 'City name' } },
            required: ['city'],
            additionalProperties: false,
          },
        },
      };
      let validCall: LlmToolCall | null = null;
      if (cap.completionOk) {
        const trial = async (): Promise<{ ok: boolean; detail: string; value?: LlmToolCall }> => {
          const r = await this.chatComplete(
            kind, cfg,
            [{ role: 'user', content: 'What is the weather in Paris? Call the get_weather tool now. Do not answer in prose.' }],
            [weatherTool], { maxTokens: 160, timeoutMs: 120000 },
          );
          if (!r.toolCalls.length) {
            return { ok: false, detail: `No tool call was emitted (finish_reason=${r.finishReason ?? 'unknown'}). Text: “${r.content.slice(0, 80)}”` };
          }
          const call = r.toolCalls[0];
          if (call.name !== 'get_weather') return { ok: false, detail: `Emitted unknown tool “${call.name || '(empty)'}”.` };
          let parsed: unknown;
          try {
            parsed = JSON.parse(call.arguments);
          } catch {
            return { ok: false, detail: `Tool arguments were not valid JSON: ${call.arguments.slice(0, 80)}` };
          }
          const city = (parsed as { city?: unknown })?.city;
          if (typeof city !== 'string' || !city.trim()) return { ok: false, detail: 'Tool arguments did not include a city string.' };
          return { ok: true, detail: `get_weather(${JSON.stringify(parsed)}) parsed correctly.`, value: { ...call, arguments: JSON.stringify(parsed) } };
        };
        let firstOk = false;
        for (let i = 0; i < 2; i++) {
          const r = await step(`Emits a parseable tool call (trial ${i + 1}/2)`, trial);
          if (r?.ok) {
            confirmations += 1;
            if (i === 0) firstOk = true;
            if (!validCall) validCall = r.value ?? null;
          } else if (i === 0) {
            // A second trial still runs only if the first failed, so one lucky sample never counts as reliable.
          }
        }
        cap.toolCallOk = firstOk && confirmations === 2;
      }

      if (cap.toolCallOk && validCall) {
        const roundTrip = await step('Uses a tool result in the conversation', async () => {
          const assistantCall = validCall as LlmToolCall;
          const r = await this.chatComplete(
            kind, cfg,
            [
              { role: 'user', content: 'What is the weather in Paris? Call the get_weather tool now. Do not answer in prose.' },
              { role: 'assistant', content: null, tool_calls: [{ id: assistantCall.id, type: 'function', function: { name: assistantCall.name, arguments: assistantCall.arguments } }] },
              { role: 'tool', tool_call_id: assistantCall.id, content: JSON.stringify({ city: 'Paris', temp_c: 21, condition: 'clear sky' }) },
              { role: 'user', content: 'Now state the temperature in one short sentence.' },
            ],
            [], { maxTokens: 80, timeoutMs: 120000, toolChoice: 'none' },
          );
          const text = r.content.trim();
          if (!text) return { ok: false, detail: 'The model returned an empty final answer after the tool result.' };
          if (!/21/.test(text)) return { ok: false, detail: `Final answer did not use the tool result: “${text.slice(0, 100)}”` };
          return { ok: true, detail: `Final answer: “${text.slice(0, 100)}”` };
        });
        cap.toolRoundTripOk = Boolean(roundTrip?.ok);
      }

      await step('Streams text and cancels cleanly', async () => {
        const controller = new AbortController();
        let gotDelta = false;
        let aborted = false;
        const t0 = Date.now();
        const promise = this.chatStream(
          kind, cfg,
          [{ role: 'user', content: 'Count slowly from 1 to 30, one number per line.' }], [],
          controller.signal,
          (delta) => {
            if (delta && !gotDelta) {
              gotDelta = true;
              controller.abort();
            }
          },
          { maxTokens: 200 },
        );
        try {
          await promise;
        } catch {
          aborted = true;
        }
        if (controller.signal.aborted) {
          // Give the HTTP stack a brief moment to settle the aborted request.
          await Promise.race([promise.catch(() => undefined), new Promise((r) => setTimeout(r, 250))]);
        }
        const value = gotDelta && controller.signal.aborted;
        if (!value) return { ok: false, detail: 'The stream ended without a cancellable text delta.' };
        return { ok: true, detail: `Received a streamed delta and cancelled it in ${Date.now() - t0} ms.${aborted ? '' : ' Stream was already complete.'}` };
      }).then((r) => {
        cap.streamingOk = Boolean(r?.ok);
      });
    }

    cap.checked = true;
    cap.verifiedAt = nowIso();
    const failed = steps.filter((s) => !s.ok);
    cap.error = failed.length ? failed.map((s) => `${s.name}: ${s.detail}`).join(' ') : null;
    if (!cap.toolCallOk && cap.error) {
      cap.error += ` ${label} model ${model} is not verified for reliable tool use. Use Ask/Plan read-only chat or switch to a tool-capable model.`;
    }
    this.onCapabilities?.(cap);
    return cap;
  }
}
