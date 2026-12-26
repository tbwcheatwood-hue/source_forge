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
import { buildToolCatalog } from './agent/toolCatalog';

export interface LlmTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Return a reason when a tool definition is not valid for the OpenAI-compatible tools contract. */
export function toolDefIssue(tool: LlmTool | null | undefined): string | null {
  if (!tool || tool.type !== 'function' || !tool.function) return 'not a function tool definition';
  const fn = tool.function;
  if (typeof fn.name !== 'string' || !TOOL_NAME_RE.test(fn.name)) return 'invalid or missing function name';
  if (typeof fn.description !== 'string' || !fn.description.trim()) return 'missing description';
  const params = fn.parameters as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object' || Array.isArray(params) || params.type !== 'object') return 'parameters must be a JSON schema object with type "object"';
  const props = params.properties;
  if (props !== undefined && (typeof props !== 'object' || props === null || Array.isArray(props))) return 'parameters.properties must be an object';
  if (params.required !== undefined) {
    if (!Array.isArray(params.required) || !params.required.every((r) => typeof r === 'string')) return 'parameters.required must be an array of strings';
    if (props && typeof props === 'object') {
      for (const r of params.required as string[]) {
        if (!(r in (props as Record<string, unknown>))) return `required property ${r} is not defined in properties`;
      }
    }
  }
  return null;
}

/** List tool definitions that would be invalid on the wire. Others stay usable. */
export function invalidToolDefs(tools: LlmTool[]): { name: string; reason: string }[] {
  const issues: { name: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    const id = tool?.function?.name || '(unnamed)';
    const issue = toolDefIssue(tool);
    if (issue) issues.push({ name: id, reason: issue });
    else if (seen.has(id)) issues.push({ name: id, reason: 'duplicate tool name' });
    seen.add(id);
  }
  return issues;
}

/**
 * Deterministic tool ordering for prompt-cache reuse on local inference servers.
 * Invalid definitions are dropped individually so one bad tool cannot disable the catalog.
 */
export function canonicalToolDefs(tools: LlmTool[]): LlmTool[] {
  const seen = new Set<string>();
  const out: LlmTool[] = [];
  for (const t of tools) {
    if (toolDefIssue(t)) continue;
    if (seen.has(t.function.name)) continue;
    seen.add(t.function.name);
    out.push({
      type: 'function' as const,
      function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters },
    });
  }
  return out.sort((a, b) => (a.function.name < b.function.name ? -1 : a.function.name > b.function.name ? 1 : 0));
}

/**
 * Validate a chat request before transmission so malformed history never reaches the model server.
 * Returns null when valid, or a short reason string.
 */
export function validateChatRequest(messages: LlmMessage[], tools: LlmTool[]): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return 'The request has no messages.';
  if (!Array.isArray(tools)) return 'Tools must be an array.';
  const issues = invalidToolDefs(tools);
  if (issues.length) return `Invalid tool definition(s): ${issues.map((i) => `${i.name} (${i.reason})`).join('; ')}.`;
  const seenIds = new Set<string>();
  let pending: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || !['system', 'user', 'assistant', 'tool'].includes(m.role)) return `Message ${i} has an invalid role.`;
    if (m.role === 'tool') {
      if (!m.tool_call_id) return `Tool message ${i} has no tool_call_id.`;
      if (!pending.includes(m.tool_call_id)) return `Tool result ${m.tool_call_id} has no matching assistant tool call.`;
      pending = pending.filter((id) => id !== m.tool_call_id);
      continue;
    }
    if (pending.length) return `Assistant tool call(s) ${pending.join(', ')} are missing tool results before message ${i}.`;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      for (const tc of m.tool_calls) {
        if (!tc || !tc.id) return 'An assistant tool call has no id.';
        if (seenIds.has(tc.id)) return `Duplicate tool call id ${tc.id}.`;
        seenIds.add(tc.id);
        if (!tc.function || typeof tc.function.name !== 'string' || !tc.function.name) return `Tool call ${tc.id} has no function name.`;
        const rawArgs = typeof tc.function.arguments === 'string' ? tc.function.arguments : '';
        let parsed: unknown;
        try {
          parsed = rawArgs.trim() === '' ? {} : JSON.parse(rawArgs);
        } catch {
          return `Tool call ${tc.id} arguments are not valid JSON.`;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return `Tool call ${tc.id} arguments must be a JSON object.`;
        pending.push(tc.id);
      }
    }
  }
  if (pending.length) return `Assistant tool call(s) ${pending.join(', ')} are missing tool results.`;
  return null;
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

/** Return a JSON-object string safe for assistant tool-call history. */
export function safeToolArguments(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return '{}';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return text;
  } catch {
    // fall through to an empty object
  }
  return '{}';
}

/** Repair legacy stored histories so one malformed model call does not block every later request. */
export function repairChatHistory(messages: LlmMessage[]): boolean {
  let changed = false;
  const seenIds = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (!tc || !tc.function) continue;
      if (typeof tc.id !== 'string' || !tc.id || seenIds.has(tc.id)) {
        let n = 1;
        while (seenIds.has(`call_repaired_${n}`)) n += 1;
        tc.id = `call_repaired_${n}`;
        changed = true;
      }
      seenIds.add(tc.id);
      if (!tc.function.name) {
        tc.function.name = 'unknown_tool';
        changed = true;
      }
      const fixed = safeToolArguments(tc.function.arguments);
      if (tc.function.arguments !== fixed) {
        tc.function.arguments = fixed;
        changed = true;
      }
    }
  }
  // Ensure every stored assistant tool call has a matching tool result. A crash between
  // multiple tool calls can leave later call ids unanswered and permanently block resume.
  const repaired: LlmMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'tool') {
      // Orphan tool result with no assistant call before it.
      changed = true;
      continue;
    }
    repaired.push(m);
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    const callIds = new Set(m.tool_calls.map((tc) => tc?.id).filter(Boolean));
    let j = i + 1;
    const answered = new Set<string>();
    while (j < messages.length && messages[j].role === 'tool') {
      const result = messages[j];
      const id = result.tool_call_id;
      if (id && callIds.has(id) && !answered.has(id)) {
        answered.add(id);
        repaired.push(result);
      } else {
        // Tool result for an unknown or duplicate call id.
        changed = true;
      }
      j += 1;
    }
    for (const tc of m.tool_calls) {
      if (!tc?.id || answered.has(tc.id)) continue;
      repaired.push({
        role: 'tool', tool_call_id: tc.id,
        content: JSON.stringify({ ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'The app was interrupted before this tool call returned a result. Its outcome is unknown. Inspect the workspace before retrying. Do not assume it succeeded or failed.' } }),
      });
      changed = true;
    }
    i = j - 1;
  }
  if (changed) messages.splice(0, messages.length, ...repaired);
  return changed;
}

export interface StreamResult {
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
  usage?: Record<string, unknown>;
}

interface ParsedTextToolCalls {
  content: string;
  toolCalls: LlmToolCall[];
}

type TextToolCall = { name: string; args: unknown };
interface ToolCallSpan {
  start: number;
  end: number;
  calls: TextToolCall[];
}

/** Convert tool arguments to a JSON-object string for assistant history. */
function argsToString(args: unknown): string {
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (!trimmed) return '{}';
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return trimmed;
    } catch {
      return '{}';
    }
    return '{}';
  }
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    try {
      return JSON.stringify(args);
    } catch {
      return '{}';
    }
  }
  return '{}';
}

function jsonToolCall(value: unknown): TextToolCall | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const fn = obj.function && typeof obj.function === 'object' && !Array.isArray(obj.function)
    ? (obj.function as Record<string, unknown>)
    : obj;
  const name = typeof fn.name === 'string' ? fn.name.trim() : '';
  if (!name) return null;
  const args = fn.arguments ?? fn.parameters ?? fn.input ?? {};
  return { name, args };
}

function jsonToolCalls(value: unknown): TextToolCall[] {
  if (Array.isArray(value)) return value.map(jsonToolCall).filter((c): c is TextToolCall => c !== null);
  const one = jsonToolCall(value);
  return one ? [one] : [];
}

/** Extract one JSON object or array that starts at (or after whitespace from) an index. */
function extractJsonValueAt(text: string, index: number): { value: unknown; start: number; end: number } | null {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== '{' && text[i] !== '[') return null;
  const start = i;
  const open = text[i];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escape = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        if (ch !== close) return null;
        try {
          return { value: JSON.parse(text.slice(start, i + 1)), start, end: i + 1 };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const SPECIAL_TOKEN_RE = /<(?:｜|\|)[^>]*>/g;

/** Parse one <tool_call> block: Qwen XML, GLM arg_key/arg_value or JSON. */
function parseToolCallBlock(body: string, tools: LlmTool[]): TextToolCall[] {
  const xml = /<function=\s*"?([^"\s>]+)"?\s*>([\s\S]*?)<\/function>/.exec(body);
  if (xml) {
    const name = xml[1].trim();
    const args: Record<string, unknown> = {};
    const paramRe = /<parameter=\s*"?([^"\s>]+)"?\s*>([\s\S]*?)<\/parameter>/g;
    let param: RegExpExecArray | null;
    while ((param = paramRe.exec(xml[2]))) {
      const key = param[1].trim();
      const value = param[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      args[key] = decodeXmlParamValue(value, xmlParamSchema(tools, name, key));
    }
    return [{ name, args }];
  }
  const glm = /^\s*([A-Za-z0-9_.-]+)\s*<arg_key>/.exec(body);
  if (glm) {
    const name = glm[1].trim();
    const args: Record<string, unknown> = {};
    const pairRe = /<arg_key>\s*([\s\S]*?)\s*<\/arg_key>\s*<arg_value>\s*([\s\S]*?)\s*<\/arg_value>/g;
    let pair: RegExpExecArray | null;
    while ((pair = pairRe.exec(body))) {
      const key = pair[1].trim();
      args[key] = decodeXmlParamValue(pair[2], xmlParamSchema(tools, name, key));
    }
    return [{ name, args }];
  }
  try {
    const parsed = JSON.parse(body.trim()) as unknown;
    const calls = jsonToolCalls(parsed);
    if (calls.length) return calls;
  } catch {
    /* not a JSON tool call */
  }
  return [];
}

/** Parse marker followed by one or more JSON tool-call objects (Mistral, Llama). */
function parseMarkerJson(text: string, spans: ToolCallSpan[], marker: string): void {
  let idx = text.indexOf(marker);
  while (idx >= 0) {
    const extracted = extractJsonValueAt(text, idx + marker.length);
    if (extracted) {
      const calls = jsonToolCalls(extracted.value);
      if (calls.length) {
        let end = extracted.end;
        for (;;) {
          const next = extractJsonValueAt(text, end);
          if (!next) break;
          const more = jsonToolCalls(next.value);
          if (!more.length) break;
          calls.push(...more);
          end = next.end;
        }
        spans.push({ start: idx, end, calls });
        idx = text.indexOf(marker, end);
        continue;
      }
    }
    idx = text.indexOf(marker, idx + marker.length);
  }
}

/** Parse DeepSeek-style blocks: <｜tool▁calls▁begin｜>function<sep>name ... <｜tool▁calls▁end｜>. */
function parseDeepSeekInner(inner: string, tools: LlmTool[]): TextToolCall[] {
  const calls: TextToolCall[] = [];
  const callRe = /function\s*(?:<(?:｜|\|)[^>]*>\s*)*([A-Za-z0-9_.-]+)([\s\S]*?)(?=function\s*(?:<(?:｜|\|)[^>]*>\s*)*[A-Za-z0-9_.-]+|$)/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(inner))) {
    const name = match[1].trim();
    const rest = match[2].replace(SPECIAL_TOKEN_RE, ' ').trim();
    let args: unknown = {};
    const fence = /```(?:json)?\s*\n([\s\S]*?)```/.exec(rest);
    if (fence) {
      try {
        args = JSON.parse(fence[1].trim());
      } catch {
        args = {};
      }
    } else {
      const extracted = extractJsonValueAt(rest, 0);
      if (extracted) args = extracted.value;
    }
    if (args && typeof args === 'object' && !Array.isArray(args)) calls.push({ name, args });
  }
  void tools;
  return calls;
}

function xmlParamSchema(tools: LlmTool[], toolName: string, paramName: string): string | null {
  const def = tools.find((t) => t.function?.name === toolName);
  const props = (def?.function.parameters as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties;
  const rawType = props?.[paramName]?.type;
  if (typeof rawType === 'string') return rawType;
  if (Array.isArray(rawType)) {
    const found = rawType.find((t): t is string => typeof t === 'string' && t !== 'null');
    return found ?? null;
  }
  return null;
}

function decodeXmlParamValue(raw: string, type: string | null): unknown {
  const trimmed = raw.trim();
  if (type === 'integer' || type === 'number') {
    const num = Number(trimmed);
    return trimmed !== '' && Number.isFinite(num) ? num : raw;
  }
  if (type === 'boolean') {
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    return raw;
  }
  if (type === 'object' || type === 'array') {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return type === 'string' ? raw : trimmed;
}

const TOOL_CALL_MARKERS = ['<tool_call>', '[TOOL_CALLS]', '<|python_tag|>']; 
const DEEPSEEK_BEGIN_RE = /<(?:｜|\|)tool[^>]*begin[^>]*(?:｜|\|)>/;

/**
 * Parse text tool calls from local model formats: Qwen XML (<tool_call>), GLM arg_key/arg_value,
 * Hermes JSON (<tool_call>{...}</tool_call>), Mistral [TOOL_CALLS], Llama <|python_tag|>
 * and DeepSeek tool call blocks.
 */
export function parseTextToolCalls(raw: string, tools: LlmTool[] = []): ParsedTextToolCalls {
  const text = raw ?? '';
  const spans: ToolCallSpan[] = [];
  const blockRe = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(text))) {
    const calls = parseToolCallBlock(block[1], tools);
    if (calls.length) spans.push({ start: block.index, end: block.index + block[0].length, calls });
  }
  parseMarkerJson(text, spans, '[TOOL_CALLS]');
  parseMarkerJson(text, spans, '<|python_tag|>');
  const deepRe = /<(?:｜|\|)tool[^>]*begin[^>]*(?:｜|\|)>([\s\S]*?)<(?:｜|\|)tool[^>]*end[^>]*(?:｜|\|)>/g;
  let deep: RegExpExecArray | null;
  while ((deep = deepRe.exec(text))) {
    const calls = parseDeepSeekInner(deep[1], tools);
    if (calls.length) spans.push({ start: deep.index, end: deep.index + deep[0].length, calls });
  }
  if (!spans.length) return { content: text, toolCalls: [] };
  spans.sort((a, b) => a.start - b.start);
  const toolCalls: LlmToolCall[] = [];
  let remaining = '';
  let last = 0;
  for (const span of spans) {
    if (span.start < last) continue;
    remaining += text.slice(last, span.start);
    last = span.end;
    for (const call of span.calls) {
      toolCalls.push({ id: `call_text_${toolCalls.length}`, name: call.name, arguments: argsToString(call.args) });
    }
  }
  remaining += text.slice(last);
  return { content: remaining.trim(), toolCalls };
}

/** Length of streamed text that is safe to show before a tool-call block starts. */
function safeStreamContentLength(text: string): number {
  let cut = text.length;
  const markers: { raw: string; index: number }[] = [];
  for (const marker of TOOL_CALL_MARKERS) {
    const idx = text.indexOf(marker);
    if (idx >= 0) markers.push({ raw: marker, index: idx });
  }
  const deep = DEEPSEEK_BEGIN_RE.exec(text);
  if (deep) markers.push({ raw: deep[0], index: deep.index });
  for (const found of markers) cut = Math.min(cut, found.index);
  if (markers.length) return cut;
  // Hide a trailing partial marker so markup never flashes in the UI.
  for (const marker of [...TOOL_CALL_MARKERS, '<｜tool▁calls▁begin｜>', '<|tool▁calls▁begin|>']) {
    for (let len = Math.min(marker.length - 1, text.length); len >= 1; len--) {
      if (marker.startsWith(text.slice(text.length - len))) {
        cut = Math.min(cut, text.length - len);
        break;
      }
    }
  }
  return cut;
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

function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('The request was aborted.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The request was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
  const label0 = providerLabel(kind);
  if (status === 500 && /cuda|out of memory|allocate|allocation|no.*slot|context.*length|context.*size|exceed.*context/i.test(body.slice(0, 4000))) {
    return new ProviderError(`${label0} returned HTTP 500. The model server reported a resource or context error. Lower Max output tokens or context, close other loaded models, or use a smaller prompt. ${body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}`, 'RESOURCE');
  }
  let detail = body.slice(0, 400).replace(/\s+/g, ' ').trim();
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string };
    detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? detail;
  } catch {
    /* keep raw short body */
  }
  if (/^(?:<!doctype html|<html[\s>])/i.test(body.trim())) {
    const pageText = body
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    detail = `The endpoint returned an HTML error page${pageText ? ` (${pageText})` : ''}. The model server may have crashed or rejected the request.`;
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

/** Check that a tool call names a provided Build tool and carries arguments that match its schema. */
export function validateCatalogToolCall(call: LlmToolCall, catalog: LlmTool[]): { ok: true } | { ok: false; detail: string } {
  const def = catalog.find((t) => t.function?.name === call.name);
  if (!def) {
    return { ok: false, detail: `Emitted tool call "${call.name || '(empty)'}" which is not in the Build catalog.` };
  }
  let parsed: unknown;
  try {
    parsed = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments);
  } catch {
    return { ok: false, detail: `Tool call ${call.name} arguments were not valid JSON.` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, detail: `Tool call ${call.name} arguments were not a JSON object.` };
  }
  const args = parsed as Record<string, unknown>;
  const params = def.function.parameters as { properties?: Record<string, { type?: unknown; enum?: unknown[] }>; required?: unknown };
  const required = Array.isArray(params.required) ? params.required.filter((r): r is string => typeof r === 'string') : [];
  for (const key of required) {
    if (!(key in args)) return { ok: false, detail: `Tool call ${call.name} is missing required argument "${key}".` };
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = params.properties?.[key];
    if (!prop) continue;
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
      return { ok: false, detail: `Tool call ${call.name} argument "${key}" is not an allowed value.` };
    }
    const type = typeof prop.type === 'string' ? prop.type : Array.isArray(prop.type) ? prop.type.find((t): t is string => typeof t === 'string' && t !== 'null') : undefined;
    if (type === 'string' && typeof value !== 'string') return { ok: false, detail: `Tool call ${call.name} argument "${key}" must be a string.` };
    if (type === 'integer' && !(typeof value === 'number' && Number.isInteger(value))) return { ok: false, detail: `Tool call ${call.name} argument "${key}" must be an integer.` };
    if (type === 'number' && typeof value !== 'number') return { ok: false, detail: `Tool call ${call.name} argument "${key}" must be a number.` };
    if (type === 'boolean' && typeof value !== 'boolean') return { ok: false, detail: `Tool call ${call.name} argument "${key}" must be a boolean.` };
    if (type === 'array' && !Array.isArray(value)) return { ok: false, detail: `Tool call ${call.name} argument "${key}" must be an array.` };
    if (type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) return { ok: false, detail: `Tool call ${call.name} argument "${key}" must be an object.` };
  }
  return { ok: true };
}

export class ProviderService {
  private contextCache = new Map<string, { at: number; value: number | null }>();

  constructor(
    private getSettings: () => AppSettings,
    private onCapabilities?: (cap: ModelCapabilities) => void,
  ) {}

  /** Auto-detect the model context window when the local API exposes it. */
  async contextWindow(kind: ProviderKind, model: string): Promise<number | null> {
    if (!model) return null;
    const cfg = this.cfg(kind);
    const key = `${kind}|${cfg.baseUrl}|${model}`;
    const cached = this.contextCache.get(key);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.value;
    try {
      const models = await this.listModels(kind);
      if (!models.ok) return null;
      const info = models.models.find((m) => m.id === model);
      const value = typeof info?.contextLength === 'number' && info.contextLength > 0 ? info.contextLength : null;
      this.contextCache.set(key, { at: Date.now(), value });
      return value;
    } catch {
      return null;
    }
  }

  clearContextCache(): void {
    this.contextCache.clear();
  }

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
    const attempts = 3;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: headers(cfg),
          body: JSON.stringify(body),
          signal,
        });
        if (res.ok) return res;
        const text = await res.text().catch(() => '');
        const retryable = [500, 502, 503, 504].includes(res.status);
        if (retryable && attempt < attempts - 1) {
          await retryDelay(400 * (attempt + 1), signal);
          continue;
        }
        throw explainHttpError(kind, res.status, text, base);
      } catch (err) {
        throw explainFetchError(err, kind, base);
      }
    }
    throw new ProviderError(`${providerLabel(kind)} request failed after ${attempts} attempts.`, 'PROVIDER_ERROR');
  }

  private inferenceTail: Promise<void> = Promise.resolve();

  /** Serialize local inference requests so one GPU is never sent parallel model slots by accident. */
  private async withInferenceSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.inferenceTail;
    this.inferenceTail = new Promise<void>((resolve) => { release = resolve; });
    try {
      if (signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError');
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('The request was aborted.', 'AbortError'));
        signal?.addEventListener('abort', onAbort, { once: true });
        void previous.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      if (signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError');
      return await fn();
    } finally {
      release();
    }
  }

  private parseCompletionPayload(payload: unknown, tools: LlmTool[]): StreamResult {
    const body = (payload ?? {}) as {
      choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[];
      usage?: Record<string, unknown>;
      error?: { message?: string } | string;
    };
    if (body.error) {
      const message = typeof body.error === 'string' ? body.error : body.error.message ?? 'Unknown provider error';
      throw new ProviderError(`Provider returned an error: ${message}`, 'HTTP_ERROR');
    }
    const choice = body.choices?.[0];
    const msg = choice?.message ?? {};
    const rawContent = typeof msg.content === 'string' ? msg.content : '';
    const nativeCalls: LlmToolCall[] = (msg.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name ?? '',
      arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
    }));
    const parsed = nativeCalls.length ? { content: rawContent, toolCalls: nativeCalls } : parseTextToolCalls(rawContent, tools);
    return { content: parsed.content, toolCalls: parsed.toolCalls, finishReason: choice?.finish_reason ?? null, usage: body.usage };
  }

  private async completeOnce(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[],
    opts: { maxTokens: number; toolChoice?: 'auto' | 'none'; signal: AbortSignal },
  ): Promise<StreamResult> {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      stream: false,
      temperature: cfg.temperature,
      max_tokens: opts.maxTokens,
    };
    if (tools.length) {
      body.tools = canonicalToolDefs(tools);
      body.tool_choice = opts.toolChoice ?? 'auto';
    }
    const res = await this.postChat(kind, cfg, body, opts.signal);
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      throw new ProviderError(`${providerLabel(kind)} returned a response that was not valid JSON.`, 'HTTP_ERROR');
    }
    return this.parseCompletionPayload(payload, tools);
  }

  async chatComplete(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[], opts: { maxTokens?: number; timeoutMs?: number; toolChoice?: 'auto' | 'none'; signal?: AbortSignal } = {},
  ): Promise<StreamResult> {
    const invalid = validateChatRequest(messages, tools);
    if (invalid) throw new ProviderError(`Refused to send an invalid chat request: ${invalid}`, 'INVALID_REQUEST');
    const signal = timeoutSignal(opts.timeoutMs ?? 120000, opts.signal);
    return this.withInferenceSlot(opts.signal, async () => {
      let maxTokens = Math.max(64, opts.maxTokens ?? 512);
      let result = await this.completeOnce(kind, cfg, messages, tools, { maxTokens, toolChoice: opts.toolChoice, signal });
      // Reasoning models can spend the entire output budget in reasoning and return nothing usable.
      if (result.finishReason === 'length' && !result.content.trim() && !result.toolCalls.length && maxTokens < 4096) {
        maxTokens = Math.min(4096, maxTokens * 2);
        result = await this.completeOnce(kind, cfg, messages, tools, { maxTokens, toolChoice: opts.toolChoice, signal });
      }
      return result;
    });
  }

  async chatStream(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal,
    onDelta: (delta: string) => void, opts: { maxTokens?: number } = {},
  ): Promise<StreamResult> {
    const invalid = validateChatRequest(messages, tools);
    if (invalid) throw new ProviderError(`Refused to send an invalid chat request: ${invalid}`, 'INVALID_REQUEST');
    return this.withInferenceSlot(signal, () => this.doChatStream(kind, cfg, messages, tools, signal, onDelta, opts));
  }

  private async doChatStream(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal,
    onDelta: (delta: string) => void, opts: { maxTokens?: number },
  ): Promise<StreamResult> {
    const baseMax = Math.max(64, opts.maxTokens ?? this.getSettings().agent.maxOutputTokens);
    let emitted = false;
    const emit = (delta: string) => {
      if (delta) {
        emitted = true;
        onDelta(delta);
      }
    };
    const runStream = (maxTokens: number) => this.streamOnce(kind, cfg, messages, tools, signal, emit, maxTokens);
    let result: StreamResult;
    try {
      result = await runStream(baseMax);
    } catch (err) {
      if (signal.aborted || emitted || (err instanceof ProviderError && err.code === 'STREAM_INCOMPLETE')) throw err;
      // Some servers reject streamed tool requests. Fall back once to a complete non-streaming request.
      try {
        const fallback = await this.completeOnce(kind, cfg, messages, tools, { maxTokens: Math.max(baseMax, 1024), toolChoice: 'auto', signal });
        if (fallback.content) emit(fallback.content);
        return fallback;
      } catch (fallbackErr) {
        throw fallbackErr instanceof ProviderError ? fallbackErr : explainFetchError(err, kind, normalizeBase(cfg.baseUrl));
      }
    }
    // Empty reply caused by reasoning using the whole budget: retry once with more room.
    if (result.finishReason === 'length' && !result.content.trim() && !result.toolCalls.length && !emitted && baseMax < 4096) {
      try {
        return await runStream(Math.min(4096, baseMax * 2));
      } catch (err) {
        if (signal.aborted) throw err;
        return result;
      }
    }
    return result;
  }

  private async streamOnce(
    kind: ProviderKind, cfg: ProviderConfig, messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal,
    onDelta: (delta: string) => void, maxTokens: number,
  ): Promise<StreamResult> {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      stream: true,
      temperature: cfg.temperature,
      max_tokens: maxTokens,
      stream_options: { include_usage: true },
    };
    if (tools.length) {
      body.tools = canonicalToolDefs(tools);
      body.tool_choice = 'auto';
    }
    const res = await this.postChat(kind, cfg, body, timeoutSignal(1000 * 60 * 15, signal));
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !res.body) {
      // Some OpenAI-compatible servers ignore stream=true. Use their JSON response, but do not claim streaming.
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        throw new ProviderError(`${providerLabel(kind)} returned a response that was not valid JSON.`, 'HTTP_ERROR');
      }
      const parsed = this.parseCompletionPayload(payload, tools);
      if (parsed.content) onDelta(parsed.content);
      return parsed;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let emittedLength = 0;
    let finishReason: string | null = null;
    let sawDone = false;
    let usage: Record<string, unknown> | undefined;
    const partials = new Map<number, { id: string; name: string; arguments: string }>();
    const consumeLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return false;
      const data = trimmed.slice(5).trim();
      if (!data) return false;
      if (data === '[DONE]') {
        sawDone = true;
        return true;
      }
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
        const safeLength = safeStreamContentLength(content);
        if (safeLength > emittedLength) {
          onDelta(content.slice(emittedLength, safeLength));
          emittedLength = safeLength;
        }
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
      let streamDone = false;
      while (!streamDone) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (consumeLine(line)) {
            streamDone = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      }
      if (!streamDone && buffer.trim()) consumeLine(buffer);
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
    if (!sawDone && !finishReason) {
      throw new ProviderError(`${providerLabel(kind)} stream ended before completion. The answer may be incomplete.`, 'STREAM_INCOMPLETE');
    }
    const nativeCalls = Array.from(partials.entries())
      .sort(([a], [b]) => a - b)
      .map(([i, p]) => ({ id: p.id || `call_${i}_${Date.now()}`, name: p.name, arguments: p.arguments }));
    const parsed = nativeCalls.length ? { content, toolCalls: nativeCalls } : parseTextToolCalls(content, tools);
    if (!parsed.toolCalls.length && emittedLength < parsed.content.length) {
      onDelta(parsed.content.slice(emittedLength));
    }
    return {
      content: parsed.content,
      toolCalls: parsed.toolCalls,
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
      streamingOk: false, buildToolsetOk: false, streamedToolCallOk: false, supportsVision: false,
      checked: false, verifiedAt: null, error: null, steps,
    };
    let confirmations = 0;
    // Reasoning models can spend the whole output budget in reasoning_content and return an empty
    // message with finish_reason "length". Retry with more room when the reply is not usable yet.
    const completeWithHeadroom = async (
      messages: LlmMessage[], tools: LlmTool[],
      opts: { maxTokens: number; timeoutMs: number; toolChoice?: 'auto' | 'none' },
      usable: (r: StreamResult) => boolean,
    ): Promise<StreamResult> => {
      let maxTokens = opts.maxTokens;
      let r = await this.chatComplete(kind, cfg, messages, tools, { ...opts, maxTokens });
      for (let attempt = 0; attempt < 2 && r.finishReason === 'length' && !usable(r); attempt++) {
        if (maxTokens >= 4096) break;
        maxTokens = Math.min(maxTokens * 2, 4096);
        r = await this.chatComplete(kind, cfg, messages, tools, { ...opts, maxTokens });
      }
      return r;
    };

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
        const r = await completeWithHeadroom(
          [{ role: 'user', content: 'Reply with exactly: READY' }], [],
          { maxTokens: 256, timeoutMs: 180000 },
          (res) => Boolean(res.content.trim()),
        );
        const text = r.content.trim();
        if (!text) {
          return {
            ok: false,
            detail: r.finishReason === 'length'
              ? 'The model ran out of output tokens before it returned text (reasoning used the token budget).'
              : 'The model returned an empty response.',
          };
        }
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
      // Second schema exercises enums, integers and nested arrays together with the simple schema.
      const lookupTool: LlmTool = {
        type: 'function',
        function: {
          name: 'lookup_score',
          description: 'Look up a score for a named item in one category.',
          parameters: {
            type: 'object',
            properties: {
              item: { type: 'string', description: 'Item name' },
              category: { type: 'string', enum: ['alpha', 'beta'], description: 'Category' },
              limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum rows' },
              tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags' },
            },
            required: ['item', 'category'],
            additionalProperties: false,
          },
        },
      };
      let validCall: LlmToolCall | null = null;
      if (cap.completionOk) {
        const trial = async (): Promise<{ ok: boolean; detail: string; value?: LlmToolCall }> => {
          const r = await completeWithHeadroom(
            [{ role: 'user', content: 'What is the weather in Paris? Call the get_weather tool now. Do not answer in prose.' }],
            [weatherTool, lookupTool], { maxTokens: 512, timeoutMs: 120000 },
            (res) => res.toolCalls.length > 0,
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
          const r = await completeWithHeadroom(
            [
              { role: 'user', content: 'What is the weather in Paris? Call the get_weather tool now. Do not answer in prose.' },
              { role: 'assistant', content: null, tool_calls: [{ id: assistantCall.id, type: 'function', function: { name: assistantCall.name, arguments: assistantCall.arguments } }] },
              { role: 'tool', tool_call_id: assistantCall.id, content: JSON.stringify({ city: 'Paris', temp_c: 21, condition: 'clear sky' }) },
              { role: 'user', content: 'Now state the temperature in one short sentence.' },
            ],
            [], { maxTokens: 1024, timeoutMs: 120000, toolChoice: 'none' },
            (res) => /21/.test(res.content),
          );
          const text = r.content.trim();
          if (!text) {
            return {
              ok: false,
              detail: r.finishReason === 'length'
                ? 'The model ran out of output tokens before its final answer (reasoning used the token budget).'
                : 'The model returned an empty final answer after the tool result.',
            };
          }
          if (!/21/.test(text)) return { ok: false, detail: `Final answer did not use the tool result: “${text.slice(0, 100)}”` };
          return { ok: true, detail: `Final answer: “${text.slice(0, 100)}”` };
        });
        cap.toolRoundTripOk = Boolean(roundTrip?.ok);
      }

      const settings = this.getSettings();
      const catalog = buildToolCatalog(settings, { subagents: false });
      await step('Tool schemas are valid', async () => {
        const issues = invalidToolDefs(catalog);
        if (issues.length) return { ok: false, detail: issues.map((i) => `${i.name}: ${i.reason}`).join('; ') };
        return { ok: true, detail: `${catalog.length} Build tool schemas are valid and unique.` };
      });

      if (cap.completionOk) {
        const fullSet = await step('Accepts the full Build tool set', async () => {
          try {
            const r = await completeWithHeadroom(
              [{ role: 'user', content: 'List the project files in the current folder. Call one provided tool with valid JSON arguments.' }],
              catalog, { maxTokens: 512, timeoutMs: 120000 },
              (res) => res.toolCalls.length > 0,
            );
            if (!r.toolCalls.length) {
              if (r.finishReason === 'length') {
                return { ok: false, detail: 'The model ran out of output tokens before it answered the full Build tool set.' };
              }
              return { ok: false, detail: `The full Build tool set was accepted but the model did not emit a tool call (finish_reason=${r.finishReason ?? 'unknown'}). Text: “${r.content.slice(0, 80)}”` };
            }
            for (const call of r.toolCalls) {
              const valid = validateCatalogToolCall(call, catalog);
              if (!valid.ok) return { ok: false, detail: `Full Build tool set: ${valid.detail}` };
            }
            return { ok: true, detail: `Full Build tool set accepted; emitted valid ${r.toolCalls.map((c) => c.name).join(', ')} call(s).` };
          } catch (err) {
            // The full set failed. Probe each tool individually so one bad schema is named without hiding the others.
            const failing: string[] = [];
            const passed: string[] = [];
            for (const tool of catalog) {
              try {
                await this.chatComplete(kind, cfg, [{ role: 'user', content: 'Use the provided tool with valid JSON arguments.' }], [tool], { maxTokens: 256, timeoutMs: 60000 });
                passed.push(tool.function.name);
              } catch {
                failing.push(tool.function.name);
              }
            }
            cap.incompatibleTools = failing;
            const baseError = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              detail: `Full Build tool set failed (${baseError.slice(0, 180)}). ${failing.length ? `Individual tools that failed: ${failing.join(', ')}.` : ''}${passed.length ? ` Accepted individually: ${passed.join(', ')}.` : ''}`,
            };
          }
        });
        cap.buildToolsetOk = Boolean(fullSet?.ok);

        await step('Streams a tool call with valid arguments', async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 120000);
          timeout.unref?.();
          try {
            const r = await this.chatStream(
              kind, cfg,
              [{ role: 'user', content: 'List the project files in the current folder. Call one provided tool with valid JSON arguments. Do not answer in prose.' }],
              catalog, controller.signal, () => undefined, { maxTokens: 512 },
            );
            if (!r.toolCalls.length) {
              return { ok: false, detail: `Streamed reply had no tool call from the Build catalog (finish_reason=${r.finishReason ?? 'unknown'}).` };
            }
            const valid = validateCatalogToolCall(r.toolCalls[0], catalog);
            if (!valid.ok) return { ok: false, detail: `Streamed reply: ${valid.detail}` };
            return { ok: true, detail: `Streamed a valid ${r.toolCalls[0].name} call (${r.toolCalls[0].arguments.slice(0, 80)}).` };
          } catch (err) {
            return { ok: false, detail: err instanceof Error ? err.message.slice(0, 180) : String(err) };
          } finally {
            clearTimeout(timeout);
          }
        }).then((r) => {
          cap.streamedToolCallOk = Boolean(r?.ok);
        });

        if (settings.subagents?.enabled === true) {
          await step('Optional subagent tool is compatible', async () => {
            try {
              const subagentDef = buildToolCatalog(settings, { subagents: true }).find((t) => t.function.name === 'run_subagent');
              if (!subagentDef) return { ok: false, detail: 'run_subagent tool definition is missing.' };
              const r = await completeWithHeadroom(
                [{ role: 'user', content: 'Delegate a short read-only file search to one scout subagent. Call run_subagent with role scout and a short task.' }],
                [subagentDef], { maxTokens: 512, timeoutMs: 120000 },
                (res) => res.toolCalls.length > 0,
              );
              for (const call of r.toolCalls) {
                try {
                  const parsed = JSON.parse(call.arguments || '{}');
                  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, detail: 'run_subagent arguments were not a JSON object.' };
                } catch {
                  return { ok: false, detail: 'run_subagent arguments were not valid JSON.' };
                }
              }
              if (!r.toolCalls.length && r.finishReason === 'length') return { ok: false, detail: 'The model ran out of output tokens on the subagent tool.' };
              return { ok: true, detail: r.toolCalls.length ? `Emitted ${r.toolCalls[0].name} for the optional subagent tool.` : 'Subagent tool schema was accepted.' };
            } catch (err) {
              return { ok: false, detail: err instanceof Error ? err.message.slice(0, 180) : String(err) };
            }
          }).then((r) => {
            cap.subagentToolOk = Boolean(r?.ok);
          });
        }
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
    if (cap.toolCallOk && cap.buildToolsetOk === false && cap.error) {
      cap.error += ` The full Build tool set was rejected${cap.incompatibleTools?.length ? ` (${cap.incompatibleTools.join(', ')})` : ''}. Build mode stays off for this model.`;
    }
    this.onCapabilities?.(cap);
    return cap;
  }
}
