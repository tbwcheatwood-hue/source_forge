import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  AppEvent, AppSettings, ApprovalRules, Bootstrap, McpControl, MemoryEntry, MemoryProposal, PreviewSession, RewindResult, RewindScope,
  AgentMode, TaskExport, TaskSearchResult, ToolchainInfo, VerificationGate, Workspace,
} from '../shared/contracts';
import { AgentService } from './agent';
import { recoverTurnCheckpointJournals } from './checkpoints';
import { Store } from './db';
import { GitService, WorkspaceService, createProject } from './files';
import { getWorkspaceMcpConfig, trustWorkspaceMcp, BridgeManager } from './mcp';
import { LspManager } from './lsp';
import { detectPreviewCommands, ProcessRunner, TerminalManager } from './processes';
import { ProviderService } from './providers';
import { defaultApprovalRules, summarizeProjectConfig } from './projectConfig';
import { decodeSettingsFromStorage, defaultSettings, deepMerge, encodeSettingsForStorage, isRecord, sanitizeSettings } from './settings';
import { discoverSkills, summaryOfSkill } from './skills';
import { buildTaskExport } from './export';
import { detectVerificationGate } from './verification';
import { clamp, createSerialQueue, dataDir, defaultProjectsDir, isDirectory, kindFromMarkers, newId, nowIso, redactSecrets, resolveHomePath, safePathEnv, setDataDirOverride, sha256 } from './util';
import type { SkillSummary } from '../shared/contracts';

const execFileAsync = promisify(execFile);

export interface CoreRuntimeOptions {
  /** App data directory (Electron userData or a temp folder in headless tests). */
  dataDir?: string;
  log?: (message: string) => void;
  emit: (event: AppEvent) => void;
  helperPath: string;
  initialSettings?: AppSettings;
  /** Optional secret encryption hooks backed by Electron safeStorage in main. */
  encryptSecret?: (value: string) => string;
  decryptSecret?: (value: string) => string;
  terminalData?: (payload: { sessionId: string; data: string }) => void;
  terminalExit?: (payload: { sessionId: string; exitCode: number | null }) => void;
  lsp?: LspManager;
  /** Background dev-server / shell idle timeout (default 15 minutes). */
  idleMs?: number;
  idleReapIntervalMs?: number;
  runnerOptions?: { idleMs?: number; onIdleReap?: (session: PreviewSession) => void };
}

export class CoreRuntime {
  readonly store: Store;
  readonly providers: ProviderService;
  readonly bridge: BridgeManager;
  readonly files: WorkspaceService;
  readonly git: GitService;
  readonly agents: AgentService;
  readonly terminals: TerminalManager;
  readonly runner: ProcessRunner;
  readonly lsp: LspManager;
  readonly dataDir: string;
  settings: AppSettings;
  private emit: (event: AppEvent) => void;
  private encrypt: (value: string) => string;
  private decrypt: (value: string) => string;
  private serializeWorkspaceOp = createSerialQueue();
  private bridgeAttempts = new Map<string, number>();
  private toolchainsPromise: Promise<ToolchainInfo[]> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private recoveredAt: string | null = null;

  constructor(options: CoreRuntimeOptions) {
    this.emit = options.emit;
    const dir = options.dataDir ?? dataDir();
    this.dataDir = resolve(dir);
    mkdirSync(this.dataDir, { recursive: true });
    setDataDirOverride(this.dataDir);
    this.encrypt = options.encryptSecret ?? ((value) => value);
    this.decrypt = options.decryptSecret ?? ((value) => value);
    const log = options.log ?? ((msg: string) => console.error(msg));

    this.store = new Store(join(this.dataDir, 'source-forge.db'));
    this.settings = options.initialSettings ?? this.loadSettings();
    const recovered = this.store.recoverInterruptedTasks();
    if (recovered.length) {
      this.recoveredAt = nowIso();
      this.store.setMeta('recoveredAt', this.recoveredAt);
    }
    this.providers = new ProviderService(() => this.settings, (cap) => this.store.saveCapabilities(cap));
    this.bridge = new BridgeManager(() => this.settings, (id) => this.store.getWorkspace(id), { dataDir: this.dataDir });
    this.files = new WorkspaceService((workspaceId, paths) => {
      const ws = this.store.getWorkspace(workspaceId);
      if (ws) this.agents?.refreshPatchStaleness(ws);
      this.emit({ type: 'file:changed', workspaceId, paths });
      this.emit({ type: 'changes:update', workspaceId });
    });
    this.files.setLockProvider((workspaceId) => this.store.listLockedFiles(workspaceId));
    const rewindRecovery = recoverTurnCheckpointJournals(this.files);
    if (rewindRecovery.failed.length) {
      log(`Source Forge could not finish some rewind journals: ${rewindRecovery.failed.map((f) => `${f.journal}: ${f.error}`).join('; ')}`);
    }
    this.git = new GitService();
    this.lsp = options.lsp ?? new LspManager();
    this.agents = new AgentService({
      store: this.store, providers: this.providers, bridge: this.bridge, git: this.git, files: this.files,
      getSettings: () => this.settings, getWorkspace: (id) => this.store.getWorkspace(id), emit: this.emit, lsp: this.lsp,
    });
    this.bridge.onStatus((status) => this.emit({ type: 'bridge:status', status }));
    this.bridge.setElicitationHandler((request, workspaceId) => this.agents.handleElicitation(workspaceId, request));
    this.runner = new ProcessRunner(
      (session: PreviewSession) => this.emit({ type: 'preview:update', workspaceId: session.workspaceId, session }),
      {
        idleMs: options.runnerOptions?.idleMs ?? options.idleMs,
        onIdleReap: options.runnerOptions?.onIdleReap ?? ((session) => {
          this.emit({ type: 'toast', level: 'info', message: `Stopped idle dev server for ${session.title}.` });
        }),
      },
    );
    this.terminals = new TerminalManager(
      options.helperPath,
      (workspaceId, cwd) => {
        const ws = this.requireWorkspace(workspaceId);
        if (!cwd) return ws.path;
        const target = this.files.resolveInWorkspace(ws, cwd);
        if (!isDirectory(target.absolute)) throw new Error('Terminal working directory is not a folder.');
        return target.absolute;
      },
      (payload) => options.terminalData?.(payload),
      (payload) => options.terminalExit?.(payload),
    );
    const intervalMs = Math.max(500, options.idleReapIntervalMs ?? 60_000);
    this.idleTimer = setInterval(() => {
      try {
        this.runner.reapIdle();
        this.terminals.reapIdle(options.idleMs ?? 15 * 60_000);
      } catch {
        /* idle reaping is best effort */
      }
    }, intervalMs);
    this.idleTimer.unref?.();
  }

  // ---- settings ---------------------------------------------------------
  private loadSettings(): AppSettings {
    return decodeSettingsFromStorage(this.store.getMeta('settings'), this.decrypt) ?? defaultSettings();
  }

  saveSettings(): void {
    this.store.setMeta('settings', encodeSettingsForStorage(this.settings, this.encrypt));
  }

  redactSettings(input: AppSettings = this.settings): AppSettings {
    const clone = JSON.parse(JSON.stringify(input)) as AppSettings;
    for (const kind of ['lmstudio', 'temuborg'] as const) clone.providers[kind].apiKey = clone.providers[kind].apiKey ? '***' : '';
    return clone;
  }

  async updateSettings(patch: unknown): Promise<AppSettings> {
    const previous = this.settings;
    const cleanPatch: Record<string, unknown> = isRecord(patch) ? JSON.parse(JSON.stringify(patch)) as Record<string, unknown> : {};
    if (isRecord(cleanPatch?.providers)) {
      for (const kind of ['lmstudio', 'temuborg']) {
        const providerPatch = (cleanPatch.providers as Record<string, Record<string, unknown>>)[kind];
        if (providerPatch && (providerPatch.apiKey === '' || providerPatch.apiKey === '***')) delete providerPatch.apiKey;
      }
    }
    const next = sanitizeSettings(deepMerge(this.settings, cleanPatch));
    this.settings = next;
    this.saveSettings();
    const bridgeChanged = previous.bridge.command !== next.bridge.command || previous.bridge.writeEnabled !== next.bridge.writeEnabled
      || previous.bridge.allowedOperations.join(',') !== next.bridge.allowedOperations.join(',');
    for (const kind of ['lmstudio', 'temuborg'] as const) {
      const a = previous.providers[kind];
      const b = next.providers[kind];
      if (a.baseUrl !== b.baseUrl || a.apiKey !== b.apiKey || a.supportsVision !== b.supportsVision) {
        this.store.clearCapabilities(kind);
        this.providers.clearContextCache();
      }
    }
    if (!next.subagents.enabled) this.agents.cancelSubagents();
    const ws = this.activeWorkspace();
    if (bridgeChanged && ws) await this.connectBridge(ws.id);
    this.emit({ type: 'bridge:status', status: ws ? this.bridge.getStatus(ws.id) : this.bridge.getStatus() });
    // When the selected model or endpoint changes, run a real tool-use probe automatically if it was never tested.
    const activeKind = next.provider;
    const activeModel = next.providers[activeKind].model;
    const modelOrEndpointChanged = previous.provider !== next.provider
      || previous.providers[activeKind].model !== activeModel
      || previous.providers[activeKind].baseUrl !== next.providers[activeKind].baseUrl;
    if (activeModel && modelOrEndpointChanged && !this.store.getCapabilities(activeKind, activeModel)?.checked) {
      const probeKind = activeKind;
      const probeModel = activeModel;
      void this.providers.probeModel(probeKind, probeModel).then((cap) => {
        this.emit({ type: 'capabilities:update', capability: cap, workspaceId: this.activeWorkspace()?.id });
      }).catch(() => undefined);
    }
    return this.redactSettings(this.settings);
  }

  // ---- workspaces -------------------------------------------------------
  activeWorkspace(): Workspace | null {
    const id = this.store.getMeta('activeWorkspaceId');
    if (!id) return null;
    const ws = this.store.getWorkspace(id);
    if (!ws || !isDirectory(ws.path)) {
      this.store.setMeta('activeWorkspaceId', null);
      return null;
    }
    return ws;
  }

  getWorkspace(id: string | undefined | null): Workspace | null {
    if (!id) return null;
    return this.store.getWorkspace(id);
  }

  requireWorkspace(id: string): Workspace {
    const ws = this.getWorkspace(id);
    if (!ws) throw new Error('Project not found. Reopen it from Recent projects.');
    if (!isDirectory(ws.path)) throw new Error(`Project folder no longer exists: ${ws.path}`);
    return ws;
  }

  async connectBridge(workspaceId: string): Promise<ReturnType<BridgeManager['getStatus']>> {
    const attempt = (this.bridgeAttempts.get(workspaceId) ?? 0) + 1;
    this.bridgeAttempts.set(workspaceId, attempt);
    await this.bridge.reconnect(workspaceId);
    return this.bridge.getStatus(workspaceId);
  }

  openWorkspace(rawPath: string): Promise<Workspace> {
    return this.serializeWorkspaceOp(() => this.openWorkspaceNow(rawPath));
  }

  private async openWorkspaceNow(rawPath: string): Promise<Workspace> {
    const path = typeof rawPath === 'string' && rawPath.trim() ? resolveHomePath(rawPath) : '';
    if (!path || !isDirectory(path)) throw new Error('Choose an existing project folder.');
    const real = realpathSync(path);
    const id = `ws_${sha256(real).slice(0, 12)}`;
    const previous = this.activeWorkspace();
    if (previous && previous.id !== id) {
      for (const task of this.store.listTasks(previous.id)) if (this.agents.isRunning(task.id)) this.agents.pause(task.id);
      await this.runner.stop(previous.id);
      this.runner.stopAllExcept(id);
      for (const term of this.terminals.list(previous.id)) await this.terminals.close(term.id);
      this.lsp.disposeWorkspace(previous.path);
      this.bridge.disconnect(previous.id);
    }
    const kind = kindFromMarkers(real);
    const hasGit = existsSync(join(real, '.git'));
    const existing = this.store.getWorkspace(id);
    const ws = this.store.upsertWorkspace({ id, name: real.split('/').filter(Boolean).pop() ?? 'project', path: real, kind, hasGit, createdAt: existing?.createdAt ?? nowIso(), lastOpenedAt: nowIso() });
    const branch = await this.git.currentBranch(ws);
    this.store.setMeta(`branch:${id}`, branch);
    this.store.setMeta('activeWorkspaceId', id);
    const out = { ...ws, gitBranch: branch, projectConfig: summarizeProjectConfig(ws) };
    await this.connectBridge(id);
    return out;
  }

  closeWorkspace(): Promise<void> {
    return this.serializeWorkspaceOp(() => this.closeWorkspaceNow());
  }

  private async closeWorkspaceNow(): Promise<void> {
    const ws = this.activeWorkspace();
    if (!ws) return;
    for (const task of this.store.listTasks(ws.id)) if (this.agents.isRunning(task.id)) this.agents.pause(task.id);
    await this.runner.stop(ws.id);
    this.runner.stopAllExcept(null);
    for (const term of this.terminals.list(ws.id)) await this.terminals.close(term.id);
    this.lsp.disposeWorkspace(ws.path);
    this.bridge.disconnect(ws.id);
    this.agents.clearSessionApprovals(ws.id);
    this.store.setMeta('activeWorkspaceId', null);
  }

  async createProject(input: { name: string; parentDir: string; template: string }): Promise<Workspace> {
    if (!input || typeof input.name !== 'string' || typeof input.parentDir !== 'string') throw new Error('Project name and folder are required.');
    const templates = ['empty', 'vanilla-web', 'python-cli', 'node-cli', 'rust-cli'];
    if (!templates.includes(input.template)) throw new Error('Unknown project template.');
    const created = createProject(resolveHomePath(input.parentDir), input.name, input.template as Parameters<typeof createProject>[2]);
    if (!existsSync(join(created.path, '.git'))) {
      await execFileAsync('git', ['init', '-q'], { cwd: created.path, timeout: 5000 }).catch(() => undefined);
    }
    return this.openWorkspace(created.path);
  }

  async refreshWorkspace(workspaceId: string): Promise<Workspace> {
    const ws = this.requireWorkspace(workspaceId);
    const branch = await this.git.currentBranch(ws);
    const hasGit = existsSync(join(ws.path, '.git'));
    const kind = kindFromMarkers(ws.path);
    this.store.upsertWorkspace({ id: ws.id, name: ws.name, path: ws.path, kind, hasGit, createdAt: ws.createdAt, lastOpenedAt: ws.lastOpenedAt });
    this.store.setMeta(`branch:${ws.id}`, branch);
    return { ...ws, gitBranch: branch, hasGit, kind, projectConfig: summarizeProjectConfig(ws) };
  }

  // ---- locking & open standards -----------------------------------------
  listLockedFiles(workspaceId: string): string[] {
    this.requireWorkspace(workspaceId);
    return this.store.listLockedFiles(workspaceId);
  }

  setFileLocked(workspaceId: string, rel: string, locked: boolean): string[] {
    const ws = this.requireWorkspace(workspaceId);
    const target = this.files.resolveInWorkspace(ws, rel);
    return this.store.setFileLocked(ws.id, target.rel, Boolean(locked));
  }

  mcpConfig(workspaceId: string) {
    return getWorkspaceMcpConfig(this.store, this.requireWorkspace(workspaceId));
  }

  mcpControl(workspaceId: string): McpControl {
    const ws = this.requireWorkspace(workspaceId);
    const config = getWorkspaceMcpConfig(this.store, ws);
    const raw = this.store.getJsonMeta<string[]>(`mcp-disabled:${ws.id}`, []);
    const disabled = Array.isArray(raw) ? raw.map(String) : [];
    let tools: McpControl['tools'] = [];
    try {
      tools = this.bridge.tools(ws.id).map((t) => ({
        name: t.name,
        description: String(t.description ?? '').slice(0, 240),
        server: 'bridge',
        readOnly: Boolean(t.readOnly),
        enabled: !disabled.includes(t.name),
      }));
    } catch {
      /* Bridge may be disconnected; the configured servers still show */
    }
    return { config, tools, disabled };
  }

  setMcpToolEnabled(workspaceId: string, rawName: string, enabled: boolean): McpControl {
    const ws = this.requireWorkspace(workspaceId);
    const name = typeof rawName === 'string' ? rawName.trim().slice(0, 160) : '';
    if (!name) throw new Error('Choose an MCP tool.');
    const current = new Set(this.store.getJsonMeta<string[]>(`mcp-disabled:${ws.id}`, []).map(String));
    if (enabled) current.delete(name);
    else current.add(name);
    this.store.setMeta(`mcp-disabled:${ws.id}`, JSON.stringify(Array.from(current).sort()));
    return this.mcpControl(ws.id);
  }

  // ---- Git actions -----------------------------------------------------
  async gitBranches(workspaceId: string) {
    return this.git.branches(this.requireWorkspace(workspaceId));
  }

  async gitStage(workspaceId: string, paths: string[]) {
    return this.git.stage(this.requireWorkspace(workspaceId), paths);
  }

  async gitUnstage(workspaceId: string, paths: string[]) {
    return this.git.unstage(this.requireWorkspace(workspaceId), paths);
  }

  async gitCommit(workspaceId: string, message: string) {
    return this.git.commit(this.requireWorkspace(workspaceId), message);
  }

  async gitDiscard(workspaceId: string, rel: string) {
    const ws = this.requireWorkspace(workspaceId);
    const target = this.files.resolveInWorkspace(ws, rel);
    const lock = this.files.isPathLocked(ws.id, target.rel, true);
    if (lock) return { ok: false, message: `FILE_LOCKED: ${lock} is locked by the user. Nothing was reverted.`, status: await this.git.status(ws) };
    const result = await this.git.discard(ws, target.rel);
    if (result.ok) this.emit({ type: 'file:changed', workspaceId: ws.id, paths: [target.rel] });
    return result;
  }

  private async afterBranchChange(ws: Workspace, result: Awaited<ReturnType<GitService['createBranch']>>) {
    if (result.ok) {
      const branch = await this.git.currentBranch(ws);
      this.store.setMeta(`branch:${ws.id}`, branch);
      this.emit({ type: 'changes:update', workspaceId: ws.id });
    }
    return result;
  }

  async gitCreateBranch(workspaceId: string, name: string) {
    const ws = this.requireWorkspace(workspaceId);
    return this.afterBranchChange(ws, await this.git.createBranch(ws, name));
  }

  async gitCheckoutBranch(workspaceId: string, name: string) {
    const ws = this.requireWorkspace(workspaceId);
    return this.afterBranchChange(ws, await this.git.checkoutBranch(ws, name));
  }

  // ---- verification gate ------------------------------------------------
  verificationGate(workspaceId: string): VerificationGate {
    const ws = this.requireWorkspace(workspaceId);
    return detectVerificationGate(ws, this.settings.bridge.allowedOperations);
  }

  // ---- task history -----------------------------------------------------
  searchTasks(workspaceId: string, query: string): TaskSearchResult[] {
    const ws = this.requireWorkspace(workspaceId);
    return this.store.searchTasks(ws.id, String(query ?? '')).map((result) => ({
      ...result,
      matches: result.matches.map((m) => ({ ...m, text: redactSecrets(m.text) })),
    }));
  }

  exportTask(taskId: string): TaskExport {
    const detail = this.store.getTaskDetail(String(taskId ?? ''));
    if (!detail) throw new Error('Task not found.');
    return buildTaskExport(detail);
  }

  // ---- memory proposals -------------------------------------------------
  listMemoryProposals(workspaceId: string): MemoryProposal[] {
    return this.store.listMemoryProposals(this.requireWorkspace(workspaceId).id, 'pending');
  }

  acceptMemoryProposal(id: string): MemoryProposal {
    const proposal = this.store.getMemoryProposal(String(id ?? ''));
    if (!proposal) throw new Error('Memory proposal not found.');
    if (proposal.status !== 'pending') return proposal;
    const existing = this.store.listMemory(proposal.workspaceId).find((m) => m.provenance === proposal.provenance);
    if (!existing) {
      this.addMemory({
        workspaceId: proposal.workspaceId, kind: proposal.kind, title: proposal.title, content: proposal.content,
        provenance: proposal.provenance,
      });
    }
    return this.store.decideMemoryProposal(proposal.id, 'accepted');
  }

  dismissMemoryProposal(id: string): MemoryProposal {
    const proposal = this.store.getMemoryProposal(String(id ?? ''));
    if (!proposal) throw new Error('Memory proposal not found.');
    return this.store.decideMemoryProposal(proposal.id, 'dismissed');
  }

  trustMcp(workspaceId: string) {
    return trustWorkspaceMcp(this.store, this.requireWorkspace(workspaceId));
  }

  skills(workspaceId: string): SkillSummary[] {
    const ws = this.requireWorkspace(workspaceId);
    return discoverSkills(ws).map(summaryOfSkill);
  }

  setAgentMode(taskId: string, mode: AgentMode) {
    return this.agents.setAgentMode(taskId, mode);
  }

  rewindTask(taskId: string, turnId: string, scope?: RewindScope): Promise<RewindResult> {
    return this.agents.rewindTask(taskId, turnId, scope ?? 'both');
  }

  // ---- bootstrap ---------------------------------------------------------
  private versionLine(stdout: string): string | null {
    const first = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first ? first.slice(0, 100) : null;
  }

  private async probeTool(command: string, args: string[]): Promise<string | null> {
    try {
      const { stdout, stderr } = await execFileAsync(command, args, { timeout: 2500, env: { ...process.env, PATH: safePathEnv(process.platform, process.env.PATH ?? process.env.Path, homedir()) } });
      return this.versionLine(stdout || stderr);
    } catch {
      return null;
    }
  }

  async detectToolchains(): Promise<ToolchainInfo[]> {
    if (this.toolchainsPromise) return this.toolchainsPromise;
    this.toolchainsPromise = (async () => {
      const defs: { id: string; name: string; command: string; args: string[]; operations: string[]; note: string }[] = [
        { id: 'node', name: 'Node.js', command: 'node', args: ['--version'], operations: ['test', 'build', 'lint'], note: 'JavaScript/TypeScript runtime' },
        { id: 'npm', name: 'npm', command: 'npm', args: ['--version'], operations: ['test', 'build', 'lint', 'format_check', 'type_check'], note: 'Node package manager' },
        { id: 'python3', name: 'Python', command: 'python3', args: ['--version'], operations: ['test', 'build', 'lint', 'format_check'], note: 'Python runtime' },
        { id: 'pytest', name: 'pytest', command: 'python3', args: ['-m', 'pytest', '--version'], operations: ['test'], note: 'Python test runner' },
        { id: 'rustc', name: 'Rust', command: 'rustc', args: ['--version'], operations: ['build', 'test', 'type_check'], note: 'Rust compiler' },
        { id: 'cargo', name: 'Cargo', command: 'cargo', args: ['--version'], operations: ['test', 'build', 'lint', 'type_check', 'format_check'], note: 'Rust build tool' },
        { id: 'gcc', name: 'GCC', command: 'gcc', args: ['--version'], operations: ['build'], note: 'C/C++ compiler' },
        { id: 'g++', name: 'G++', command: 'g++', args: ['--version'], operations: ['build'], note: 'C/C++ compiler' },
        { id: 'cmake', name: 'CMake', command: 'cmake', args: ['--version'], operations: ['build', 'test'], note: 'C/C++ build system' },
        { id: 'make', name: 'Make', command: 'make', args: ['--version'], operations: ['build', 'test'], note: 'Make build tool' },
        { id: 'git', name: 'Git', command: 'git', args: ['--version'], operations: ['status', 'diff', 'log'], note: 'Version control' },
      ];
      return Promise.all(defs.map(async (d) => {
        const version = await this.probeTool(d.command, d.args);
        return { id: d.id, name: d.name, installed: version !== null, version, operations: d.operations, verified: version !== null, note: `${d.note}. Detected by a version probe; the Bridge still validates each project operation before running it.` } as ToolchainInfo;
      }));
    })();
    return this.toolchainsPromise;
  }

  async bootstrap(appVersion: string): Promise<Bootstrap> {
    const ws = this.activeWorkspace();
    let active = ws;
    if (ws) {
      const branch = await this.git.currentBranch(ws);
      this.store.setMeta(`branch:${ws.id}`, branch);
      active = { ...ws, gitBranch: branch, kind: kindFromMarkers(ws.path), projectConfig: summarizeProjectConfig(ws) };
      if (!this.bridge.isConnected(ws.id) && this.bridge.getStatus(ws.id).state !== 'connecting') void this.connectBridge(ws.id);
    }
    return {
      settings: this.redactSettings(this.settings),
      workspaces: this.store.listWorkspaces().map((w) => ({ ...w, gitBranch: this.store.getMeta(`branch:${w.id}`), projectConfig: summarizeProjectConfig(w) })),
      activeWorkspace: active,
      tasks: active ? this.store.listTasks(active.id) : this.store.listTasks(),
      bridge: active ? this.bridge.getStatus(active.id) : this.bridge.getStatus(),
      modelCapabilities: this.store.listCapabilities(),
      toolchains: await this.detectToolchains(),
      appVersion,
      dataDir: this.dataDir,
    };
  }

  // ---- helpers used by IPC adapter --------------------------------------
  previewCommands(workspaceId: string) {
    return detectPreviewCommands(this.requireWorkspace(workspaceId));
  }

  async runPreview(workspaceId: string, commandIndex = 0): Promise<PreviewSession> {
    const ws = this.requireWorkspace(workspaceId);
    if (this.bridge.isConnected(ws.id) && !this.store.getMeta(`preview-auth:${ws.id}`)) this.store.setMeta(`preview-auth:${ws.id}`, '1');
    const commands = detectPreviewCommands(ws);
    const session = await this.runner.start(ws, commands, Number(commandIndex) || 0);
    this.store.setMeta(`preview-command:${ws.id}`, String(Number(commandIndex) || 0));
    return session;
  }

  approvalRules(workspaceId: string): ApprovalRules {
    const ws = this.requireWorkspace(workspaceId);
    return this.store.getApprovalRules(ws.id) ?? defaultApprovalRules(ws);
  }

  updateApprovalRules(workspaceId: string, patch: Partial<ApprovalRules>): ApprovalRules {
    const ws = this.requireWorkspace(workspaceId);
    const current = this.store.getApprovalRules(ws.id) ?? defaultApprovalRules(ws);
    const next: ApprovalRules = {
      autoApproveReadOnlyShell: patch?.autoApproveReadOnlyShell !== undefined ? Boolean(patch.autoApproveReadOnlyShell) : current.autoApproveReadOnlyShell,
      autoApproveWriteDirs: patch?.autoApproveWriteDirs !== undefined ? (Array.isArray(patch.autoApproveWriteDirs) ? patch.autoApproveWriteDirs.map(String) : current.autoApproveWriteDirs) : current.autoApproveWriteDirs,
    };
    return this.store.setApprovalRules(ws.id, next);
  }

  addMemory(input: { workspaceId: string; kind: MemoryEntry['kind']; title: string; content: string; provenance?: string }): MemoryEntry {
    this.requireWorkspace(input.workspaceId);
    if (typeof input.title !== 'string' || !input.title.trim() || typeof input.content !== 'string' || !input.content.trim()) throw new Error('Memory needs a title and content.');
    const content = redactSecrets(input.content.trim()).slice(0, 6000);
    const entry: MemoryEntry = {
      id: newId('mem'), workspaceId: input.workspaceId, kind: input.kind, title: redactSecrets(input.title.trim()).slice(0, 140), content,
      provenance: typeof input.provenance === 'string' && input.provenance.trim() ? input.provenance.trim().slice(0, 160) : 'operator', createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.store.addMemory(entry);
    return entry;
  }

  removeTask(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    if (this.agents.isRunning(taskId)) throw new Error('Stop the task before removing it.');
    this.store.deleteTask(taskId);
    this.emit({ type: 'task:update', taskId, workspaceId: task.workspaceId });
  }

  // ---- shutdown ----------------------------------------------------------
  forceKillChildren(): void {
    try {
      this.runner.forceKillAll();
      this.terminals.forceKillAll();
    } catch {
      /* best effort during shutdown */
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    try {
      this.runner.stopAll();
      this.terminals.closeAll();
      this.bridge.disconnect();
      await this.lsp.disposeAll();
    } catch {
      /* best effort during shutdown */
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    this.forceKillChildren();
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    try {
      this.store.flushBatchedWrites();
      this.store.close();
    } catch {
      /* already closed */
    }
  }
}

export { defaultProjectsDir, clamp, defaultApprovalRules };
