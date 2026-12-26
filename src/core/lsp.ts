import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { killGroup } from './util';

export interface LspServerSpec {
  command: string;
  args: string[];
}

export interface LspDiagnostic {
  line: number;
  column: number;
  severity: 1 | 2 | 3 | 4;
  code: string;
  message: string;
  source: string;
}

export interface LspManagerOptions {
  servers?: Record<string, LspServerSpec>;
  timeoutMs?: number;
  idleMs?: number;
  spawnFn?: typeof spawn;
}

export const DEFAULT_LSP_SERVERS: Record<string, LspServerSpec> = {
  typescript: { command: 'typescript-language-server', args: ['--stdio'] },
  python: { command: 'pyright-langserver', args: ['--stdio'] },
  rust: { command: 'rust-analyzer', args: [] },
};

export function languageForPath(path: string): string | null {
  const ext = extname(path).toLowerCase();
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return 'typescript';
  if (ext === '.py' || ext === '.pyi') return 'python';
  if (ext === '.rs') return 'rust';
  return null;
}

interface PendingRpc {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout | null;
}

interface ServerState {
  lang: string;
  spec: LspServerSpec;
  root: string;
  child: ChildProcessWithoutNullStreams | null;
  available: boolean;
  initialized: boolean;
  initPromise: Promise<boolean> | null;
  nextId: number;
  pending: Map<number, PendingRpc>;
  buffer: Buffer;
  docs: Map<string, { uri: string; version: number }>;
  diagnostics: Map<string, LspDiagnostic[]>;
  waiters: Map<string, (() => void)[]>;
  idleTimer: NodeJS.Timeout | null;
}

const SEVERITY_NAMES: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };

function normalizeDiagnostic(raw: Record<string, unknown>): LspDiagnostic {
  const range = (raw.range ?? {}) as { start?: { line?: number; character?: number } };
  const code = raw.code === undefined || raw.code === null ? '' : String(raw.code);
  const sev = Number(raw.severity);
  return {
    line: Math.max(1, Number(range.start?.line ?? 0) + 1),
    column: Math.max(1, Number(range.start?.character ?? 0) + 1),
    severity: (sev >= 1 && sev <= 4 ? sev : 1) as 1 | 2 | 3 | 4,
    code,
    message: String(raw.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
    source: String(raw.source ?? ''),
  };
}

/** Compact block appended to edit tool output (top 10 diagnostics). */
export function formatDiagnosticsBlock(path: string, diagnostics: LspDiagnostic[], cap = 10): string {
  if (!diagnostics.length) return `${path}: LSP diagnostics: no errors or warnings.`;
  const sorted = diagnostics.slice().sort((a, b) => a.severity - b.severity || a.line - b.line || a.column - b.column || a.message.localeCompare(b.message));
  const shown = sorted.slice(0, Math.max(1, Math.min(10, cap)));
  const lines = shown.map((d) => `${path}:${d.line}:${d.column} ${SEVERITY_NAMES[d.severity] ?? 'error'}${d.code ? ` [${d.code}]` : ''} ${d.message}`);
  const extra = diagnostics.length - shown.length;
  return `<lsp-diagnostics count="${diagnostics.length}" shown="${shown.length}">\n${lines.join('\n')}${extra > 0 ? `\n... and ${extra} more` : ''}\n</lsp-diagnostics>`;
}

/**
 * Lightweight in-process JSON-RPC 2.0 language server manager (stdio, Content-Length framing).
 * Spawns at most one server per language lazily; degrades to a silent no-op when unavailable.
 */
export class LspManager {
  private states = new Map<string, ServerState>();
  private servers: Record<string, LspServerSpec>;
  private timeoutMs: number;
  private idleMs: number;
  private spawnFn: typeof spawn;
  private disposed = false;

  constructor(options: LspManagerOptions = {}) {
    this.servers = options.servers ?? DEFAULT_LSP_SERVERS;
    this.timeoutMs = Math.max(100, options.timeoutMs ?? 1800);
    this.idleMs = Math.max(5000, options.idleMs ?? 90_000);
    this.spawnFn = options.spawnFn ?? spawn;
  }

  private key(lang: string, root: string): string {
    return `${lang}::${root}`;
  }

  private getState(lang: string, root: string): ServerState {
    const k = this.key(lang, root);
    let state = this.states.get(k);
    if (!state) {
      const spec = this.servers[lang];
      state = {
        lang, spec, root, child: null, available: Boolean(spec), initialized: false, initPromise: null,
        nextId: 1, pending: new Map(), buffer: Buffer.alloc(0), docs: new Map(), diagnostics: new Map(), waiters: new Map(), idleTimer: null,
      };
      this.states.set(k, state);
    }
    return state;
  }

  private send(state: ServerState, payload: Record<string, unknown>): void {
    if (!state.child || !state.child.stdin || state.child.killed) return;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    try {
      state.child.stdin.write(Buffer.concat([header, body]));
    } catch {
      /* server went away */
    }
  }

  private request(state: ServerState, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (!state.child || !state.available) return Promise.reject(new Error('LSP server unavailable'));
    const id = state.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`LSP request timed out: ${method}`));
      }, Math.max(50, timeoutMs));
      timer.unref?.();
      state.pending.set(id, { resolve, reject, timer });
      this.send(state, { jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(state: ServerState, method: string, params: Record<string, unknown>): void {
    this.send(state, { jsonrpc: '2.0', method, params });
  }

  private handleMessage(state: ServerState, msg: Record<string, unknown>): void {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = state.pending.get(Number(msg.id));
      if (!pending) return;
      state.pending.delete(Number(msg.id));
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(String((msg.error as { message?: string }).message ?? 'LSP error')));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      const params = (msg.params ?? {}) as { uri?: string; diagnostics?: unknown[] };
      if (!params.uri) return;
      const uri = String(params.uri);
      const list = Array.isArray(params.diagnostics)
        ? params.diagnostics.filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object').map(normalizeDiagnostic)
        : [];
      state.diagnostics.set(uri, list);
      const waiters = state.waiters.get(uri);
      if (waiters?.length) {
        state.waiters.delete(uri);
        for (const resolve of waiters) resolve();
      }
      return;
    }
    // Server-to-client requests need a response so the server does not hang.
    if (msg.id !== undefined && msg.method) {
      const method = String(msg.method);
      if (method === 'workspace/configuration') {
        const items = (msg.params as { items?: unknown[] } | undefined)?.items ?? [];
        this.send(state, { jsonrpc: '2.0', id: msg.id, result: items.map(() => ({})) });
      } else if (method === 'workspace/applyEdit') {
        this.send(state, { jsonrpc: '2.0', id: msg.id, result: { applied: false } });
      } else {
        this.send(state, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported' } });
      }
    }
  }

  private handleData(state: ServerState, chunk: Buffer): void {
    state.buffer = Buffer.concat([state.buffer, chunk]);
    while (true) {
      const headerEnd = state.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = state.buffer.subarray(0, headerEnd).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        state.buffer = state.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(m[1]);
      if (!Number.isFinite(length) || length < 0 || length > 10_000_000) {
        state.buffer = Buffer.alloc(0);
        return;
      }
      const total = headerEnd + 4 + length;
      if (state.buffer.length < total) return;
      const body = state.buffer.subarray(headerEnd + 4, total).toString('utf8');
      state.buffer = state.buffer.subarray(total);
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        this.handleMessage(state, parsed);
      } catch {
        /* ignore malformed message */
      }
    }
  }

  private async ensureStarted(state: ServerState): Promise<boolean> {
    if (this.disposed || !state.spec) return false;
    if (state.initialized && state.child) return true;
    if (state.initPromise) return state.initPromise;
    state.initPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        state.initialized = ok;
        resolve(ok);
      };
      try {
        const child = this.spawnFn(state.spec.command, state.spec.args, {
          cwd: state.root, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env }, windowsHide: true,
          detached: process.platform !== 'win32',
        }) as ChildProcessWithoutNullStreams;
        if (!child) {
          state.available = false;
          done(false);
          return;
        }
        // Attach error listeners before any pid check: a missing binary has no pid but still emits ENOENT.
        child.stdin?.on('error', () => undefined);
        child.stdout?.on('error', () => undefined);
        child.stderr?.on('error', () => undefined);
        child.on('error', () => {
          state.available = false;
          state.initialized = false;
          if (state.child === child) state.child = null;
          this.rejectAll(state, 'LSP server unavailable');
          done(false);
        });
        if (!child.pid) {
          state.available = false;
          done(false);
          return;
        }
        state.child = child;
        state.available = true;
        child.stdout?.on('data', (chunk: Buffer) => this.handleData(state, chunk));
        child.stderr?.on('data', () => { /* quiet: language servers log to stderr */ });
        child.on('exit', () => {
          state.child = null;
          state.initialized = false;
          this.rejectAll(state, 'LSP server exited');
        });
        this.request(state, 'initialize', {
          processId: process.pid,
          rootUri: pathToFileURL(state.root).href,
          rootPath: state.root,
          workspaceFolders: [{ uri: pathToFileURL(state.root).href, name: state.root.split('/').pop() ?? 'workspace' }],
          capabilities: {
            textDocument: { synchronization: { didSave: true }, publishDiagnostics: { relatedInformation: false } },
            workspace: { configuration: true, workspaceFolders: true },
          },
        }, Math.max(2000, this.timeoutMs * 2)).then(() => {
          if (this.disposed) { done(false); return; }
          this.notify(state, 'initialized', {});
          done(true);
        }).catch(() => done(false));
      } catch {
        state.available = false;
        done(false);
      }
    });
    return state.initPromise;
  }

  private rejectAll(state: ServerState, reason: string): void {
    for (const [id, pending] of state.pending) {
      state.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  }

  private touchIdle(state: ServerState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => this.stopState(state), this.idleMs);
    state.idleTimer.unref?.();
  }

  private stopState(state: ServerState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = null;
    const child = state.child;
    state.child = null;
    state.initialized = false;
    state.initPromise = null;
    state.docs.clear();
    state.waiters.clear();
    state.diagnostics.clear();
    this.rejectAll(state, 'LSP server stopped');
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      killGroup(child.pid, 'SIGTERM');
      setTimeout(() => {
        try {
          killGroup(child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }, 1500).unref();
    }
  }

  /** Notify an edit and await diagnostics for the file within the strict timeout. */
  async diagnosticsFor(root: string, filePath: string, content: string, timeoutMs = this.timeoutMs): Promise<{ language: string | null; diagnostics: LspDiagnostic[]; timedOut: boolean }> {
    const lang = languageForPath(filePath);
    if (!lang || !this.servers[lang] || this.disposed) return { language: null, diagnostics: [], timedOut: false };
    const state = this.getState(lang, root);
    const ok = await this.ensureStarted(state);
    if (!ok || !state.child) return { language: null, diagnostics: [], timedOut: false };
    const uri = pathToFileURL(filePath).href;
    // Drop old diagnostics so a timeout never returns results from a previous edit.
    state.diagnostics.delete(uri);
    const existing = state.docs.get(uri);
    if (!existing) {
      state.docs.set(uri, { uri, version: 1 });
      this.notify(state, 'textDocument/didOpen', { textDocument: { uri, languageId: lang, version: 1, text: content } });
    } else {
      existing.version += 1;
      this.notify(state, 'textDocument/didChange', { textDocument: { uri, version: existing.version }, contentChanges: [{ text: content }] });
    }
    this.notify(state, 'textDocument/didSave', { textDocument: { uri }, text: content });
    this.touchIdle(state);

    const wait = new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const wake = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        resolve(true);
      };
      timer = setTimeout(() => {
        const list = state.waiters.get(uri);
        if (list) {
          const idx = list.indexOf(wake);
          if (idx >= 0) list.splice(idx, 1);
          if (!list.length) state.waiters.delete(uri);
        }
        timer = null;
        resolve(false);
      }, Math.max(50, timeoutMs));
      timer.unref?.();
      const list = state.waiters.get(uri) ?? [];
      list.push(wake);
      state.waiters.set(uri, list);
    });
    const got = await wait;
    const diagnostics = state.diagnostics.get(uri) ?? [];
    const sorted = diagnostics.slice().sort((a, b) => a.severity - b.severity || a.line - b.line || a.column - b.column);
    return { language: lang, diagnostics: got ? sorted : [], timedOut: !got };
  }

  /** Diagnostics block helper for edit tool output. Unavailable servers and timeouts stay silent. */
  async diagnosticsBlock(root: string, filePath: string, rel: string, content: string, timeoutMs = this.timeoutMs): Promise<string> {
    try {
      const result = await this.diagnosticsFor(root, filePath, content, timeoutMs);
      if (!result.language || result.timedOut) return '';
      return formatDiagnosticsBlock(rel, result.diagnostics);
    } catch {
      return '';
    }
  }

  /** Stop servers for one workspace (workspace switch/close). */
  disposeWorkspace(root?: string): void {
    for (const [key, state] of Array.from(this.states.entries())) {
      if (root && state.root !== root) continue;
      this.stopState(state);
      this.states.delete(key);
    }
  }

  /** Stop every language server (app quit / SIGTERM). */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    const pids: number[] = [];
    for (const state of this.states.values()) {
      if (state.child?.pid) pids.push(state.child.pid);
      this.stopState(state);
    }
    this.states.clear();
    if (pids.length) {
      // Give servers a brief grace period to exit on SIGTERM, then force-kill leftover groups.
      await new Promise((resolve) => setTimeout(resolve, 120));
      for (const pid of pids) killGroup(pid, 'SIGKILL');
    }
  }

  /** Number of live server states (tests). */
  activeServerCount(): number {
    return Array.from(this.states.values()).filter((s) => Boolean(s.child)).length;
  }
}
