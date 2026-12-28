import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  Attachment, FileContent, GitBranches, GitCommit, GitOperationResult, GitStatus, ProjectTemplate, SearchResult, SymbolResult, TreeEntry, Workspace,
} from '../shared/contracts';
import { cleanProjectName, gitEnv, isInside, newId, normalizeRel, nowIso, posixRel, sha256 } from './util';
import { loadIgnorePaths } from './projectConfig';
import { runSearchWorker } from './search';

const execFileAsync = promisify(execFile);

const HIDDEN_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'dist-electron', 'build', 'target', '__pycache__', '.next', '.cache', '.pytest_cache', '.mypy_cache', 'coverage', 'release', '.data', '.idea']);
const PROTECTED_NAMES = new Set(['.env', 'id_rsa', 'id_ed25519']);
const PROTECTED_SUFFIXES = ['.pem', '.key', '.p12', '.pfx'];
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE = 2000;

export function isProtectedRel(rel: string, extraIgnored: string[] = []): boolean {
  const normalized = normalizeRel(rel);
  const parts = normalized.split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts.some((p) => HIDDEN_DIRS.has(p))) return true;
  for (const ignored of extraIgnored) {
    const dir = normalizeRel(ignored).replace(/\/+$/, '');
    if (dir && (normalized === dir || normalized.startsWith(`${dir}/`) || parts[0] === dir)) return true;
  }
  const name = parts[parts.length - 1].toLowerCase();
  if (PROTECTED_NAMES.has(name)) return true;
  if (name.startsWith('.env.') && !['.example', '.sample', '.template'].includes(extname(name))) return true;
  return PROTECTED_SUFFIXES.some((s) => name.endsWith(s));
}

export class FileLockedError extends Error {
  readonly code = 'FILE_LOCKED';
  constructor(readonly path: string) {
    super(`FILE_LOCKED: ${path} is locked by the user`);
    this.name = 'FileLockedError';
  }
}

export interface SearchReplaceEdit {
  old_str: string;
  new_str: string;
}

export interface SearchReplaceResult {
  file: FileContent;
  editsApplied: number;
}

export class WorkspaceService {
  private lockedPaths: ((workspaceId: string) => string[]) | null = null;

  constructor(private onFileChanged?: (workspaceId: string, paths: string[]) => void) {}

  /** Wire a lock provider (Store.listLockedFiles). Enforced after symlink resolution. */
  setLockProvider(provider: (workspaceId: string) => string[]): void {
    this.lockedPaths = provider;
  }

  /** Returns the locked path that protects `rel`, or null. Check after symlink resolution. */
  isPathLocked(workspaceId: string, rel: string, includeChildren = false): string | null {
    if (!this.lockedPaths) return null;
    const locks = this.lockedPaths(workspaceId).map((p) => normalizeRel(p));
    if (!locks.length) return null;
    const target = normalizeRel(rel);
    return locks.find((lock) => lock === target || target.startsWith(`${lock}/`) || (includeChildren && lock.startsWith(`${target}/`))) ?? null;
  }

  private assertUnlocked(workspace: Workspace, rel: string, includeChildren = false): void {
    const hit = this.isPathLocked(workspace.id, rel, includeChildren);
    if (hit) throw new FileLockedError(hit);
  }

  resolveInWorkspace(workspace: Workspace, rel: string): { absolute: string; rel: string } {
    const root = realpathSync(workspace.path);
    const normalized = normalizeRel(rel);
    if (normalized.includes('\0')) throw new Error('Path contains a NUL byte.');
    const target = resolve(root, normalized);
    if (!isInside(root, target)) throw new Error('Path is outside the selected project.');
    // Resolve symlinks on the deepest existing parent so a link cannot escape the workspace.
    let probe = target;
    const tail: string[] = [];
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      tail.unshift(basename(probe));
      probe = parent;
    }
    const realProbe = existsSync(probe) ? realpathSync(probe) : probe;
    const realTarget = tail.length ? join(realProbe, ...tail) : realProbe;
    if (!isInside(root, realTarget)) throw new Error('Path resolves outside the selected project.');
    const safeRel = posixRel(root, realTarget);
    if (isProtectedRel(safeRel)) throw new Error('This path is protected (secrets, VCS metadata, dependencies or build output).');
    return { absolute: realTarget, rel: safeRel };
  }

  tree(workspace: Workspace, maxDepth = 5): TreeEntry[] {
    const root = realpathSync(workspace.path);
    const ignored = loadIgnorePaths(workspace);
    const out: TreeEntry[] = [];
    const walk = (dir: string, depth: number): void => {
      if (out.length >= MAX_TREE) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const dirs: string[] = [];
      const files: string[] = [];
      for (const entry of entries) {
        const name = entry.name;
        if (HIDDEN_DIRS.has(name)) continue;
        if (ignored.some((ig) => name === ig || posixRel(root, join(dir, name)) === ig)) continue;
        // Directory entries avoid one stat per child; symlinks are skipped so a link cannot leak outside files.
        if (entry.isDirectory()) dirs.push(name);
        else if (entry.isFile() && !isProtectedRel(posixRel(root, join(dir, name)), ignored)) files.push(name);
        if (dirs.length + files.length >= MAX_TREE) break;
      }
      dirs.sort((a, b) => a.localeCompare(b));
      files.sort((a, b) => a.localeCompare(b));
      for (const name of dirs) {
        if (out.length >= MAX_TREE) return;
        const abs = join(dir, name);
        out.push({ path: posixRel(root, abs), name, type: 'directory', depth });
        if (depth + 1 <= maxDepth) walk(abs, depth + 1);
      }
      for (const name of files) {
        if (out.length >= MAX_TREE) return;
        const abs = join(dir, name);
        let size = 0;
        try {
          size = statSync(abs).size;
        } catch {
          /* ignore */
        }
        out.push({ path: posixRel(root, abs), name, type: 'file', depth, size });
      }
    };
    walk(root, 0);
    return out;
  }

  read(workspace: Workspace, rel: string): FileContent {
    const { absolute, rel: safeRel } = this.resolveInWorkspace(workspace, rel);
    if (!existsSync(absolute)) throw new Error(`File not found: ${safeRel}`);
    const st = statSync(absolute);
    if (!st.isFile()) throw new Error(`Not a file: ${safeRel}`);
    const buf = readFileSync(absolute);
    const truncated = buf.length > MAX_FILE_BYTES;
    const slice = truncated ? buf.subarray(0, MAX_FILE_BYTES) : buf;
    if (slice.includes(0)) {
      return { path: safeRel, content: '', sha256: sha256(buf), bytes: st.size, lines: 0, truncated, binary: true };
    }
    const content = slice.toString('utf8');
    return {
      path: safeRel, content, sha256: sha256(buf), bytes: st.size,
      lines: content ? content.split('\n').length : 0, truncated,
    };
  }

  /** Direct save from the human code editor. Refuses to overwrite a file that changed since it was loaded. */
  write(workspace: Workspace, rel: string, content: string, baseSha256: string | null): FileContent {
    const { absolute, rel: safeRel } = this.resolveInWorkspace(workspace, rel);
    this.assertUnlocked(workspace, safeRel);
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > MAX_FILE_BYTES) throw new Error(`File is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB.`);
    if (existsSync(absolute)) {
      const current = sha256(readFileSync(absolute));
      if (baseSha256 === null) throw new Error('This file already exists. Reload it before saving.');
      if (current !== baseSha256) {
        throw new Error('The file changed on disk since it was opened. Reload it before saving; your editor buffer was not written.');
      }
    } else if (baseSha256 !== null) {
      throw new Error('The file no longer exists on disk. It was not recreated automatically.');
    }
    mkdirSync(dirname(absolute), { recursive: true });
    const tmp = join(dirname(absolute), `.${basename(absolute)}.${newId('tmp')}`);
    writeFileSync(tmp, bytes);
    renameSync(tmp, absolute);
    this.onFileChanged?.(workspace.id, [safeRel]);
    return this.read(workspace, safeRel);
  }

  create(workspace: Workspace, rel: string, kind: 'file' | 'directory'): void {
    const { absolute, rel: safeRel } = this.resolveInWorkspace(workspace, rel);
    this.assertUnlocked(workspace, safeRel, kind === 'directory');
    if (!safeRel) throw new Error('Enter a path inside the project.');
    if (existsSync(absolute)) throw new Error(`${safeRel} already exists.`);
    if (kind === 'directory') mkdirSync(absolute, { recursive: true });
    else {
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, '');
    }
    this.onFileChanged?.(workspace.id, [safeRel]);
  }

  rename(workspace: Workspace, from: string, to: string): void {
    const src = this.resolveInWorkspace(workspace, from);
    const dst = this.resolveInWorkspace(workspace, to);
    this.assertUnlocked(workspace, src.rel, true);
    this.assertUnlocked(workspace, dst.rel);
    if (!existsSync(src.absolute)) throw new Error(`Not found: ${src.rel}`);
    if (existsSync(dst.absolute)) throw new Error(`${dst.rel} already exists.`);
    if (isInside(src.absolute, dst.absolute)) throw new Error('Cannot move a folder into itself.');
    mkdirSync(dirname(dst.absolute), { recursive: true });
    renameSync(src.absolute, dst.absolute);
    this.onFileChanged?.(workspace.id, [src.rel, dst.rel]);
  }

  /** Removes a single file or an empty folder only. Non-empty folders need explicit terminal commands. */
  remove(workspace: Workspace, rel: string): void {
    const target = this.resolveInWorkspace(workspace, rel);
    this.assertUnlocked(workspace, target.rel, true);
    if (!target.rel) throw new Error('Refusing to remove the project root.');
    if (!existsSync(target.absolute)) return;
    const st = statSync(target.absolute);
    if (st.isDirectory() && readdirSync(target.absolute).length > 0) {
      throw new Error('Folder is not empty. Remove its files first; Source Forge will not bulk-delete a tree.');
    }
    if (st.isDirectory()) rmdirSync(target.absolute);
    else unlinkSync(target.absolute);
    this.onFileChanged?.(workspace.id, [target.rel]);
  }

  /** Compute the result of a surgical edit without writing, for approval previews and validation. */
  previewSearchReplace(workspace: Workspace, rel: string, edits: SearchReplaceEdit[]): { rel: string; oldContent: string; oldSha256: string; newContent: string; editsApplied: number } {
    const { absolute, rel: safeRel } = this.resolveInWorkspace(workspace, rel);
    this.assertUnlocked(workspace, safeRel);
    if (!existsSync(absolute)) throw new Error(`File not found: ${safeRel}`);
    const raw = readFileSync(absolute);
    if (raw.includes(0)) throw new Error(`Cannot edit binary file: ${safeRel}`);
    if (raw.length > MAX_FILE_BYTES) throw new Error(`File is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB.`);
    const original = raw.toString('utf8');
    const { output, editsApplied } = applySearchReplaceText(original, edits, safeRel);
    if (Buffer.byteLength(output, 'utf8') > MAX_FILE_BYTES) throw new Error(`Edited file would be larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB.`);
    return { rel: safeRel, oldContent: original, oldSha256: sha256(raw), newContent: output, editsApplied };
  }

  /**
   * Primary surgical edit tool. Each edit must match exactly one location. Writes are atomic
   * (temp + rename) and keep the file's original CRLF/LF and trailing-newline convention.
   * Ambiguous or missing anchors return closest line numbers with real file context.
   */
  searchReplace(workspace: Workspace, rel: string, edits: SearchReplaceEdit[], expectedSha256?: string): SearchReplaceResult {
    const { absolute, rel: safeRel } = this.resolveInWorkspace(workspace, rel);
    const preview = this.previewSearchReplace(workspace, rel, edits);
    if (expectedSha256 && preview.oldSha256 !== expectedSha256) {
      throw new Error('The file changed while approval was pending. Re-read it before editing.');
    }
    const bytes = Buffer.from(preview.newContent, 'utf8');
    mkdirSync(dirname(absolute), { recursive: true });
    const tmp = join(dirname(absolute), `.${basename(absolute)}.${newId('tmp')}`);
    writeFileSync(tmp, bytes);
    renameSync(tmp, absolute);
    this.onFileChanged?.(workspace.id, [safeRel]);
    return { file: this.read(workspace, safeRel), editsApplied: preview.editsApplied };
  }

  walkFiles(workspace: Workspace, limit = 2500, maxFileBytes = 512 * 1024): { abs: string; rel: string }[] {
    const root = realpathSync(workspace.path);
    const ignored = loadIgnorePaths(workspace);
    const files: { abs: string; rel: string }[] = [];
    const walk = (dir: string): void => {
      if (files.length >= limit) return;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (files.length >= limit) return;
        if (HIDDEN_DIRS.has(name)) continue;
        const abs = join(dir, name);
        const rel = posixRel(root, abs);
        if (ignored.some((ig) => name === ig || rel === ig)) continue;
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        // Never follow symlinks: a link inside the workspace must not expose targets outside it.
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(abs);
        else if (st.isFile() && st.size <= maxFileBytes && !isProtectedRel(rel, ignored)) files.push({ abs, rel });
      }
    };
    walk(root);
    return files;
  }

  /** Text search runs in a worker thread so large projects do not block the main process. */
  async search(workspace: Workspace, query: string, limit = 80): Promise<SearchResult[]> {
    const needle = query.trim();
    if (needle.length < 2) return [];
    return runSearchWorker<SearchResult[]>({
      kind: 'search', root: realpathSync(workspace.path), ignored: loadIgnorePaths(workspace), query: needle, limit,
    });
  }

  /** Symbol scan runs in a worker thread so large projects do not block the main process. */
  async symbols(workspace: Workspace, query: string, limit = 50): Promise<SymbolResult[]> {
    return runSearchWorker<SymbolResult[]>({
      kind: 'symbols', root: realpathSync(workspace.path), ignored: loadIgnorePaths(workspace), query: query.trim(), limit,
    });
  }

  attach(workspace: Workspace, rel: string): Attachment {
    const { absolute, rel: safeRel } = this.resolveInWorkspace(workspace, rel);
    if (!existsSync(absolute)) throw new Error(`File not found: ${safeRel}`);
    const st = statSync(absolute);
    const ext = extname(safeRel).toLowerCase();
    const imageMimes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
    if (imageMimes[ext]) {
      if (st.size > 5 * 1024 * 1024) throw new Error('Image is larger than 5 MB.');
      const dataUrl = `data:${imageMimes[ext]};base64,${readFileSync(absolute).toString('base64')}`;
      return { id: newId('att'), name: basename(safeRel), kind: 'image', path: safeRel, mime: imageMimes[ext], dataUrl, bytes: st.size };
    }
    if (st.size > 256 * 1024) throw new Error('Attachment is larger than 256 KB. Use the agent read_file tool for large files.');
    const buf = readFileSync(absolute);
    if (buf.includes(0)) throw new Error('Binary files cannot be attached as text.');
    return { id: newId('att'), name: basename(safeRel), kind: 'file', path: safeRel, text: buf.toString('utf8'), bytes: st.size };
  }
}

/** Apply edits to text, preserving CRLF/LF and trailing-newline conventions. */
export function applySearchReplaceText(original: string, edits: SearchReplaceEdit[], label: string): { output: string; editsApplied: number } {
  if (!Array.isArray(edits) || !edits.length) throw new Error('search_replace needs at least one edit with old_str and new_str.');
  const crlf = original.includes('\r\n');
  const hadTrailingNewline = /\r?\n$/.test(original);
  let text = original.replace(/\r\n/g, '\n');
  const toLf = (s: string) => s.replace(/\r\n/g, '\n');
  const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length;
  const contextAround = (source: string, line: number, radius = 5): string => {
    const lines = source.split('\n');
    const start = Math.max(0, line - 1 - radius);
    const end = Math.min(lines.length, line - 1 + radius + 1);
    return lines.slice(start, end).map((l, i) => `${String(start + i + 1).padStart(4, ' ')}| ${l}`).join('\n');
  };
  let applied = 0;
  for (const [i, edit] of edits.entries()) {
    const oldStr = toLf(String(edit?.old_str ?? ''));
    const newStr = toLf(String(edit?.new_str ?? ''));
    if (!oldStr) throw new Error(`Edit ${i + 1}: old_str must not be empty. Use write_file to create or rewrite a file.`);
    const positions: number[] = [];
    let from = 0;
    while (true) {
      const idx = text.indexOf(oldStr, from);
      if (idx < 0) break;
      positions.push(idx);
      from = idx + 1;
    }
    if (positions.length === 0) {
      const needle = oldStr.split('\n')[0].trim();
      const sourceLines = text.split('\n');
      const ranked = sourceLines
        .map((line, idx) => ({ line: idx + 1, score: similarity(line, needle) }))
        .filter((x) => x.score > 0.35)
        .sort((a, b) => b.score - a.score || a.line - b.line)
        .slice(0, 3);
      const hint = ranked.length
        ? `Closest lines: ${ranked.map((r) => r.line).join(', ')}.\n${ranked.slice(0, 2).map((r) => contextAround(text, r.line)).join('\n---\n')}`
        : contextAround(text, 1, 8);
      throw new Error(`Edit ${i + 1}: old_str not found in ${label}. Re-read the exact current text before retrying.\n${hint}`);
    }
    if (positions.length > 1) {
      const lines = positions.slice(0, 6).map((p) => lineOf(text, p));
      throw new Error(`Edit ${i + 1}: old_str matches ${positions.length} locations in ${label} (lines ${lines.join(', ')}). Add unique surrounding context.\n${contextAround(text, lines[0])}`);
    }
    const at = positions[0];
    text = text.slice(0, at) + newStr + text.slice(at + oldStr.length);
    applied += 1;
  }
  if (hadTrailingNewline && !text.endsWith('\n')) text += '\n';
  if (!hadTrailingNewline) text = text.replace(/\n+$/, '');
  return { output: crlf ? text.replace(/\n/g, '\r\n') : text, editsApplied: applied };
}

/** Small line-similarity score for actionable search_replace miss errors. */
function similarity(a: string, b: string): number {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.9;
  const tokens = new Set(y.split(/\s+/).filter((t) => t.length > 1));
  if (!tokens.size) return 0;
  let hit = 0;
  for (const t of tokens) if (x.includes(t)) hit += 1;
  return hit / tokens.size;
}

export class GitService {
  private async git(workspace: Workspace, args: string[], timeout = 8000): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('git', ['-C', workspace.path, ...args], { timeout, env: gitEnv(), maxBuffer: 4 * 1024 * 1024 });
  }

  async status(workspace: Workspace): Promise<GitStatus> {
    try {
      if (!existsSync(join(workspace.path, '.git'))) throw new Error('Not a Git repository');
      const { stdout } = await this.git(workspace, ['status', '--porcelain=v1', '-b']);
      const lines = stdout.split(/\r?\n/).filter(Boolean);
      let branch: string | null = null;
      let ahead = 0;
      let behind = 0;
      const files: GitStatus['files'] = [];
      for (const line of lines) {
        if (line.startsWith('## ')) {
          const rest = line.slice(3);
          const noCommits = rest.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/);
          const m = rest.match(/^([^.]*?)(?:\.\.\.\S+)?(?:\s+\[(.*)\])?$/);
          branch = noCommits ? noCommits[1] : m ? m[1].trim() : rest;
          const info = m?.[2] ?? '';
          ahead = Number(/ahead (\d+)/.exec(info)?.[1] ?? 0);
          behind = Number(/behind (\d+)/.exec(info)?.[1] ?? 0);
          continue;
        }
        const x = line[0];
        const y = line[1];
        const path = line.slice(3).trim().replace(/^.* -> /, '');
        files.push({ path, status: `${x}${y}`.trim() || '??', staged: x !== ' ' && x !== '?' });
      }
      return { available: true, branch, ahead, behind, files };
    } catch (err) {
      return { available: false, branch: null, ahead: 0, behind: 0, files: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async currentBranch(workspace: Workspace): Promise<string | null> {
    try {
      const { stdout } = await this.git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'], 4000);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async headRevision(workspace: Workspace): Promise<string | null> {
    try {
      const { stdout } = await this.git(workspace, ['rev-parse', 'HEAD'], 4000);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async diff(workspace: Workspace, rel?: string): Promise<string> {
    try {
      const args = ['diff', '--no-color', '--stat', '--patch', 'HEAD', '--'];
      if (rel) args.push(normalizeRel(rel));
      const { stdout } = await this.git(workspace, args, 12000);
      if (stdout.trim()) return stdout.slice(0, 200_000);
      // Repositories without a commit have no HEAD; compare against the empty tree.
      const work = await this.git(workspace, ['diff', '--no-color', '--stat', '--patch', '--no-index', '--', '/dev/null', rel ? normalizeRel(rel) : '.'], 12000).catch(() => ({ stdout: '', stderr: '' }));
      return work.stdout.slice(0, 200_000);
    } catch (err) {
      const text = (err as { stdout?: string; stderr?: string }).stdout ?? '';
      return text ? String(text).slice(0, 200_000) : '';
    }
  }

  async log(workspace: Workspace, limit = 30): Promise<GitCommit[]> {
    try {
      const { stdout } = await this.git(workspace, ['log', `-${limit}`, '--pretty=format:%H%x1f%s%x1f%an%x1f%aI'], 6000);
      return stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        const [hash, subject, author, date] = line.split('\x1f');
        return { hash, subject, author, date };
      });
    } catch {
      return [];
    }
  }

  private safeGitPath(raw: string): string {
    const rel = normalizeRel(String(raw ?? ''));
    if (!rel || rel === '.' || rel.includes('\0')) throw new Error('A project-relative path is required.');
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new Error('Use a project-relative path.');
    if (rel.split('/').some((p) => p === '..')) throw new Error('Path traversal is not allowed.');
    if (rel === '.git' || rel.startsWith('.git/')) throw new Error('Git metadata is protected.');
    return rel;
  }

  private async hasRepo(workspace: Workspace): Promise<boolean> {
    return existsSync(join(workspace.path, '.git'));
  }

  async branches(workspace: Workspace): Promise<GitBranches> {
    if (!(await this.hasRepo(workspace))) return { available: false, current: null, branches: [], error: 'Not a Git repository' };
    try {
      const { stdout } = await this.git(workspace, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], 5000);
      const branches = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const current = await this.currentBranch(workspace);
      return { available: true, current, branches };
    } catch (err) {
      return { available: false, current: null, branches: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async result(workspace: Workspace, ok: boolean, message: string): Promise<GitOperationResult> {
    return { ok, message, status: await this.status(workspace) };
  }

  private async validateBranchName(workspace: Workspace, raw: string): Promise<string> {
    const name = String(raw ?? '').trim();
    if (!name || name.length > 120) throw new Error('Enter a branch name (1 to 120 characters).');
    const forbidden = ' ~^:?*[\\';
    if (name.startsWith('-') || name.includes('\0') || /\s/.test(name) || Array.from(name).some((ch) => forbidden.includes(ch)) || name.includes('..') || name.includes('@{') || name.endsWith('.') || name.endsWith('.lock') || name.includes('//')) {
      throw new Error('That branch name is not valid.');
    }
    try {
      await this.git(workspace, ['check-ref-format', '--branch', name], 4000);
    } catch {
      throw new Error('That branch name is not valid.');
    }
    return name;
  }

  async createBranch(workspace: Workspace, rawName: string): Promise<GitOperationResult> {
    if (!(await this.hasRepo(workspace))) return this.result(workspace, false, 'Not a Git repository.');
    try {
      const name = await this.validateBranchName(workspace, rawName);
      const list = await this.branches(workspace);
      if (list.branches.includes(name)) return this.result(workspace, false, `Branch ${name} already exists.`);
      await this.git(workspace, ['checkout', '-b', name], 8000);
      return this.result(workspace, true, `Created and switched to branch ${name}.`);
    } catch (err) {
      return this.result(workspace, false, `Could not create branch: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async checkoutBranch(workspace: Workspace, rawName: string): Promise<GitOperationResult> {
    if (!(await this.hasRepo(workspace))) return this.result(workspace, false, 'Not a Git repository.');
    try {
      const name = await this.validateBranchName(workspace, rawName);
      const list = await this.branches(workspace);
      if (!list.branches.includes(name)) return this.result(workspace, false, `Branch ${name} does not exist.`);
      if (list.current === name) return this.result(workspace, true, `Already on branch ${name}.`);
      await this.git(workspace, ['checkout', name], 8000);
      return this.result(workspace, true, `Switched to branch ${name}.`);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return this.result(workspace, false, `Could not switch branch: ${text.split('\n')[0].slice(0, 200)}`);
    }
  }

  private cleanPaths(paths: string[]): string[] {
    if (!Array.isArray(paths) || !paths.length) throw new Error('Choose at least one file.');
    if (paths.length > 500) throw new Error('Too many files at once.');
    return Array.from(new Set(paths.map((p) => this.safeGitPath(p))));
  }

  async stage(workspace: Workspace, paths: string[]): Promise<GitOperationResult> {
    if (!(await this.hasRepo(workspace))) return this.result(workspace, false, 'Not a Git repository.');
    try {
      const clean = this.cleanPaths(paths);
      await this.git(workspace, ['add', '-A', '--', ...clean], 12000);
      return this.result(workspace, true, `Staged ${clean.length} file${clean.length === 1 ? '' : 's'}.`);
    } catch (err) {
      return this.result(workspace, false, `Could not stage: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }

  async unstage(workspace: Workspace, paths: string[]): Promise<GitOperationResult> {
    if (!(await this.hasRepo(workspace))) return this.result(workspace, false, 'Not a Git repository.');
    try {
      const clean = this.cleanPaths(paths);
      const head = await this.headRevision(workspace);
      if (head) await this.git(workspace, ['restore', '--staged', '--', ...clean], 12000);
      else await this.git(workspace, ['rm', '--cached', '-r', '--ignore-unmatch', '-q', '--', ...clean], 12000);
      return this.result(workspace, true, `Unstaged ${clean.length} file${clean.length === 1 ? '' : 's'}.`);
    } catch (err) {
      return this.result(workspace, false, `Could not unstage: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }

  async commit(workspace: Workspace, rawMessage: string): Promise<GitOperationResult> {
    if (!(await this.hasRepo(workspace))) return this.result(workspace, false, 'Not a Git repository.');
    try {
      const message = String(rawMessage ?? '').trim();
      if (!message || message.length > 5000 || message.includes('\0')) return this.result(workspace, false, 'Enter a commit message (1 to 5000 characters).');
      const { stdout } = await this.git(workspace, ['diff', '--cached', '--name-only'], 6000);
      if (!stdout.trim()) return this.result(workspace, false, 'Stage at least one file before committing.');
      await this.git(workspace, ['commit', '-m', message], 20000);
      const head = await this.headRevision(workspace);
      return this.result(workspace, true, `Committed ${head ? head.slice(0, 7) : 'changes'}: ${message.split('\n')[0].slice(0, 80)}`);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      const hint = /Please tell me who you are|Author identity unknown/i.test(text) ? ' Set Git user.name and user.email first.' : '';
      return this.result(workspace, false, `Commit failed: ${text.split('\n')[0].slice(0, 200)}${hint}`);
    }
  }

  /** Restore one file to the last commit. Untracked files are removed. Never deletes directories. */
  async discard(workspace: Workspace, rawPath: string): Promise<GitOperationResult> {
    if (!(await this.hasRepo(workspace))) return this.result(workspace, false, 'Not a Git repository.');
    try {
      const rel = this.safeGitPath(rawPath);
      const status = await this.status(workspace);
      const entry = status.files.find((f) => f.path === rel);
      if (!entry) return this.result(workspace, false, `No working-tree change for ${rel}.`);
      const abs = join(workspace.path, rel);
      if (entry.status === '??') {
        if (existsSync(abs) && statSync(abs).isFile()) unlinkSync(abs);
        return this.result(workspace, true, `Removed untracked file ${rel}.`);
      }
      const head = await this.headRevision(workspace);
      if (!head) return this.result(workspace, false, 'This repository has no commit yet, so Git cannot restore a baseline.');
      if (entry.staged) await this.git(workspace, ['restore', '--source=HEAD', '--staged', '--worktree', '--', rel], 12000);
      else await this.git(workspace, ['restore', '--worktree', '--', rel], 12000);
      return this.result(workspace, true, `Reverted ${rel} to the last commit.`);
    } catch (err) {
      return this.result(workspace, false, `Could not revert: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }
}

export function createProject(parentDir: string, rawName: string, template: ProjectTemplate): { path: string; kind: string } {
  const name = cleanProjectName(rawName);
  const parent = resolve(parentDir);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  const target = join(parent, name);
  if (existsSync(target) && readdirSync(target).length > 0) throw new Error(`${name} already exists and is not empty.`);
  mkdirSync(target, { recursive: true });
  const write = (rel: string, content: string) => {
    const file = join(target, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const baseIgnore = 'node_modules/\ndist/\nbuild/\ntarget/\n__pycache__/\n.venv/\n.env\n';
  write('.gitignore', baseIgnore);
  if (template === 'empty') {
    write('README.md', `# ${name}\n\nCreated with Source Forge.\n`);
  } else if (template === 'vanilla-web') {
    write('package.json', JSON.stringify({
      name, version: '0.1.0', private: true, type: 'module',
      scripts: { start: 'node server.mjs', test: 'node --test' },
    }, null, 2) + '\n');
    write('server.mjs', `import { createServer } from 'node:http';\nimport { readFile } from 'node:fs/promises';\nimport { extname, join, normalize } from 'node:path';\nimport { fileURLToPath } from 'node:url';\n\nconst root = fileURLToPath(new URL('.', import.meta.url));\nconst port = Number(process.env.PORT || 5173);\nconst host = process.env.HOST || '127.0.0.1';\nconst types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };\n\ncreateServer(async (req, res) => {\n  const raw = decodeURIComponent((req.url || '/').split('?')[0]);\n  const rel = raw === '/' ? 'index.html' : raw.replace(/^\\/+/, '');\n  const file = normalize(join(root, rel));\n  if (!file.startsWith(root)) { res.writeHead(403).end('Forbidden'); return; }\n  try {\n    const body = await readFile(file);\n    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' });\n    res.end(body);\n  } catch {\n    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');\n  }\n}).listen(port, host, () => console.log(\`Listening on http://\${host}:\${port}\`));\n`);
    write('index.html', `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${name}</title>\n    <link rel="stylesheet" href="./styles.css" />\n  </head>\n  <body>\n    <main class="app">\n      <p class="eyebrow">Source Forge starter</p>\n      <h1 id="title">${name}</h1>\n      <p id="message">A real, local web application.</p>\n      <button id="action" type="button">Count clicks</button>\n      <p id="count" aria-live="polite">0 clicks</p>\n    </main>\n    <script type="module" src="./app.js"></script>\n  </body>\n</html>\n`);
    write('styles.css', `:root { font-family: system-ui, sans-serif; color: #e8eefc; background: #111827; }\nbody { margin: 0; min-height: 100vh; display: grid; place-items: center; }\n.app { max-width: 34rem; padding: 3rem; }\n.eyebrow { letter-spacing: .14em; text-transform: uppercase; font-size: .72rem; color: #7da8ff; }\nh1 { font-size: clamp(2rem, 6vw, 3.4rem); margin: .4rem 0 1rem; }\nbutton { background: #3b82f6; color: white; border: 0; border-radius: .65rem; padding: .8rem 1.1rem; font-size: 1rem; cursor: pointer; }\nbutton:hover { background: #2563eb; }\n#count { color: #9fb0cc; }\n`);
    write('app.js', `export function pluralizeClicks(count) {\n  return \`\${count} click\${count === 1 ? '' : 's'}\`;\n}\n\nif (typeof document !== 'undefined') {\n  let count = 0;\n  const output = document.querySelector('#count');\n  document.querySelector('#action')?.addEventListener('click', () => {\n    count += 1;\n    if (output) output.textContent = pluralizeClicks(count);\n  });\n}\n`);
    write('tests/app.test.mjs', `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { pluralizeClicks } from '../app.js';\n\ntest('uses singular for one click', () => assert.equal(pluralizeClicks(1), '1 click'));\ntest('uses plural for many clicks', () => assert.equal(pluralizeClicks(3), '3 clicks'));\n`);
  } else if (template === 'python-cli') {
    write('pyproject.toml', `[project]\nname = "${name.replace(/[^a-zA-Z0-9_-]/g, '_')}"\nversion = "0.1.0"\nrequires-python = ">=3.10"\n\n[project.scripts]\n${name.replace(/[^a-zA-Z0-9_-]/g, '_')} = "app:main"\n`);
    write('app.py', `"""${name}: a small Python command-line application."""\n\nimport argparse\n\n\ndef greet(who: str) -> str:\n    return f"Hello, {who}!"\n\n\ndef main() -> int:\n    parser = argparse.ArgumentParser(description="${name}")\n    parser.add_argument("name", nargs="?", default="world")\n    args = parser.parse_args()\n    print(greet(args.name))\n    return 0\n\n\nif __name__ == "__main__":\n    raise SystemExit(main())\n`);
    write('tests/test_app.py', `import unittest\n\nfrom app import greet\n\n\nclass AppTests(unittest.TestCase):\n    def test_greet(self):\n        self.assertEqual(greet("Source Forge"), "Hello, Source Forge!")\n\n\nif __name__ == "__main__":\n    unittest.main()\n`);
    write('README.md', `# ${name}\n\nRun: \`python3 app.py\`\n\nTest: \`python3 -m unittest discover -s tests\`\n`);
  } else if (template === 'node-cli') {
    write('package.json', JSON.stringify({
      name, version: '0.1.0', private: true, type: 'module',
      scripts: { start: 'node cli.mjs', test: 'node --test' },
    }, null, 2) + '\n');
    write('cli.mjs', `export function greet(who = 'world') {\n  return \`Hello, \${who}!\`;\n}\n\nif (import.meta.url === \`file://\${process.argv[1]}\`) {\n  console.log(greet(process.argv[2]));\n}\n`);
    write('tests/cli.test.mjs', `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../cli.mjs';\n\ntest('greets by name', () => assert.equal(greet('Source Forge'), 'Hello, Source Forge!'));\n`);
    write('README.md', `# ${name}\n\nRun: \`npm start\`\n\nTest: \`npm test\`\n`);
  } else if (template === 'rust-cli') {
    const crate = name.replace(/[^a-zA-Z0-9_]/g, '_');
    write('Cargo.toml', `[package]\nname = "${crate}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n`);
    write('src/main.rs', `fn greet(who: &str) -> String {\n    format!("Hello, {who}!")\n}\n\nfn main() {\n    let who = std::env::args().nth(1).unwrap_or_else(|| "world".to_string());\n    println!("{}", greet(&who));\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn greets() {\n        assert_eq!(greet("Source Forge"), "Hello, Source Forge!");\n    }\n}\n`);
    write('README.md', `# ${name}\n\nRun: \`cargo run\`\n\nTest: \`cargo test\`\n`);
  }
  return { path: target, kind: template === 'vanilla-web' ? 'static-web' : template === 'python-cli' ? 'python' : template === 'rust-cli' ? 'rust' : template === 'node-cli' ? 'node' : 'folder' };
}
