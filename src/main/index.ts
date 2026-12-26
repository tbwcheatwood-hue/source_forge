import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, session } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import type {
  AppEvent, AppSettings, ApprovalRules, Attachment, Bootstrap, MemoryEntry, PreviewSession, ProviderConfig, ProviderKind, RewindResult, SourceForgeApi,
  TaskMode, ToolchainInfo, Workspace,
} from '../shared/contracts';
import { DEFAULT_SETTINGS, isLoopbackUrl, SUPPORTED_OPERATIONS } from '../shared/defaults';
import { Store } from './db';
import { AgentService } from './services/agent';
import { createProject, GitService, WorkspaceService } from './services/files';
import { BridgeManager } from './services/mcp';
import { detectPreviewCommands, ProcessRunner, TerminalManager } from './services/processes';
import { ProviderError, ProviderService } from './services/providers';
import { defaultApprovalRules, summarizeProjectConfig } from './services/projectConfig';
import { clamp, dataDir, defaultProjectsDir, expandHome, isDirectory, isInside, newId, nowIso, readTextIfExists, redactSecrets, resolveHomePath, sha256 } from './util';

const execFileAsync = promisify(execFile);

let mainWindow: BrowserWindow | null = null;
let store: Store;
let providers: ProviderService;
let bridge: BridgeManager;
let files: WorkspaceService;
let git: GitService;
let agents: AgentService;
let terminals: TerminalManager;
let runner: ProcessRunner;
let settings: AppSettings;
let helperPath = '';
let iconPath = '';
let toolchainsPromise: Promise<ToolchainInfo[]> | null = null;
const bridgeAttempts = new Map<string, number>();
const HEALTH_BASE_MS = 25_000;
const HEALTH_MAX_MS = 120_000;
let healthTimer: NodeJS.Timeout | null = null;
let healthDelayMs = HEALTH_BASE_MS;
let quitCleanupStarted = false;
let quitComplete = false;
let shuttingDown = false;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isRecord(base) || !isRecord(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isRecord(out[key]) && isRecord(value)) out[key] = deepMerge(out[key], value);
    else if (Array.isArray(value)) out[key] = value.slice();
    else out[key] = value;
  }
  return out as T;
}

function sanitizeSettings(input: AppSettings): AppSettings {
  const s = input;
  s.provider = s.provider === 'temuborg' ? 'temuborg' : 'lmstudio';
  for (const kind of ['lmstudio', 'temuborg'] as ProviderKind[]) {
    const p = s.providers[kind];
    const fallback = DEFAULT_SETTINGS.providers[kind];
    const baseUrl = typeof p.baseUrl === 'string' && p.baseUrl.trim() ? p.baseUrl.trim() : fallback.baseUrl;
    p.baseUrl = /^https?:\/\//i.test(baseUrl) ? baseUrl.replace(/\/+$/, '') : `http://${baseUrl.replace(/\/+$/, '')}`;
    p.apiKey = typeof p.apiKey === 'string' ? p.apiKey : '';
    p.model = typeof p.model === 'string' ? p.model : '';
    p.contextTokens = clamp(Number(p.contextTokens), 2048, 131072);
    p.temperature = Math.min(1.5, Math.max(0, Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0));
    p.supportsVision = Boolean(p.supportsVision);
  }
  s.bridge.command = typeof s.bridge.command === 'string' ? s.bridge.command.trim() : '';
  s.bridge.writeEnabled = Boolean(s.bridge.writeEnabled);
  s.bridge.allowedOperations = Array.from(new Set((Array.isArray(s.bridge.allowedOperations) ? s.bridge.allowedOperations : []).filter((o) => (SUPPORTED_OPERATIONS as readonly string[]).includes(o))));
  s.agent.maxIterations = clamp(Number(s.agent.maxIterations), 1, 30);
  s.agent.maxMinutes = clamp(Number(s.agent.maxMinutes), 1, 60);
  s.agent.maxToolCalls = clamp(Number(s.agent.maxToolCalls), 1, 100);
  s.agent.maxOutputTokens = clamp(Number(s.agent.maxOutputTokens), 256, 16384);
  if (!isRecord(s.subagents)) s.subagents = { ...DEFAULT_SETTINGS.subagents };
  // Subagents are an optional enhancement. Default OFF and stay OFF unless the operator turns them on.
  s.subagents.enabled = s.subagents.enabled === undefined ? false : Boolean(s.subagents.enabled);
  s.subagents.maxConcurrent = clamp(Number(s.subagents.maxConcurrent), 1, 3);
  s.subagents.timeoutMs = clamp(Number(s.subagents.timeoutMs), 5000, 600000);
  s.subagents.maxSteps = clamp(Number(s.subagents.maxSteps ?? DEFAULT_SETTINGS.subagents.maxSteps), 1, 8);
  s.subagents.returnBudgetTokens = clamp(Number(s.subagents.returnBudgetTokens ?? DEFAULT_SETTINGS.subagents.returnBudgetTokens), 200, 4000);
  s.appearance.theme = s.appearance.theme === 'light' ? 'light' : s.appearance.theme === 'system' ? 'system' : 'dark';
  s.visionEnabled = Boolean(s.visionEnabled);
  s.onboardingComplete = Boolean(s.onboardingComplete);
  return s;
}

function encryptSecret(value: string): string {
  if (!value) return '';
  if (!safeStorage.isEncryptionAvailable()) return value;
  return `enc:${safeStorage.encryptString(value).toString('base64')}`;
}

function decryptSecret(value: string): string {
  if (!value) return '';
  if (!value.startsWith('enc:')) return value;
  if (!safeStorage.isEncryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
  } catch {
    return '';
  }
}

function decryptSettingsPayload(raw: string | null): AppSettings | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { providers?: Record<string, { apiKey?: string }> };
    if (parsed?.providers) {
      for (const kind of ['lmstudio', 'temuborg'] as const) {
        const provider = parsed.providers[kind];
        if (provider && typeof provider.apiKey === 'string') provider.apiKey = decryptSecret(provider.apiKey);
      }
    }
    return sanitizeSettings(deepMerge(DEFAULT_SETTINGS, parsed));
  } catch {
    return null;
  }
}

function settingsForStorage(input: AppSettings): AppSettings {
  const clone = JSON.parse(JSON.stringify(input)) as AppSettings;
  for (const kind of ['lmstudio', 'temuborg'] as const) {
    clone.providers[kind].apiKey = encryptSecret(input.providers[kind].apiKey);
  }
  return clone;
}

function redactSettings(input: AppSettings): AppSettings {
  const clone = JSON.parse(JSON.stringify(input)) as AppSettings;
  for (const kind of ['lmstudio', 'temuborg'] as const) {
    clone.providers[kind].apiKey = clone.providers[kind].apiKey ? '***' : '';
  }
  return clone;
}

function loadSettings(): AppSettings {
  const raw = store.getMeta('settings');
  const decrypted = decryptSettingsPayload(raw);
  if (decrypted) return decrypted;
  return sanitizeSettings(deepMerge(DEFAULT_SETTINGS, {}));
}

function saveSettings(): void {
  store.setMeta('settings', JSON.stringify(settingsForStorage(settings)));
}

function emit(event: AppEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('app:event', event);
    } catch {
      /* window is going away */
    }
  }
}

function activeWorkspace(): Workspace | null {
  const id = store.getMeta('activeWorkspaceId');
  if (!id) return null;
  const ws = store.getWorkspace(id);
  if (!ws || !isDirectory(ws.path)) {
    store.setMeta('activeWorkspaceId', null);
    return null;
  }
  return ws;
}

function getWorkspace(id: string | undefined | null): Workspace | null {
  if (!id) return null;
  return store.getWorkspace(id);
}

function requireWorkspace(id: string): Workspace {
  const ws = getWorkspace(id);
  if (!ws) throw new Error('Project not found. Reopen it from Recent projects.');
  if (!isDirectory(ws.path)) throw new Error(`Project folder no longer exists: ${ws.path}`);
  return ws;
}

async function connectBridge(workspaceId: string): Promise<ReturnType<BridgeManager['getStatus']>> {
  const attempt = (bridgeAttempts.get(workspaceId) ?? 0) + 1;
  bridgeAttempts.set(workspaceId, attempt);
  const status = await bridge.reconnect(workspaceId);
  return bridge.getStatus(workspaceId);
}

async function openWorkspace(rawPath: string): Promise<Workspace> {
  const path = rawPath && rawPath.trim() ? resolveHomePath(rawPath) : '';
  if (!path || !isDirectory(path)) throw new Error('Choose an existing project folder.');
  const real = realpathSync(path);
  const id = `ws_${sha256(real).slice(0, 12)}`;
  const previous = activeWorkspace();
  if (previous && previous.id !== id) {
    // Detach the old project cleanly: pause its active work, stop its processes and close its Bridge.
    for (const task of store.listTasks(previous.id)) if (agents.isRunning(task.id)) agents.pause(task.id);
    await runner.stop(previous.id);
    for (const term of terminals.list(previous.id)) await terminals.close(term.id);
    bridge.disconnect(previous.id);
  }
  const kind = (await import('./util')).kindFromMarkers(real);
  const hasGit = existsSync(join(real, '.git'));
  const existing = store.getWorkspace(id);
  const ws = store.upsertWorkspace({ id, name: real.split('/').filter(Boolean).pop() ?? 'project', path: real, kind, hasGit, createdAt: existing?.createdAt ?? nowIso(), lastOpenedAt: nowIso() });
  const branch = await git.currentBranch(ws);
  store.setMeta(`branch:${id}`, branch);
  store.setMeta('activeWorkspaceId', id);
  const out = { ...ws, gitBranch: branch, projectConfig: summarizeProjectConfig(ws) };
  // The Bridge is a long-lived stdio child per workspace. Connect before returning so status is observed, not assumed.
  await connectBridge(id);
  return out;
}

async function closeWorkspace(): Promise<void> {
  const ws = activeWorkspace();
  if (!ws) return;
  for (const task of store.listTasks(ws.id)) {
    if (agents.isRunning(task.id)) agents.pause(task.id);
  }
  await runner.stop(ws.id);
  for (const term of terminals.list(ws.id)) await terminals.close(term.id);
  bridge.disconnect(ws.id);
  store.setMeta('activeWorkspaceId', null);
}

async function bootstrap(): Promise<Bootstrap> {
  const ws = activeWorkspace();
  let active = ws;
  if (ws) {
    const branch = await git.currentBranch(ws);
    store.setMeta(`branch:${ws.id}`, branch);
    active = { ...ws, gitBranch: branch, kind: (await import('./util')).kindFromMarkers(ws.path), projectConfig: summarizeProjectConfig(ws) };
    // Start connecting without blocking the first paint. The status event updates the UI with the observed result.
    if (!bridge.isConnected(ws.id) && bridge.getStatus(ws.id).state !== 'connecting') void connectBridge(ws.id);
  }
  return {
    settings: redactSettings(settings),
    workspaces: store.listWorkspaces().map((w) => ({ ...w, gitBranch: store.getMeta(`branch:${w.id}`), projectConfig: summarizeProjectConfig(w) })),
    activeWorkspace: active,
    tasks: active ? store.listTasks(active.id) : store.listTasks(),
    bridge: active ? bridge.getStatus(active.id) : bridge.getStatus(),
    modelCapabilities: store.listCapabilities(),
    toolchains: await detectToolchains(),
    appVersion: app.getVersion(),
    dataDir: dataDir(),
  };
}

function versionLine(stdout: string): string | null {
  const first = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first ? first.slice(0, 100) : null;
}

async function probeTool(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { timeout: 2500, env: { ...process.env, PATH: `${join(homedir(), '.local', 'bin')}:${join(homedir(), '.cargo', 'bin')}:/usr/local/bin:/usr/bin:/bin` } });
    return versionLine(stdout || stderr);
  } catch {
    return null;
  }
}

async function detectToolchains(): Promise<ToolchainInfo[]> {
  if (toolchainsPromise) return toolchainsPromise;
  toolchainsPromise = (async () => {
    const defs: { id: string; name: string; command: string; args: string[]; operations: string[]; note: string }[] = [
      { id: 'node', name: 'Node.js', command: 'node', args: ['--version'], operations: ['test', 'build', 'lint'], note: 'JavaScript/TypeScript runtime' },
      { id: 'npm', name: 'npm', command: 'npm', args: ['--version'], operations: ['test', 'build', 'lint', 'format_check', 'type_check'], note: 'Node package manager' },
      { id: 'python3', name: 'Python', command: 'python3', args: ['--version'], operations: ['test', 'build', 'lint', 'format_check'], note: 'Python runtime' },
      { id: 'pytest', name: 'pytest', command: 'python3', args: ['-m', 'pytest', '--version'], operations: ['test'], note: 'Python test runner' },
      { id: 'rustc', name: 'Rust', command: 'rustc', args: ['--version'], operations: ['build', 'test', 'type_check'], note: 'Rust compiler' },
      { id: 'cargo', name: 'Cargo', command: 'cargo', args: ['--version'], operations: ['test', 'build', 'lint', 'type_check', 'format_check'], note: 'Rust build tool' },
      { id: 'gcc', name: 'GCC', command: 'gcc', args: ['--version'], operations: ['build'], note: 'C/C++ compiler' },
      { id: 'g++', name: 'G++', command: 'g++', args: ['--version'], operations: ['build'], note: 'C++ compiler' },
      { id: 'cmake', name: 'CMake', command: 'cmake', args: ['--version'], operations: ['build', 'test'], note: 'C/C++ build system' },
      { id: 'make', name: 'Make', command: 'make', args: ['--version'], operations: ['build', 'test'], note: 'Make build tool' },
      { id: 'git', name: 'Git', command: 'git', args: ['--version'], operations: ['status', 'diff', 'log'], note: 'Version control' },
    ];
    const results = await Promise.all(defs.map(async (d) => {
      const version = await probeTool(d.command, d.args);
      const info: ToolchainInfo = { id: d.id, name: d.name, installed: version !== null, version, operations: d.operations, verified: version !== null, note: `${d.note}. Detected by a version probe; the Bridge still validates each project operation before running it.` };
      return info;
    }));
    return results;
  })();
  return toolchainsPromise;
}

function setupIpc(): void {
  const handle = (channel: string, fn: (...args: any[]) => unknown) => {
    ipcMain.handle(channel, async (_event, ...args) => fn(...args));
  };

  handle('app:bootstrap', () => bootstrap());
  handle('app:chooseDirectory', async (mode: 'open' | 'parent') => {
    const active = activeWorkspace();
    const defaultPath = mode === 'parent' ? defaultProjectsDir() : active?.path ?? defaultProjectsDir();
    if (mode === 'parent' && !existsSync(defaultPath)) mkdirSync(defaultPath, { recursive: true });
    const result = await dialog.showOpenDialog(mainWindow!, { title: mode === 'parent' ? 'Choose where to create the project' : 'Open a project folder', defaultPath, properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  handle('app:chooseImage', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { title: 'Attach a screenshot', properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] });
    if (result.canceled || !result.filePaths[0]) return null;
    const file = result.filePaths[0];
    const st = statSync(file);
    if (st.size > 5 * 1024 * 1024) throw new Error('Image is larger than 5 MB.');
    const ext = file.toLowerCase().split('.').pop();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
    return `data:${mime};base64,${readFileSync(file).toString('base64')}`;
  });
  handle('app:createProject', async (input: { name: string; parentDir: string; template: string }) => {
    if (!input || typeof input.name !== 'string' || typeof input.parentDir !== 'string') throw new Error('Project name and folder are required.');
    const templates = ['empty', 'vanilla-web', 'python-cli', 'node-cli', 'rust-cli'];
    if (!templates.includes(input.template)) throw new Error('Unknown project template.');
    const created = createProject(resolveHomePath(input.parentDir), input.name, input.template as Parameters<typeof createProject>[2]);
    if (!existsSync(join(created.path, '.git'))) {
      await execFileAsync('git', ['init', '-q'], { cwd: created.path, timeout: 5000 }).catch(() => undefined);
    }
    return openWorkspace(created.path);
  });
  handle('app:openWorkspace', (path: string) => openWorkspace(path));
  handle('app:closeWorkspace', () => closeWorkspace());
  ipcMain.on('app:windowControl', (_event, action: string) => {
    if (!mainWindow) return;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    else if (action === 'close') mainWindow.close();
  });

  handle('settings:update', async (patch: Record<string, unknown>) => {
    const previous = settings;
    const cleanPatch = isRecord(patch) ? JSON.parse(JSON.stringify(patch)) : {};
    if (isRecord(cleanPatch?.providers)) {
      for (const kind of ['lmstudio', 'temuborg']) {
        const providerPatch = (cleanPatch.providers as Record<string, Record<string, unknown>>)[kind];
        if (providerPatch && (providerPatch.apiKey === '' || providerPatch.apiKey === '***')) delete providerPatch.apiKey;
      }
    }
    const next = sanitizeSettings(deepMerge(settings, cleanPatch));
    settings = next;
    saveSettings();
    const bridgeChanged = previous.bridge.command !== next.bridge.command || previous.bridge.writeEnabled !== next.bridge.writeEnabled
      || previous.bridge.allowedOperations.join(',') !== next.bridge.allowedOperations.join(',');
    for (const kind of ['lmstudio', 'temuborg'] as ProviderKind[]) {
      const a = previous.providers[kind];
      const b = next.providers[kind];
      if (a.baseUrl !== b.baseUrl || a.apiKey !== b.apiKey || a.supportsVision !== b.supportsVision) {
        store.clearCapabilities(kind);
        providers.clearContextCache();
      }
    }
    if (!next.subagents.enabled) agents.cancelSubagents();
    const ws = activeWorkspace();
    if (bridgeChanged && ws) await connectBridge(ws.id);
    emit({ type: 'bridge:status', status: ws ? bridge.getStatus(ws.id) : bridge.getStatus() });
    return redactSettings(settings);
  });

  handle('providers:status', (kind: ProviderKind) => providers.status(kind));
  handle('providers:listModels', (kind: ProviderKind) => providers.listModels(kind));
  handle('providers:probeModel', async (kind: ProviderKind, model: string) => {
    if (!['lmstudio', 'temuborg'].includes(kind)) throw new Error('Unknown provider.');
    if (typeof model !== 'string' || !model.trim()) throw new Error('Select a model to test.');
    return providers.probeModel(kind, model.trim());
  });
  handle('providers:getCapabilities', (kind: ProviderKind, model: string) => store.getCapabilities(kind, model));

  handle('bridge:status', (workspaceId?: string) => {
    const ws = workspaceId ? requireWorkspace(workspaceId) : activeWorkspace();
    return ws ? bridge.getStatus(ws.id) : bridge.getStatus();
  });
  handle('bridge:reconnect', async (workspaceId?: string) => {
    const ws = workspaceId ? requireWorkspace(workspaceId) : activeWorkspace();
    if (!ws) return bridge.getStatus();
    return connectBridge(ws.id);
  });
  handle('bridge:tools', (workspaceId?: string) => {
    const ws = workspaceId ? requireWorkspace(workspaceId) : activeWorkspace();
    return ws ? bridge.tools(ws.id) : [];
  });

  handle('workspace:tree', (workspaceId: string) => files.tree(requireWorkspace(workspaceId)));
  handle('workspace:refresh', async (workspaceId: string) => {
    const ws = requireWorkspace(workspaceId);
    const branch = await git.currentBranch(ws);
    const hasGit = existsSync(join(ws.path, '.git'));
    const kind = (await import('./util')).kindFromMarkers(ws.path);
    store.upsertWorkspace({ id: ws.id, name: ws.name, path: ws.path, kind, hasGit, createdAt: ws.createdAt, lastOpenedAt: ws.lastOpenedAt });
    store.setMeta(`branch:${ws.id}`, branch);
    return { ...ws, gitBranch: branch, hasGit, kind, projectConfig: summarizeProjectConfig(ws) };
  });
  handle('workspace:gitStatus', (workspaceId: string) => git.status(requireWorkspace(workspaceId)));
  handle('workspace:gitDiff', async (workspaceId: string, rel?: string) => {
    const ws = requireWorkspace(workspaceId);
    if (rel) files.resolveInWorkspace(ws, rel);
    return git.diff(ws, rel);
  });
  handle('workspace:gitLog', (workspaceId: string) => git.log(requireWorkspace(workspaceId)));
  handle('workspace:previewCommands', (workspaceId: string) => detectPreviewCommands(requireWorkspace(workspaceId)));
  handle('workspace:approvalRules', (workspaceId: string) => {
    const ws = requireWorkspace(workspaceId);
    return store.getApprovalRules(ws.id) ?? defaultApprovalRules(ws);
  });
  handle('workspace:updateApprovalRules', (workspaceId: string, patch: Partial<ApprovalRules>) => {
    const ws = requireWorkspace(workspaceId);
    const current = store.getApprovalRules(ws.id) ?? defaultApprovalRules(ws);
    const next: ApprovalRules = {
      autoApproveReadOnlyShell: patch?.autoApproveReadOnlyShell !== undefined ? Boolean(patch.autoApproveReadOnlyShell) : current.autoApproveReadOnlyShell,
      autoApproveWriteDirs: patch?.autoApproveWriteDirs !== undefined ? (Array.isArray(patch.autoApproveWriteDirs) ? patch.autoApproveWriteDirs.map(String) : current.autoApproveWriteDirs) : current.autoApproveWriteDirs,
    };
    return store.setApprovalRules(ws.id, next);
  });

  handle('files:read', (workspaceId: string, rel: string) => files.read(requireWorkspace(workspaceId), rel));
  handle('files:write', (workspaceId: string, rel: string, content: string, baseSha256: string | null) => files.write(requireWorkspace(workspaceId), rel, String(content), baseSha256 ?? null));
  handle('files:create', (workspaceId: string, rel: string, kind: 'file' | 'directory') => files.create(requireWorkspace(workspaceId), rel, kind === 'directory' ? 'directory' : 'file'));
  handle('files:rename', (workspaceId: string, from: string, to: string) => files.rename(requireWorkspace(workspaceId), from, to));
  handle('files:remove', (workspaceId: string, rel: string) => files.remove(requireWorkspace(workspaceId), rel));
  handle('files:search', (workspaceId: string, query: string) => files.search(requireWorkspace(workspaceId), String(query ?? '')));
  handle('files:symbols', (workspaceId: string, query: string) => files.symbols(requireWorkspace(workspaceId), String(query ?? '')));
  handle('files:attach', (workspaceId: string, rel: string) => files.attach(requireWorkspace(workspaceId), rel));

  handle('tasks:list', (workspaceId?: string) => store.listTasks(workspaceId || undefined));
  handle('tasks:get', (taskId: string) => {
    const detail = store.getTaskDetail(taskId);
    if (!detail) throw new Error('Task not found.');
    return detail;
  });
  handle('tasks:send', (input: { taskId?: string; workspaceId: string; goal: string; mode: TaskMode; attachments?: Attachment[] }) => agents.sendTask(input));
  handle('tasks:stop', (taskId: string) => agents.stop(taskId));
  handle('tasks:pause', (taskId: string) => agents.pause(taskId));
  handle('tasks:resume', (taskId: string) => agents.resume(taskId));
  handle('tasks:resolveApproval', (input: unknown) => {
    if (!isRecord(input) || typeof input.approvalId !== 'string' || (input.decision !== 'approve' && input.decision !== 'deny')) {
      throw new Error('Approval input is invalid.');
    }
    return agents.resolveApproval({ approvalId: input.approvalId, decision: input.decision });
  });
  handle('tasks:reconcile', (taskId: string, action: 'continue' | 'cancel') => agents.reconcile(taskId, action));
  handle('tasks:remove', (taskId: string) => {
    const task = store.getTask(taskId);
    if (!task) return;
    if (agents.isRunning(taskId)) throw new Error('Stop the task before removing it.');
    store.deleteTask(taskId);
    emit({ type: 'task:update', taskId });
  });
  handle('tasks:compact', (taskId: string) => agents.compactTask(taskId));
  handle('tasks:rewind', (taskId: string, turnId: string): Promise<RewindResult> => agents.rewindTask(taskId, String(turnId ?? '')));

  handle('changes:list', (workspaceId: string) => agents.refreshPatchStaleness(requireWorkspace(workspaceId)));
  handle('changes:rollback', (patchId: string) => agents.rollbackPatch(patchId));
  handle('changes:applyHunks', (input: { patchId: string; path: string; decisions: ('accept' | 'reject')[] }) => {
    if (!isRecord(input) || typeof input.patchId !== 'string' || typeof input.path !== 'string' || !Array.isArray(input.decisions)) {
      throw new Error('Hunk decision input is invalid.');
    }
    return agents.applyPatchHunks({
      patchId: input.patchId,
      path: input.path,
      decisions: input.decisions.map((d) => (d === 'reject' ? 'reject' : 'accept')),
    });
  });

  handle('terminal:create', (input: { workspaceId: string; cwd?: string; title?: string }) => terminals.create(input));
  ipcMain.on('terminal:write', (_event, sessionId: unknown, data: unknown) => {
    if (typeof sessionId !== 'string' || typeof data !== 'string' || data.length > 1_000_000) return;
    terminals.write(sessionId, data);
  });
  ipcMain.on('terminal:resize', (_event, sessionId: unknown, cols: unknown, rows: unknown) => {
    if (typeof sessionId !== 'string') return;
    const c = Number(cols);
    const r = Number(rows);
    if (!Number.isInteger(c) || !Number.isInteger(r)) return;
    terminals.resize(sessionId, clamp(c, 2, 500), clamp(r, 1, 200));
  });
  handle('terminal:close', (sessionId: string) => terminals.close(sessionId));

  handle('runner:start', async (workspaceId: string, commandIndex?: number) => {
    const ws = requireWorkspace(workspaceId);
    if (bridge.isConnected(ws.id) && !store.getMeta(`preview-auth:${ws.id}`)) {
      // A local launch via Run is an explicit operator action; no extra prompt is needed.
      store.setMeta(`preview-auth:${ws.id}`, '1');
    }
    const commands = detectPreviewCommands(ws);
    const session = await runner.start(ws, commands, Number(commandIndex) || 0);
    store.setMeta(`preview-command:${ws.id}`, String(Number(commandIndex) || 0));
    return session;
  });
  handle('runner:stop', (workspaceId: string) => runner.stop(requireWorkspace(workspaceId).id));
  handle('runner:status', (workspaceId: string) => runner.status(requireWorkspace(workspaceId).id));

  handle('memory:list', (workspaceId: string) => store.listMemory(requireWorkspace(workspaceId).id));
  handle('memory:add', (input: { workspaceId: string; kind: MemoryEntry['kind']; title: string; content: string; provenance?: string }) => {
    requireWorkspace(input.workspaceId);
    const kinds = ['decision', 'pattern', 'command', 'fix', 'limitation', 'rule', 'note'];
    if (!kinds.includes(input.kind)) throw new Error('Unknown memory kind.');
    if (typeof input.title !== 'string' || !input.title.trim() || typeof input.content !== 'string' || !input.content.trim()) throw new Error('Memory needs a title and content.');
    const content = redactSecrets(input.content.trim()).slice(0, 6000);
    const entry: MemoryEntry = {
      id: newId('mem'), workspaceId: input.workspaceId, kind: input.kind, title: redactSecrets(input.title.trim()).slice(0, 140), content,
      provenance: typeof input.provenance === 'string' && input.provenance.trim() ? input.provenance.trim().slice(0, 160) : 'operator', createdAt: nowIso(), updatedAt: nowIso(),
    };
    store.addMemory(entry);
    return entry;
  });
  handle('memory:update', (id: string, patch: { title?: string; content?: string; kind?: MemoryEntry['kind'] }) => {
    if (typeof id !== 'string' || !isRecord(patch)) throw new Error('Memory update input is invalid.');
    const clean: { title?: string; content?: string; kind?: MemoryEntry['kind'] } = {};
    if (patch.title !== undefined) clean.title = redactSecrets(String(patch.title).trim()).slice(0, 140);
    if (patch.content !== undefined) clean.content = redactSecrets(String(patch.content).trim()).slice(0, 6000);
    if (patch.kind !== undefined) {
      const kinds = ['decision', 'pattern', 'command', 'fix', 'limitation', 'rule', 'note'];
      if (typeof patch.kind !== 'string' || !kinds.includes(patch.kind)) throw new Error('Unknown memory kind.');
      clean.kind = patch.kind;
    }
    store.updateMemory(id, clean);
    const row = store.listWorkspaces().flatMap((w) => store.listMemory(w.id)).find((m) => m.id === id);
    if (!row) throw new Error('Memory entry not found.');
    return row;
  });
  handle('memory:remove', (id: string) => {
    if (typeof id !== 'string') throw new Error('Memory id is invalid.');
    store.removeMemory(id);
  });
}

function isLoopbackHttp(raw: string): boolean {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function openPreviewWindow(rawUrl: string): void {
  if (!isLoopbackHttp(rawUrl)) return;
  const win = new BrowserWindow({
    width: 1220, height: 820, title: 'Preview — Source Forge', backgroundColor: '#0b1220', icon: existsSync(iconPath) ? iconPath : undefined,
    webPreferences: { partition: `source-forge-preview-${Date.now()}`, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isLoopbackHttp(url)) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (!isLoopbackHttp(url)) event.preventDefault();
  });
  void win.loadURL(rawUrl).catch(() => undefined);
}

function createWindow(): void {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1660, height: 980, minWidth: 1120, minHeight: 700, frame: false, show: false, title: 'Source Forge',
    backgroundColor: '#0b111b', icon: existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: true, spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const contents = mainWindow.webContents;
  contents.on('will-navigate', (event, rawUrl) => {
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      event.preventDefault();
      return;
    }
    const current = contents.getURL();
    if (!current) return;
    let currentUrl: URL;
    try {
      currentUrl = new URL(current);
    } catch {
      event.preventDefault();
      return;
    }
    const dev = currentUrl.protocol === 'http:' && currentUrl.port === '5173';
    // In production only the bundled index.html itself is a valid in-app target; any other file:// URL is blocked.
    const allowed = dev ? target.origin === currentUrl.origin : target.protocol === 'file:' && target.pathname === currentUrl.pathname;
    if (!allowed) {
      event.preventDefault();
      if (isLoopbackHttp(rawUrl)) openPreviewWindow(rawUrl);
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isLoopbackHttp(url)) openPreviewWindow(url);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview' as never, ((event: Electron.Event, webPreferences: Electron.WebPreferences, params: Record<string, string>) => {
    const partition = params.partition ?? '';
    const src = params.src ?? 'about:blank';
    if (!partition.startsWith('source-forge-preview-') || (src !== 'about:blank' && !isLoopbackHttp(src))) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    delete (webPreferences as unknown as Record<string, unknown>).allowpopups;
    if (params.preload) delete params.preload;
    // The webview attribute enables popups by its presence even when set to "false".
    delete params.allowpopups;
  }) as never);
  contents.on('did-attach-webview' as never, ((_event: Electron.Event, guest: Electron.WebContents) => {
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
    const allowGuestUrl = (url: string) => url === 'about:blank' || isLoopbackHttp(url);
    guest.on('will-navigate', (event, url) => {
      if (!allowGuestUrl(url)) event.preventDefault();
    });
    guest.on('will-redirect', (event, url) => {
      if (!isLoopbackHttp(url)) event.preventDefault();
    });
  }) as never);

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const load = devUrl ? mainWindow.loadURL(devUrl) : mainWindow.loadFile(join(__dirname, '..', 'dist', 'index.html'));
  void load.catch(() => undefined);
}

async function probeProviderHealth(): Promise<void> {
  if (shuttingDown) return;
  try {
    const connection = await providers.status(settings.provider);
    emit({ type: 'health:update', connection });
    if (connection.ok) healthDelayMs = HEALTH_BASE_MS;
    else healthDelayMs = Math.min(HEALTH_MAX_MS, Math.max(HEALTH_BASE_MS, healthDelayMs * 2));
  } catch {
    healthDelayMs = Math.min(HEALTH_MAX_MS, Math.max(HEALTH_BASE_MS, healthDelayMs * 2));
  }
  if (shuttingDown) return;
  healthTimer = setTimeout(() => { void probeProviderHealth(); }, healthDelayMs);
  healthTimer.unref?.();
}

function startHealthMonitor(): void {
  if (healthTimer) clearTimeout(healthTimer);
  healthDelayMs = 5000;
  healthTimer = setTimeout(() => { void probeProviderHealth(); }, healthDelayMs);
  healthTimer.unref?.();
}

function stopHealthMonitor(): void {
  shuttingDown = true;
  if (healthTimer) clearTimeout(healthTimer);
  healthTimer = null;
}

async function startup(): Promise<void> {
  helperPath = app.isPackaged ? join(process.resourcesPath, 'pty_bridge.py') : join(app.getAppPath(), 'resources', 'pty_bridge.py');
  iconPath = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'resources', 'icon.png');
  const dir = dataDir();
  store = new Store(join(dir, 'source-forge.db'));
  settings = loadSettings();
  const recovered = store.recoverInterruptedTasks();
  if (recovered.length) store.setMeta('recoveredAt', nowIso());

  providers = new ProviderService(() => settings, (cap) => store.saveCapabilities(cap));
  bridge = new BridgeManager(() => settings, (id) => store.getWorkspace(id));
  files = new WorkspaceService((workspaceId, paths) => {
    const ws = store.getWorkspace(workspaceId);
    if (ws) agents?.refreshPatchStaleness(ws);
    emit({ type: 'file:changed', workspaceId, paths });
    emit({ type: 'changes:update', workspaceId });
  });
  git = new GitService();
  agents = new AgentService({
    store, providers, bridge, git, files, getSettings: () => settings, getWorkspace: (id) => store.getWorkspace(id), emit,
  });
  bridge.onStatus((status) => emit({ type: 'bridge:status', status }));
  bridge.setElicitationHandler((request, workspaceId) => agents.handleElicitation(workspaceId, request));
  runner = new ProcessRunner((session: PreviewSession) => emit({ type: 'preview:update', workspaceId: session.workspaceId, session }));
  terminals = new TerminalManager(
    helperPath,
    (workspaceId, cwd) => {
      const ws = requireWorkspace(workspaceId);
      if (!cwd) return ws.path;
      const target = files.resolveInWorkspace(ws, cwd);
      if (!isDirectory(target.absolute)) throw new Error('Terminal working directory is not a folder.');
      return target.absolute;
    },
    (payload) => mainWindow?.webContents.send('terminal:data', payload),
    (payload) => mainWindow?.webContents.send('terminal:exit', payload),
  );
  setupIpc();
  createWindow();
  startHealthMonitor();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      await startup();
    } catch (err) {
      dialog.showErrorBox('Source Forge could not start', err instanceof Error ? err.message : String(err));
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    if (quitComplete) return;
    event.preventDefault();
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    void (async () => {
      stopHealthMonitor();
      try {
        runner?.stopAll();
        terminals?.closeAll();
        bridge?.disconnect();
      } catch {
        /* best effort during shutdown */
      }
      // Give process groups a brief moment to exit on SIGTERM/SIGHUP, then force-kill survivors.
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
      try {
        runner?.forceKillAll();
        terminals?.forceKillAll();
      } catch {
        /* best effort during shutdown */
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      try {
        store?.flushBatchedWrites();
        store?.close();
      } catch {
        /* already closed */
      }
      quitComplete = true;
      app.quit();
    })();
  });
}

// Keep unused import from being flagged by strict tooling; this helper is used by tests that import the sanitizer.
export { sanitizeSettings };
void session;
void isInside;
void readTextIfExists;
void expandHome;
void ProviderError;
