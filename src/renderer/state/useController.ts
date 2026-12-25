import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppEvent, AppSettings, Attachment, Bootstrap, BridgeStatus, ConnectionTest, FileContent, GitStatus, MemoryEntry, ModelCapabilities,
  ModelInfo, PatchRecord, PreviewCommand, PreviewSession, ProviderKind, RollbackResult, TaskDetail, TaskMode, TaskSummary, ToolchainInfo, TreeEntry, Workspace, SourceForgeApi,
} from '../../shared/contracts';
import { DEFAULT_SETTINGS } from '../../shared/defaults';
import { capIsToolReady, cleanError } from '../lib';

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
  const [bridge, setBridge] = useState<BridgeStatus>({
    state: 'disconnected', workspaceId: null, workspacePath: null, protocolVersion: null, serverName: null, serverVersion: null, transport: 'stdio',
    toolCount: 0, readOnly: null, codingMode: null, killSwitch: null, writeTools: [], readOnlyTools: [], elicitationSupported: false, sandbox: null, error: null, checkedAt: '',
  });
  const [providerStatuses, setProviderStatuses] = useState<Record<ProviderKind, ConnectionTest | null>>({ lmstudio: null, temuborg: null });
  const [models, setModels] = useState<Record<ProviderKind, ModelInfo[]>>({ lmstudio: [], temuborg: [] });
  const [caps, setCaps] = useState<ModelCapabilities[]>([]);
  const [providerBusy, setProviderBusy] = useState<Record<ProviderKind, boolean>>({ lmstudio: false, temuborg: false });
  const [probeRunning, setProbeRunning] = useState(false);
  const [toolchains, setToolchains] = useState<ToolchainInfo[]>([]);
  const [appVersion, _setAppVersion] = useState<string>('1.0.0');
  const [dataDir, setDataDir] = useState('');

  const [tab, setTab] = useState<MainTab>('preview');
  const [openTabs, setOpenTabs] = useState<OpenTab[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [pendingReveal, setPendingReveal] = useState<PendingReveal | null>(null);
  const [preview, setPreview] = useState<PreviewSession | null>(null);
  const [previewCommands, setPreviewCommands] = useState<PreviewCommand[]>([]);
  const [previewCommandIndex, setPreviewCommandIndex] = useState(0);
  const [rollbackNotice, setRollbackNotice] = useState<RollbackResult | null>(null);
  const [rollingBack, setRollingBack] = useState(false);

  const [pendingApproval, setPendingApproval] = useState<TaskDetail['approvals'][number] | null>(null);
  const [resolvingApproval, setResolvingApproval] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [busy, setBusy] = useState(false);

  const [settingsOpen, _setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('models');
  const [onboardingOpen, _setOnboardingOpen] = useState(false);
  const [newProjectOpen, _setNewProjectOpen] = useState(false);

  const activeWsRef = useRef(workspace);
  const activeTaskRef = useRef(activeTaskId);
  const suppressAutoSelectRef = useRef(false);
  const tabsRef = useRef(openTabs);
  const settingsRef = useRef(settings);
  const detailRef = useRef(detail);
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

  useEffect(() => {
    document.documentElement.dataset.theme = settings.appearance.theme;
  }, [settings.appearance.theme]);

  const mergeCap = useCallback((cap: ModelCapabilities) => {
    setCaps((prev) => [cap, ...prev.filter((c) => !(c.provider === cap.provider && c.model === cap.model))]);
  }, []);

  const refreshProvider = useCallback(async (kind: ProviderKind, model?: string) => {
    setProviderBusy((p) => ({ ...p, [kind]: true }));
    try {
      const [status, list] = await Promise.all([api.providers.status(kind), api.providers.listModels(kind)]);
      setProviderStatuses((p) => ({ ...p, [kind]: status }));
      setModels((p) => ({ ...p, [kind]: list.models }));
      const wanted = model ?? settingsRef.current.providers[kind].model;
      if (wanted) {
        const cap = await api.providers.getCapabilities(kind, wanted);
        if (cap) mergeCap(cap);
      }
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setProviderBusy((p) => ({ ...p, [kind]: false }));
    }
  }, [api, mergeCap, toast]);

  const loadTask = useCallback(async (taskId: string) => {
    const d = await api.tasks.get(taskId);
    activeTaskRef.current = d.task.id;
    setActiveTaskId(d.task.id);
    setDetail(d);
    setTasks((prev) => upsertTask(prev, d.task));
    const open = d.approvals.find((a) => a.status === 'pending');
    if (open) setPendingApproval(open);
  }, [api]);

  const refreshTreeAndGit = useCallback(async (ws: Workspace) => {
    const [nextTree, nextGit] = await Promise.all([api.workspace.tree(ws.id), api.workspace.gitStatus(ws.id)]);
    setTree(nextTree);
    setGitStatus(nextGit);
  }, [api]);

  const refreshChanges = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      setChanges(await api.changes.list(ws.id));
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const refreshMemory = useCallback(async () => {
    const ws = activeWsRef.current;
    if (!ws) {
      setMemory([]);
      return;
    }
    try {
      setMemory(await api.memory.list(ws.id));
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const refreshOpenTabsFromDisk = useCallback(async (paths?: string[]) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    const current = tabsRef.current;
    let changed = false;
    const next: OpenTab[] = [];
    for (const tabItem of current) {
      if (paths && !paths.includes(tabItem.path)) {
        next.push(tabItem);
        continue;
      }
      if (tabItem.dirty) {
        next.push({ ...tabItem, externalChange: true });
        changed = true;
        toast('warning', `${tabItem.path} changed on disk while you have unsaved edits. Reload it before saving.`);
        continue;
      }
      try {
        const file = await api.files.read(ws.id, tabItem.path);
        if (file.sha256 !== tabItem.baseSha) changed = true;
        next.push({ path: tabItem.path, content: file.content, savedContent: file.content, baseSha: file.sha256, dirty: false, externalChange: false });
      } catch {
        next.push(tabItem);
      }
    }
    if (changed) setOpenTabs(next);
  }, [api, toast]);

  const hydrateWorkspace = useCallback(async (ws: Workspace, b?: Bootstrap) => {
    activeWsRef.current = ws;
    setWorkspace(ws);
    suppressAutoSelectRef.current = false;
    setOpenTabs([]);
    setActiveFile(null);
    setPendingReveal(null);
    setPendingApproval(null);
    setRollbackNotice(null);
    setChanges([]);
    setPreview(null);
    setDetail(null);
    setActiveTaskId(null);
    activeTaskRef.current = null;
    try {
      const [nextTree, nextGit, nextChanges, nextTasks, nextPreview, nextCommands, nextBridge, nextMemory] = await Promise.all([
        api.workspace.tree(ws.id), api.workspace.gitStatus(ws.id), api.changes.list(ws.id), api.tasks.list(ws.id),
        api.runner.status(ws.id), api.workspace.previewCommands(ws.id), api.bridge.status(ws.id), api.memory.list(ws.id),
      ]);
      setTree(nextTree);
      setGitStatus(nextGit);
      setChanges(nextChanges);
      setTasks(nextTasks);
      setPreview(nextPreview);
      setPreviewCommands(nextCommands);
      setBridge(nextBridge);
      setMemory(nextMemory);
      if (nextTasks.length) {
        const latest = nextTasks.find((t) => t.state === 'waiting_for_approval' || t.state === 'outcome_unknown') ?? nextTasks[0];
        await loadTask(latest.id);
      }
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, loadTask, toast]);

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
  }, [hydrateWorkspace, refreshProvider]);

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

  useEffect(() => {
    const off = api.onEvent((ev: AppEvent) => {
      const active = activeWsRef.current;
      switch (ev.type) {
        case 'task:update': {
          if (ev.task) {
            setTasks((prev) => upsertTask(prev, ev.task!));
            if (ev.task.id === activeTaskRef.current) {
              setDetail((prev) => (prev && prev.task.id === ev.task!.id ? { ...prev, task: ev.task! } : prev));
            }
          } else if (ev.taskId) {
            setTasks((prev) => prev.filter((t) => t.id !== ev.taskId));
            if (ev.taskId === activeTaskRef.current) {
              activeTaskRef.current = null;
              setActiveTaskId(null);
              setDetail(null);
            }
          }
          break;
        }
        case 'task:detail': {
          if (!ev.detail || !active || ev.detail.task.workspaceId !== active.id) break;
          setTasks((prev) => upsertTask(prev, ev.detail!.task));
          if (ev.detail.task.id === activeTaskRef.current || activeTaskRef.current === null) {
            if (activeTaskRef.current === null && suppressAutoSelectRef.current && !(ev.detail.approvals ?? []).some((a) => a.status === 'pending')) break;
            suppressAutoSelectRef.current = false;
            activeTaskRef.current = ev.detail.task.id;
            setActiveTaskId(ev.detail.task.id);
            setDetail(ev.detail);
            const open = ev.detail.approvals.find((a) => a.status === 'pending');
            if (open) setPendingApproval(open);
          }
          break;
        }
        case 'message:delta': {
          if (!ev.taskId || ev.taskId !== activeTaskRef.current || !ev.messageId) break;
          setDetail((prev) => {
            if (!prev || prev.task.id !== ev.taskId) return prev;
            const idx = prev.messages.findIndex((m) => m.id === ev.messageId);
            if (idx >= 0) {
              const messages = prev.messages.slice();
              messages[idx] = { ...messages[idx], content: messages[idx].content + (ev.delta ?? '') };
              return { ...prev, messages };
            }
            return { ...prev, messages: [...prev.messages, { id: ev.messageId!, taskId: ev.taskId!, role: 'assistant', content: ev.delta ?? '', createdAt: new Date().toISOString() }] };
          });
          break;
        }
        case 'approval:new': {
          if (!ev.approval || !active || ev.approval.workspaceId !== active.id) break;
          setPendingApproval(ev.approval);
          if (ev.approval.taskId !== activeTaskRef.current) {
            activeTaskRef.current = ev.approval.taskId;
            setActiveTaskId(ev.approval.taskId);
            suppressAutoSelectRef.current = false;
            void api.tasks.get(ev.approval.taskId).then((d) => setDetail(d)).catch(() => undefined);
          }
          break;
        }
        case 'approval:resolved': {
          setPendingApproval((prev) => (prev && prev.id === ev.approvalId ? null : prev));
          break;
        }
        case 'bridge:status': {
          if (!ev.status) break;
          if (!active || ev.status.workspaceId === active.id || ev.status.workspaceId === null) setBridge(ev.status);
          break;
        }
        case 'preview:update': {
          if (ev.session && active && ev.session.workspaceId === active.id) setPreview(ev.session);
          break;
        }
        case 'file:changed': {
          if (!active || ev.workspaceId !== active.id) break;
          void refreshTreeAndGit(active);
          void refreshOpenTabsFromDisk(ev.paths);
          void refreshChanges();
          void refreshMemory();
          break;
        }
        case 'changes:update': {
          if (active && ev.workspaceId === active.id) void refreshChanges();
          break;
        }
        case 'toast': {
          if (ev.message) toast(ev.level ?? 'info', ev.message);
          break;
        }
        default:
          break;
      }
    });
    return off;
  }, [api, refreshChanges, refreshMemory, refreshOpenTabsFromDisk, refreshTreeAndGit, toast]);

  const openProject = useCallback(async () => {
    try {
      const dir = await api.app.chooseDirectory('open');
      if (!dir) return;
      setBusy(true);
      const ws = await api.app.openWorkspace(dir);
      const b = await api.app.bootstrap();
      settingsRef.current = b.settings;
      setSettings(b.settings);
      setWorkspaces(b.workspaces);
      setBridge(b.bridge);
      await hydrateWorkspace(ws, b);
      setTab('preview');
      toast('success', `Opened ${ws.name}`);
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setBusy(false);
    }
  }, [api, hydrateWorkspace, toast]);

  const openWorkspaceByPath = useCallback(async (path: string) => {
    try {
      setBusy(true);
      const ws = await api.app.openWorkspace(path);
      const b = await api.app.bootstrap();
      settingsRef.current = b.settings;
      setSettings(b.settings);
      setWorkspaces(b.workspaces);
      setBridge(b.bridge);
      await hydrateWorkspace(ws, b);
      setTab('preview');
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setBusy(false);
    }
  }, [api, hydrateWorkspace, toast]);

  const createProject = useCallback(async (name: string, parentDir: string, template: string): Promise<Workspace> => {
    const ws = await api.app.createProject({ name, parentDir, template: template as Parameters<typeof api.app.createProject>[0]['template'] });
    const b = await api.app.bootstrap();
    settingsRef.current = b.settings;
    setSettings(b.settings);
    setWorkspaces(b.workspaces);
    setBridge(b.bridge);
    await hydrateWorkspace(ws, b);
    setTab('preview');
    toast('success', `Created ${ws.name}`);
    return ws;
  }, [api, hydrateWorkspace, toast]);

  const closeProject = useCallback(async () => {
    try {
      await api.app.closeWorkspace();
      const b = await api.app.bootstrap();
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
      setActiveFile(null);
      setPreview(null);
      setPreviewCommands([]);
      setBridge(b.bridge);
      setMemory([]);
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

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
  }, [api, mergeCap, updateSettings]);

  const setProvider = useCallback(async (kind: ProviderKind) => {
    if (kind === settingsRef.current.provider) return;
    await updateSettings({ provider: kind });
  }, [updateSettings]);

  const probeSelectedModel = useCallback(async (kind?: ProviderKind, modelOverride?: string): Promise<ModelCapabilities | null> => {
    const activeKind = kind ?? settingsRef.current.provider;
    const model = modelOverride ?? settingsRef.current.providers[activeKind].model;
    if (!model) {
      toast('warning', 'Select a model first.');
      return null;
    }
    setProbeRunning(true);
    try {
      const cap = await api.providers.probeModel(activeKind, model);
      mergeCap(cap);
      if (capIsToolReady(cap)) toast('success', `${model} is verified for tool use.`);
      else if (cap.completionOk) toast('warning', `${model} can chat, but it is not verified for reliable tool use. Build mode stays off for it.`);
      else toast('error', cap.error ? `Model probe failed: ${cap.error}` : 'Model probe failed.');
      return cap;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    } finally {
      setProbeRunning(false);
    }
  }, [api, mergeCap, toast]);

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
    suppressAutoSelectRef.current = true;
    activeTaskRef.current = null;
    setActiveTaskId(null);
    setDetail(null);
  }, []);

  const sendTask = useCallback(async (goal: string, mode: TaskMode, attachments: Attachment[]) => {
    const ws = activeWsRef.current;
    if (!ws) throw new Error('Open a project first.');
    suppressAutoSelectRef.current = false;
    const result = await api.tasks.send({ taskId: activeTaskRef.current ?? undefined, workspaceId: ws.id, goal, mode, attachments });
    activeTaskRef.current = result.task.id;
    setActiveTaskId(result.task.id);
    setTasks((prev) => upsertTask(prev, result.task));
    const d = await api.tasks.get(result.task.id);
    setDetail(d);
  }, [api]);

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
      if (activeTaskRef.current === taskId) {
        activeTaskRef.current = null;
        setActiveTaskId(null);
        setDetail(null);
      }
    } catch (err) {
      toast('error', cleanError(err));
    }
  }, [api, toast]);

  const resolveApproval = useCallback(async (decision: 'approve' | 'deny') => {
    const approval = pendingApproval;
    if (!approval) return;
    setResolvingApproval(true);
    try {
      await api.tasks.resolveApproval({ approvalId: approval.id, decision, argsHash: approval.argsHash });
      setPendingApproval(null);
      if (decision === 'deny') toast('info', 'Denied. Nothing was executed.');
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
      setPreview(session);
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
      if (status) setPreview(status);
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
    const session = preview;
    if (session && ['starting', 'running'].includes(session.status)) await stopPreview();
  }, [preview, stopPreview, stopTask]);

  const choosePreviewCommand = useCallback((index: number) => {
    setPreviewCommandIndex(index);
  }, []);

  const openFile = useCallback(async (path: string, options?: { line?: number; switchTab?: boolean }) => {
    const ws = activeWsRef.current;
    if (!ws) return;
    try {
      let existing = tabsRef.current.find((t) => t.path === path);
      if (!existing) {
        const file: FileContent = await api.files.read(ws.id, path);
        if (file.binary) {
          toast('info', `${path} looks like a binary file and cannot be shown in the text editor.`);
          return;
        }
        existing = { path: file.path, content: file.content, savedContent: file.content, baseSha: file.sha256, dirty: false, externalChange: false };
        const next = [...tabsRef.current, existing];
        tabsRef.current = next;
        setOpenTabs(next);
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
    try {
      const saved = await api.files.write(ws.id, tabItem.path, tabItem.content, tabItem.baseSha);
      setOpenTabs((prev) => prev.map((t) => (t.path === tabItem.path ? { ...t, content: saved.content, savedContent: saved.content, baseSha: saved.sha256, dirty: false, externalChange: false } : t)));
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
    try {
      const file = await api.files.read(ws.id, path);
      setOpenTabs((prev) => prev.map((t) => (t.path === path ? { path: file.path, content: file.content, savedContent: file.content, baseSha: file.sha256, dirty: false, externalChange: false } : t)));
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

  const finishOnboarding = useCallback(async () => {
    await updateSettings({ onboardingComplete: true });
    _setOnboardingOpen(false);
  }, [updateSettings]);

  const currentProvider = settings.provider;
  const currentModel = settings.providers[currentProvider].model;
  const currentCap = useMemo(() => caps.find((c) => c.provider === currentProvider && c.model === currentModel) ?? null, [caps, currentProvider, currentModel]);
  const runningTask = Boolean(detail && ['inspecting', 'planning', 'executing', 'waiting_for_approval', 'running_checks', 'reconnecting'].includes(detail.task.state));
  const hasPendingApproval = Boolean(pendingApproval);

  return {
    api, ready, startupError, settings, workspaces, workspace, tasks, activeTaskId, detail, tree, gitStatus, changes, memory, bridge,
    providerStatuses, models, caps, providerBusy, probeRunning, toolchains, appVersion, dataDir, tab, openTabs, activeFile, pendingReveal,
    preview, previewCommands, previewCommandIndex, rollbackNotice, rollingBack, pendingApproval, resolvingApproval, toasts, busy,
    settingsOpen, settingsTab, onboardingOpen, newProjectOpen, currentProvider, currentModel, currentCap, runningTask, hasPendingApproval,
    setters: {
      setTab, setActiveFile, setSettingsOpen: _setSettingsOpen, setSettingsTab, setOnboardingOpen: _setOnboardingOpen, setNewProjectOpen: _setNewProjectOpen, setPendingReveal, setPreviewCommandIndex: choosePreviewCommand,
      setPendingApproval, setRollbackNotice,
    },
    actions: {
      toast, dismissToast, openProject, openWorkspaceByPath, createProject, closeProject, refreshWorkspaceTree, updateSettings, selectModel, setProvider,
      probeSelectedModel, testProvider, refreshProvider, selectTask, newTask, sendTask, pauseTask, stopTask, resumeTask, reconcileTask, removeTask,
      resolveApproval, runProject, stopPreview, stopActive, openFile, updateBuffer, saveFile, reloadTab, closeTab, createEntry, renameEntry, deleteEntry,
      attachActiveFile, attachImage, rollbackPatch, retryBridge, addMemory, updateMemory, removeMemory, finishOnboarding,
    },
  };
}
export type Controller = ReturnType<typeof useController>;

