import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import * as ts from 'typescript';
import type { Workspace } from '../shared/contracts';
import { loadProjectConfig } from './projectConfig';
import { posixRel } from './util';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'dist-electron', 'build', 'target', '__pycache__', '.next', '.cache', '.pytest_cache', '.mypy_cache', 'coverage', 'release', '.data', '.idea', '.agents', '.sourceforge']);
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.css', '.json']);
const MAX_FILES = 400;
const DEFAULT_MAX_TOKENS = 1200;

interface FileSymbols {
  mtimeMs: number;
  size: number;
  symbols: string[];
}

/** Per-workspace incremental symbol cache, invalidated by mtime + size. */
const symbolCache = new Map<string, Map<string, FileSymbols>>();

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '§').replace(/\*/g, '[^/]*').replace(/§/g, '.*').replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

function ignoreMatchers(workspace: Workspace): { regexes: RegExp[]; names: Set<string> } {
  const regexes: RegExp[] = [];
  const names = new Set<string>();
  const addPattern = (raw: string) => {
    let p = raw.trim();
    if (!p || p.startsWith('#') || p.startsWith('!')) return;
    p = p.replace(/^\//, '').replace(/\/$/, '');
    if (!p) return;
    if (p.includes('/')) regexes.push(globToRegex(p), globToRegex(`${p}/**`));
    else if (p.includes('*') || p.includes('?')) regexes.push(globToRegex(p));
    else names.add(p);
  };
  const config = loadProjectConfig(workspace);
  for (const p of config.summary.ignorePaths) addPattern(p);
  const gitignore = join(workspace.path, '.gitignore');
  if (existsSync(gitignore)) {
    try {
      for (const line of readFileSync(gitignore, 'utf8').split(/\r?\n/)) addPattern(line);
    } catch {
      /* ignore unreadable .gitignore */
    }
  }
  return { regexes, names };
}

function isIgnored(rel: string, name: string, matchers: { regexes: RegExp[]; names: Set<string> }): boolean {
  if (matchers.names.has(name)) return true;
  return matchers.regexes.some((r) => r.test(rel) || r.test(name));
}

function extractTsSymbols(source: string, fileName: string): string[] {
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (name: string) => {
    if (!name || seen.has(name) || out.length >= 12) return;
    seen.add(name);
    out.push(name);
  };
  const exported = (node: ts.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) add(el.name.text);
      continue;
    }
    if (!exported(stmt)) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name) add(stmt.name.text);
    else if (ts.isClassDeclaration(stmt) && stmt.name) add(stmt.name.text);
    else if (ts.isInterfaceDeclaration(stmt)) add(stmt.name.text);
    else if (ts.isTypeAliasDeclaration(stmt)) add(stmt.name.text);
    else if (ts.isEnumDeclaration(stmt)) add(stmt.name.text);
    else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) add(decl.name.text);
      }
    }
  }
  return out;
}

function extractWithRegex(source: string, ext: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!name || seen.has(name) || out.length >= 12) return;
    seen.add(name);
    out.push(name);
  };
  if (ext === '.py') {
    for (const line of source.split(/\r?\n/)) {
      const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)|^class\s+([A-Za-z_]\w*)/.exec(line);
      if (m) add(m[1] || m[2]);
      if (out.length >= 12) break;
    }
  } else if (ext === '.rs') {
    for (const line of source.split(/\r?\n/)) {
      const m = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)/.exec(line);
      if (m) add(m[1]);
      if (out.length >= 12) break;
    }
  } else if (ext === '.go') {
    for (const line of source.split(/\r?\n/)) {
      const m = /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z]\w*)/.exec(line);
      if (m) add(m[1]);
      if (out.length >= 12) break;
    }
  } else if (ext === '.css') {
    for (const line of source.split(/\r?\n/)) {
      const m = /^([.#][A-Za-z_][\w-]*)\s*[{,]/.exec(line.trim());
      if (m) add(m[1]);
      if (out.length >= 12) break;
    }
  } else if (ext === '.json') {
    try {
      const obj = JSON.parse(source) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const key of Object.keys(obj as Record<string, unknown>).slice(0, 12)) add(key);
      }
    } catch {
      /* malformed JSON */
    }
  }
  return out;
}

function extractSymbols(source: string, rel: string, ext: string): string[] {
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return extractTsSymbols(source, rel);
  return extractWithRegex(source, ext);
}

function priority(rel: string, recentlyTouched: Set<string>): number {
  let score = 0;
  if (recentlyTouched.has(rel)) score += 100;
  const base = basename(rel).replace(/\.[^.]+$/, '').toLowerCase();
  if (['index', 'main', 'app', 'server', 'cli', 'routes', 'router'].includes(base)) score += 20;
  score += Math.max(0, 10 - rel.split('/').length * 2);
  return score;
}

export interface RepoMapOptions {
  maxTokens?: number;
  recentlyTouched?: string[];
  maxFiles?: number;
}

/**
 * Build a deterministic, compact repository symbol outline for the static system prefix.
 * Output has no timestamps, absolute paths or counters and is capped by an approximate token budget.
 */
export function buildRepoMap(workspace: Workspace, options: RepoMapOptions = {}): string {
  const root = workspace.path;
  if (!existsSync(root)) return '';
  const maxTokens = Math.max(200, options.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxChars = maxTokens * 4;
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const matchers = ignoreMatchers(workspace);
  const cache = symbolCache.get(root) ?? new Map<string, FileSymbols>();
  symbolCache.set(root, cache);
  const seen = new Set<string>();
  const entries: { rel: string; symbols: string[] }[] = [];

  const walk = (dir: string): void => {
    if (entries.length >= maxFiles) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    names.sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (entries.length >= maxFiles) return;
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(dir, name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const rel = posixRel(root, abs);
      if (isIgnored(rel, name, matchers)) continue;
      if (st.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const ext = extname(name).toLowerCase();
      if (!CODE_EXT.has(ext)) continue;
      seen.add(rel);
      let cached = cache.get(rel);
      if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
        try {
          const source = readFileSync(abs, 'utf8');
          if (source.includes('\0')) continue;
          cached = { mtimeMs: st.mtimeMs, size: st.size, symbols: extractSymbols(source, rel, ext) };
          cache.set(rel, cached);
        } catch {
          continue;
        }
      }
      entries.push({ rel, symbols: cached.symbols });
    }
  };
  walk(root);
  for (const key of Array.from(cache.keys())) if (!seen.has(key)) cache.delete(key);

  const touched = new Set((options.recentlyTouched ?? []).map((p) => p.replace(/\\/g, '/')));
  entries.sort((a, b) => priority(b.rel, touched) - priority(a.rel, touched) || a.rel.localeCompare(b.rel));
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const syms = entry.symbols.join(', ');
    const line = syms ? `${entry.rel}: ${syms}` : entry.rel;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/** Clear the in-memory repo map cache (tests or workspace close). */
export function clearRepoMapCache(workspacePath?: string): void {
  if (workspacePath) symbolCache.delete(workspacePath);
  else symbolCache.clear();
}
