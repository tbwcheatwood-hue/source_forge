/**
 * Repeatable real-app smoke test.
 *
 * Launches the real Electron app with an isolated data dir and a temporary Git project,
 * drives the renderer through the Chrome DevTools Protocol (no external model or Bridge needed),
 * and checks the main operator surfaces: workspace, task history search, verification gate,
 * memory proposals, MCP settings panel, and real Git stage/commit actions.
 *
 * Usage:
 *   npm run test:smoke
 *   npm run test:smoke -- --installed      # launch ~/.local/opt/source-forge instead of the repo
 *   npm run test:smoke -- --headed         # show the window (default is hidden/offscreen)
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/main/db';
import { defaultSettings, encodeSettingsForStorage } from '../src/core/settings';
import { delay } from '../tests/helpers';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const installed = args.has('--installed');
const headed = args.has('--headed');

function git(cwd: string, ...gitArgs: string[]): string {
  return execFileSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(private ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id !== 'number') return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? 'CDP error'));
      else waiter.resolve(msg.result);
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Evaluation failed');
    }
    return result.result?.value as T;
  }

  async waitFor(expression: string, label: string, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    let lastError = '';
    while (Date.now() - start < timeoutMs) {
      try {
        if (await this.eval<boolean>(`Boolean(${expression})`)) return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await delay(100);
    }
    throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError}` : ''}`);
  }

  close(): void {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

function clickText(selector: string, text: string): string {
  return `(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => (node.textContent || '').includes(${JSON.stringify(text)}));
    if (!el) return false;
    el.click();
    return true;
  })()`;
}

function setInput(selector: string, value: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;
}

function seedWorkspace(projectDir: string, dataDir: string): void {
  mkdirSync(join(projectDir), { recursive: true });
  writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ name: 'smoke-project', scripts: { test: 'node --test' } }, null, 2));
  writeFileSync(join(projectDir, '.sourceforge.json'), JSON.stringify({ commands: { test: 'npm test' } }, null, 2));
  writeFileSync(join(projectDir, 'tracked.txt'), 'initial content\n');
  git(projectDir, 'init', '-b', 'main');
  git(projectDir, 'config', 'user.email', 'smoke@example.com');
  git(projectDir, 'config', 'user.name', 'Smoke Test');
  git(projectDir, 'add', 'tracked.txt', 'package.json', '.sourceforge.json');
  git(projectDir, 'commit', '-m', 'Initial smoke project');
  writeFileSync(join(projectDir, 'tracked.txt'), 'initial content\nchanged by smoke test\n');

  const store = new Store(join(dataDir, 'source-forge.db'));
  try {
    const settings = defaultSettings();
    settings.onboardingComplete = true;
    settings.providers.lmstudio.baseUrl = 'http://127.0.0.1:9/v1';
    settings.bridge = { command: '', writeEnabled: false, allowedOperations: ['test'] };
    store.setMeta('settings', encodeSettingsForStorage(settings, (value) => value));
    const now = new Date().toISOString();
    const workspace = {
      id: 'ws_smoke', name: 'smoke-project', path: projectDir, kind: 'node' as const,
      hasGit: true, gitBranch: 'main', createdAt: now, lastOpenedAt: now,
    };
    store.upsertWorkspace(workspace);
    store.setMeta('activeWorkspaceId', workspace.id);
    store.createTask({
      id: 'task_smoke', workspaceId: workspace.id, goal: 'Smoke task: verify the desktop flow', mode: 'build', agentMode: 'act',
      model: 'smoke-model', provider: 'lmstudio', projectRoot: projectDir, baseRevision: null,
    });
    store.updateTask('task_smoke', {
      state: 'completed',
      verified: true,
      verification: {
        operation: 'test', command: 'npm test', status: 'passed', exitCode: 0, checkedAt: now,
        summary: 'Smoke check passed', output: 'smoke output line', source: 'operator',
      },
    });
    store.addMessage({
      id: 'msg_smoke', taskId: 'task_smoke', role: 'assistant',
      content: 'Smoke task completed with a seeded verification record.', createdAt: now,
    });
    store.upsertMemoryProposal({
      id: 'prop_smoke', workspaceId: workspace.id, taskId: 'task_smoke', kind: 'pattern',
      title: 'Smoke suggestion', content: 'Use the smoke suggestion in future tasks.', provenance: 'task:task_smoke',
    });
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sf-smoke-'));
  const dataDir = join(tmp, 'data');
  const profileDir = join(tmp, 'profile');
  const projectDir = join(tmp, 'smoke-project');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  const installDir = process.env.SOURCE_FORGE_INSTALL_DIR || join(process.env.HOME || '', '.local', 'opt', 'source-forge');
  const electronBin = installed
    ? join(installDir, 'electron', 'electron')
    : join(root, 'node_modules', 'electron', 'dist', 'electron');
  const appPath = installed ? join(installDir, 'app') : root;
  if (!existsSync(electronBin)) throw new Error(`Electron binary not found: ${electronBin}${installed ? ' (run npm run package:local first)' : ''}`);
  if (!existsSync(join(appPath, 'dist-electron', 'main.cjs')) || !existsSync(join(appPath, 'dist', 'index.html'))) {
    throw new Error(`Built app not found in ${appPath}. Run npm run build${installed ? ' and npm run package:local' : ''}.`);
  }

  seedWorkspace(projectDir, dataDir);
  const port = await freePort();
  const child: ChildProcess = spawn(electronBin, [
    appPath,
    '--no-sandbox',
    '--disable-dev-server-access',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    ...(headed ? [] : ['--headless']),
  ], {
    cwd: appPath,
    env: { ...process.env, SOURCE_FORGE_DATA_DIR: dataDir, ELECTRON_ENABLE_LOGGING: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout?.on('data', (chunk) => { logs += String(chunk); });
  child.stderr?.on('data', (chunk) => { logs += String(chunk); });

  let cdp: Cdp | null = null;
  try {
    const target = await (async () => {
      const start = Date.now();
      while (Date.now() - start < 20_000) {
        if (child.exitCode !== null) throw new Error(`Electron exited early with code ${child.exitCode}.\n${logs.slice(-4000)}`);
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`);
          const list = await res.json() as { type?: string; url?: string; title?: string; webSocketDebuggerUrl?: string }[];
          const page = list.find((t) => t.type === 'page' && t.url?.startsWith('file://') && t.webSocketDebuggerUrl);
          if (page) return page;
        } catch {
          /* devtools endpoint not up yet */
        }
        await delay(150);
      }
      throw new Error(`Renderer did not expose a CDP page target on port ${port}.\n${logs.slice(-4000)}`);
    })();

    const ws = new WebSocket(target.webSocketDebuggerUrl!);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed to open')), { once: true });
    });
    cdp = new Cdp(ws);
    await cdp.send('Runtime.enable');

    const checks: string[] = [];
    const ok = (name: string) => { checks.push(name); };

    // 1. Shell loads with the seeded workspace and no onboarding or blocking modal.
    await cdp.waitFor(`document.querySelector('.app') && document.querySelector('.brand-name')?.textContent?.includes('SOURCE FORGE')`, 'app shell');
    await cdp.waitFor(`document.querySelector('.status-meta')?.textContent?.includes('smoke-project')`, 'seeded workspace');
    await cdp.waitFor(`!document.querySelector('.modal-backdrop')`, 'no blocking modal');
    ok('app shell and seeded workspace load');

    // 2. Task history search filters real stored tasks.
    await cdp.waitFor(`document.querySelector('input[aria-label="Search task history"]') !== null`, 'task search input');
    await cdp.eval(setInput('input[aria-label="Search task history"]', 'Smoke task'));
    await cdp.waitFor(`[...document.querySelectorAll('.task-row')].some((el) => el.textContent?.includes('Smoke task'))`, 'task search result');
    await cdp.eval(setInput('input[aria-label="Search task history"]', 'zzzz-no-such-task'));
    await cdp.waitFor(`document.body.textContent?.includes('No matching tasks, messages or approvals.')`, 'task search empty state');
    await cdp.eval(setInput('input[aria-label="Search task history"]', ''));
    ok('task history search');

    // 3. Memory proposal is approved into project memory only after the click.
    await cdp.waitFor(`document.querySelector('.memory-proposal-card')?.textContent?.includes('Smoke suggestion')`, 'memory proposal card');
    await cdp.eval(clickText('.memory-proposal-actions button', 'Add to memory'));
    await cdp.waitFor(`!document.querySelector('.memory-proposal-card')`, 'proposal resolved');
    await cdp.waitFor(`[...document.querySelectorAll('.side-section')].some((el) => el.textContent?.includes('Project memory') && el.textContent?.includes('Smoke suggestion'))`, 'accepted memory entry');
    ok('memory proposal accept');

    // 4. Selecting the task shows the verification gate and recorded check output.
    await cdp.eval(clickText('.task-row', 'Smoke task'));
    await cdp.waitFor(`document.querySelector('.verify-bar')?.textContent?.includes('Verify gate: test')`, 'verification gate bar');
    await cdp.waitFor(`document.querySelector('.verify-bar')?.textContent?.includes('passed')`, 'verification status');
    await cdp.waitFor(`document.querySelector('.verify-output')?.textContent?.includes('Smoke check passed')`, 'verification output');
    if (!(await cdp.eval<boolean>(`[...document.querySelectorAll('button')].some((el) => el.title?.includes('Export this task record'))`))) {
      throw new Error('Export task button is missing');
    }
    ok('verification gate and export control');

    // 5. Settings > Bridge shows the MCP control panel without requiring a live Bridge.
    await cdp.eval(`document.querySelector('button[title="Settings"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[role="dialog"][aria-label="Settings"]') !== null`, 'settings dialog');
    await cdp.eval(clickText('.modal-tab', 'bridge'));
    await cdp.waitFor(`document.body.textContent?.includes('MCP servers and tools')`, 'MCP control panel');
    await cdp.waitFor(`document.body.textContent?.includes('Disable MCP tools this project does not need')`, 'MCP control note');
    await cdp.eval(`document.querySelector('[role="dialog"][aria-label="Settings"] button[aria-label="Close"]')?.click()`);
    await cdp.waitFor(`!document.querySelector('[role="dialog"][aria-label="Settings"]')`, 'settings closed');
    ok('MCP tool control panel');

    // 6. Real Git actions through the renderer: stage, commit, verify with git itself.
    await cdp.eval(clickText('[role="tab"]', 'Changes'));
    await cdp.waitFor(`document.querySelector('.git-actions-card') !== null`, 'Git actions card');
    await cdp.waitFor(`[...document.querySelectorAll('.git-action-row select option')].some((o) => o.textContent === 'main')`, 'Git branch list');
    await cdp.waitFor(`document.querySelector('.patch-card.git-card')?.textContent?.includes('tracked.txt')`, 'dirty Git file');
    await cdp.eval(`document.querySelector('.patch-card.git-card')?.click()`);
    await cdp.waitFor(`document.querySelector('.git-file-actions') !== null`, 'Git file actions');
    await cdp.eval(clickText('.git-file-actions button', 'Stage'));
    await cdp.waitFor(`[...document.querySelectorAll('.git-file-actions button')].some((el) => el.textContent?.includes('Unstage'))`, 'file staged');
    const stagedNow = git(projectDir, 'diff', '--cached', '--name-only').trim();
    if (stagedNow !== 'tracked.txt') throw new Error(`Expected tracked.txt staged, got: ${stagedNow}`);
    await cdp.eval(setInput('.commit-row input', 'Smoke commit'));
    await cdp.waitFor(`document.querySelector('.commit-row button') && !document.querySelector('.commit-row button').disabled`, 'commit button enabled');
    await cdp.eval(clickText('.commit-row button', 'Commit'));
    const start = Date.now();
    while (Date.now() - start < 8000 && git(projectDir, 'log', '-1', '--pretty=%s').trim() !== 'Smoke commit') await delay(150);
    if (git(projectDir, 'log', '-1', '--pretty=%s').trim() !== 'Smoke commit') throw new Error('Git commit was not created through the UI');
    if (git(projectDir, 'status', '--porcelain').trim() !== '') throw new Error(`Working tree is not clean after commit: ${git(projectDir, 'status', '--porcelain')}`);
    await cdp.waitFor(`document.querySelector('.commit-row input')?.value === ''`, 'commit form reset');
    ok('Git stage and commit through the UI');

    console.log(`PASS ${checks.length} smoke checks (${installed ? 'installed app' : 'repo build'})`);
    for (const check of checks) console.log(`  - ${check}`);
  } catch (err) {
    console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
    if (logs.trim()) console.error(`--- Electron logs (tail) ---\n${logs.slice(-5000)}`);
    process.exitCode = 1;
  } finally {
    cdp?.close();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await delay(500);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

void main();
