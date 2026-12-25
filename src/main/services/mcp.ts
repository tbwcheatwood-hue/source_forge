import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AppSettings, BridgeStatus, BridgeTool, Workspace } from '../../shared/contracts';
import { dataDir, expandHome, nowIso } from '../util';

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
  ) {
    this.status = {
      state: 'disconnected', workspaceId: workspace.id, workspacePath: workspace.path, protocolVersion: null,
      serverName: null, serverVersion: null, transport: 'stdio', toolCount: 0, readOnly: null, codingMode: null,
      killSwitch: null, writeTools: [], readOnlyTools: [], elicitationSupported: false, sandbox: null, error: null, checkedAt: nowIso(),
    };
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

  private env(): NodeJS.ProcessEnv {
    const bridgeDataDir = join(this.dataRoot, 'bridge-runtime', this.workspace.id);
    mkdirSync(bridgeDataDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${join(homedir(), '.local', 'bin')}:${join(homedir(), '.cargo', 'bin')}:/usr/local/bin:/usr/bin:/bin`,
      BRIDGE_WORKSPACE: this.workspace.path,
      BRIDGE_READ_ONLY: this.settings.bridge.writeEnabled ? 'false' : 'true',
      // The operator selected this exact project workspace, so its root is the write scope.
      BRIDGE_WRITE_ALLOW: '',
      BRIDGE_ALLOWED_OPERATIONS: this.settings.bridge.allowedOperations.join(','),
      BRIDGE_DATA_DIR: bridgeDataDir,
      BRIDGE_IDE_URL: process.env.BRIDGE_IDE_URL ?? 'http://127.0.0.1:8787',
    };
    return env;
  }

  async start(): Promise<void> {
    this.status = { ...this.status, state: 'connecting', error: null, checkedAt: nowIso() };
    const command = this.resolveCommand();
    if (!existsSync(command)) {
      throw new McpError(`Tim's MCP Bridge launcher was not found at ${command}. Install the Bridge or set its path in Settings > Bridge.`, 'BRIDGE_NOT_FOUND');
    }
    const child = spawn(command, [], { cwd: this.workspace.path, env: this.env(), stdio: ['pipe', 'pipe', 'pipe'] });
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
      this.status = {
        ...this.status,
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
        checkedAt: nowIso(),
      };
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
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // stdout logs are not protocol messages
      }
      void this.handleMessage(msg);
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
    if (!this.child || this.child.killed || !this.child.stdin.writable) throw new McpError('Bridge is not connected.', 'BRIDGE_DISCONNECTED');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!this.child || this.child.killed) return Promise.reject(new McpError('Bridge is not connected.', 'BRIDGE_DISCONNECTED'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new McpError(`Bridge ${method} timed out after ${Math.round(timeoutMs / 1000)}s.`, 'BRIDGE_TIMEOUT'));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  async callToolRaw(name: string, args: Record<string, unknown>, timeoutMs = 60000): Promise<{ data: unknown; text: string; isError: boolean }> {
    const result = (await this.request('tools/call', { name, arguments: args }, timeoutMs)) as {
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
    return { data, text, isError: Boolean(result.isError) };
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 60000): Promise<unknown> {
    if (!this.tools.some((t) => t.name === name)) throw new McpError(`Tool ${name} is not available on the connected Bridge.`, 'TOOL_UNAVAILABLE');
    const { data } = await this.callToolRaw(name, args, timeoutMs);
    if (data && typeof data === 'object' && (data as Record<string, unknown>).ok === false) {
      const err = (data as { error?: { code?: string; message?: string } }).error;
      throw new McpError(err?.message ?? `Bridge tool ${name} failed.`, err?.code ?? 'BRIDGE_TOOL_ERROR');
    }
    return data;
  }

  private onExit(reason: string): void {
    if (this.status.state === 'disconnected' && !this.child) return;
    this.child = null;
    if (!this.stopping) {
      this.status = { ...this.status, state: 'error', error: reason + (this.stderrTail.trim() ? ` ${this.stderrTail.trim().slice(-300)}` : ''), checkedAt: nowIso() };
  }
  }

  stop(reason?: string): void {
    this.stopping = true;
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new McpError(reason ?? 'Bridge connection closed.', 'BRIDGE_CLOSED'));
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 1500).unref();
    }
    this.status = { ...this.status, state: 'disconnected', error: null, checkedAt: nowIso() };
  }
}

export class BridgeManager {
  private sessions = new Map<string, McpSession>();
  private elicitationHandler: ((request: BridgeElicitation, workspaceId: string) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>) | null = null;
  private statusListeners = new Set<(status: BridgeStatus) => void>();

  constructor(
    private getSettings: () => AppSettings,
    private getWorkspace: (workspaceId: string) => Workspace | null,
  ) {}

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

  async reconnect(workspaceId: string): Promise<BridgeStatus> {
    this.disconnect(workspaceId);
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) return this.emptyStatus(workspaceId);
    const session = new McpSession(
      workspace,
      this.getSettings(),
      dataDir(),
      this.elicitationHandler ? (request: BridgeElicitation) => this.elicitationHandler!(request, workspace.id) : null,
    );
    this.sessions.set(workspaceId, session);
    const emit = () => this.emit(session.status);
    emit();
    try {
      await session.start();
      emit();
      return session.status;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      session.status = { ...session.status, state: 'error', error: message, checkedAt: nowIso() };
      emit();
      return session.status;
    }
  }

  async ensure(workspaceId: string): Promise<void> {
    const existing = this.sessions.get(workspaceId);
    if (existing && existing.status.state === 'connected') return;
    const status = await this.reconnect(workspaceId);
    if (status.state !== 'connected') throw new McpError(status.error ?? 'Bridge is not connected.', 'BRIDGE_UNAVAILABLE');
  }

  tools(workspaceId: string): BridgeTool[] {
    const session = this.sessions.get(workspaceId);
    if (!session || session.status.state !== 'connected') return [];
    return session.tools;
  }

  async callTool(workspaceId: string, name: string, args: Record<string, unknown>, timeoutMs = 60000): Promise<unknown> {
    await this.ensure(workspaceId);
    const session = this.sessions.get(workspaceId);
    if (!session) throw new McpError('Bridge is not connected.', 'BRIDGE_UNAVAILABLE');
    return session.callTool(name, args, timeoutMs);
  }

  disconnect(workspaceId?: string): void {
    if (workspaceId) {
      const session = this.sessions.get(workspaceId);
      if (session) {
        session.stop('Workspace closed.');
        this.sessions.delete(workspaceId);
        this.emit(session.status);
      }
      return;
    }
    for (const id of Array.from(this.sessions.keys())) this.disconnect(id);
  }

  async reconnectAllConnected(): Promise<void> {
    const ids = Array.from(this.sessions.keys()).filter((id) => this.sessions.get(id)?.status.state === 'connected');
    for (const id of ids) await this.reconnect(id);
  }
}
