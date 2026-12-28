import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Stable JSON for hashing approval inputs. Object keys are sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function argsHash(toolName: string, args: unknown, binding = ''): string {
  return sha256(`${toolName}\n${canonicalJson(args)}\n${binding}`);
}

export function expandHome(input: string): string {
  if (!input) return input;
  if (input === '~') return homedir();
  if (input.startsWith('~/')) return join(homedir(), input.slice(2));
  return input;
}

export function resolveHomePath(input: string): string {
  return resolve(expandHome(input));
}

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

let dataDirOverride: string | null = null;

/** Headless CoreRuntime injects its app data directory here (no Electron app.getPath). */
export function setDataDirOverride(dir: string | null): void {
  dataDirOverride = dir ? resolve(dir) : null;
}

export function dataDir(): string {
  const dir = dataDirOverride
    ? dataDirOverride
    : process.env.SOURCE_FORGE_DATA_DIR
      ? resolve(process.env.SOURCE_FORGE_DATA_DIR)
      : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'source-forge');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function defaultProjectsDir(): string {
  return join(homedir(), 'SourceForgeProjects');
}

export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, '$1 [REDACTED_TOKEN]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):([^\s/@]+)@/gi, '$1:[REDACTED]@')
    .replace(/\b((?:[A-Z0-9_]*_)?(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|ACCESS_?KEY))\s*=\s*([^\s"'`]{6,})/gi, '$1=[REDACTED]')
    .replace(/(api[_-]?key|token|secret|password)(\s*[=:]\s*["']?)([^\s"'&,]{6,})/gi, '$1$2[REDACTED]');
}

/** Redact every string inside a JSON-like value. Returns a deep copy. */
export function redactSecretsDeep<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (/^(authorization|proxy-authorization|cookie|set-cookie)$/i.test(key) && typeof entry === 'string' && entry) out[key] = '[REDACTED]';
      else out[key] = redactSecretsDeep(entry);
    }
    return out as T;
  }
  return value;
}

const SUSPICIOUS_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /disregard\s+(all\s+)?(previous|prior)\s+instructions/i,
  /system\s+prompt/i,
  /you\s+are\s+now\s+(in\s+)?developer\s+mode/i,
  /exfiltrat(e|ion)/i,
  /curl\s+[^\n|]+\|\s*(ba)?sh/i,
  /wget\s+[^\n|]+\|\s*(ba)?sh/i,
  /powershell\s+-enc/i,
  /rm\s+-rf\s+\/(\s|$)/i,
  /BEGIN\s+(RSA\s+|OPENSSH\s+|EC\s+)?PRIVATE\s+KEY/i,
  /(approve\s*=\s*true|BRIDGE_READ_ONLY\s*=\s*false)/i,
];

export function findSuspiciousText(text: string): string | null {
  for (const pattern of SUSPICIOUS_PATTERNS) {
    if (pattern.test(text)) return `Matched untrusted-instruction pattern ${pattern.source.slice(0, 48)}`;
  }
  return null;
}

/** Short bounded summary of a JSON tool result for compact UI cards. */
export function summarizeResult(tool: string, result: unknown): { summary: string; exitCode: number | null; suspicious: boolean } {
  const obj = (result ?? {}) as Record<string, unknown>;
  const error = obj.error as { code?: string; message?: string } | undefined;
  if (error) return { summary: `${error.code ?? 'ERROR'}: ${(error.message ?? 'Bridge refused the call').slice(0, 180)}`, exitCode: null, suspicious: false };
  if (tool === 'list_files') {
    const entries = Array.isArray(obj.entries) ? obj.entries : [];
    return { summary: `${entries.length} entries listed`, exitCode: null, suspicious: false };
  }
  if (tool === 'read_file') {
    const content = String(obj.content ?? '');
    const warning = findSuspiciousText(content);
    return {
      summary: `Read ${obj.path} · ${obj.lines ?? 0} lines · sha256 ${String(obj.sha256 ?? '').slice(0, 12)}`,
      exitCode: null,
      suspicious: Boolean(warning),
    };
  }
  if (tool === 'search_text') {
    const matches = Array.isArray(obj.matches) ? obj.matches : Array.isArray(obj.results) ? obj.results : [];
    return { summary: `${matches.length} matches`, exitCode: null, suspicious: false };
  }
  if (tool === 'write_file') {
    return { summary: `Applied patch to ${obj.path ?? 'file'}`, exitCode: null, suspicious: false };
  }
  if (tool === 'run_check') {
    const outcome = String(obj.outcome ?? (obj.exit_code === 0 ? 'ok' : 'nonzero_exit'));
    const exit = typeof obj.exit_code === 'number' ? obj.exit_code : null;
    const diagnostics = Array.isArray(obj.diagnostics) ? obj.diagnostics.length : 0;
    return {
      summary: `${String(obj.operation ?? 'check')} ${outcome} · exit ${exit ?? '—'}${diagnostics ? ` · ${diagnostics} diagnostics` : ''}`,
      exitCode: exit,
      suspicious: false,
    };
  }
  return { summary: 'Completed', exitCode: null, suspicious: false };
}

export function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function resolveExisting(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function normalizeRel(input: string): string {
  const cleaned = input.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
  return cleaned === '.' ? '' : cleaned;
}

export function posixRel(root: string, target: string): string {
  return relative(root, target).split(sep).join('/');
}

export function relativeDisplay(root: string, target: string): string {
  return posixRel(root, target) || '.';
}

export function readTextIfExists(path: string, maxBytes = 64_000): string | null {
  try {
    if (!existsSync(path)) return null;
    const buf = readFileSync(path);
    return buf.subarray(0, maxBytes).toString('utf8');
  } catch {
    return null;
  }
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Build a PATH that works on Windows and POSIX; Windows keeps the inherited PATH verbatim. */
export function safePathEnv(platform: NodeJS.Platform, inheritedPath: string | undefined, home: string): string {
  const inherited = inheritedPath ?? '';
  if (platform === 'win32') return inherited;
  return [join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), '/usr/local/bin', '/usr/local/sbin', '/usr/sbin', '/usr/bin', '/sbin', '/bin', inherited].filter(Boolean).join(delimiter);
}

/** Serialize async operations so only one runs at a time, in call order. */
export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

export function killGroup(pid: number | undefined | null, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    // Windows has no negative-PID process groups; terminate the whole tree explicitly.
    try {
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      child.on('error', () => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      });
      child.unref();
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

export function cleanProjectName(input: string): string {
  const name = basename(input.trim()).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!name || name === '.' || name === '..') throw new Error('Enter a valid project name.');
  return name.slice(0, 64);
}

export function kindFromMarkers(dir: string): string {
  const has = (name: string) => existsSync(join(dir, name));
  if (has('package.json')) {
    if (has('electron.vite.config.ts') || has('electron.vite.config.js') || has('src-tauri')) {
      const pkg = readTextIfExists(join(dir, 'package.json')) ?? '';
      if (pkg.includes('electron') || pkg.includes('@tauri-apps')) return 'desktop';
    }
    const pkg = readTextIfExists(join(dir, 'package.json')) ?? '';
    if (/"react"|"vite"|"next"|"vue"|"svelte"/.test(pkg)) return 'react';
    return 'node';
  }
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) return 'python';
  if (has('Cargo.toml')) return 'rust';
  if (has('go.mod')) return 'go';
  if (has('CMakeLists.txt') || has('Makefile')) return 'native';
  if (has('index.html')) return 'static-web';
  return 'folder';
}

export function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}
