import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentMode, AppSettings, ApprovalRules, Attachment, Bootstrap, BridgeStatus, FileContent, GitOperationResult, GitStatus, McpControl, MemoryEntry, MemoryProposal, ModelCapabilities,
  PatchRecord, PickedElement, PreviewCommand, ProviderKind, RewindResult, RewindScope, RollbackResult, TaskDetail, TaskMode, TaskSummary, ToolchainInfo, TreeEntry, VerificationGate, Workspace, SourceForgeApi,
} from '../../shared/contracts';
import { DEFAULT_SETTINGS } from '../../shared/defaults';
import { estimateTokens } from '../../shared/tokens';
import { cleanError, createLatestOnly } from '../lib';
import { liveStore } from './liveStore';
import { useControllerEvents } from './useControllerEvents';
import { applyDiskRefreshToTab, applySavedTab, isCurrentWorkspace, markDirtyTabRefreshed } from './guards';
import { useProviders } from './useProviders';

export type MainTab = 'preview' | 'code' | 'changes' | 'terminal';
export type SettingsTab = 'models' | 'bridge' | 'permissions' | 'memory' | 'toolchains' | 'appearance' | 'limits' | 'about';
export interface OpenTab {
  path: string;
  content: string;
  savedContent: string;
  baseSha: string | null;
  dirty: boolean;
  externalChange: boolean;
}
export interface ToastMessage {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}
export interface PendingReveal {
  path: string;
  line: number;
  nonce: number;
}
export interface QueuedPrompt {
  id: string;
  text: string;
  mode?: TaskMode;
  source: string;
}
export interface ContextUsage {
  usedTokens: number;
  limitTokens: number;
}

function upsertTask(list: TaskSummary[], task: TaskSummary): TaskSummary[] {
  const next = list.filter((t) => t.id !== task.id);
  next.unshift(task);
  return next.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

export function useController() {
  const api = window.sourceForge ?? ({} as unknown as SourceForgeApi);
  const [ready, _setReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [changes, setChanges] = useState<PatchRecord[]>([]);
  const [memory, setMemory] = useState<MemoryEntry[]>([]);
  const [proposals, setProposals] = useState<MemoryProposal[]>([]);
  const [verificationGate, setVerificationGate] = useState<VerificationGate | null>(null);
  const [mcpControl, setMcpControl] = useState<McpControl | null>(null);
  const [bridge, setBridge] = useState<BridgeStatus>({
    state: 'disconnected', workspaceId: null, workspacePath: null, protocolVersion: null, serverName: null, serverVersion: null, transport: 'stdio',
    toolCount: 0, readOnly: null, codingMode: null, killSwitch: null, writeTools: [], readOnlyTools: [], elicitationSupported: false, sandbox: null, error: null, checkedAt: '',
  });
  const [toolchains, setToolchains] = useState<ToolchainInfo[]>([]);
  const [appVersion, _setAppVersion] = useState<string>('1.0.0');
  const [dataDir, setDataDir] = useState('');

  const [tab, setTab] = useState<MainTab>('preview');
  const [openTabs, setOpenTabs] = useState<OpenTab[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [pendingReveal, setPendingReveal] = useState<PendingReveal | null>(null);
  const [previewCommands, setPreviewCommands] = useState<PreviewCommand[]>([]);
  const [previewCommandIndex, setPreviewCommandIndex] = useState(0);
  const [rollbackNotice, setRollbackNotice] = useState<RollbackResult | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [approvalRules, setApprovalRules] = useState<ApprovalRules | null>(null);
  const [lockedFiles, setLockedFiles] = useState<string[]>([]);
  const [agentMode, setAgentModeState] = useState<AgentMode>('act');
  const [pickedElement, setPickedElement] = useState<PickedElement | null>(null);

  const [pendingApproval, setPendingApproval] = useState<TaskDetail['approvals'][number] | null>(null);
  const [resolvingApproval, setResolvingApproval] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [busy, setBusy] = useState(false);

  const [settingsOpen, _setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('models');
  const [onboardingOpen, _setOnboardingOpen] = useState(false);
  const [newProjectOpen, _setNewProjectOpen] = useState(false);
  const [paletteOpen, _setPaletteOpen] = useState(false);
  const [queuedPrompt, setQueuedPrompt] = useState<QueuedPrompt | null>(null);

  const activeWsRef = useRef(workspace);
  const activeTaskRef = useRef(activeTaskId);
  const suppressAutoSelectRef = useRef(false);
  const tabsRef = useRef(openTabs);
  const settingsRef = useRef(settings);
  const detailRef = useRef(detail);
  const taskGate = useRef(createLatestOnly()).current;
  const workspaceGate = useRef(createLatestOnly()).current;
  activeWsRef.current = workspace;
  activeTaskRef.current = activeTaskId;
  tabsRef.current = openTabs;
  settingsRef.current = settings;
  detailRef.current = detail;

  const toast = useCallback((level: ToastMessage['level'], message: string) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-3), { id, level, message }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5200);
  }, []);

  const dismissToast = useCallback((id: string) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);

  const getSettings = useCallback(() => settingsRef.current, []);
  const {
    providerStatuses, setProviderStatuses, models, setModels, caps, setCaps, mergeCap, providerBusy, probeRunning, refreshProvider, probeSelectedModel,
  } = useProviders({ api, getSettings, toast });
  void setModels;

  const loadTask = useCallback(async (taskId: string) => {
    const token = taskGate.begin();
    const ws = activeWsRef.current;
    const d = await api.tasks.get(taskId);
    if (!taskGate.isCurrent(token)) return;
    if (ws && activeWsRef.current?.id !== ws.id) return;
    if (activeWsRef.current && d.task.workspaceId !== activeWsRef.current.id) return;
    activeTaskRef.current = d.task.id;
    setActiveTaskId(d.task.id);
    setDetail(d);
    setAgentModeState(d.task.agentMode === 'plan' ? 'plan' : 'act');
    setTasks((prev) => upsertTask(prev, d.task));
    const open = d.approvals.find((a) => a.status === 'pending');
    if (open) setPendingApproval(open);
  }, [api, taskGate]);

  const refreshTreeAndGit = useCallback(async (ws: Workspace) => {
    const [nextTree, nextGit] = await Promise.all([api.workspace.tree(ws.id), api.workspace.gitStatus(ws.id)]);
    if (activeWsRef.current?.id !== ws.id) return;
    setTree(nextTree);
    setGitStatus(nextGit);
  }, [api]);

  const refreshChanges = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      const next = await api.changes.list(ws.id);
      if (activeWsRef.current?.id === ws.id) setChanges(next);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const refreshMemory = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) {
      setMemory([]);
      setProposals([]);
      return;
    }
    try {
      const next = await api.memory.list(ws.id);
      if (activeWsRef.current?.id === ws.id) setMemory(next);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const refreshProposals = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) {
      setProposals([]);
      return;
    }
    try {
      const next = await api.memory.listProposals(ws.id);
      if (activeWsRef.current?.id === ws.id) setProposals(next);
    } catch {
      /* proposals are optional UI state */
    }
  }, [api]);

  const refreshMcpControl = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) {
      setMcpControl(null);
      return;
    }
    try {
      const next = await api.workspace.mcpControl(ws.id);
      if (activeWsRef.current?.id === ws.id) setMcpControl(next);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const refreshOpenTabsFromDisk = useCallback(async (paths?: string[]) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    const wsId = ws.id;
    const targets = tabsRef.current.filter((t) => !paths || paths.includes(t.path));
    for (const snapshot of targets) {
      if (snapshot.dirty) {
        toast('warning', `${snapshot.path} changed on disk while you have unsaved edits. Reload it before saving.`);
        setOpenTabs((prev) => {
          const next = prev.map((t) => (t.path === snapshot.path ? markDirtyTabRefreshed(t) : t));
          tabsRef.current = next;
          return next;
        });
        continue;
      }
      let file: FileContent;
      try {
        file = await api.files.read(wsId, snapshot.path);
      } catch {
        continue;
      }
      if (!isCurrentWorkspace(activeWsRef.current?.id, wsId)) return;
      setOpenTabs((prev) => {
        // Never overwrite edits typed or saved while this read was in flight.
        const next = prev.map((t) => applyDiskRefreshToTab(t, snapshot, file));
        tabsRef.current = next;
        return next;
      });
    }
  }, [api, toast]);

  const hydrateWorkspace = useCallback(async (ws: Workspace, b?: Bootstrap, token?: number) => {
    const currentToken = token ?? workspaceGate.begin();
    taskGate.begin(); // Invalidates any task detail request for the previous workspace.
    activeWsRef.current = ws;
    setWorkspace(ws);
    suppressAutoSelectRef.current = false;
    setOpenTabs([]);
    tabsRef.current = [];
    setActiveFile(null);
    setPendingReveal(null);
    setPendingApproval(null);
    setRollbackNotice(null);
    setLockedFiles([]);
    setPickedElement(null);
    setAgentModeState('act');
    setTree([]);
    setGitStatus(null);
    setChanges([]);
    setTasks([]);
    setMemory([]);
    setProposals([]);
    setVerificationGate(null);
    setMcpControl(null);
    setPreviewCommands([]);
    setDetail(null);
    setActiveTaskId(null);
    activeTaskRef.current = null;
    try {
      const [nextTree, nextGit, nextChanges, nextTasks, nextPreview, nextCommands, nextBridge, nextMemory, nextRules, nextLocked, nextGate, nextProposals] = await Promise.all([
        api.workspace.tree(ws.id), api.workspace.gitStatus(ws.id), api.changes.list(ws.id), api.tasks.list(ws.id),
        api.runner.status(ws.id), api.workspace.previewCommands(ws.id), api.bridge.status(ws.id), api.memory.list(ws.id),
        api.workspace.approvalRules(ws.id), api.files.locked(ws.id), api.workspace.verificationGate(ws.id), api.memory.listProposals(ws.id),
      ]);
      if (!workspaceGate.isCurrent(currentToken) || activeWsRef.current?.id !== ws.id) return;
      setTree(nextTree);
      setGitStatus(nextGit);
      setChanges(nextChanges);
      setTasks(nextTasks);
      if (nextPreview) liveStore.setPreview(ws.id, nextPreview);
      setPreviewCommands(nextCommands);
      setBridge(nextBridge);
      setMemory(nextMemory);
      setApprovalRules(nextRules);
      setLockedFiles(nextLocked);
      setVerificationGate(nextGate);
      setProposals(nextProposals);
      if (nextTasks.length) {
        const latest = nextTasks.find((t) => t.state === 'waiting_for_approval' || t.state === 'outcome_unknown') ?? nextTasks[0];
        await loadTask(latest.id);
      }
    } catch (err) {
      if (workspaceGate.isCurrent(currentToken)) toast('error', cleanError(err));
    }
  }, [api, loadTask, toast, workspaceGate, taskGate]);

  const applyBootstrap = useCallback(async (b: Bootstrap) => {
    settingsRef.current = b.settings;
    setSettings(b.settings);
    setWorkspaces(b.workspaces);
    setCaps(b.modelCapabilities);
    setToolchains(b.toolchains);
    setBridge(b.bridge);
    _setAppVersion(b.appVersion);
    setDataDir(b.dataDir);
    if (b.activeWorkspace) await hydrateWorkspace(b.activeWorkspace, b);
    else {
      setWorkspace(null);
      activeWsRef.current = null;
      setTasks(b.tasks);
    }
    if (!b.settings.onboardingComplete) _setOnboardingOpen(true);
    void refreshProvider(b.settings.provider, b.settings.providers[b.settings.provider].model);
  }, [hydrateWorkspace, refreshProvider, setCaps]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const b = await api.app.bootstrap();
        if (cancelled) return;
        await applyBootstrap(b);
        _setReady(true);
      } catch (err) {
        if (!cancelled) {
          setStartupError(cleanError(err));
          _setReady(true);
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // The app-event bridge lives in its own module; high-frequency deltas/preview updates go to liveStore.
  useControllerEvents({
    api, activeWsRef, activeTaskRef, suppressAutoSelectRef, toast,
    refreshChanges, refreshMemory, refreshProposals, refreshOpenTabsFromDisk, refreshTreeAndGit, loadTask,
    setTasks, setDetail, setActiveTaskId, setPendingApproval, setBridge, setProviderStatuses, mergeCap,
  });

  const confirmDiscardDirtyTabs = useCallback((): boolean => {
    if (!tabsRef.current.some((t) => t.dirty)) return true;
    return window.confirm('You have unsaved file edits. Discard them and switch project?');
  }, []);

  const openProject = useCallback(async () => {
    try {
      const dir = await api.app.chooseDirectory('open');
      if (!dir) return;
      if (!confirmDiscardDirtyTabs()) return;
      const token = workspaceGate.begin();
      setBusy(true);
      const ws = await api.app.openWorkspace(dir);
      const b = await api.app.bootstrap();
      if (!workspaceGate.isCurrent(token)) return;
      settingsRef.current = b.settings;
      setSettings(b.settings);
      setWorkspaces(b.workspaces);
      setBridge(b.bridge);
      await hydrateWorkspace(ws, b, token);
      if (!workspaceGate.isCurrent(token)) return;
      setTab('preview');
      toast('success', `Opened ${ws.name}`);
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setBusy(false);
    }
  }, [api, confirmDiscardDirtyTabs, hydrateWorkspace, toast, workspaceGate]);

  const openWorkspaceByPath = useCallback(async (path: string) => {
    try {
      if (path !== activeWsRef.current?.path && !confirmDiscardDirtyTabs()) return;
      const token = workspaceGate.begin();
      setBusy(true);
      const ws = await api.app.openWorkspace(path);
      const b = await api.app.bootstrap();
      if (!workspaceGate.isCurrent(token)) return;
      settingsRef.current = b.settings;
      setSettings(b.settings);
      setWorkspaces(b.workspaces);
      setBridge(b.bridge);
      await hydrateWorkspace(ws, b, token);
      if (workspaceGate.isCurrent(token)) setTab('preview');
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setBusy(false);
    }
  }, [api, confirmDiscardDirtyTabs, hydrateWorkspace, toast, workspaceGate]);

  const createProject = useCallback(async (name: string, parentDir: string, template: string): Promise<Workspace> => {
    if (!confirmDiscardDirtyTabs()) throw new Error('Keep or save your open file edits before creating a new project.');
    const token = workspaceGate.begin();
    const ws = await api.app.createProject({ name, parentDir, template: template as Parameters<typeof api.app.createProject>[0]['template'] });
    const b = await api.app.bootstrap();
    if (!workspaceGate.isCurrent(token)) return ws;
    settingsRef.current = b.settings;
    setSettings(b.settings);
    setWorkspaces(b.workspaces);
    setBridge(b.bridge);
    await hydrateWorkspace(ws, b, token);
    if (workspaceGate.isCurrent(token)) setTab('preview');
    toast('success', `Created ${ws.name}`);
    return ws;
  }, [api, confirmDiscardDirtyTabs, hydrateWorkspace, toast, workspaceGate]);

  const closeProject = useCallback(async () => {
    if (!confirmDiscardDirtyTabs()) return;
    const token = workspaceGate.begin();
    taskGate.begin();
    try {
      const previousId = activeWsRef.current?.id;
      await api.app.closeWorkspace();
      const b = await api.app.bootstrap();
      if (!workspaceGate.isCurrent(token)) return;
      settingsRef.current = b.settings;
      setSettings(b.settings);
      setWorkspaces(b.workspaces);
      setWorkspace(null);
      activeWsRef.current = null;
      activeTaskRef.current = null;
      setActiveTaskId(null);
      setDetail(null);
      setTasks([]);
      setTree([]);
      setGitStatus(null);
      setChanges([]);
      setOpenTabs([]);
      tabsRef.current = [];
      setActiveFile(null);
      setPreviewCommands([]);
      setBridge(b.bridge);
      setMemory([]);
      setProposals([]);
      setVerificationGate(null);
      setMcpControl(null);
      setApprovalRules(null);
      if (previousId) liveStore.clearPreview(previousId);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, confirmDiscardDirtyTabs, toast, workspaceGate, taskGate]);

  const refreshWorkspaceTree = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) return;
    await refreshTreeAndGit(ws);
    await refreshChanges();
  }, [refreshChanges, refreshTreeAndGit]);

  const updateSettings = useCallback(async (patch: Record<string, unknown>): Promise<AppSettings> => {
    const next = await api.settings.update(patch);
    settingsRef.current = next;
    setSettings(next);
    void refreshProvider(next.provider, next.providers[next.provider].model);
    return next;
  }, [api, refreshProvider]);

  const selectModel = useCallback(async (kind: ProviderKind, model: string) => {
    await updateSettings({ providers: { [kind]: { model } } });
    const cap = await api.providers.getCapabilities(kind, model);
    if (cap) mergeCap(cap);
    // A newly selected model without a checked capability gets a real tool-use probe automatically.
    if (!cap?.checked) void probeSelectedModel(kind, model);
  }, [api, mergeCap, probeSelectedModel, updateSettings]);

  const setProvider = useCallback(async (kind: ProviderKind) => {
    if (kind === settingsRef.current.provider) return;
    await updateSettings({ provider: kind });
  }, [updateSettings]);

  const testProvider = useCallback(async (kind: ProviderKind) => {
    await refreshProvider(kind);
  }, [refreshProvider]);

  const selectTask = useCallback(async (taskId: string) => {
    suppressAutoSelectRef.current = false;
    try {
      await loadTask(taskId);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [loadTask, toast]);

  const newTask = useCallback(() => {
    taskGate.begin();
    suppressAutoSelectRef.current = true;
    activeTaskRef.current = null;
    setActiveTaskId(null);
    setDetail(null);
  }, [taskGate]);

  const sendTask = useCallback(async (goal: string, mode: TaskMode, attachments: Attachment[], modeAgent?: AgentMode) => {
    const ws = activeWsRef.current;
    if (!ws) throw new Error('Open a project first.');
    suppressAutoSelectRef.current = false;
    const token = taskGate.begin();
    const sendAgentMode: AgentMode = modeAgent === 'plan' ? 'plan' : modeAgent === 'act' ? 'act' : agentMode;
    const result = await api.tasks.send({ taskId: activeTaskRef.current ?? undefined, workspaceId: ws.id, goal, mode, agentMode: sendAgentMode, attachments });
    if (activeWsRef.current?.id !== ws.id) return;
    if (!taskGate.isCurrent(token)) {
      setTasks((prev) => upsertTask(prev, result.task));
      return;
    }
    activeTaskRef.current = result.task.id;
    setActiveTaskId(result.task.id);
    setTasks((prev) => upsertTask(prev, result.task));
    setAgentModeState(result.task.agentMode === 'plan' ? 'plan' : 'act');
    const d = await api.tasks.get(result.task.id);
    if (!taskGate.isCurrent(token) || activeWsRef.current?.id !== ws.id || d.task.workspaceId !== ws.id) return;
    setDetail(d);
  }, [agentMode, api, taskGate]);

  const setAgentMode = useCallback(async (mode: AgentMode): Promise<void> => {
    const next: AgentMode = mode === 'plan' ? 'plan' : 'act';
    const previous = agentMode;
    setAgentModeState(next);
    const id = activeTaskRef.current;
    if (!id) return;
    try {
      const task = await api.tasks.setAgentMode(id, next);
      setTasks((prev) => upsertTask(prev, task));
      setDetail((prev) => (prev && prev.task.id === task.id ? { ...prev, task } : prev));
    } catch (err) {
      setAgentModeState(previous);
      toast('error', cleanError(err));
    }
  }, [agentMode, api, toast]);

  const toggleLock = useCallback(async (path: string): Promise<void> => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      const locked = !lockedFiles.includes(path);
      const next = await api.files.setLocked(ws.id, path, locked);
      setLockedFiles(next);
      toast(locked ? 'info' : 'info', locked ? `Locked ${path}. Agent edits are blocked.` : `Unlocked ${path}.`);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, lockedFiles, toast]);

  const pauseTask = useCallback(async () => {
    const id = activeTaskRef.current;
    if (id) await api.tasks.pause(id);
  }, [api]);

  const stopTask = useCallback(async () => {
    const id = activeTaskRef.current;
    if (id) await api.tasks.stop(id);
  }, [api]);

  const resumeTask = useCallback(async () => {
    const id = activeTaskRef.current;
    if (!id) return;
    try {
      await api.tasks.resume(id);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const reconcileTask = useCallback(async (action: 'continue' | 'cancel') => {
    const id = activeTaskRef.current;
    if (!id) return;
    try {
      const d = await api.tasks.reconcile(id, action);
      setDetail(d);
      setTasks((prev) => upsertTask(prev, d.task));
      setPendingApproval(null);
      if (action === 'continue') toast('info', 'Outcome acknowledged. Review the workspace, then press Resume when ready.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const removeTask = useCallback(async (taskId: string) => {
    try {
      await api.tasks.remove(taskId);
      setTasks((prev) => prev.filter((t) => t.id !== taskId));
      liveStore.clearStream(taskId);
      if (activeTaskRef.current === taskId) {
        activeTaskRef.current = null;
        setActiveTaskId(null);
        setDetail(null);
      }
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const compactTask = useCallback(async (): Promise<TaskDetail | null> => {
    const id = activeTaskRef.current;
    if (!id) {
      toast('info', 'No active task to compact.');
      return null;
    }
    try {
      const d = await api.tasks.compact(id);
      setDetail(d);
      setTasks((prev) => upsertTask(prev, d.task));
      toast('success', 'Older conversation turns were compacted into a summary.');
      return d;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, toast]);

  const rewindTask = useCallback(async (turnId: string, scope: RewindScope = 'both'): Promise<RewindResult | null> => {
    const id = activeTaskRef.current;
    if (!id) return null;
    try {
      const result = await api.tasks.rewind(id, turnId, scope);
      if (result.detail) {
        setDetail(result.detail);
        setTasks((prev) => upsertTask(prev, result.detail!.task));
      }
      const ws = activeWsRef.current;
      if (ws) {
        if (scope !== 'chat') {
          await refreshTreeAndGit(ws);
          await refreshChanges();
          await refreshOpenTabsFromDisk(result.files.map((f) => f.path));
        }
      }
      toast(result.ok ? 'success' : 'error', result.message);
      return result;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshChanges, refreshOpenTabsFromDisk, refreshTreeAndGit, toast]);

  const applyHunks = useCallback(async (patchId: string, path: string, decisions: ('accept' | 'reject')[]): Promise<PatchRecord | null> => {
    try {
      const patch = await api.changes.applyHunks({ patchId, path, decisions });
      const ws = activeWsRef.current;
      if (ws) {
        await refreshChanges();
        await refreshTreeAndGit(ws);
        await refreshOpenTabsFromDisk([path]);
      }
      toast('success', `Applied hunk decisions to ${path}.`);
      return patch;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshChanges, refreshOpenTabsFromDisk, refreshTreeAndGit, toast]);

  const updateApprovalRules = useCallback(async (patch: Partial<ApprovalRules>): Promise<ApprovalRules | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    try {
      const next = await api.workspace.updateApprovalRules(ws.id, patch);
      setApprovalRules(next);
      toast('success', 'Approval rules updated for this project.');
      return next;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, toast]);

  const queueAgentPrompt = useCallback((text: string, source: string, mode?: TaskMode) => {
    setQueuedPrompt({ id: `qp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, text, source, mode });
  }, []);
  const clearQueuedPrompt = useCallback(() => setQueuedPrompt(null), []);

  const resolveApproval = useCallback(async (decision: 'approve' | 'deny', rememberForSession = false) => {
    const approval = pendingApproval;
    if (!approval) return;
    setResolvingApproval(true);
    try {
      await api.tasks.resolveApproval({ approvalId: approval.id, decision, ...(rememberForSession ? { rememberForSession: true } : {}) });
      setPendingApproval(null);
      if (decision === 'deny') toast('info', 'Denied. Nothing was executed.');
      else if (rememberForSession) toast('success', 'Approved for this app session. Matching requests will run without asking again until you restart Source Forge.');
    } catch (err) {
      toast('error', cleanError(err));
      setPendingApproval(null);
    } finally {
      setResolvingApproval(false);
    }
  }, [api, pendingApproval, toast]);

  const runProject = useCallback(async (commandIndex?: number) => {
    const ws = activeWsRef.current;
    if (!ws) {
      toast('info', 'Open a project before pressing Run.');
      setTab('preview');
      return;
    }
    const index = commandIndex ?? previewCommandIndex;
    try {
      setPreviewCommandIndex(index);
      setTab('preview');
      const session = await api.runner.start(ws.id, index);
      liveStore.setPreview(ws.id, session);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, previewCommandIndex, toast]);

  const stopPreview = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      await api.runner.stop(ws.id);
      const status = await api.runner.status(ws.id);
      if (status) liveStore.setPreview(ws.id, status);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const stopActive = useCallback(async () => {
    const d = detailRef.current;
    if (d && ['inspecting', 'planning', 'executing', 'waiting_for_approval', 'running_checks', 'reconnecting'].includes(d.task.state)) {
      await stopTask();
      return;
    }
    const session = liveStore.getPreview(activeWsRef.current?.id);
    if (session && ['starting', 'running'].includes(session.status)) await stopPreview();
  }, [stopPreview, stopTask]);

  const choosePreviewCommand = useCallback((index: number) => {
    setPreviewCommandIndex(index);
  }, []);

  const openFile = useCallback(async (path: string, options?: { line?: number; switchTab?: boolean }) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    const wsId = ws.id;
    try {
      let existing = tabsRef.current.find((t) => t.path === path);
      if (!existing) {
        const file: FileContent = await api.files.read(wsId, path);
        if (activeWsRef.current?.id !== wsId) return;
        if (file.binary) {
          toast('info', `${path} looks like a binary file and cannot be shown in the text editor.`);
          return;
        }
        existing = tabsRef.current.find((t) => t.path === path) ?? { path: file.path, content: file.content, savedContent: file.content, baseSha: file.sha256, dirty: false, externalChange: false };
        if (!tabsRef.current.some((t) => t.path === existing!.path)) {
          const next = [...tabsRef.current, existing];
          tabsRef.current = next;
          setOpenTabs(next);
        }
      }
      setActiveFile(existing.path);
      if (options?.line) setPendingReveal({ path: existing.path, line: options.line, nonce: Date.now() });
      if (options?.switchTab !== false) setTab('code');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const updateBuffer = useCallback((path: string, content: string) => {
    setOpenTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content, dirty: content !== t.savedContent } : t)));
  }, []);

  const saveFile = useCallback(async (path?: string) => {
    const ws = activeWsRef.current;
    const targetPath = path ?? activeFile;
    if (!ws || !targetPath) return false;
    const tabItem = tabsRef.current.find((t) => t.path === targetPath);
    if (!tabItem) return false;
    const wsId = ws.id;
    try {
      const saved = await api.files.write(wsId, tabItem.path, tabItem.content, tabItem.baseSha);
      if (!isCurrentWorkspace(activeWsRef.current?.id, wsId)) return false;
      setOpenTabs((prev) => {
        // Keep text typed while the save was in flight; it stays dirty against what was saved.
        const next = applySavedTab(prev, tabItem.path, saved);
        tabsRef.current = next;
        return next;
      });
      toast('success', `Saved ${tabItem.path}`);
      void refreshTreeAndGit(ws);
      return true;
    } catch (err) {
      toast('error', cleanError(err));
      return false;
    }
  }, [activeFile, api, refreshTreeAndGit, toast]);

  const reloadTab = useCallback(async (path: string) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    const wsId = ws.id;
    try {
      const file = await api.files.read(wsId, path);
      if (activeWsRef.current?.id !== wsId) return;
      setOpenTabs((prev) => {
        const next = prev.map((t) => (t.path === path ? { path: file.path, content: file.content, savedContent: file.content, baseSha: file.sha256, dirty: false, externalChange: false } : t));
        tabsRef.current = next;
        return next;
      });
      toast('info', `Reloaded ${path} from disk.`);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const closeTab = useCallback((path: string) => {
    const tabItem = tabsRef.current.find((t) => t.path === path);
    if (!tabItem) return;
    if (tabItem.dirty && !window.confirm(`Discard unsaved changes in ${path}?`)) return;
    const next = tabsRef.current.filter((t) => t.path !== path);
    tabsRef.current = next;
    setOpenTabs(next);
    if (activeFile === path) setActiveFile(next.length ? next[next.length - 1].path : null);
  }, [activeFile]);

  const createEntry = useCallback(async (path: string, kind: 'file' | 'directory') => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      await api.files.create(ws.id, path, kind);
      await refreshTreeAndGit(ws);
      if (kind === 'file') await openFile(path, { switchTab: true });
      toast('success', `${kind === 'file' ? 'Created file' : 'Created folder'} ${path}`);
    } catch (err) {
      toast('error', cleanError(err));
      throw err;
    }
  }, [api, openFile, refreshTreeAndGit, toast]);

  const renameEntry = useCallback(async (from: string, to: string) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      await api.files.rename(ws.id, from, to);
      setOpenTabs((prev) => prev.filter((t) => t.path !== from && t.path !== to));
      if (activeFile === from) setActiveFile(null);
      await refreshTreeAndGit(ws);
      toast('success', `Renamed to ${to}`);
    } catch (err) {
      toast('error', cleanError(err));
      throw err;
    }
  }, [activeFile, api, refreshTreeAndGit, toast]);

  const deleteEntry = useCallback(async (path: string) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    if (!window.confirm(`Delete ${path}? This cannot be undone.`)) return;
    try {
      await api.files.remove(ws.id, path);
      setOpenTabs((prev) => prev.filter((t) => t.path !== path));
      if (activeFile === path) setActiveFile(null);
      await refreshTreeAndGit(ws);
      toast('success', `Deleted ${path}`);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [activeFile, api, refreshTreeAndGit, toast]);

  const attachActiveFile = useCallback(async (): Promise<Attachment | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    if (!activeFile) {
      toast('info', 'Open a file in the Code tab first, then attach it.');
      return null;
    }
    try {
      return await api.files.attach(ws.id, activeFile);
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [activeFile, api, toast]);

  const attachImage = useCallback(async (): Promise<Attachment | null> => {
    try {
      const dataUrl = await api.app.chooseImage();
      if (!dataUrl) return null;
      return { id: `att_${Date.now()}`, name: `screenshot-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`, kind: 'image', mime: 'image/png', dataUrl, bytes: Math.round(dataUrl.length * 0.75) };
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, toast]);

  const rollbackPatch = useCallback(async (patchId: string) => {
    setRollingBack(true);
    try {
      const result = await api.changes.rollback(patchId);
      setRollbackNotice(result);
      if (result.ok) toast('success', result.message);
      else toast(result.status === 'conflict' ? 'warning' : 'error', result.message);
      const ws = activeWsRef.current;
      if (ws) {
        await refreshChanges();
        await refreshTreeAndGit(ws);
        const paths = result.files.map((f) => f.path);
        if (paths.length) await refreshOpenTabsFromDisk(paths);
      }
      return result;
    } catch (err) {
      const message = cleanError(err);
      toast('error', message);
      setRollbackNotice({ ok: false, status: 'failed', message, files: [] });
      return null;
    } finally {
      setRollingBack(false);
    }
  }, [api, refreshChanges, refreshOpenTabsFromDisk, refreshTreeAndGit, toast]);

  const retryBridge = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) {
      toast('info', 'Open a project first.');
      return;
    }
    try {
      const status = await api.bridge.reconnect(ws.id);
      setBridge(status);
      if (status.state === 'connected') toast('success', `Connected to ${status.serverName ?? 'Bridge'} (${status.toolCount} tools).`);
      else toast('error', status.error ?? 'Bridge connection failed.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const addMemory = useCallback(async (input: { kind: MemoryEntry['kind']; title: string; content: string }) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      await api.memory.add({ workspaceId: ws.id, ...input });
      await refreshMemory();
      toast('success', 'Saved to project memory.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, refreshMemory, toast]);

  const updateMemory = useCallback(async (id: string, patch: { kind?: MemoryEntry['kind']; title?: string; content?: string }) => {
    try {
      await api.memory.update(id, patch);
      await refreshMemory();
      toast('success', 'Memory updated.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, refreshMemory, toast]);

  const removeMemory = useCallback(async (id: string) => {
    try {
      await api.memory.remove(id);
      await refreshMemory();
      toast('info', 'Memory entry removed.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, refreshMemory, toast]);

  const acceptProposal = useCallback(async (id: string) => {
    try {
      await api.memory.acceptProposal(id);
      await Promise.all([refreshMemory(), refreshProposals()]);
      toast('success', 'Added to project memory.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, refreshMemory, refreshProposals, toast]);

  const dismissProposal = useCallback(async (id: string) => {
    try {
      await api.memory.dismissProposal(id);
      await refreshProposals();
      toast('info', 'Memory suggestion dismissed.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, refreshProposals, toast]);

  const verifyTask = useCallback(async (operation?: string): Promise<TaskDetail | null> => {
    const id = activeTaskRef.current;
    if (!id) return null;
    try {
      const d = await api.tasks.verify(id, operation);
      setDetail(d);
      setTasks((prev) => upsertTask(prev, d.task));
      return d;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, toast]);

  const exportTask = useCallback(async (): Promise<string | null> => {
    const id = activeTaskRef.current;
    if (!id) return null;
    try {
      const data = await api.tasks.export(id);
      const saved = await api.app.saveTextFile(data.filename, data.markdown);
      if (saved) toast('success', `Exported task record to ${saved}`);
      return saved;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, toast]);

  const gitStageFiles = useCallback(async (paths: string[], stage: boolean): Promise<GitOperationResult | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    try {
      const result = stage ? await api.workspace.gitStage(ws.id, paths) : await api.workspace.gitUnstage(ws.id, paths);
      await refreshTreeAndGit(ws);
      toast(result.ok ? 'success' : 'error', result.message);
      return result;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshTreeAndGit, toast]);

  const gitCommitChanges = useCallback(async (message: string): Promise<GitOperationResult | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    try {
      const result = await api.workspace.gitCommit(ws.id, message);
      await refreshTreeAndGit(ws);
      toast(result.ok ? 'success' : 'error', result.message);
      return result;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshTreeAndGit, toast]);

  const gitDiscardFile = useCallback(async (path: string): Promise<GitOperationResult | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    try {
      const result = await api.workspace.gitDiscard(ws.id, path);
      await refreshTreeAndGit(ws);
      if (result.ok) await refreshOpenTabsFromDisk([path]);
      toast(result.ok ? 'success' : 'error', result.message);
      return result;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshOpenTabsFromDisk, refreshTreeAndGit, toast]);

  const createGitBranch = useCallback(async (name: string): Promise<GitOperationResult | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    try {
      const result = await api.workspace.gitCreateBranch(ws.id, name);
      await refreshTreeAndGit(ws);
      toast(result.ok ? 'success' : 'error', result.message);
      return result;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshTreeAndGit, toast]);

  const checkoutGitBranch = useCallback(async (name: string): Promise<GitOperationResult | null> => {
    const ws = activeWsRef.current;
    if (!ws) return null;
    try {
      const result = await api.workspace.gitCheckoutBranch(ws.id, name);
      await refreshTreeAndGit(ws);
      toast(result.ok ? 'success' : 'error', result.message);
      return result;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    }
  }, [api, refreshTreeAndGit, toast]);

  const toggleMcpTool = useCallback(async (name: string, enabled: boolean): Promise<void> => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      const next = await api.workspace.setMcpToolEnabled(ws.id, name, enabled);
      setMcpControl(next);
      toast('success', enabled ? `Enabled MCP tool ${name}.` : `Disabled MCP tool ${name}.`);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const trustProjectMcp = useCallback(async (): Promise<void> => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      await api.workspace.trustMcp(ws.id);
      await refreshMcpControl();
      toast('success', 'Trusted this project MCP configuration.');
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, refreshMcpControl, toast]);

  const finishOnboarding = useCallback(async () => {
    await updateSettings({ onboardingComplete: true });
    _setOnboardingOpen(false);
  }, [updateSettings]);

  const currentProvider = settings.provider;
  const currentModel = settings.providers[currentProvider].model;
  const currentCap = useMemo(() => caps.find((c) => c.provider === currentProvider && c.model === currentModel) ?? null, [caps, currentProvider, currentModel]);
  const contextUsage = useMemo<ContextUsage>(() => {
    const info = (models[currentProvider] ?? []).find((m) => m.id === currentModel);
    const limitTokens = info?.contextLength && info.contextLength > 0 ? info.contextLength : settings.providers[currentProvider].contextTokens;
    let used = 0;
    if (detail) {
      for (const m of detail.messages) {
        if (m.role === 'tool') continue;
        used += 4 + estimateTokens(m.content);
      }
      for (const r of detail.receipts) {
        used += estimateTokens(r.summary ?? '');
        if (r.resultJson) used += estimateTokens(r.resultJson.slice(0, 8000));
      }
    }
    return { usedTokens: used, limitTokens };
  }, [detail, models, currentProvider, currentModel, settings]);
  const runningTask = Boolean(detail && ['inspecting', 'planning', 'executing', 'waiting_for_approval', 'running_checks', 'reconnecting'].includes(detail.task.state));
  const hasPendingApproval = Boolean(pendingApproval);

  return {
    api, ready, startupError, settings, workspaces, workspace, tasks, activeTaskId, detail, tree, gitStatus, changes, memory, proposals, verificationGate, mcpControl, bridge,
    providerStatuses, models, caps, providerBusy, probeRunning, toolchains, appVersion, dataDir, tab, openTabs, activeFile, pendingReveal,
    previewCommands, previewCommandIndex, rollbackNotice, rollingBack, pendingApproval, resolvingApproval, toasts, busy,
    settingsOpen, settingsTab, onboardingOpen, newProjectOpen, paletteOpen, approvalRules, queuedPrompt,
    lockedFiles, agentMode, pickedElement,
    currentProvider, currentModel, currentCap, contextUsage, runningTask, hasPendingApproval,
    setters: {
      setTab, setActiveFile, setSettingsOpen: _setSettingsOpen, setSettingsTab, setOnboardingOpen: _setOnboardingOpen, setNewProjectOpen: _setNewProjectOpen, setPaletteOpen: _setPaletteOpen, setPendingReveal, setPreviewCommandIndex: choosePreviewCommand,
      setPendingApproval, setRollbackNotice, setPickedElement,
    },
    actions: {
      toast, dismissToast, openProject, openWorkspaceByPath, createProject, closeProject, refreshWorkspaceTree, updateSettings, selectModel, setProvider,
      probeSelectedModel, testProvider, refreshProvider, selectTask, newTask, sendTask, pauseTask, stopTask, resumeTask, reconcileTask, removeTask,
      resolveApproval, runProject, stopPreview, stopActive, openFile, updateBuffer, saveFile, reloadTab, closeTab, createEntry, renameEntry, deleteEntry,
      attachActiveFile, attachImage, rollbackPatch, retryBridge, addMemory, updateMemory, removeMemory, acceptProposal, dismissProposal, finishOnboarding,
      compactTask, rewindTask, applyHunks, updateApprovalRules, queueAgentPrompt, clearQueuedPrompt,
      setAgentMode, toggleLock, verifyTask, exportTask, gitStageFiles, gitCommitChanges, gitDiscardFile, createGitBranch, checkoutGitBranch,
      refreshMcpControl, toggleMcpTool, trustProjectMcp, refreshProposals,
    },
  };
}
export type Controller = ReturnType<typeof useController>;
