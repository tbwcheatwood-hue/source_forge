import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { join } from 'node:path';
import type {
  AppEvent, AgentMode, Attachment, MemoryEntry, ProviderKind, RewindScope, TaskMode,
} from '../shared/contracts';
import { CoreRuntime } from '../core/runtime';
import { isRecord, sanitizeSettings } from '../core/settings';
import { parseApprovalDecision, parseHunkDecisions, parseMemoryKind } from '../core/ipcInput';
import { defaultProjectsDir, clamp, dataDir, redactSecrets } from '../core/util';

let mainWindow: BrowserWindow | null = null;
let runtime: CoreRuntime;
let helperPath = '';
let iconPath = '';
let healthTimer: NodeJS.Timeout | null = null;
let healthDelayMs = 25_000;
let shuttingDown = false;
let quitCleanupStarted = false;
let quitComplete = false;

const HEALTH_BASE_MS = 25_000;
const HEALTH_MAX_MS = 120_000;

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

function emit(event: AppEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('app:event', event);
    } catch {
      /* window is going away */
    }
  }
}

function setupIpc(): void {
  const handle = (channel: string, fn: (...args: never[]) => unknown) => {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => fn(...(args as never[])));
  };

  // ---- app ---------------------------------------------------------------
  handle('app:bootstrap', () => runtime.bootstrap(app.getVersion()));
  handle('app:chooseDirectory', async (mode: 'open' | 'parent') => {
    const active = runtime.activeWorkspace();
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
  handle('app:createProject', (input: { name: string; parentDir: string; template: string }) => runtime.createProject(input));
  handle('app:openWorkspace', (path: string) => runtime.openWorkspace(path));
  handle('app:closeWorkspace', () => runtime.closeWorkspace());
  handle('app:openPreviewWindow', (url: string) => openPreviewWindow(String(url ?? '')));
  handle('app:saveTextFile', async (defaultName: string, content: string) => {
    if (typeof content !== 'string' || content.length > 8 * 1024 * 1024) throw new Error('Export is too large.');
    const safeName = basename(String(defaultName ?? 'source-forge-export.md')).replace(/[^A-Za-z0-9._-]/g, '-') || 'source-forge-export.md';
    const result = await dialog.showSaveDialog(mainWindow!, { title: 'Save Source Forge export', defaultPath: join(app.getPath('documents'), safeName), filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'All files', extensions: ['*'] }] });
    if (result.canceled || !result.filePath) return null;
    writeFileSync(result.filePath, content, 'utf8');
    return result.filePath;
  });
  ipcMain.on('app:windowControl', (_event, action: string) => {
    if (!mainWindow) return;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    else if (action === 'close') mainWindow.close();
  });

  // ---- settings & providers ---------------------------------------------
  handle('settings:update', (patch: unknown) => runtime.updateSettings(patch));
  handle('providers:status', (kind: ProviderKind) => runtime.providers.status(kind));
  handle('providers:listModels', (kind: ProviderKind) => runtime.providers.listModels(kind));
  handle('providers:probeModel', async (kind: ProviderKind, model: string) => {
    if (!['lmstudio', 'temuborg'].includes(kind)) throw new Error('Unknown provider.');
    if (typeof model !== 'string' || !model.trim()) throw new Error('Select a model to test.');
    return runtime.providers.probeModel(kind, model.trim());
  });
  handle('providers:getCapabilities', (kind: ProviderKind, model: string) => runtime.store.getCapabilities(kind, model));

  // ---- bridge ------------------------------------------------------------
  handle('bridge:status', (workspaceId?: string) => {
    const ws = workspaceId ? runtime.requireWorkspace(workspaceId) : runtime.activeWorkspace();
    return ws ? runtime.bridge.getStatus(ws.id) : runtime.bridge.getStatus();
  });
  handle('bridge:reconnect', async (workspaceId?: string) => {
    const ws = workspaceId ? runtime.requireWorkspace(workspaceId) : runtime.activeWorkspace();
    if (!ws) return runtime.bridge.getStatus();
    return runtime.connectBridge(ws.id);
  });
  handle('bridge:tools', (workspaceId?: string) => {
    const ws = workspaceId ? runtime.requireWorkspace(workspaceId) : runtime.activeWorkspace();
    return ws ? runtime.bridge.tools(ws.id) : [];
  });

  // ---- workspace & files -------------------------------------------------
  handle('workspace:tree', (workspaceId: string) => runtime.files.tree(runtime.requireWorkspace(workspaceId)));
  handle('workspace:refresh', (workspaceId: string) => runtime.refreshWorkspace(workspaceId));
  handle('workspace:gitStatus', (workspaceId: string) => runtime.git.status(runtime.requireWorkspace(workspaceId)));
  handle('workspace:gitDiff', async (workspaceId: string, rel?: string) => {
    const ws = runtime.requireWorkspace(workspaceId);
    if (rel) runtime.files.resolveInWorkspace(ws, rel);
    return redactSecrets(await runtime.git.diff(ws, rel));
  });
  handle('workspace:gitLog', (workspaceId: string) => runtime.git.log(runtime.requireWorkspace(workspaceId)));
  handle('workspace:gitBranches', (workspaceId: string) => runtime.gitBranches(workspaceId));
  handle('workspace:gitStage', (workspaceId: string, paths: string[]) => runtime.gitStage(workspaceId, Array.isArray(paths) ? paths.map(String) : []));
  handle('workspace:gitUnstage', (workspaceId: string, paths: string[]) => runtime.gitUnstage(workspaceId, Array.isArray(paths) ? paths.map(String) : []));
  handle('workspace:gitCommit', (workspaceId: string, message: string) => runtime.gitCommit(workspaceId, String(message ?? '')));
  handle('workspace:gitDiscard', (workspaceId: string, rel: string) => runtime.gitDiscard(workspaceId, String(rel ?? '')));
  handle('workspace:gitCreateBranch', (workspaceId: string, name: string) => runtime.gitCreateBranch(workspaceId, String(name ?? '')));
  handle('workspace:gitCheckoutBranch', (workspaceId: string, name: string) => runtime.gitCheckoutBranch(workspaceId, String(name ?? '')));
  handle('workspace:verificationGate', (workspaceId: string) => runtime.verificationGate(workspaceId));
  handle('workspace:previewCommands', (workspaceId: string) => runtime.previewCommands(workspaceId));
  handle('workspace:mcpConfig', (workspaceId: string) => runtime.mcpConfig(workspaceId));
  handle('workspace:trustMcp', (workspaceId: string) => runtime.trustMcp(workspaceId));
  handle('workspace:mcpControl', (workspaceId: string) => runtime.mcpControl(workspaceId));
  handle('workspace:setMcpToolEnabled', (workspaceId: string, name: string, enabled: boolean) => runtime.setMcpToolEnabled(workspaceId, String(name ?? ''), Boolean(enabled)));
  handle('workspace:skills', (workspaceId: string) => runtime.skills(workspaceId));
  handle('workspace:approvalRules', (workspaceId: string) => runtime.approvalRules(workspaceId));
  handle('workspace:updateApprovalRules', (workspaceId: string, patch: Record<string, unknown>) => runtime.updateApprovalRules(workspaceId, patch as never));

  handle('files:read', (workspaceId: string, rel: string) => runtime.files.read(runtime.requireWorkspace(workspaceId), rel));
  handle('files:write', (workspaceId: string, rel: string, content: string, baseSha256: string | null) => runtime.files.write(runtime.requireWorkspace(workspaceId), rel, String(content), baseSha256 ?? null));
  handle('files:create', (workspaceId: string, rel: string, kind: 'file' | 'directory') => runtime.files.create(runtime.requireWorkspace(workspaceId), rel, kind === 'directory' ? 'directory' : 'file'));
  handle('files:rename', (workspaceId: string, from: string, to: string) => runtime.files.rename(runtime.requireWorkspace(workspaceId), from, to));
  handle('files:remove', (workspaceId: string, rel: string) => runtime.files.remove(runtime.requireWorkspace(workspaceId), rel));
  handle('files:search', (workspaceId: string, query: string) => runtime.files.search(runtime.requireWorkspace(workspaceId), String(query ?? '')));
  handle('files:symbols', (workspaceId: string, query: string) => runtime.files.symbols(runtime.requireWorkspace(workspaceId), String(query ?? '')));
  handle('files:attach', (workspaceId: string, rel: string) => runtime.files.attach(runtime.requireWorkspace(workspaceId), rel));
  handle('files:locked', (workspaceId: string) => runtime.listLockedFiles(workspaceId));
  handle('files:setLocked', (workspaceId: string, rel: string, locked: boolean) => runtime.setFileLocked(workspaceId, rel, Boolean(locked)));

  // ---- tasks & changes ---------------------------------------------------
  handle('tasks:list', (workspaceId?: string) => runtime.store.listTasks(workspaceId || undefined));
  handle('tasks:get', (taskId: string) => {
    const detail = runtime.store.getTaskDetail(taskId);
    if (!detail) throw new Error('Task not found.');
    return detail;
  });
  handle('tasks:send', (input: { taskId?: string; workspaceId: string; goal: string; mode: TaskMode; agentMode?: AgentMode; attachments?: Attachment[] }) => runtime.agents.sendTask(input));
  handle('tasks:stop', (taskId: string) => runtime.agents.stop(taskId));
  handle('tasks:pause', (taskId: string) => runtime.agents.pause(taskId));
  handle('tasks:resume', (taskId: string) => runtime.agents.resume(taskId));
  handle('tasks:resolveApproval', (input: unknown) => {
    const parsed = parseApprovalDecision(input);
    if (!parsed) throw new Error('Approval input is invalid.');
    return runtime.agents.resolveApproval(parsed);
  });
  handle('tasks:reconcile', (taskId: string, action: 'continue' | 'cancel') => runtime.agents.reconcile(taskId, action));
  handle('tasks:remove', (taskId: string) => runtime.removeTask(taskId));
  handle('tasks:compact', (taskId: string) => runtime.agents.compactTask(taskId));
  handle('tasks:setAgentMode', (taskId: string, mode: AgentMode) => runtime.setAgentMode(taskId, mode));
  handle('tasks:rewind', (taskId: string, turnId: string, scope?: RewindScope) => runtime.rewindTask(taskId, String(turnId ?? ''), scope));
  handle('tasks:verify', (taskId: string, operation?: string) => runtime.agents.verifyTask(String(taskId ?? ''), typeof operation === 'string' ? operation : undefined));
  handle('tasks:search', (workspaceId: string, query: string) => runtime.searchTasks(workspaceId, String(query ?? '')));
  handle('tasks:export', (taskId: string) => runtime.exportTask(taskId));

  handle('changes:list', (workspaceId: string) => runtime.agents.refreshPatchStaleness(runtime.requireWorkspace(workspaceId)));
  handle('changes:rollback', (patchId: string) => runtime.agents.rollbackPatch(patchId));
  handle('changes:applyHunks', (input: unknown) => {
    const parsed = parseHunkDecisions(input);
    if (!parsed) throw new Error('Hunk decision input is invalid.');
    return runtime.agents.applyPatchHunks(parsed);
  });

  // ---- terminal & preview runner -----------------------------------------
  handle('terminal:create', (input: { workspaceId: string; cwd?: string; title?: string }) => runtime.terminals.create(input));
  ipcMain.on('terminal:write', (_event, sessionId: unknown, data: unknown) => {
    if (typeof sessionId !== 'string' || typeof data !== 'string' || data.length > 1_000_000) return;
    runtime.terminals.write(sessionId, data);
  });
  ipcMain.on('terminal:resize', (_event, sessionId: unknown, cols: unknown, rows: unknown) => {
    if (typeof sessionId !== 'string') return;
    const c = Number(cols);
    const r = Number(rows);
    if (!Number.isInteger(c) || !Number.isInteger(r)) return;
    runtime.terminals.resize(sessionId, clamp(c, 2, 500), clamp(r, 1, 200));
  });
  handle('terminal:close', (sessionId: string) => runtime.terminals.close(sessionId));

  handle('runner:start', (workspaceId: string, commandIndex?: number) => runtime.runPreview(workspaceId, Number(commandIndex) || 0));
  handle('runner:stop', (workspaceId: string) => runtime.runner.stop(runtime.requireWorkspace(workspaceId).id));
  handle('runner:status', (workspaceId: string) => runtime.runner.status(runtime.requireWorkspace(workspaceId).id));

  // ---- memory ------------------------------------------------------------
  handle('memory:list', (workspaceId: string) => runtime.store.listMemory(runtime.requireWorkspace(workspaceId).id));
  handle('memory:add', (input: { workspaceId: string; kind: MemoryEntry['kind']; title: string; content: string; provenance?: string }) => {
    if (!parseMemoryKind(input.kind)) throw new Error('Unknown memory kind.');
    return runtime.addMemory({ ...input, kind: input.kind });
  });
  handle('memory:update', (id: string, patch: { title?: string; content?: string; kind?: MemoryEntry['kind'] }) => {
    if (typeof id !== 'string' || !isRecord(patch)) throw new Error('Memory update input is invalid.');
    const clean: { title?: string; content?: string; kind?: MemoryEntry['kind'] } = {};
    if (patch.title !== undefined) clean.title = redactSecrets(String(patch.title).trim()).slice(0, 140);
    if (patch.content !== undefined) clean.content = redactSecrets(String(patch.content).trim()).slice(0, 6000);
    if (patch.kind !== undefined) {
      const kind = parseMemoryKind(patch.kind);
      if (!kind) throw new Error('Unknown memory kind.');
      clean.kind = kind;
    }
    runtime.store.updateMemory(id, clean);
    const row = runtime.store.listWorkspaces().flatMap((w) => runtime.store.listMemory(w.id)).find((m) => m.id === id);
    if (!row) throw new Error('Memory entry not found.');
    return row;
  });
  handle('memory:remove', (id: string) => {
    if (typeof id !== 'string') throw new Error('Memory id is invalid.');
    runtime.store.removeMemory(id);
  });
  handle('memory:listProposals', (workspaceId: string) => runtime.listMemoryProposals(workspaceId));
  handle('memory:acceptProposal', (id: string) => runtime.acceptMemoryProposal(id));
  handle('memory:dismissProposal', (id: string) => runtime.dismissMemoryProposal(id));
}

function isLoopbackHttp(raw: string): boolean {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

async function openPreviewWindow(rawUrl: string): Promise<boolean> {
  if (!isLoopbackHttp(rawUrl)) return false;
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
  try {
    await win.loadURL(rawUrl);
    return true;
  } catch {
    if (!win.isDestroyed()) win.destroy();
    return false;
  }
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
  // Renderer reloads/crashes must not kill running agents, terminals or dev servers; the headless core owns them.
  contents.on('render-process-gone', () => {
    console.error('Source Forge renderer process ended; the core runtime and its children stay alive.');
  });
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
    const connection = await runtime.providers.status(runtime.settings.provider);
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
  runtime = new CoreRuntime({
    dataDir: dataDir(),
    log: (message) => console.error(message),
    emit,
    helperPath,
    encryptSecret,
    decryptSecret,
    terminalData: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('terminal:data', payload);
    },
    terminalExit: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('terminal:exit', payload);
    },
  });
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

  process.on('SIGTERM', () => {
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
        await runtime?.shutdown();
      } catch {
        /* best effort during shutdown */
      }
      quitComplete = true;
      app.quit();
    })();
  });
}

// Keep unused import from being flagged by strict tooling; this helper is used by tests that import the sanitizer.
export { sanitizeSettings };
