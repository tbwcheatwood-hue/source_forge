import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { ProviderService, canonicalToolDefs, invalidToolDefs, parseTextToolCalls, repairChatHistory, safeToolArguments, validateCatalogToolCall, validateChatRequest, type LlmMessage, type LlmToolCall } from '../src/main/services/providers';
import { buildToolCatalog } from '../src/main/services/agent/toolCatalog';
import type { AppSettings } from '../src/shared/contracts';

describe('ProviderService defaults', { concurrency: 1 }, () => {
  const getSettings = (): AppSettings => ({
    provider: 'lmstudio',
    providers: {
      lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', apiKey: '', model: 'test', contextTokens: 8192, temperature: 0, supportsVision: false },
      temuborg: { baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '', model: 'test', contextTokens: 8192, temperature: 0, supportsVision: false },
    },
    bridge: { command: '', writeEnabled: false, allowedOperations: [] },
    agent: { maxIterations: 5, maxMinutes: 5, maxToolCalls: 10, maxOutputTokens: 4096 },
    subagents: { enabled: true, maxConcurrent: 1, timeoutMs: 90000 },
    appearance: { theme: 'dark' },
    visionEnabled: false,
    onboardingComplete: true,
  });

  it('status() reports the documented offline contract for a loopback endpoint', async () => {
    const originalFetch = globalThis.fetch;
    let requested = '';
    const realFetch = originalFetch.bind(globalThis);
    globalThis.fetch = (async (input: string | URL | Request) => {
      requested = String(input);
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const st = await svc.status('lmstudio');
      assert.strictEqual(st.kind, 'lmstudio');
      assert.strictEqual(st.ok, false);
      assert.strictEqual(st.reachable, false);
      assert.strictEqual(st.endpoint, 'http://127.0.0.1:1234/v1');
      assert.strictEqual(st.localRoute, 'local');
      assert.ok(st.error, 'offline status must include an error message');
      assert.ok(requested.endsWith('/models'), 'status must probe the /models endpoint');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('status() reports ok with a model count when the endpoint answers', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: 'm1' }, { id: 'm2' }] }),
      text: async () => '',
    })) as unknown as typeof fetch;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const st = await svc.status('lmstudio');
      assert.strictEqual(st.ok, true);
      assert.strictEqual(st.reachable, true);
      assert.strictEqual(st.error, null);
      assert.match(st.detail, /2 models listed/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  const qwenTool = {
    type: 'function' as const,
    function: {
      name: 'get_weather',
      description: 'Get the current weather for a city.',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
        additionalProperties: false,
      },
    },
  };
  const qwenXmlCall = '<tool_call>\n<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n</function>\n</tool_call>';
  const catalogCall = '<tool_call>\n<function=list_files>\n<parameter=path>.\n</parameter>\n<parameter=depth>2\n</parameter>\n</function>\n</tool_call>';
  const toolReply = (tools: unknown): string => {
    const names = Array.isArray(tools) ? (tools as { function?: { name?: string } }[]).map((t) => t.function?.name ?? '') : [];
    return names.includes('get_weather') ? qwenXmlCall : catalogCall;
  };

  it('probeModel recognizes Qwen4 XML tool calls returned in message content', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    const requests: { model: string; stream?: boolean; tools?: unknown[]; messages: { role: string; tool_calls?: { function: { arguments: string } }[] }[] }[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v0/models')) {
        return json({ data: [{ id: 'qwen/qwen4-35b-a3b', state: 'loaded', type: 'vlm', capabilities: ['tool_use', 'vision'], max_context_length: 1048576 }] });
      }
      if (url.endsWith('/models')) return json({ data: [{ id: 'qwen/qwen4-35b-a3b' }] });
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { model: string; stream?: boolean; tools?: unknown[]; messages: { role: string }[] };
        requests.push(body);
        if (body.stream) {
          const chunks = Array.isArray(body.tools) && body.tools.length ? [toolReply(body.tools)] : ['One'];
          const sse = chunks.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (body.messages.some((m) => m.role === 'tool')) {
          return json({ choices: [{ message: { content: 'The temperature is 21°C.' }, finish_reason: 'stop' }] });
        }
        if (Array.isArray(body.tools) && body.tools.length > 0) {
          return json({ choices: [{ message: { content: toolReply(body.tools) }, finish_reason: 'stop' }] });
        }
        return json({ choices: [{ message: { content: 'READY' }, finish_reason: 'stop' }] });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    try {
      let emitted: unknown = null;
      const svc = new ProviderService(getSettings, (cap) => { emitted = cap; });
      const cap = await svc.probeModel('lmstudio', 'qwen/qwen4-35b-a3b');
      assert.equal(cap.checked, true);
      assert.equal(cap.listed, true);
      assert.equal(cap.completionOk, true, cap.error ?? '');
      assert.equal(cap.toolCallOk, true, cap.error ?? '');
      assert.equal(cap.toolRoundTripOk, true, cap.error ?? '');
      assert.equal(cap.streamingOk, true);
      assert.equal(cap.buildToolsetOk, true, cap.error ?? '');
      assert.equal(cap.streamedToolCallOk, true, cap.error ?? '');
      assert.equal(cap.subagentToolOk, true, cap.error ?? '');
      assert.ok(emitted, 'probe must emit capabilities');
      const roundTrip = requests.find((r) => r.messages.some((m) => m.role === 'tool'));
      assert.ok(roundTrip, 'round-trip request must include the assistant tool call');
      const assistant = roundTrip.messages.find((m) => m.role === 'assistant');
      assert.ok(assistant?.tool_calls?.length);
      assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { city: 'Paris' });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('chatStream parses Qwen4 XML tool calls without showing markup as text', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    globalThis.fetch = (async () => {
      const chunks = ['Checking. ', '<tool', '_call>\n<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n</function>\n</tool_call>'];
      const sse = chunks.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    try {
      const deltas: string[] = [];
      const svc = new ProviderService(getSettings, () => {});
      const result = await svc.chatStream(
        'lmstudio', getSettings().providers.lmstudio, [{ role: 'user', content: 'What is the weather in Paris?' }],
        [qwenTool], new AbortController().signal, (delta) => deltas.push(delta),
      );
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].name, 'get_weather');
      assert.deepEqual(JSON.parse(result.toolCalls[0].arguments), { city: 'Paris' });
      assert.equal(result.content, 'Checking.');
      assert.equal(deltas.join(''), 'Checking. ');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('probeModel retries when reasoning tokens exhaust max_tokens', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    const requests: { category: 'plain' | 'tool' | 'round'; maxTokens: number }[] = [];
    const seen = new Set<string>();
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    // Shape returned by Qwen4 when reasoning_content uses the whole output budget.
    const reasoningExhausted = {
      choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'Long reasoning before any visible answer...', tool_calls: [] }, finish_reason: 'length' }],
      usage: { completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 100 } },
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v0/models')) return json({ data: [{ id: 'qwen/qwen4-35b-a3b', state: 'loaded', type: 'vlm', capabilities: ['tool_use'], max_context_length: 1048576 }] });
      if (url.endsWith('/models')) return json({ data: [{ id: 'qwen/qwen4-35b-a3b' }] });
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[]; max_tokens?: number; messages: { role: string }[] };
        if (body.stream) {
          const chunks = Array.isArray(body.tools) && body.tools.length ? [toolReply(body.tools)] : ['One'];
          const sse = chunks.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        const toolNames = Array.isArray(body.tools) ? (body.tools as { function?: { name?: string } }[]).map((t) => t.function?.name ?? '') : [];
        const kind: 'plain' | 'weather' | 'catalog' | 'round' = body.messages.some((m) => m.role === 'tool')
          ? 'round'
          : toolNames.includes('get_weather') ? 'weather' : toolNames.length ? 'catalog' : 'plain';
        const category: 'plain' | 'tool' | 'round' = kind === 'weather' || kind === 'catalog' ? 'tool' : kind;
        requests.push({ category, maxTokens: body.max_tokens ?? 0 });
        if (!seen.has(kind)) {
          seen.add(kind);
          return json(reasoningExhausted);
        }
        if (kind === 'plain') return json({ choices: [{ message: { content: 'READY' }, finish_reason: 'stop' }] });
        if (kind === 'weather') return json({ choices: [{ message: { content: qwenXmlCall }, finish_reason: 'stop' }] });
        if (kind === 'catalog') return json({ choices: [{ message: { content: catalogCall }, finish_reason: 'stop' }] });
        return json({ choices: [{ message: { content: 'It is 21°C.' }, finish_reason: 'stop' }] });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const cap = await svc.probeModel('lmstudio', 'qwen/qwen4-35b-a3b');
      assert.equal(cap.completionOk, true, cap.error ?? '');
      assert.equal(cap.toolCallOk, true, cap.error ?? '');
      assert.equal(cap.toolRoundTripOk, true, cap.error ?? '');
      assert.equal(cap.streamingOk, true);
      const tokenLimits = (category: string) => requests.filter((r) => r.category === category).map((r) => r.maxTokens);
      const plain = tokenLimits('plain');
      assert.equal(plain.length, 2);
      assert.ok(plain[1] > plain[0], 'plain completion must retry with a larger token limit');
      const tool = tokenLimits('tool');
      assert.ok(tool.includes(1024), 'tool-call attempt must retry with a larger token limit');
      const round = tokenLimits('round');
      assert.equal(round.length, 2);
      assert.ok(round[1] > round[0], 'tool-result answer must retry with a larger token limit');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('chatComplete retries an HTML HTTP 500 and reports a readable error if it repeats', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    const html = '<!DOCTYPE html><html><body><pre>Internal Server Error</pre></body></html>';
    let calls = 0;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const cfg = getSettings().providers.lmstudio;
      // First request fails twice, then succeeds on the third attempt.
      globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 3) return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
        return new Response(html, { status: 500, headers: { 'content-type': 'text/html' } });
      }) as typeof fetch;
      const result = await svc.chatComplete('lmstudio', cfg, [{ role: 'user', content: 'hi' }], []);
      assert.equal(result.content, 'ok');
      assert.equal(calls, 3);
      // Repeated 500s fail with a concise message, not the raw HTML page.
      calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return new Response(html, { status: 500, headers: { 'content-type': 'text/html' } });
      }) as typeof fetch;
      await assert.rejects(
        () => svc.chatComplete('lmstudio', cfg, [{ role: 'user', content: 'hi' }], []),
        (err: Error) => /HTTP 500/.test(err.message) && /HTML error page/.test(err.message) && !/<html/i.test(err.message),
      );
      assert.equal(calls, 3);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('chatStream falls back to non-streaming when a streamed tool request fails', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    const html = '<!DOCTYPE html><html><body><pre>Internal Server Error</pre></body></html>';
    let streamFails = 0;
    let nonStream = 0;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
      if (body.stream) {
        streamFails += 1;
        return new Response(html, { status: 500, headers: { 'content-type': 'text/html' } });
      }
      nonStream += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Checking.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] }, finish_reason: 'tool_calls' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const deltas: string[] = [];
      const svc = new ProviderService(getSettings, () => {});
      const cfg = getSettings().providers.lmstudio;
      const result = await svc.chatStream(
        'lmstudio', cfg, [{ role: 'user', content: 'What is the weather in Paris?' }], [qwenTool],
        new AbortController().signal, (delta) => deltas.push(delta),
      );
      assert.equal(streamFails, 3, 'streamed request is retried on HTTP 500');
      assert.equal(nonStream, 1, 'non-streaming fallback runs once');
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].name, 'get_weather');
      assert.deepEqual(JSON.parse(result.toolCalls[0].arguments), { city: 'Paris' });
      assert.equal(result.content, 'Checking.');
      assert.equal(deltas.join(''), 'Checking.');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('refuses malformed tool history before transmission', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    let fetched = 0;
    globalThis.fetch = (async () => { fetched += 1; throw new Error('fetch must not be called'); }) as typeof fetch;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const cfg = getSettings().providers.lmstudio;
      await assert.rejects(
        () => svc.chatComplete('lmstudio', cfg, [
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
        ], [qwenTool]),
        /invalid chat request/i,
      );
      await assert.rejects(
        () => svc.chatComplete('lmstudio', cfg, [
          { role: 'user', content: 'hi' },
          { role: 'tool', tool_call_id: 'missing', content: '{}' },
        ], []),
        /invalid chat request/i,
      );
      assert.equal(fetched, 0);
      assert.match(validateChatRequest([{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{bad' } }] }], []) ?? '', /not valid JSON/i);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('repairs malformed stored history so later requests stay valid', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'fix it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: '', arguments: '{bad' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":false}' },
    ];
    assert.ok(repairChatHistory(messages));
    assert.equal(validateChatRequest(messages, []), null);
    assert.equal(messages[1].tool_calls?.[0].function.arguments, '{}');
    assert.equal(messages[1].tool_calls?.[0].function.name, 'unknown_tool');
    assert.equal(safeToolArguments('{"path":"a.ts"}'), '{"path":"a.ts"}');
    assert.equal(safeToolArguments('[1,2]'), '{}');
  });

  it('repairs multiple stored tool calls when a crash left a later call unanswered', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'do two things' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
        { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    ];
    assert.match(validateChatRequest(messages, []) ?? '', /missing tool results/i);
    assert.ok(repairChatHistory(messages));
    assert.equal(validateChatRequest(messages, []), null);
    const repaired = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c2');
    assert.ok(repaired, 'missing second tool result is appended');
    assert.match(String(repaired?.content), /OUTCOME_UNKNOWN/);
  });

  it('repairs orphan and duplicate stored tool results so the history stays valid', () => {
    const messages: LlmMessage[] = [
      { role: 'tool', tool_call_id: 'orphan', content: '{}' },
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'unknown', content: '{}' },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    ];
    assert.match(validateChatRequest(messages, []) ?? '', /no matching assistant tool call/);
    assert.ok(repairChatHistory(messages));
    assert.equal(validateChatRequest(messages, []), null);
    const toolIds = messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    assert.deepEqual(toolIds, ['c1']);
  });

  it('fails a stream that closes before [DONE] or a finish reason', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    globalThis.fetch = (async () => {
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: 'half an answer' } }] })}\n\n`;
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const deltas: string[] = [];
      await assert.rejects(
        () => svc.chatStream('lmstudio', getSettings().providers.lmstudio, [{ role: 'user', content: 'hi' }], [], new AbortController().signal, (delta) => deltas.push(delta)),
        /stream ended before completion/i,
      );
      assert.equal(deltas.join(''), 'half an answer');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('drops invalid tool definitions individually and validates the Build catalog', () => {
    const bad = { type: 'function' as const, function: { name: 'bad name!', description: 'x', parameters: { type: 'object' } } };
    const defs = canonicalToolDefs([qwenTool, bad, { ...qwenTool }]);
    assert.deepEqual(defs.map((d) => d.function.name), ['get_weather']);
    assert.equal(invalidToolDefs([qwenTool, bad]).length, 1);

    const base = getSettings();
    const disabled = buildToolCatalog({ ...base, subagents: { ...base.subagents, enabled: false } }, { subagents: false });
    assert.ok(!disabled.some((d) => d.function.name === 'run_subagent'));
    const enabled = buildToolCatalog({ ...base, subagents: { ...base.subagents, enabled: true } }, { subagents: true });
    assert.ok(enabled.some((d) => d.function.name === 'run_subagent'));
    assert.deepEqual(invalidToolDefs(enabled), []);
  });

  const simpleTools = [
    { type: 'function' as const, function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } },
    { type: 'function' as const, function: { name: 'list_files', description: 'files', parameters: { type: 'object', properties: { path: { type: 'string' }, depth: { type: 'integer' } } } } },
  ];

  it('parses tool calls from common local model text formats', () => {
    const mistral = 'Sure. [TOOL_CALLS] [{"name": "get_weather", "arguments": {"city": "Paris"}}]';
    const m1 = parseTextToolCalls(mistral, simpleTools);
    assert.equal(m1.content, 'Sure.');
    assert.equal(m1.toolCalls[0].name, 'get_weather');
    assert.deepEqual(JSON.parse(m1.toolCalls[0].arguments), { city: 'Paris' });

    const llama = '<|python_tag|>{"name": "list_files", "parameters": {"path": ".", "depth": 1}}';
    const m2 = parseTextToolCalls(llama, simpleTools);
    assert.equal(m2.content, '');
    assert.equal(m2.toolCalls[0].name, 'list_files');
    assert.deepEqual(JSON.parse(m2.toolCalls[0].arguments), { path: '.', depth: 1 });

    const glm = '<tool_call>get_weather<arg_key>city</arg_key><arg_value>Rome</arg_value></tool_call>';
    const m3 = parseTextToolCalls(glm, simpleTools);
    assert.equal(m3.toolCalls[0].name, 'get_weather');
    assert.deepEqual(JSON.parse(m3.toolCalls[0].arguments), { city: 'Rome' });

    const deepseek = 'Sure. \u003c\uff5ctool\u2581calls\u2581begin\uff5c\u003efunction\u003c\uff5ctool\u2581sep\uff5c\u003eget_weather\n```json\n{"city":"Oslo"}\n```\u003c\uff5ctool\u2581calls\u2581end\uff5c\u003e';
    const m4 = parseTextToolCalls(deepseek, simpleTools);
    assert.equal(m4.toolCalls[0].name, 'get_weather');
    assert.deepEqual(JSON.parse(m4.toolCalls[0].arguments), { city: 'Oslo' });

    const hermes = '<tool_call>{"name": "list_files", "arguments": {"path": "src"}}</tool_call>';
    const m5 = parseTextToolCalls(hermes, simpleTools);
    assert.equal(m5.toolCalls[0].name, 'list_files');
    assert.deepEqual(JSON.parse(m5.toolCalls[0].arguments), { path: 'src' });
  });

  it('validates a Build catalog tool call name, required arguments, types and enums', () => {
    const base = getSettings();
    const catalog = buildToolCatalog({ ...base, subagents: { ...base.subagents, enabled: false } }, { subagents: false });
    const ok: LlmToolCall = { id: 'c1', name: 'list_files', arguments: '{"path":".","depth":2}' };
    assert.equal(validateCatalogToolCall(ok, catalog).ok, true);
    const unknown: LlmToolCall = { id: 'c2', name: 'get_weather', arguments: '{"city":"Paris"}' };
    assert.equal(validateCatalogToolCall(unknown, catalog).ok, false);
    const badJson: LlmToolCall = { id: 'c3', name: 'list_files', arguments: '{bad' };
    assert.equal(validateCatalogToolCall(badJson, catalog).ok, false);
    const missing: LlmToolCall = { id: 'c4', name: 'run_check', arguments: '{}' };
    assert.equal(validateCatalogToolCall(missing, catalog).ok, false);
    const wrongType: LlmToolCall = { id: 'c5', name: 'list_files', arguments: '{"depth":"deep"}' };
    assert.equal(validateCatalogToolCall(wrongType, catalog).ok, false);
    const badEnum: LlmToolCall = { id: 'c6', name: 'run_check', arguments: '{"operation":"deploy"}' };
    assert.equal(validateCatalogToolCall(badEnum, catalog).ok, false);
  });

  it('chatStream hides Mistral tool-call markers from streamed text', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    globalThis.fetch = (async () => {
      const chunks = ['Checking. ', '[TOOL', '_CALLS] [{"name": "get_weather", "arguments": {"city": "Paris"}}]'];
      const sse = chunks.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    try {
      const deltas: string[] = [];
      const svc = new ProviderService(getSettings, () => {});
      const result = await svc.chatStream(
        'lmstudio', getSettings().providers.lmstudio, [{ role: 'user', content: 'Weather in Paris?' }],
        [qwenTool], new AbortController().signal, (delta) => deltas.push(delta),
      );
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].name, 'get_weather');
      assert.equal(deltas.join(''), 'Checking. ');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('probeModel fails Build checks when the full catalog gets no valid tool call', async () => {
    const originalFetch = globalThis.fetch;
    const realFetch = originalFetch.bind(globalThis);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v0/models')) return json({ data: [{ id: 'prose/model', state: 'loaded', type: 'llm' }] });
      if (url.endsWith('/models')) return json({ data: [{ id: 'prose/model' }] });
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[]; messages: { role: string; content?: string }[] };
        const toolNames = Array.isArray(body.tools) ? (body.tools as { function?: { name?: string } }[]).map((t) => t.function?.name ?? '') : [];
        if (body.stream) {
          const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: 'I cannot call tools.' } }] })}\n\ndata: [DONE]\n\n`;
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (body.messages.some((m) => m.role === 'tool')) return json({ choices: [{ message: { content: 'It is 21°C.' }, finish_reason: 'stop' }] });
        if (toolNames.includes('get_weather')) return json({ choices: [{ message: { content: qwenXmlCall }, finish_reason: 'stop' }] });
        if (toolNames.length) return json({ choices: [{ message: { content: 'Here is how you list files: open the folder.' }, finish_reason: 'stop' }] });
        return json({ choices: [{ message: { content: 'READY' }, finish_reason: 'stop' }] });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    try {
      const svc = new ProviderService(getSettings, () => {});
      const cap = await svc.probeModel('lmstudio', 'prose/model');
      assert.equal(cap.completionOk, true, cap.error ?? '');
      assert.equal(cap.toolCallOk, true, cap.error ?? '');
      assert.equal(cap.toolRoundTripOk, true, cap.error ?? '');
      assert.equal(cap.buildToolsetOk, false);
      assert.equal(cap.streamedToolCallOk, false);
      const fullSet = cap.steps.find((s) => s.name === 'Accepts the full Build tool set');
      assert.match(fullSet?.detail ?? '', /did not emit a tool call/);
      const streamed = cap.steps.find((s) => s.name === 'Streams a tool call with valid arguments');
      assert.match(streamed?.detail ?? '', /no tool call from the Build catalog/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
