import { Worker } from 'node:worker_threads';

export interface SearchWorkerRequest {
  kind: 'search' | 'symbols';
  root: string;
  ignored: string[];
  query: string;
  limit: number;
}

const SEARCH_WORKER_TIMEOUT_MS = 15_000;

/**
 * Self-contained worker source. It runs with `eval: true` so it works in dev,
 * tests, and inside the packaged app without a second build artifact.
 * The walk skips symlinks and protected/ignored paths, matching the main file tree rules.
 */
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { lstatSync, readdirSync, readFileSync, realpathSync } = require('node:fs');
const { extname, join, relative, sep } = require('node:path');

const HIDDEN_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'dist-electron', 'build', 'target', '__pycache__', '.next', '.cache', '.pytest_cache', '.mypy_cache', 'coverage', 'release', '.data', '.idea']);
const PROTECTED_NAMES = new Set(['.env', 'id_rsa', 'id_ed25519']);
const PROTECTED_SUFFIXES = ['.pem', '.key', '.p12', '.pfx'];
const SYMBOL_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.c', '.h', '.cpp', '.hpp', '.java', '.cs']);
const SYMBOL_PATTERN = /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|struct|trait|impl|def|fn|pub\s+fn|pub\s+struct)\s+([A-Za-z_$][\w$]*)|^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;

function normalizeRel(input) {
  const cleaned = String(input).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
  return cleaned === '.' ? '' : cleaned;
}

function isProtectedRel(rel, extraIgnored) {
  const normalized = normalizeRel(rel);
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts.some((p) => HIDDEN_DIRS.has(p))) return true;
  for (const ignored of extraIgnored) {
    const dir = normalizeRel(ignored).replace(/\/+$/, '');
    if (dir && (normalized === dir || normalized.startsWith(dir + '/') || parts[0] === dir)) return true;
  }
  const name = parts[parts.length - 1].toLowerCase();
  if (PROTECTED_NAMES.has(name)) return true;
  if (name.startsWith('.env.') && !['.example', '.sample', '.template'].includes(extname(name))) return true;
  return PROTECTED_SUFFIXES.some((s) => name.endsWith(s));
}

function posixRel(root, target) {
  return relative(root, target).split(sep).join('/');
}

function walkFiles(root, ignored, limit, maxFileBytes) {
  const files = [];
  const walk = (dir) => {
    if (files.length >= limit) return;
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (files.length >= limit) return;
      if (HIDDEN_DIRS.has(name)) continue;
      const abs = join(dir, name);
      const rel = posixRel(root, abs);
      if (ignored.some((ig) => name === ig || rel === ig)) continue;
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && st.size <= maxFileBytes && !isProtectedRel(rel, ignored)) files.push({ abs, rel });
    }
  };
  walk(root);
  return files;
}

function runSearch(root, ignored, query, limit) {
  const needle = String(query).trim();
  if (needle.length < 2) return [];
  const lower = needle.toLowerCase();
  const out = [];
  for (const file of walkFiles(root, ignored, 1200, 512 * 1024)) {
    if (out.length >= limit) break;
    let buf;
    try { buf = readFileSync(file.abs); } catch { continue; }
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length && out.length < limit; i++) {
      const col = lines[i].toLowerCase().indexOf(lower);
      if (col >= 0) out.push({ path: file.rel, line: i + 1, column: col + 1, preview: lines[i].trim().slice(0, 180) });
    }
  }
  return out;
}

function runSymbols(root, ignored, query, limit) {
  const lower = String(query).trim().toLowerCase();
  const out = [];
  for (const file of walkFiles(root, ignored, 1000, 512 * 1024)) {
    if (out.length >= limit) break;
    const ext = extname(file.rel).toLowerCase();
    if (!SYMBOL_EXTENSIONS.has(ext)) continue;
    let buf;
    try { buf = readFileSync(file.abs); } catch { continue; }
    if (buf.length > 256 * 1024 || buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length && out.length < limit; i++) {
      const m = SYMBOL_PATTERN.exec(lines[i]);
      const name = m ? (m[1] || m[2]) : null;
      if (!name) continue;
      if (lower && !name.toLowerCase().includes(lower) && !file.rel.toLowerCase().includes(lower)) continue;
      const kind = /class|struct|interface|trait|impl/.test(m[0]) ? 'type' : /def|fn/.test(m[0]) ? 'function' : 'symbol';
      out.push({ name, kind, path: file.rel, line: i + 1 });
    }
  }
  return out;
}

try {
  const root = realpathSync(workerData.root);
  const ignored = Array.isArray(workerData.ignored) ? workerData.ignored : [];
  const result = workerData.kind === 'symbols'
    ? runSymbols(root, ignored, workerData.query, workerData.limit)
    : runSearch(root, ignored, workerData.query, workerData.limit);
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
}
`;

/** Run one read-only search or symbol scan in a dedicated worker thread. */
export function runSearchWorker<T>(request: SearchWorkerRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: request });
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      worker.removeAllListeners();
      void worker.terminate();
      cb();
    };
    timer = setTimeout(() => finish(() => reject(new Error('Search timed out.'))), SEARCH_WORKER_TIMEOUT_MS);
    timer.unref?.();
    worker.once('message', (message: { ok?: boolean; result?: T; error?: string }) => {
      if (message && message.ok) finish(() => resolve(message.result as T));
      else finish(() => reject(new Error(message?.error || 'Search failed.')));
    });
    worker.once('error', (err: Error) => finish(() => reject(err)));
    worker.once('exit', (code: number) => finish(() => reject(new Error(`Search worker exited with code ${code}.`))));
  });
}
