import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AppSettings, BridgeStatus, BridgeTool, McpServerConfig, McpWorkspaceConfig, Workspace } from '../shared/contracts';
import type { Store } from './db';
import { dataDir, expandHome, killGroup, nowIso, safePathEnv, sha256 } from './util';

type JsonRpcId = string | number;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
  method: string;
}

interface InitializeResult {
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, unknown>;
}

export interface BridgeElicitation {
  message: string;
  requestedSchema: Record<string, unknown>;
}

export type ElicitationHandler = (request: BridgeElicitation, workspaceId: string) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>;

const KNOWN_WRITE_TOOLS = new Set([
  'ide_write_file', 'ide_run_task', 'ide_start_server', 'ide_stop_server', 'ide_patch_apply', 'ide_patch_undo',
  'build_run', 'build_cancel', 'build_preview_start', 'build_preview_stop',
]);

const CLIENT_PROTOCOL = '2025-11-25';
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const MAX_CALL_TIMEOUT_MS = 600_000;
const MAX_STDOUT_BUFFER_CHARS = 4 * 1024 * 1024;

export class McpError extends Error {
  code: string;
  constructor(message: string, code = 'MCP_ERROR') {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

class McpSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<JsonRpcId, PendingRequest>();
  private stderrTail = '';
  private stopping = false;
  private initResult: InitializeResult | null = null;
  tools: BridgeTool[] = [];
  status: BridgeStatus;

  constructor(
    private workspace: Workspace,
    private settings: AppSettings,
    private dataRoot: string,
    private elicitationHandler: ((request: BridgeElicitation) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>) | null,
    private onStatusChange?: (status: BridgeStatus) => void,
    private onUnexpectedExit?: (reason: string) => void,
  ) {
    this.status = {
      state: 'disconnected', workspaceId: workspace.id, workspacePath: workspace.path, protocolVersion: null,
      serverName: null, serverVersion: null, transport: 'stdio', toolCount: 0, readOnly: null, codingMode: null,
      killSwitch: null, writeTools: [], readOnlyTools: [], elicitationSupported: false, sandbox: null, error: null, checkedAt: nowIso(),
    };
  }

  private setStatus(patch: Partial<BridgeStatus>): void {
    this.status = { ...this.status, ...patch, checkedAt: nowIso() };
    this.onStatusChange?.(this.status);
  }

  private resolveCommand(): string {
    const configured = this.settings.bridge.command.trim();
    if (configured) return expandHome(configured);
    const homeLauncher = join(homedir(), '.local', 'bin', 'tim-mcp-bridge');
    if (existsSync(homeLauncher)) return homeLauncher;
    const localCheckout = join(process.cwd(), '..', 'tim-mcp-bridge', 'scripts', 'run_bridge.sh');
    if (existsSync(localCheckout)) return localCheckout;
    return homeLauncher;
  }

  private writeAllowList(): string {
    const entries = ['.'];
    try {
      for (const entry of readdirSync(this.workspace.path, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name.includes(',')) continue;
        entries.push(entry.name);
        if (entries.length >= 200) break;
      }
    } catch {
      /* the workspace directory is validated before connect; keep root-only if it cannot be read */
    }
    return entries.join(',');
  }

  private env(): NodeJS.ProcessEnv {
    const bridgeDataDir = join(this.dataRoot, 'bridge-runtime', this.workspace.id);
    mkdirSync(bridgeDataDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: safePathEnv(process.platform, process.env.PATH ?? process.env.Path, homedir()),
      BRIDGE_WORKSPACE: this.workspace.path,
      BRIDGE_READ_ONLY: this.settings.bridge.writeEnabled ? 'false' : 'true',
      // The operator selected this exact project workspace, so its root is the write scope.
      // The Bridge expects project folder names inside its workspace root; for a single opened
      // project, allow its top-level entries plus "." so build_run at the root is permitted.
      BRIDGE_WRITE_ALLOW: process.env.BRIDGE_WRITE_ALLOW ?? this.writeAllowList(),
      BRIDGE_ALLOWED_OPERATIONS: this.settings.bridge.allowedOperations.join(','),
      BRIDGE_DATA_DIR: bridgeDataDir,
      // Desktop apps have no controlling TTY. Use the Bridge's MCP elicitation channel so the operator
      // approves each write/execute call in Source Forge's own approval UI.
      BRIDGE_OPERATOR_CHANNEL: process.env.BRIDGE_OPERATOR_CHANNEL ?? 'client',
      BRIDGE_IDE_URL: process.env.BRIDGE_IDE_URL ?? 'http://127.0.0.1:8787',
    };
    return env;
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.stderrTail = '';
    this.setStatus({ state: 'connecting', error: null });
    const command = this.resolveCommand();
    if (!existsSync(command)) {
      throw new McpError(`Tim's MCP Bridge launcher was not found at ${command}. Install the Bridge or set its path in Settings > Bridge.`, 'BRIDGE_NOT_FOUND');
    }
    const child = spawn(command, [], { cwd: this.workspace.path, env: this.env(), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on('error', (err) => this.onExit(`Bridge failed to start: ${err.message}`));
    child.on('exit', (code, signal) => this.onExit(`Bridge exited (${signal ?? `code ${code}`}).`));
    try {
      const init = (await this.request('initialize', {
        protocolVersion: CLIENT_PROTOCOL,
        capabilities: { elicitation: {}, roots: { listChanged: false } },
        clientInfo: { name: 'source-forge', version: '1.0.0' },
      }, 20000)) as InitializeResult;
      this.initResult = init;
      this.notify('notifications/initialized');
      const listing = (await this.request('tools/list', {}, 20000)) as { tools?: Record<string, unknown>[] };
      this.tools = (listing.tools ?? []).map((t) => this.toTool(t));
      let caps: Record<string, unknown> = {};
      try {
        const capResult = await this.callToolRaw('bridge_capabilities', {}, 10000);
        const capBody = (capResult.data ?? {}) as Record<string, unknown>;
        if (capBody.ok) caps = capBody;
      } catch {
        /* capabilities are optional beyond tools/list */
      }
      const readOnlyTools = Array.isArray(caps.read_only_tools) ? (caps.read_only_tools as string[]) : this.tools.filter((t) => t.readOnly).map((t) => t.name);
      const writeTools = Array.isArray(caps.write_tools) ? (caps.write_tools as string[]) : this.tools.filter((t) => !t.readOnly).map((t) => t.name);
      const sandbox = (caps.health as { sandbox?: { backend?: string } } | undefined)?.sandbox?.backend ?? null;
      this.setStatus({
        state: 'connected',
        protocolVersion: init.protocolVersion ?? CLIENT_PROTOCOL,
        serverName: init.serverInfo?.name ?? 'unknown',
        serverVersion: init.serverInfo?.version ?? null,
        toolCount: this.tools.length,
        readOnly: typeof caps.read_only_mode === 'boolean' ? Boolean(caps.read_only_mode) : null,
        codingMode: typeof caps.coding_mode === 'boolean' ? Boolean(caps.coding_mode) : null,
        killSwitch: typeof caps.kill_switch === 'boolean' ? Boolean(caps.kill_switch) : null,
        readOnlyTools,
        writeTools,
        // The installed Bridge uses approve=true arguments, not MCP elicitation/create. Never advertise a flow it does not expose.
        elicitationSupported: false,
        sandbox,
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.stop('startup failed');
      throw new McpError(this.stderrTail.trim() ? `${message} Bridge stderr: ${this.stderrTail.trim().slice(-500)}` : message, 'BRIDGE_START_FAILED');
    }
  }

  private toTool(t: Record<string, unknown>): BridgeTool {
    const annotations = (t.annotations ?? {}) as { readOnlyHint?: boolean; destructiveHint?: boolean };
    const name = String(t.name ?? '');
    const readOnly = annotations.readOnlyHint ?? !KNOWN_WRITE_TOOLS.has(name);
    return {
      name,
      description: String(t.description ?? ''),
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
      readOnly,
      approval: readOnly ? 'not required' : 'operator approval required before approve=true is sent',
    };
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_STDOUT_BUFFER_CHARS) this.buffer = this.buffer.slice(-MAX_STDOUT_BUFFER_CHARS);
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = null; // stdout logs are not protocol messages
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      void this.handleMessage(parsed as Record<string, unknown>).catch(() => undefined);
    }
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const hasId = 'id' in msg && msg.id !== null && msg.id !== undefined;
    if (hasId && typeof msg.method === 'string') {
      await this.handleServerRequest(msg.id as JsonRpcId, msg.method, (msg.params ?? {}) as Record<string, unknown>);
      return;
    }
    if (hasId) {
      const pending = this.pending.get(msg.id as JsonRpcId);
      if (!pending) return;
      this.pending.delete(msg.id as JsonRpcId);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = msg.error as { code?: number; message?: string };
        pending.reject(new McpError(err.message ?? 'Bridge returned a JSON-RPC error.', `RPC_${err.code ?? 'ERROR'}`));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  private async handleServerRequest(id: JsonRpcId, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === 'elicitation/create') {
      const handler = this.elicitationHandler;
      if (!handler) {
        this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Operator is not available to confirm this elicitation.' } });
        return;
      }
      try {
        const paramsMessage = typeof params.message === 'string' ? params.message : 'The Bridge requests operator confirmation.';
        const requestedSchema = params.requestedSchema && typeof params.requestedSchema === 'object' ? (params.requestedSchema as Record<string, unknown>) : {};
        const result = await handler({ message: paramsMessage, requestedSchema });
        this.send({ jsonrpc: '2.0', id, result });
      } catch (err) {
        this.send({ jsonrpc: '2.0', id, result: { action: 'cancel' } });
      }
      return;
    }
    if (method === 'ping') {
      this.send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Source Forge does not implement ${method}.` } });
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin.writable) throw new McpError('Bridge is not connected.', 'BRIDGE_DISCONNECTED');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!this.child || this.child.exitCode !== null) return Promise.reject(new McpError('Bridge is not connected.', 'BRIDGE_DISCONNECTED'));
    if (signal?.aborted) return Promise.reject(new McpError(`Bridge ${method} cancelled.`, 'BRIDGE_CANCELLED'));
    const id = this.nextId++;
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const done = (fn: (value: unknown) => void) => (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const onAbort = () => {
        this.pending.delete(id);
        done(reject)(new McpError(`Bridge ${method} cancelled.`, 'BRIDGE_CANCELLED'));
      };
      timer = setTimeout(() => {
        this.pending.delete(id);
        done(reject)(new McpError(`Bridge ${method} timed out after ${Math.round(effectiveTimeout / 1000)}s.`, 'BRIDGE_TIMEOUT'));
      }, effectiveTimeout);
      this.pending.set(id, { resolve: done(resolve), reject: done(reject), timer, method });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        done(reject)(err as Error);
      }
    });
  }

  async callToolRaw(name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<{ data: unknown; text: string; isError: boolean }> {
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_CALL_TIMEOUT_MS) : DEFAULT_CALL_TIMEOUT_MS;
    const result = (await this.request('tools/call', { name, arguments: args }, effectiveTimeout, signal)) as {
      content?: { type?: string; text?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    const text = (result.content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
    let data: unknown = result.structuredContent ?? null;
    if (data === null) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { ok: !result.isError, raw: text };
      }
    }
    // The installed Bridge wraps structured tool results as { result: <payload> }. Unwrap it so
    // success/error checks see the real payload instead of a wrapper object.
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data as Record<string, unknown>).length === 1 && 'result' in (data as Record<string, unknown>)) {
      data = (data as { result: unknown }).result;
    }
    return { data, text, isError: Boolean(result.isError) };
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    const data = await this.callToolData(name, args, timeoutMs, signal);
    if (data && typeof data === 'object' && (data as Record<string, unknown>).ok === false) {
      const err = (data as { error?: { code?: string; message?: string } }).error;
      throw new McpError(err?.message ?? `Bridge tool ${name} failed.`, err?.code ?? 'BRIDGE_TOOL_ERROR');
    }
    return data;
  }

  /** Return the Bridge payload even when ok=false, so failing checks keep their real output. */
  async callToolData(name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    if (!this.tools.some((t) => t.name === name)) throw new McpError(`Tool ${name} is not available on the connected Bridge.`, 'TOOL_UNAVAILABLE');
    const { data } = await this.callToolRaw(name, args, timeoutMs, signal);
    return data;
  }

  private onExit(reason: string): void {
    if (!this.child) return; // exit/error already handled once
    this.child = null;
    if (this.stopping) return;
    const detail = reason + (this.stderrTail.trim() ? ` ${this.stderrTail.trim().slice(-300)}` : '');
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new McpError(detail, 'BRIDGE_DISCONNECTED'));
    }
    this.pending.clear();
    // A crash while starting is handled by start()/connect(); only connected sessions auto-reconnect here.
    const wasConnecting = this.status.state === 'connecting';
    this.setStatus({ state: 'error', error: detail });
    if (!wasConnecting) this.onUnexpectedExit?.(detail);
  }

  stop(reason?: string, silent = false): void {
    this.stopping = true;
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new McpError(reason ?? 'Bridge connection closed.', 'BRIDGE_CLOSED'));
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      killGroup(child.pid, 'SIGTERM');
      const timer = setTimeout(() => {
        if (child.exitCode === null) killGroup(child.pid, 'SIGKILL');
      }, 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
    if (!silent) this.setStatus({ state: 'disconnected', error: null });
  }
}

export interface BridgeManagerOptions {
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectMaxAttempts?: number;
  dataDir?: string;
}

export class BridgeManager {
  private sessions = new Map<string, McpSession>();
  private elicitationHandler: ((request: BridgeElicitation, workspaceId: string) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>) | null = null;
  private statusListeners = new Set<(status: BridgeStatus) => void>();
  private reconnectTimers = new Map<string, NodeJS.Timeout>();
  private reconnectAttempts = new Map<string, number>();
  private reconnectBaseMs: number;
  private reconnectMaxMs: number;
  private reconnectMaxAttempts: number;
  private appDataDir: string | null;

  constructor(
    private getSettings: () => AppSettings,
    private getWorkspace: (workspaceId: string) => Workspace | null,
    options: BridgeManagerOptions = {},
  ) {
    const envBase = Number(process.env.SOURCE_FORGE_MCP_BACKOFF_MS);
    this.reconnectBaseMs = options.reconnectBaseMs ?? (Number.isFinite(envBase) && envBase > 0 ? envBase : 1000);
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.reconnectMaxAttempts = options.reconnectMaxAttempts ?? 6;
    this.appDataDir = options.dataDir ?? null;
  }

  onStatus(listener: (status: BridgeStatus) => void): void {
    this.statusListeners.add(listener);
  }

  setElicitationHandler(handler: ElicitationHandler): void {
    this.elicitationHandler = handler;
  }

  private emptyStatus(workspaceId?: string): BridgeStatus {
    return {
      state: 'disconnected', workspaceId: workspaceId ?? null, workspacePath: workspaceId ? this.getWorkspace(workspaceId)?.path ?? null : null,
      protocolVersion: null, serverName: null, serverVersion: null, transport: 'stdio', toolCount: 0, readOnly: null,
      codingMode: null, killSwitch: null, writeTools: [], readOnlyTools: [], elicitationSupported: false, sandbox: null, error: null, checkedAt: nowIso(),
    };
  }

  private emit(status: BridgeStatus): void {
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        /* UI listener errors must not affect the Bridge */
      }
    }
  }

  getStatus(workspaceId?: string): BridgeStatus {
    if (!workspaceId) return this.emptyStatus();
    return this.sessions.get(workspaceId)?.status ?? this.emptyStatus(workspaceId);
  }

  isConnected(workspaceId: string): boolean {
    return this.sessions.get(workspaceId)?.status.state === 'connected';
  }

  reconnectAttemptCount(workspaceId: string): number {
    return this.reconnectAttempts.get(workspaceId) ?? 0;
  }

  private clearReconnect(workspaceId: string): void {
    const timer = this.reconnectTimers.get(workspaceId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(workspaceId);
  }

  private scheduleReconnect(workspaceId: string): void {
    if (!this.getWorkspace(workspaceId) || this.reconnectTimers.has(workspaceId)) return;
    const attempt = (this.reconnectAttempts.get(workspaceId) ?? 0) + 1;
    this.reconnectAttempts.set(workspaceId, attempt);
    if (attempt > this.reconnectMaxAttempts) return;
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** (attempt - 1));
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(workspaceId);
      if (!this.sessions.has(workspaceId)) return;
      void this.connect(workspaceId, false);
    }, delay);
    timer.unref?.();
    this.reconnectTimers.set(workspaceId, timer);
  }

  async reconnect(workspaceId: string): Promise<BridgeStatus> {
    this.clearReconnect(workspaceId);
    this.reconnectAttempts.set(workspaceId, 0);
    return this.connect(workspaceId, true);
  }

  private async connect(workspaceId: string, manual: boolean): Promise<BridgeStatus> {
    this.clearReconnect(workspaceId);
    const previous = this.sessions.get(workspaceId);
    if (previous) previous.stop('Reconnecting.', true);
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) return this.emptyStatus(workspaceId);
    const session = new McpSession(
      workspace,
      this.getSettings(),
      this.appDataDir ?? dataDir(),
      this.elicitationHandler ? (request: BridgeElicitation) => this.elicitationHandler!(request, workspace.id) : null,
      (status) => this.emit(status),
      () => this.scheduleReconnect(workspaceId),
    );
    this.sessions.set(workspaceId, session);
    this.emit(session.status);
    try {
      await session.start();
      this.reconnectAttempts.set(workspaceId, 0);
      return session.status;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      session.status = { ...session.status, state: 'error', error: message, checkedAt: nowIso() };
      this.emit(session.status);
      if (manual) {
        this.reconnectAttempts.set(workspaceId, 0);
      }
      this.scheduleReconnect(workspaceId);
      return session.status;
    }
  }

  async ensure(workspaceId: string): Promise<void> {
    const existing = this.sessions.get(workspaceId);
    if (existing && existing.status.state === 'connected') return;
    const status = await this.connect(workspaceId, false);
    if (status.state !== 'connected') throw new McpError(status.error ?? 'Bridge is not connected.', 'BRIDGE_UNAVAILABLE');
  }

  tools(workspaceId: string): BridgeTool[] {
    const session = this.sessions.get(workspaceId);
    if (!session || session.status.state !== 'connected') return [];
    return session.tools;
  }

  async callTool(workspaceId: string, name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    await this.ensure(workspaceId);
    const session = this.sessions.get(workspaceId);
    if (!session) throw new McpError('Bridge is not connected.', 'BRIDGE_UNAVAILABLE');
    const effective = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_CALL_TIMEOUT_MS) : DEFAULT_CALL_TIMEOUT_MS;
    return session.callTool(name, args, effective, signal);
  }

  /** Call a Bridge tool and return its structured payload even when ok=false. */
  async callToolData(workspaceId: string, name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    await this.ensure(workspaceId);
    const session = this.sessions.get(workspaceId);
    if (!session) throw new McpError('Bridge is not connected.', 'BRIDGE_UNAVAILABLE');
    const effective = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_CALL_TIMEOUT_MS) : DEFAULT_CALL_TIMEOUT_MS;
    return session.callToolData(name, args, effective, signal);
  }

  disconnect(workspaceId?: string): void {
    if (workspaceId) {
      this.clearReconnect(workspaceId);
      this.reconnectAttempts.delete(workspaceId);
      const session = this.sessions.get(workspaceId);
      if (session) {
        this.sessions.delete(workspaceId);
        session.stop('Workspace closed.');
        this.emit(session.status);
      }
      return;
    }
    for (const id of Array.from(this.sessions.keys())) this.disconnect(id);
    for (const id of Array.from(this.reconnectTimers.keys())) {
      this.clearReconnect(id);
      this.reconnectAttempts.delete(id);
    }
  }

  async reconnectAllConnected(): Promise<void> {
    const ids = Array.from(this.sessions.keys()).filter((id) => this.sessions.get(id)?.status.state === 'connected');
    for (const id of ids) await this.reconnect(id);
  }
}

// ---- portable .mcp.json discovery and workspace trust ------------------------

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((v): v is string => typeof v === 'string').map((v) => v.slice(0, 2000));
  return list.length ? list : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && k.trim()) out[k.trim().slice(0, 120)] = v.slice(0, 4000);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Parse `.mcp.json` text. Supports the standard `mcpServers` key and VS Code's `servers` key. */
export function parseMcpConfigText(text: string): McpServerConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const root = parsed as Record<string, unknown>;
  const block = root.mcpServers ?? root.servers;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return [];
  const servers: McpServerConfig[] = [];
  for (const [rawName, rawConfig] of Object.entries(block as Record<string, unknown>)) {
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) continue;
    const cfg = rawConfig as Record<string, unknown>;
    const name = rawName.trim();
    if (!name || name.length > 80) continue;
    const url = typeof cfg.url === 'string' && cfg.url.trim() ? cfg.url.trim().slice(0, 1000) : undefined;
    const command = typeof cfg.command === 'string' && cfg.command.trim() ? expandHome(cfg.command.trim()).slice(0, 1000) : undefined;
    const rawType = typeof cfg.type === 'string' ? cfg.type.toLowerCase() : '';
    const type: McpServerConfig['type'] = rawType === 'stdio' || !url ? 'stdio' : rawType === 'sse' ? 'sse' : 'http';
    if (type === 'stdio' && !command) continue;
    if (type !== 'stdio' && !url) continue;
    servers.push({
      name, type,
      ...(command ? { command } : {}),
      ...(stringList(cfg.args) ? { args: stringList(cfg.args)! } : {}),
      ...(stringRecord(cfg.env) ? { env: stringRecord(cfg.env)! } : {}),
      ...(url ? { url } : {}),
      ...(stringRecord(cfg.headers) ? { headers: stringRecord(cfg.headers)! } : {}),
    });
  }
  return servers.sort((a, b) => a.name.localeCompare(b.name));
}

function readSmallJson(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function discoverMcpServers(workspace: Pick<Workspace, 'path'>, home = homedir()): { servers: McpServerConfig[]; source: 'workspace' | 'global'; hasWorkspaceConfig: boolean; workspaceHasStdio: boolean; configHash: string } {
  const workspaceText = readSmallJson(join(workspace.path, '.mcp.json'));
  const hasWorkspaceConfig = workspaceText !== null;
  const workspaceServers = workspaceText !== null ? parseMcpConfigText(workspaceText) : [];
  const globalText = readSmallJson(join(home, '.sourceforge', 'mcp.json'));
  const globalServers = globalText !== null ? parseMcpConfigText(globalText) : [];
  // Global servers stay available; workspace servers override same-name global entries.
  const merged = new Map(globalServers.map((s) => [s.name, s]));
  for (const server of workspaceServers) merged.set(server.name, server);
  return {
    servers: Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name)),
    source: workspaceServers.length ? 'workspace' : 'global',
    hasWorkspaceConfig,
    workspaceHasStdio: workspaceServers.some((s) => s.type === 'stdio'),
    // Trust binds only to workspace-scoped server commands, not global user config.
    configHash: sha256(JSON.stringify(workspaceServers)),
  };
}

export function getWorkspaceMcpConfig(store: Store, workspace: Pick<Workspace, 'id' | 'path'>, home = homedir()): McpWorkspaceConfig {
  const { workspaceHasStdio, ...discovered } = discoverMcpServers(workspace, home);
  const stored = store.getMeta(`mcpTrust:${workspace.id}`);
  const trusted = !discovered.hasWorkspaceConfig || stored === discovered.configHash;
  return {
    ...discovered,
    trusted,
    needsTrust: discovered.hasWorkspaceConfig && workspaceHasStdio && !trusted,
  };
}

/** One-time workspace trust for workspace-scoped stdio MCP commands. */
export function trustWorkspaceMcp(store: Store, workspace: Pick<Workspace, 'id' | 'path'>, home = homedir()): McpWorkspaceConfig {
  const discovered = discoverMcpServers(workspace, home);
  store.setMeta(`mcpTrust:${workspace.id}`, discovered.configHash);
  return getWorkspaceMcpConfig(store, workspace, home);
}

const MUTATING_MCP_NAME = /(write|patch|delete|remove|create|run|exec|shell|start|stop|apply|undo|cancel|build_)/i;

/** True when an MCP tool name looks mutating; plan mode never exposes these. */
export function isMutatingMcpTool(name: string): boolean {
  return KNOWN_WRITE_TOOLS.has(name) || MUTATING_MCP_NAME.test(name);
}
