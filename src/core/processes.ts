import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { PreviewCommand, PreviewSession, TerminalSession, Workspace } from '../shared/contracts';
import { isInside, killGroup, newId, nowIso, readTextIfExists, redactSecrets, safePathEnv } from './util';
import type { WorkspaceService } from './files';

const SAFE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY', 'NVM_DIR', 'NODE_PATH', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'GOROOT', 'JAVA_HOME', 'DOTNET_ROOT', 'VIRTUAL_ENV', 'PYENV_ROOT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'];

const LOCAL_URL_PATTERN = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})(?:\/[^\s"'<>]*)?/i;

/** Find the first loopback URL printed by a dev server. */
export function findLocalUrl(text: string): string | null {
  const match = LOCAL_URL_PATTERN.exec(text);
  if (!match) return null;
  return match[0].replace(/[.,;:)\]]+$/, '');
}

export function isNonLoopbackLocalBind(text: string): boolean {
  return /(?:^|[^\d.])0\.0\.0\.0:\d+/.test(text);
}

function safeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: 'C.UTF-8' };
  for (const key of SAFE_ENV_KEYS) {
    if (key === 'PATH') continue;
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = safePathEnv(process.platform, process.env.PATH ?? process.env.Path, homedir());
  return env;
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function isExecutable(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    // Any execute bit is enough to list a launch candidate. The spawn itself reports real permission errors.
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function detectPreviewCommands(workspace: Workspace): PreviewCommand[] {
  const dir = workspace.path;
  const commands: PreviewCommand[] = [];
  const pkg = readTextIfExists(join(dir, 'package.json'));
  let hasNodeScript = false;
  if (pkg) {
    try {
      const parsed = JSON.parse(pkg) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const scripts = parsed.scripts ?? {};
      const deps = { ...(parsed.dependencies ?? {}), ...(parsed.devDependencies ?? {}) };
      const usesVite = Boolean(deps.vite);
      const hasServerDep = Boolean(deps.next || deps.vite || deps['react-scripts'] || deps.webpack || deps.express || deps.fastify || deps.koa || deps.hono || deps['@nestjs/core']);
      const looksWebScript = (name: string): boolean => {
        const body = scripts[name] ?? '';
        return usesVite || hasServerDep || /\b(vite|next|serve|http-server|webpack|parcel)\b/.test(body) || /server|app|site|web/.test(name);
      };
      const scriptNames = ['dev', 'start', 'preview'].filter((n) => typeof scripts[n] === 'string');
      for (const name of scriptNames) {
        const body = scripts[name];
        const web = looksWebScript(name) || (existsSync(join(dir, 'server.mjs')) && /node\s+server/.test(body));
        const args = ['run', name];
        if (usesVite && web) args.push('--', '--host', '127.0.0.1', '--port', '{port}');
        commands.push({
          label: `npm run ${name}`,
          command: 'npm',
          args,
          kind: web ? 'web' : 'native',
          url: web ? 'http://127.0.0.1:{port}' : undefined,
          detectedFrom: `package.json scripts.${name} = ${JSON.stringify(body)}`,
        });
        hasNodeScript = true;
      }
    } catch {
      /* malformed manifest: no invented command */
    }
  }
  if (!hasNodeScript && existsSync(join(dir, 'index.html'))) {
    commands.push({
      label: 'Static preview (Python http.server)',
      command: 'python3',
      args: ['-m', 'http.server', '{port}', '--bind', '127.0.0.1'],
      kind: 'web',
      url: 'http://127.0.0.1:{port}',
      detectedFrom: 'index.html with no package.json start script',
    });
  }
  const py = readTextIfExists(join(dir, 'pyproject.toml')) ?? readTextIfExists(join(dir, 'requirements.txt')) ?? '';
  if (py) {
    if (/fastapi|uvicorn/i.test(py)) {
      const module = existsSync(join(dir, 'main.py')) ? 'main:app' : existsSync(join(dir, 'app.py')) ? 'app:app' : 'main:app';
      commands.push({ label: 'Uvicorn dev server', command: 'python3', args: ['-m', 'uvicorn', module, '--host', '127.0.0.1', '--port', '{port}'], kind: 'web', url: 'http://127.0.0.1:{port}', detectedFrom: 'FastAPI/Uvicorn manifest' });
    } else if (/flask/i.test(py)) {
      const app = existsSync(join(dir, 'app.py')) ? 'app.py' : 'main.py';
      commands.push({ label: 'Flask dev server', command: 'python3', args: ['-m', 'flask', '--app', app, 'run', '--host', '127.0.0.1', '--port', '{port}'], kind: 'web', url: 'http://127.0.0.1:{port}', detectedFrom: `Flask manifest with ${app}` });
    } else if (existsSync(join(dir, 'app.py')) || existsSync(join(dir, 'main.py'))) {
      const entry = existsSync(join(dir, 'app.py')) ? 'app.py' : 'main.py';
      commands.push({ label: `Run ${entry}`, command: 'python3', args: [entry], kind: 'native', detectedFrom: `${entry} with no web framework detected` });
    }
  }
  if (existsSync(join(dir, 'Cargo.toml'))) {
    commands.push({ label: 'cargo run', command: 'cargo', args: ['run'], kind: 'native', detectedFrom: 'Cargo.toml' });
  }
  if (existsSync(join(dir, 'go.mod'))) {
    commands.push({ label: 'go run .', command: 'go', args: ['run', '.'], kind: 'native', detectedFrom: 'go.mod' });
  }
  if (existsSync(join(dir, 'CMakeLists.txt')) && existsSync(join(dir, 'build'))) {
    const candidates: string[] = [];
    const scan = (d: string, depth: number): void => {
      if (depth > 2) return;
      for (const name of readdirSync(d)) {
        if (name.startsWith('.') || ['CMakeFiles', 'Testing', 'cmake'].includes(name)) continue;
        const p = join(d, name);
        let st;
        try {
          st = statSync(p);
        } catch {
          continue;
        }
        if (st.isDirectory()) scan(p, depth + 1);
        else if (isExecutable(p) && !['.so', '.a', '.cmake', '.sh', '.py'].includes(extname(p))) candidates.push(p);
      }
    };
    try {
      scan(join(dir, 'build'), 0);
    } catch {
      /* no readable build directory */
    }
    if (candidates.length) {
      const rel = candidates[0].slice(dir.length + 1);
      commands.push({ label: `Launch build/${rel}`, command: join(dir, 'build', rel), args: [], kind: 'native', detectedFrom: 'existing CMake build artifact' });
    }
  }
  return commands.slice(0, 4);
}

interface TerminalRecord {
  info: TerminalSession;
  child: ChildProcess;
  lastActivityAt: number;
}

export class TerminalManager {
  private records = new Map<string, TerminalRecord>();
  private retired = new Set<number>();
  private helperPath: string;

  constructor(
    helperPath: string,
    private resolveCwd: (workspaceId: string, cwd?: string) => string,
    private emitData: (event: { sessionId: string; data: string }) => void,
    private emitExit: (event: { sessionId: string; exitCode: number | null }) => void,
  ) {
    this.helperPath = helperPath;
  }

  list(workspaceId?: string): TerminalSession[] {
    return Array.from(this.records.values()).filter((r) => !workspaceId || r.info.workspaceId === workspaceId).map((r) => r.info);
  }

  create(input: { workspaceId: string; cwd?: string; title?: string }): TerminalSession {
    const cwd = this.resolveCwd(input.workspaceId, input.cwd);
    const env = safeEnv();
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    env.SF_ROWS = '28';
    env.SF_COLS = '110';
    env.SF_PS1 = '\\[\\e[38;5;75m\\]source-forge\\[\\e[0m\\]:\\w\\$ ';
    const pythonBin = process.platform === 'win32' ? 'python' : '/usr/bin/python3';
    if (!env.SHELL) env.SHELL = process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/bash';
    const child = spawn(pythonBin, [this.helperPath, cwd], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      // On POSIX the helper is a process-group leader, so a negative-PID kill reaches it.
      // On Windows, killGroup uses taskkill /T to reap the whole tree.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const info: TerminalSession = {
      id: newId('term'), workspaceId: input.workspaceId, title: input.title ?? 'shell', cwd, pid: child.pid ?? null, createdAt: nowIso(), alive: true,
    };
    const record: TerminalRecord = { info, child, lastActivityAt: Date.now() };
    this.records.set(info.id, record);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => {
      record.lastActivityAt = Date.now();
      const text = stdoutDecoder.write(chunk);
      if (text) this.emitData({ sessionId: info.id, data: text });
    });
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-2000);
    });
    let finished = false;
    const finish = (code: number | null, extra: string): void => {
      if (finished) return;
      finished = true;
      info.alive = false;
      if (extra) this.emitData({ sessionId: info.id, data: extra });
      const outTail = stdoutDecoder.end();
      if (outTail) this.emitData({ sessionId: info.id, data: outTail });
      const errTail = stderrDecoder.end();
      if (errTail) stderrTail = (stderrTail + errTail).slice(-2000);
      if (stderrTail.trim()) this.emitData({ sessionId: info.id, data: `\r\n[terminal stderr] ${redactSecrets(stderrTail.trim())}\r\n` });
      this.emitExit({ sessionId: info.id, exitCode: code });
      this.records.delete(info.id);
    };
    child.on('error', (err) => {
      finish(null, `\r\n[terminal error] ${err.message}\r\n`);
    });
    child.on('exit', (code) => {
      finish(code, '');
    });
    return info;
  }

  write(sessionId: string, data: string): void {
    const record = this.records.get(sessionId);
    if (!record || !record.info.alive) return;
    record.lastActivityAt = Date.now();
    try {
      record.child.stdin?.write(data);
    } catch {
      /* process already gone */
    }
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const record = this.records.get(sessionId);
    if (!record || !record.info.alive) return;
    try {
      const control = record.child.stdio[3] as NodeJS.WritableStream | null;
      control?.write(`${JSON.stringify({ type: 'resize', cols, rows })}\n`);
    } catch {
      /* best effort; the PTY may have closed */
    }
  }

  async close(sessionId: string): Promise<void> {
    const record = this.records.get(sessionId);
    if (!record) return;
    record.info.alive = false;
    try {
      record.child.stdin?.end();
    } catch {
      /* ignore */
    }
    const pid = record.child.pid;
    if (pid) this.retired.add(pid);
    killGroup(pid, 'SIGHUP');
    setTimeout(() => {
      try {
        // Kill the helper group after the grace period even if the helper exited, so no descendant survives.
        killGroup(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      if (pid) this.retired.delete(pid);
    }, 1800).unref();
    this.records.delete(sessionId);
  }

  closeAll(): void {
    for (const id of Array.from(this.records.keys())) void this.close(id);
  }

  /** Close terminal shells with no input/output since `idleMs`. Returns closed session ids. */
  reapIdle(idleMs = 15 * 60_000, now = Date.now()): string[] {
    const reaped: string[] = [];
    for (const [id, record] of Array.from(this.records.entries())) {
      if (now - record.lastActivityAt < idleMs) continue;
      reaped.push(id);
      void this.close(id);
    }
    return reaped;
  }

  /** Last-resort shutdown: kill every helper and shell group immediately, including recently closed ones. */
  forceKillAll(): void {
    for (const record of this.records.values()) {
      record.info.alive = false;
      try {
        record.child.stdin?.end();
      } catch {
        /* ignore */
      }
      killGroup(record.child.pid, 'SIGKILL');
      if (record.child.pid) this.retired.add(record.child.pid);
    }
    for (const pid of this.retired) {
      try {
        killGroup(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    this.retired.clear();
    this.records.clear();
  }
}

interface RunnerRecord {
  session: PreviewSession;
  child: ChildProcess;
  readyTimer: NodeJS.Timeout | null;
  waitTimer: NodeJS.Timeout | null;
  logChunks: string[];
  emitTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  lastActivityAt: number;
}

export interface ProcessRunnerOptions {
  /** Inactivity timeout before a background dev server is reaped (default 15 minutes). */
  idleMs?: number;
  onIdleReap?: (session: PreviewSession) => void;
}

export class ProcessRunner {
  private runners = new Map<string, RunnerRecord>();
  private retired = new Set<number>();
  private idleMs: number;
  private onIdleReap: ((session: PreviewSession) => void) | null;

  constructor(private emit: (session: PreviewSession) => void, options: ProcessRunnerOptions = {}) {
    this.idleMs = Math.max(1000, options.idleMs ?? 15 * 60_000);
    this.onIdleReap = options.onIdleReap ?? null;
  }

  /** Mark preview/terminal activity for a workspace so its idle timer restarts. */
  touch(workspaceId: string): void {
    const record = this.runners.get(workspaceId);
    if (!record) return;
    record.lastActivityAt = Date.now();
    this.scheduleIdle(record);
  }

  private scheduleIdle(record: RunnerRecord): void {
    if (record.idleTimer) clearTimeout(record.idleTimer);
    const remaining = Math.max(50, this.idleMs - (Date.now() - record.lastActivityAt));
    record.idleTimer = setTimeout(() => {
      record.idleTimer = null;
      const current = this.runners.get(record.session.workspaceId);
      if (current !== record) return;
      if (Date.now() - record.lastActivityAt < this.idleMs) {
        this.scheduleIdle(record);
        return;
      }
      const session = record.session;
      void this.stop(record.session.workspaceId).then(() => this.onIdleReap?.(session));
    }, remaining);
    record.idleTimer.unref?.();
  }

  /** Deterministically reap servers idle for at least the configured timeout. */
  reapIdle(now = Date.now()): string[] {
    const reaped: string[] = [];
    for (const [workspaceId, record] of Array.from(this.runners.entries())) {
      if (now - record.lastActivityAt < this.idleMs) continue;
      reaped.push(workspaceId);
      const session = record.session;
      void this.stop(workspaceId).then(() => this.onIdleReap?.(session));
    }
    return reaped;
  }

  /** Stop background dev servers that do not belong to the active workspace. */
  stopAllExcept(workspaceId: string | null): string[] {
    const stopped: string[] = [];
    for (const id of Array.from(this.runners.keys())) {
      if (id === workspaceId) continue;
      stopped.push(id);
      void this.stop(id);
    }
    return stopped;
  }

  status(workspaceId: string): PreviewSession | null {
    return this.runners.get(workspaceId)?.session ?? null;
  }

  private flush(record: RunnerRecord): void {
    if (record.emitTimer) return;
    record.emitTimer = setTimeout(() => {
      record.emitTimer = null;
      this.emit(record.session);
    }, 150);
  }

  async start(workspace: Workspace, commands: PreviewCommand[], commandIndex = 0): Promise<PreviewSession> {
    await this.stop(workspace.id);
    const command = commands[commandIndex] ?? commands[0];
    if (!command) throw new Error('No verified launch command was detected for this project.');
    const port = command.kind === 'web' ? await freePort() : null;
    const args = command.args.map((a) => (port ? a.replace('{port}', String(port)) : a));
    const env = safeEnv();
    if (command.kind === 'web') {
      env.PORT = String(port);
      env.HOST = '127.0.0.1';
      env.BROWSER = 'none';
      env.VITE_HOST = '127.0.0.1';
    }
    const id = newId('preview');
    const session: PreviewSession = {
      id, workspaceId: workspace.id, kind: command.kind, title: command.label, command: command.command, args, cwd: workspace.path,
      url: command.kind === 'web' && command.url && port ? command.url.replace('{port}', String(port)) : null,
      port, pid: null, status: 'starting', exitCode: null, startedAt: nowIso(), stoppedAt: null, logTail: '', error: null, detectedFrom: command.detectedFrom,
    };
    const child = spawn(command.command, args, { cwd: workspace.path, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    session.pid = child.pid ?? null;
    const record: RunnerRecord = { session, child, readyTimer: null, waitTimer: null, logChunks: [], emitTimer: null, idleTimer: null, lastActivityAt: Date.now() };
    this.runners.set(workspace.id, record);
    this.scheduleIdle(record);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const appendText = (decoded: string) => {
      record.lastActivityAt = Date.now();
      this.scheduleIdle(record);
      const text = redactSecrets(decoded);
      record.logChunks.push(text);
      const joined = record.logChunks.join('');
      record.logChunks = [joined.slice(-60_000)];
      session.logTail = joined.slice(-30_000);
      const detectedUrl = findLocalUrl(text);
      if (detectedUrl && (session.status === 'starting' || (session.status === 'running' && !session.url))) {
        const portMatch = /:(\d{2,5})(?:\/|$)/.exec(detectedUrl);
        session.kind = 'web';
        session.url = detectedUrl;
        session.port = portMatch ? Number(portMatch[1]) : null;
        if (session.status === 'starting') {
          session.status = 'running';
          if (record.waitTimer) clearTimeout(record.waitTimer);
        }
      }
      if (isNonLoopbackLocalBind(text) && command.kind === 'web') {
        session.error = 'The process reports a 0.0.0.0 listener. This preview requires a loopback-only listener.';
      }
      this.flush(record);
    };
    const append = (decoder: StringDecoder) => (chunk: Buffer) => {
      const text = decoder.write(chunk);
      if (text) appendText(text);
    };
    child.stdout?.on('data', append(stdoutDecoder));
    child.stderr?.on('data', append(stderrDecoder));
    child.on('error', (err) => {
      if (record.waitTimer) clearTimeout(record.waitTimer);
      if (record.readyTimer) clearTimeout(record.readyTimer);
      if (record.idleTimer) clearTimeout(record.idleTimer);
      record.idleTimer = null;
      if (this.runners.get(workspace.id) === record) this.runners.delete(workspace.id);
      session.status = 'failed';
      session.error = `Could not start ${command.command}: ${err.message}`;
      session.logTail += `\n${session.error}`;
      session.stoppedAt = nowIso();
      this.emit(session);
    });
    child.on('exit', (code, signal) => {
      if (record.waitTimer) clearTimeout(record.waitTimer);
      if (record.readyTimer) clearTimeout(record.readyTimer);
      if (record.idleTimer) clearTimeout(record.idleTimer);
      record.idleTimer = null;
      const outTail = stdoutDecoder.end();
      if (outTail) appendText(outTail);
      const errTail = stderrDecoder.end();
      if (errTail) appendText(errTail);
      const wasStopped = session.status === 'stopped';
      session.exitCode = code;
      session.stoppedAt = nowIso();
      if (!wasStopped) {
        if (session.status === 'starting') {
          session.status = 'failed';
          session.error = `The process exited before it became ready (${signal ?? `exit ${code}`}).`;
        } else {
          session.status = code === 0 || signal === 'SIGTERM' ? 'exited' : 'failed';
          if (session.status === 'failed' && !session.error) session.error = `Process exited unexpectedly (${signal ?? `code ${code}`}).`;
        }
      }
      this.emit(session);
    });
    if (command.kind === 'web') {
      // If the URL was precomputed. it is reachable only after the process starts listening; poll before showing Ready.
      record.waitTimer = setTimeout(async () => {
        if (session.status !== 'starting' && session.status !== 'running') return;
        if (session.url && (await this.probe(session.url))) {
          if (session.status === 'starting') {
            session.status = 'running';
            this.emit(session);
          }
          return;
        }
        if (session.status === 'starting') {
          session.status = 'failed';
          session.error = 'The process did not answer on its loopback URL within 20 seconds. Check the log output.';
          killGroup(child.pid, 'SIGTERM');
          this.emit(session);
        }
      }, 20_000);
      if (session.url) {
        const begin = Date.now();
        const poll = setInterval(async () => {
          if (session.status !== 'starting') {
            clearInterval(poll);
            return;
          }
          if (await this.probe(session.url!)) {
            clearInterval(poll);
            session.status = 'running';
            this.emit(session);
          } else if (Date.now() - begin > 20_000) {
            clearInterval(poll);
          }
        }, 350);
        poll.unref();
      }
    } else {
      record.readyTimer = setTimeout(() => {
        if (session.status === 'starting' && child.exitCode === null) {
          session.status = 'running';
          this.emit(session);
        }
      }, 700);
    }
    this.emit(session);
    return session;
  }

  private async probe(url: string): Promise<boolean> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(900), redirect: 'manual' });
      return res.status < 500;
    } catch {
      return false;
    }
  }

  async stop(workspaceId: string): Promise<void> {
    const record = this.runners.get(workspaceId);
    if (!record) return;
    if (record.waitTimer) clearTimeout(record.waitTimer);
    if (record.readyTimer) clearTimeout(record.readyTimer);
    if (record.idleTimer) clearTimeout(record.idleTimer);
    record.idleTimer = null;
    this.runners.delete(workspaceId);
    const { session, child } = record;
    if (session.status !== 'stopped' && child.exitCode === null) {
      session.status = 'stopped';
      session.stoppedAt = nowIso();
      if (child.pid) this.retired.add(child.pid);
      killGroup(child.pid, 'SIGTERM');
      const pid = child.pid;
      setTimeout(() => {
        // The launcher may exit while a grandchild still holds the port, so always kill the whole group.
        try {
          killGroup(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
        if (pid) this.retired.delete(pid);
      }, 1800).unref();
      this.emit(session);
    } else {
      session.status = 'stopped';
      this.emit(session);
    }
  }

  stopAll(): void {
    for (const workspaceId of Array.from(this.runners.keys())) void this.stop(workspaceId);
  }

  /** Last-resort shutdown: kill every runner process group immediately, including recently stopped ones. */
  forceKillAll(): void {
    for (const record of this.runners.values()) {
      try {
        killGroup(record.child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      if (record.child.pid) this.retired.add(record.child.pid);
    }
    for (const pid of this.retired) {
      try {
        killGroup(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    this.retired.clear();
  }
}
