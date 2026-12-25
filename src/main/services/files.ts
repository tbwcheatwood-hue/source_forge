import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  Attachment, FileContent, GitCommit, GitStatus, ProjectTemplate, SearchResult, SymbolResult, TreeEntry, Workspace,
} from '../../shared/contracts';
import { cleanProjectName, gitEnv, isInside, newId, normalizeRel, nowIso, posixRel, sha256 } from '../util';

const execFileAsync = promisify(execFile);

const HIDDEN_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'dist-electron', 'build', 'target', '__pycache__', '.next', '.cache', '.pytest_cache', '.mypy_cache', 'coverage', 'release', '.data', '.idea']);
const PROTECTED_NAMES = new Set(['.env', 'id_rsa', 'id_ed25519']);
const PROTECTED_SUFFIXES = ['.pem', '.key', '.p12', '.pfx'];
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE = 2000;

export function isProtectedRel(rel: string): boolean {
  const parts = normalizeRel(rel).split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts.some((p) => HIDDEN_DIRS.has(p))) return true;
  const name = parts[parts.length - 1].toLowerCase();
  if (PROTECTED_NAMES.has(name)) return true;
  if (name.startsWith('.env.') && !['.example', '.sample', '.template'].includes(extname(name))) return true;
  return PROTECTED_SUFFIXES.some((s) => name.endsWith(s));
}

export class WorkspaceService {
  constructor(private onFileChanged?: (workspaceId: string, paths: string[]) => void) {}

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
    const out: TreeEntry[] = [];
    const walk = (dir: string, depth: number): void => {
      if (out.length >= MAX_TREE) return;
      let children: string[];
      try {
        children = readdirSync(dir);
      } catch {
        return;
      }
      const dirs: string[] = [];
      const files: string[] = [];
      for (const name of children) {
        if (HIDDEN_DIRS.has(name)) continue;
        let st;
        try {
          st = statSync(join(dir, name));
        } catch {
          continue;
        }
        if (st.isDirectory()) dirs.push(name);
        else if (st.isFile() && !isProtectedRel(posixRel(root, join(dir, name)))) files.push(name);
      }
      dirs.sort((a, b) => a.localeCompare(b));
      files.sort((a, b) => a.localeCompare(b));
      for (const name of dirs) {
        const abs = join(dir, name);
        out.push({ path: posixRel(root, abs), name, type: 'directory', depth });
        if (depth + 1 <= maxDepth) walk(abs, depth + 1);
        if (out.length >= MAX_TREE) return;
      }
      for (const name of files) {
        const abs = join(dir, name);
        let size = 0;
        try {
          size = statSync(abs).size;
        } catch {
          /* ignore */
        }
        out.push({ path: posixRel(root, abs), name, type: 'file', depth, size });
        if (out.length >= MAX_TREE) return;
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

  private walkFiles(workspace: Workspace, limit = 2500): { abs: string; rel: string }[] {
    const root = realpathSync(workspace.path);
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
        let st;
        try {
          st = statSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(abs);
        else if (st.isFile() && st.size <= 512 * 1024 && !isProtectedRel(posixRel(root, abs))) files.push({ abs, rel: posixRel(root, abs) });
      }
    };
    walk(root);
    return files;
  }

  search(workspace: Workspace, query: string, limit = 80): SearchResult[] {
    const needle = query.trim();
    if (needle.length < 2) return [];
    const lower = needle.toLowerCase();
    const out: SearchResult[] = [];
    for (const file of this.walkFiles(workspace, 1200)) {
      if (out.length >= limit) break;
      let buf: Buffer;
      try {
        buf = readFileSync(file.abs);
      } catch {
        continue;
      }
      if (buf.includes(0)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length && out.length < limit; i++) {
        const col = lines[i].toLowerCase().indexOf(lower);
        if (col >= 0) out.push({ path: file.rel, line: i + 1, column: col + 1, preview: lines[i].trim().slice(0, 180) });
      }
    }
    return out;
  }

  symbols(workspace: Workspace, query: string, limit = 50): SymbolResult[] {
    const pattern = /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|struct|trait|impl|def|fn|pub\s+fn|pub\s+struct)\s+([A-Za-z_$][\w$]*)|^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
    const lower = query.trim().toLowerCase();
    const out: SymbolResult[] = [];
    for (const file of this.walkFiles(workspace, 1000)) {
      if (out.length >= limit) break;
      const ext = extname(file.rel).toLowerCase();
      if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.c', '.h', '.cpp', '.hpp', '.java', '.cs'].includes(ext)) continue;
      let buf: Buffer;
      try {
        buf = readFileSync(file.abs);
      } catch {
        continue;
      }
      if (buf.length > 256 * 1024 || buf.includes(0)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length && out.length < limit; i++) {
        const m = pattern.exec(lines[i]);
        const name = m?.[1] ?? m?.[2];
        if (!name) continue;
        if (lower && !name.toLowerCase().includes(lower) && !file.rel.toLowerCase().includes(lower)) continue;
        const kind = /class|struct|interface|trait|impl/.test(m![0]) ? 'type' : /def|fn/.test(m![0]) ? 'function' : 'symbol';
        out.push({ name, kind, path: file.rel, line: i + 1 });
      }
    }
    return out;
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
