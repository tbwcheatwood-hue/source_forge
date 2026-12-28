import { Component, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Code2, FlaskConical, GitCompareArrows, Globe2, LoaderCircle, Pencil, RefreshCw, Terminal as TerminalIcon, Trash2 } from 'lucide-react';
import { TopBar } from './components/TopBar';
import { WorkspaceSidebar, Rail } from './components/Sidebar';
import { PreviewPanel } from './components/PreviewPanel';
import { CodePanel } from './components/CodePanel';
import { ChangesPanel } from './components/ChangesPanel';
import { TerminalPanel } from './components/TerminalPanel';
import { ConversationPanel } from './components/ConversationPanel';
import { CommandPalette } from './components/CommandPalette';
import { useDialogFocus } from './components/useDialogFocus';
import { useController, type Controller, type MainTab } from './state/useController';

import type { AppSettings, MemoryEntry, ProviderConfig, ProviderKind, Workspace } from '../shared/contracts';
import { DEFAULT_SETTINGS, providerLabel, SUPPORTED_OPERATIONS } from '../shared/defaults';
import { capIsToolReady, capLabel, cleanError } from './lib';

interface AppProps {
  controller: Controller;
}

const MAIN_TABS: { id: MainTab; label: string; Icon: typeof Globe2 }[] = [
  { id: 'preview', label: 'Preview', Icon: Globe2 },
  { id: 'code', label: 'Code', Icon: Code2 },
  { id: 'changes', label: 'Changes', Icon: GitCompareArrows },
  { id: 'terminal', label: 'Terminal', Icon: TerminalIcon },
];

export function App({ controller }: AppProps) {
  const { settings, workspace, tab, activeFile, pendingReveal, changes, gitStatus, memory, bridge, toasts, settingsOpen, onboardingOpen, newProjectOpen, paletteOpen, runningTask, hasPendingApproval } = controller;
  const { setTab, setSettingsOpen, setOnboardingOpen, setNewProjectOpen, setPaletteOpen, setPendingReveal, setPendingApproval } = controller.setters;
  const { toast, openFile, createEntry, renameEntry, deleteEntry, attachActiveFile, attachImage, rollbackPatch, retryBridge, addMemory, updateMemory, removeMemory, resolveApproval, runProject, stopPreview } = controller.actions;

  const themeMode = settings.appearance?.theme ?? 'dark';
  const [systemDark, setSystemDark] = useState(() => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true));
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [focusSignal, setFocusSignal] = useState(0);
  const theme: 'dark' | 'light' = themeMode === 'system' ? (systemDark ? 'dark' : 'light') : themeMode;

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleNativeThemeChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handleNativeThemeChange);
    return () => mq.removeEventListener('change', handleNativeThemeChange);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPaletteOpen]);

  useEffect(() => {
    if (!workspace) return;
    void controller.actions.refreshWorkspaceTree();
  }, [workspace]);

  useEffect(() => {
    if (!pendingReveal) return;
    if (activeFile !== pendingReveal.path) {
      void openFile(pendingReveal.path, { line: pendingReveal.line, switchTab: true });
      return;
    }
    setPendingReveal(null);
  }, [pendingReveal, activeFile, openFile, setPendingReveal]);

  useEffect(() => {
    if (!bridge.state || bridge.state === 'disconnected') return;
    toast('info', `Bridge: ${bridge.serverName ?? 'connected'} · ${bridge.toolCount} tools · ${bridge.readOnly ? 'read-only' : 'write allowed'}`);
  }, [bridge.state, bridge.serverName, bridge.toolCount, bridge.readOnly, toast]);

  const dirtyCount = controller.openTabs.filter((t) => t.dirty).length;
  const bridgeDot = bridge.state === 'connected' ? '' : bridge.state === 'connecting' ? 'warn' : 'off';

  return (
    <div className="app">
      <TopBar ctrl={controller} />
      <div className={`workbench ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        <Rail
          ctrl={controller}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onQuickSearch={() => { setSidebarCollapsed(false); setFocusSignal((v) => v + 1); }}
        />
        {!sidebarCollapsed && <WorkspaceSidebar ctrl={controller} focusSignal={focusSignal} />}
        <main className="main">
          <nav className="tabs" role="tablist" aria-label="Main panels">
            {MAIN_TABS.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={`tab ${tab === id ? 'active' : ''}`}
                onClick={() => setTab(id)}
              >
                <Icon size={14} />{label}
                {id === 'code' && dirtyCount > 0 && <span className="tab-badge warn">{dirtyCount}</span>}
              </button>
            ))}
          </nav>
          <div className="main-body">
            <section className={`panel ${tab === 'preview' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Preview">
              <PanelBoundary label="Preview"><PreviewPanel key={workspace?.id ?? 'none'} ctrl={controller} active={tab === 'preview'} /></PanelBoundary>
            </section>
            <section className={`panel ${tab === 'code' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Code">
              <PanelBoundary label="Code"><CodePanel ctrl={controller} active={tab === 'code'} theme={theme} /></PanelBoundary>
            </section>
            <section className={`panel ${tab === 'changes' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Changes">
              <PanelBoundary label="Changes"><ChangesPanel ctrl={controller} active={tab === 'changes'} /></PanelBoundary>
            </section>
            <section className={`panel ${tab === 'terminal' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Terminal">
              <PanelBoundary label="Terminal"><TerminalPanel key={workspace?.id ?? 'none'} ctrl={controller} active={tab === 'terminal'} theme={theme} /></PanelBoundary>
            </section>
          </div>
        </main>
        <PanelBoundary label="The conversation" className="agent-boundary"><ConversationPanel ctrl={controller} /></PanelBoundary>
      </div>
      <aside className="toast-stack" aria-live="polite" aria-atomic="true">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.level}`} role="alert">
            <span>{t.message}</span>
            <button type="button" className="toast-close" onClick={() => controller.actions.dismissToast(t.id)} aria-label="Dismiss">×</button>
          </div>
        ))}
      </aside>
      {paletteOpen && <CommandPalette ctrl={controller} onClose={() => setPaletteOpen(false)} />}
      {settingsOpen && <SettingsModal ctrl={controller} onClose={() => setSettingsOpen(false)} />}
      {onboardingOpen && <OnboardingModal ctrl={controller} onClose={() => setOnboardingOpen(false)} />}
      {newProjectOpen && <NewProjectModal ctrl={controller} onClose={() => setNewProjectOpen(false)} onCreate={(name, template) => { setNewProjectOpen(false); void controller.actions.createProject(name, workspace?.path ?? '', template); }} />}
      {hasPendingApproval && <ApprovalModal ctrl={controller} onDismiss={() => setPendingApproval(null)} onApprove={() => resolveApproval('approve')} onApproveSession={() => resolveApproval('approve', true)} onDeny={() => resolveApproval('deny')} />}
      <div className="statusbar">
        <div className="status-group">
          <span className="status-item"><span className={`status-dot ${bridgeDot}`} />Bridge {bridge.state === 'connected' ? 'connected' : bridge.state}</span>
          <span className="status-item">Model {controller.currentModel || 'none'}{bridge.toolCount > 0 ? ' · tool-capable' : ''}</span>
        </div>
        <span className="status-meta">{theme} · project {workspace ? workspace.name : 'none'}</span>
      </div>
    </div>
  );
}

class PanelBoundary extends Component<{ label: string; className?: string; children: ReactNode }, { error: string | null }> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.error) {
      return (
        <div className={`panel-boundary-fallback ${this.props.className ?? ''}`} role="alert">
          <strong>{this.props.label} stopped rendering.</strong>
          <span>{this.state.error}</span>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => this.setState({ error: null })}>Reload panel</button>
        </div>
      );
    }
    return this.props.children;
  }
}

const MEMORY_KINDS: MemoryEntry['kind'][] = ['note', 'decision', 'pattern', 'command', 'fix', 'limitation', 'rule'];

type ProviderDraft = ProviderConfig;

function stripSecret(cfg: ProviderDraft, previous: ProviderConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    baseUrl: cfg.baseUrl.trim(),
    model: cfg.model.trim(),
    contextTokens: Number(cfg.contextTokens),
    temperature: Number(cfg.temperature),
    supportsVision: Boolean(cfg.supportsVision),
  };
  // '***' means the main process holds a saved key. Keep it unless the operator types a new one.
  if (cfg.apiKey !== '***' && cfg.apiKey !== previous.apiKey) out.apiKey = cfg.apiKey;
  return out;
}

function SettingsModal({ ctrl, onClose }: { ctrl: Controller; onClose: () => void }) {
  const { settingsTab, providerStatuses, models, providerBusy, probeRunning, bridge, toolchains, memory, workspace, appVersion, dataDir, caps, mcpControl, proposals } = ctrl;
  const { setSettingsTab } = ctrl.setters;
  const { updateSettings, refreshProvider, probeSelectedModel, retryBridge, addMemory, updateMemory, removeMemory, toast, refreshMcpControl, toggleMcpTool, trustProjectMcp, acceptProposal, dismissProposal } = ctrl.actions;
  const [draft, setDraft] = useState<AppSettings>(() => JSON.parse(JSON.stringify(ctrl.settings)) as AppSettings);
  const [providerKind, setProviderKind] = useState<ProviderKind>(ctrl.currentProvider);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [memForm, setMemForm] = useState<{ id: string | null; kind: MemoryEntry['kind']; title: string; content: string }>({ id: null, kind: 'note', title: '', content: '' });
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);

  useEffect(() => {
    if (!dirty) setDraft(JSON.parse(JSON.stringify(ctrl.settings)) as AppSettings);
  }, [ctrl.settings, dirty]);

  useEffect(() => {
    if (settingsTab === 'models' && !dirty) void refreshProvider(providerKind);
    if (settingsTab === 'bridge' && workspace) void refreshMcpControl();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsTab, providerKind, workspace?.id]);

  const mutate = (fn: (next: AppSettings) => void) => {
    setDraft((prev) => {
      const next = JSON.parse(JSON.stringify(prev)) as AppSettings;
      fn(next);
      return next;
    });
    setDirty(true);
  };

  const save = async (silent = false): Promise<AppSettings | null> => {
    setSaving(true);
    try {
      const patch: Record<string, unknown> = {
        provider: draft.provider,
        providers: {
          lmstudio: stripSecret(draft.providers.lmstudio, ctrl.settings.providers.lmstudio),
          temuborg: stripSecret(draft.providers.temuborg, ctrl.settings.providers.temuborg),
        },
        bridge: { ...draft.bridge, allowedOperations: [...draft.bridge.allowedOperations] },
        agent: { ...draft.agent },
        subagents: { ...(draft.subagents ?? DEFAULT_SETTINGS.subagents) },
        appearance: { ...draft.appearance },
        visionEnabled: Boolean(draft.visionEnabled),
      };
      const next = await updateSettings(patch);
      setDraft(JSON.parse(JSON.stringify(next)) as AppSettings);
      setDirty(false);
      if (!silent) toast('success', 'Settings saved.');
      // updateSettings already refreshes the active provider; refresh any other provider whose connection fields changed.
      for (const kind of ['lmstudio', 'temuborg'] as ProviderKind[]) {
        if (kind === next.provider) continue;
        const a = ctrl.settings.providers[kind];
        const b = draft.providers[kind];
        if (a.baseUrl !== b.baseUrl.trim() || a.apiKey !== (b.apiKey === '***' ? a.apiKey : b.apiKey) || a.model !== b.model.trim()) {
          await refreshProvider(kind, b.model.trim() || undefined);
        }
      }
      return next;
    } catch (err) {
      toast('error', cleanError(err));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const testAndRefresh = async (kind: ProviderKind) => {
    const saved = dirty ? await save(true) : ctrl.settings;
    if (!saved) return;
    await refreshProvider(kind, saved.providers[kind].model.trim() || undefined);
  };

  const testModel = async (kind: ProviderKind) => {
    if (!draft.providers[kind].model.trim()) { toast('warning', 'Select a model first.'); return; }
    const saved = dirty ? await save(true) : ctrl.settings;
    if (!saved) return;
    await probeSelectedModel(kind, saved.providers[kind].model.trim());
  };

  const submitMemory = async () => {
    const title = memForm.title.trim();
    const content = memForm.content.trim();
    if (!title || !content) { toast('warning', 'Memory needs a title and content.'); return; }
    if (memForm.id) await updateMemory(memForm.id, { kind: memForm.kind, title, content });
    else await addMemory({ kind: memForm.kind, title, content });
    setMemForm({ id: null, kind: 'note', title: '', content: '' });
  };

  const cfg = draft.providers[providerKind];
  const status = providerStatuses[providerKind];
  const busy = providerBusy[providerKind];
  const modelList = models[providerKind] ?? [];
  const modelIds = Array.from(new Set([...(cfg.model ? [cfg.model] : []), ...modelList.map((m) => m.id)]));
  const cap = caps.find((c) => c.provider === providerKind && c.model === cfg.model);
  const activeCap = caps.find((c) => c.provider === draft.provider && c.model === draft.providers[draft.provider].model);
  const activeCapLabel = capLabel(activeCap);
  const activeCapReady = capIsToolReady(activeCap);
  const bridgeOk = bridge.state === 'connected';

  return (
    <div className="modal-backdrop" ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Settings" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal settings-modal">
        <header className="modal-head">
          <h2>Settings</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </header>
        <nav className="modal-tabs">
          {(['models', 'bridge', 'permissions', 'memory', 'toolchains', 'appearance', 'limits', 'about'] as const).map((t) => (
            <button key={t} type="button" className={`modal-tab ${settingsTab === t ? 'active' : ''}`} onClick={() => setSettingsTab(t)}>{t === 'limits' ? 'agent' : t}</button>
          ))}
        </nav>
        <div className="modal-body">
          {settingsTab === 'models' && (
            <div className="settings-section">
              <div className="provider-switch" role="tablist" aria-label="Provider">
                {(['lmstudio', 'temuborg'] as ProviderKind[]).map((kind) => (
                  <button key={kind} type="button" role="tab" aria-selected={providerKind === kind} className={`provider-tab ${providerKind === kind ? 'active' : ''}`} onClick={() => setProviderKind(kind)}>
                    {providerLabel(kind)}
                    {draft.provider === kind && <span className="mini-tag good">active</span>}
                  </button>
                ))}
              </div>
              <div className="settings-card">
                <div className="settings-status">
                  <span className={`dot ${busy ? 'warn' : status?.ok ? 'ok' : 'off'}`} />
                  <strong>{providerLabel(providerKind)}</strong>
                  <span>{busy ? 'Checking…' : status ? (status.ok ? 'Connected' : status.reachable ? 'Endpoint reachable, error' : 'Offline') : 'Not checked'}</span>
                  {status?.endpoint && <span className="mono muted">{status.endpoint}</span>}
                  {status?.latencyMs !== null && status?.latencyMs !== undefined && <span className="muted">{status.latencyMs} ms</span>}
                </div>
                {status?.error && <div className="form-error">{status.error}</div>}
                {status?.detail && !status.error && <div className="settings-note">{status.detail}</div>}
                <label className="field-col">
                  <span>Endpoint URL</span>
                  <input className="mono" type="text" value={cfg.baseUrl} spellCheck={false} placeholder="http://127.0.0.1:1234/v1" onChange={(e) => mutate((d) => { d.providers[providerKind].baseUrl = e.target.value; })} />
                </label>
                <label className="field-col">
                  <span>API key</span>
                  <input type="password" value={cfg.apiKey} autoComplete="off" placeholder={ctrl.settings.providers[providerKind].apiKey === '***' ? 'Key saved — type to replace' : 'Optional for local endpoints'} onChange={(e) => mutate((d) => { d.providers[providerKind].apiKey = e.target.value; })} />
                </label>
                <label className="field-col">
                  <span>Model</span>
                  <select value={cfg.model} onChange={(e) => mutate((d) => { d.providers[providerKind].model = e.target.value; })}>
                    <option value="">Select a model…</option>
                    {modelIds.map((id) => {
                      const info = modelList.find((m) => m.id === id);
                      return <option key={id} value={id}>{id}{info?.state ? ` (${info.state})` : ''}{info?.type === 'vlm' ? ' · vision' : ''}</option>;
                    })}
                  </select>
                </label>
                {!busy && modelList.length === 0 && (
                  <div className="settings-note">
                    {status?.error ? 'The model list could not be loaded. Fix the endpoint or start the server, then press Refresh models.' : 'No models were listed by this endpoint yet. Load a model or press Refresh models.'}
                  </div>
                )}
                <div className="settings-actions">
                  <button type="button" className="btn btn-small btn-secondary" disabled={saving || busy} onClick={() => void testAndRefresh(providerKind)}>
                    <RefreshCw size={14} className={busy ? 'spin' : ''} /> Refresh models
                  </button>
                  <button type="button" className="btn btn-small btn-secondary" disabled={saving || probeRunning || !cfg.model} onClick={() => void testModel(providerKind)}>
                    {probeRunning ? <LoaderCircle size={14} className="spin" /> : <FlaskConical size={14} />} {probeRunning ? 'Testing model…' : 'Test selected model'}
                  </button>
                  {draft.provider !== providerKind && (
                    <button type="button" className="btn btn-small btn-primary" onClick={() => mutate((d) => { d.provider = providerKind; })}>Use as active provider</button>
                  )}
                </div>
              </div>
              <div className="settings-card">
                <h4>Model options</h4>
                <div className="settings-grid-2">
                  <label className="field-col">
                    <span>Temperature (0 – 1.5)</span>
                    <input type="number" min={0} max={1.5} step={0.1} value={cfg.temperature} onChange={(e) => mutate((d) => { d.providers[providerKind].temperature = Number(e.target.value); })} />
                  </label>
                  <label className="field-col">
                    <span>Context tokens (2048 – 131072)</span>
                    <input type="number" min={2048} max={131072} step={1024} value={cfg.contextTokens} onChange={(e) => mutate((d) => { d.providers[providerKind].contextTokens = Number(e.target.value); })} />
                  </label>
                </div>
                <label className="check-row">
                  <input type="checkbox" checked={cfg.supportsVision} onChange={(e) => mutate((d) => { d.providers[providerKind].supportsVision = e.target.checked; })} />
                  <span>This model accepts images (vision). Vision is used only if the global vision setting is on.</span>
                </label>
                {cap && (
                  <div className="cap-summary">
                    <span className={`cap-chip ${capIsToolReady(cap) ? 'good' : cap.checked ? 'warn' : ''}`}>{capLabel(cap)}</span>
                    {cap.verifiedAt && <span className="muted small">Tested {new Date(cap.verifiedAt).toLocaleString()}</span>}
                    {cap.steps.length > 0 && (
                      <ul className="cap-steps">
                        {cap.steps.map((s, i) => (
                          <li key={i} className={s.ok ? 'ok' : 'err'}><span>{s.ok ? '✓' : '✕'} {s.name}</span><span className="muted">{s.detail}</span></li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {settingsTab === 'bridge' && (
            <div className="settings-section">
              <div className="settings-card">
                <div className="settings-status">
                  <span className={`dot ${bridgeOk ? 'ok' : bridge.state === 'connecting' ? 'warn' : 'off'}`} />
                  <strong>Tim's MCP Bridge</strong>
                  <span>{bridge.state === 'connected' ? (bridge.readOnly ? 'Connected · read-only' : 'Connected · write allowed') : bridge.state === 'connecting' ? 'Connecting…' : bridge.state === 'error' ? 'Error' : 'Offline'}</span>
                </div>
                {bridge.error && <div className="form-error">{bridge.error}</div>}
                <dl className="info-grid">
                  <dt>Server</dt><dd>{bridge.serverName ?? '—'}{bridge.serverVersion ? ` v${bridge.serverVersion}` : ''}</dd>
                  <dt>Protocol</dt><dd className="mono">{bridge.protocolVersion ?? '—'}</dd>
                  <dt>Tools</dt><dd>{bridge.toolCount}{bridge.writeTools.length > 0 ? ` · ${bridge.writeTools.length} write` : ''}</dd>
                  <dt>Coding mode</dt><dd>{bridge.codingMode === null ? '—' : bridge.codingMode ? 'On' : 'Off'}{bridge.killSwitch ? ' · kill switch engaged' : ''}</dd>
                  <dt>Sandbox</dt><dd>{bridge.sandbox ?? '—'}</dd>
                  <dt>Checked</dt><dd>{bridge.checkedAt ? new Date(bridge.checkedAt).toLocaleTimeString() : '—'}</dd>
                </dl>
                <div className="settings-actions">
                  <button type="button" className="btn btn-small btn-secondary" onClick={() => void retryBridge()} disabled={!workspace || bridge.state === 'connecting'}>
                    <RefreshCw size={14} className={bridge.state === 'connecting' ? 'spin' : ''} /> Reconnect
                  </button>
                  {!workspace && <span className="muted small">Open a project to connect the Bridge.</span>}
                </div>
                {bridge.writeTools.length > 0 && (
                  <div className="settings-note">Write tools reported by the Bridge: <span className="mono">{bridge.writeTools.join(', ')}</span></div>
                )}
              </div>
              <div className="settings-card">
                <h4>Bridge connection</h4>
                <label className="field-col">
                  <span>Bridge command</span>
                  <input className="mono" type="text" value={draft.bridge.command} spellCheck={false} placeholder="~/.local/bin/tim-mcp-bridge" onChange={(e) => mutate((d) => { d.bridge.command = e.target.value; })} />
                </label>
                <label className="check-row">
                  <input type="checkbox" checked={draft.bridge.writeEnabled} onChange={(e) => mutate((d) => { d.bridge.writeEnabled = e.target.checked; })} />
                  <span>Allow Bridge write tools. File edits and checks still pause for your approval.</span>
                </label>
                <div>
                  <div className="field-label">Allowed project operations</div>
                  <div className="ops-grid">
                    {SUPPORTED_OPERATIONS.map((op) => (
                      <label key={op} className="check-row">
                        <input
                          type="checkbox"
                          checked={draft.bridge.allowedOperations.includes(op)}
                          onChange={(e) => mutate((d) => {
                            const set = new Set(d.bridge.allowedOperations);
                            if (e.target.checked) set.add(op); else set.delete(op);
                            d.bridge.allowedOperations = Array.from(set);
                          })}
                        />
                        <span className="mono">{op}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="settings-note">Bridge changes reconnect automatically when you save.</div>
              </div>
              {workspace && (
                <div className="settings-card">
                  <h4>MCP servers and tools</h4>
                  <div className="settings-note">Disable MCP tools this project does not need. Disabled tools are hidden from the model and from search_tools. Settings apply to this project only.</div>
                  {mcpControl?.config.needsTrust && (
                    <div className="banner amber">
                      <AlertTriangle size={15} />
                      <div><strong>Workspace MCP config needs trust</strong><span>This project has a local MCP config with stdio servers. Trust it before the Bridge starts those servers.</span></div>
                      <button type="button" className="btn btn-small btn-secondary" onClick={() => void trustProjectMcp()}>Trust config</button>
                    </div>
                  )}
                  {mcpControl?.config.servers.length ? (
                    <div className="settings-list">
                      {mcpControl.config.servers.map((s) => (
                        <div key={s.name} className="settings-row">
                          <span className="mini-tag">{s.type}</span>
                          <div className="settings-row-main">
                            <div className="settings-row-title">{s.name}</div>
                            <div className="settings-row-sub">Config source: {mcpControl.config.source} · {mcpControl.config.trusted ? 'trusted' : mcpControl.config.needsTrust ? 'not trusted yet' : 'no stdio servers'}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="settings-note">No MCP servers are listed in .mcp.json or the user MCP config.</div>
                  )}
                  {mcpControl && mcpControl.tools.length > 0 ? (
                    <div className="settings-list">
                      {mcpControl.tools.map((tool) => (
                        <label key={tool.name} className="settings-row mcp-tool-row">
                          <input type="checkbox" checked={tool.enabled} onChange={(e) => void toggleMcpTool(tool.name, e.target.checked)} />
                          <div className="settings-row-main">
                            <div className="settings-row-title mono">{tool.name}</div>
                            <div className="settings-row-sub">{tool.description}</div>
                          </div>
                          <span className={`mini-tag ${tool.readOnly ? 'good' : ''}`}>{tool.readOnly ? 'read-only' : 'can change data'}</span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <div className="settings-note">No Bridge MCP tools are connected right now. Reconnect the Bridge to list them.</div>
                  )}
                </div>
              )}
            </div>
          )}

          {settingsTab === 'permissions' && (
            <div className="settings-section">
              <div className="settings-card">
                <h4>Approval rules</h4>
                <ul className="rule-list">
                  <li>Every agent file write asks for your approval with the exact diff first.</li>
                  <li>Every check or command the agent asks the Bridge to run asks for your approval with the exact command.</li>
                  <li>The agent never gets an unrestricted remote shell. Terminal tabs are shells that only you type into.</li>
                  <li>Rollback restores only the files of one patch, and only when they still match its after-hashes.</li>
                  <li>If Source Forge stops while a tool call is running, it marks the task “outcome unknown” and does not retry on its own.</li>
                </ul>
              </div>
              <div className="settings-card">
                <h4>Current capabilities</h4>
                <dl className="info-grid">
                  <dt>Provider</dt><dd>{providerLabel(draft.provider)} · {draft.providers[draft.provider].model || 'no model selected'}</dd>
                  <dt>Model tools</dt><dd>{activeCapLabel}{activeCapReady ? '' : ' (Build mode stays off until a probe verifies the full Build tool set)'}</dd>
                  <dt>Bridge access</dt><dd>{bridgeOk ? (bridge.readOnly ? 'Read-only' : 'Write enabled, every action needs approval') : 'Not connected'}</dd>
                  <dt>Allowed operations</dt><dd className="mono">{draft.bridge.allowedOperations.length ? draft.bridge.allowedOperations.join(', ') : 'none'}</dd>
                  <dt>Vision</dt><dd>{draft.visionEnabled ? 'Images can be attached when the model supports vision' : 'Images are never sent'}</dd>
                </dl>
              </div>
            </div>
          )}

          {settingsTab === 'memory' && (
            <div className="settings-section">
              {!workspace ? (
                <div className="settings-note">Open a project to manage its memory entries.</div>
              ) : (
                <>
                  {proposals.length > 0 && (
                    <div className="settings-card">
                      <h4>Memory suggestions ({proposals.length})</h4>
                      <div className="settings-note">Suggested after completed tasks. Add one to project memory or dismiss it. Nothing is saved without your choice.</div>
                      <div className="settings-list">
                        {proposals.map((p) => (
                          <div key={p.id} className="settings-row">
                            <span className="mini-tag">{p.kind}</span>
                            <div className="settings-row-main">
                              <div className="settings-row-title">{p.title}</div>
                              <div className="settings-row-sub">{p.content}</div>
                            </div>
                            <button type="button" className="btn btn-small btn-primary" onClick={() => void acceptProposal(p.id)}><CheckCircle2 size={13} /> Add</button>
                            <button type="button" className="btn btn-small btn-secondary" onClick={() => void dismissProposal(p.id)}>Dismiss</button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="settings-card">
                    <h4>{memForm.id ? 'Edit memory entry' : 'Add memory entry'}</h4>
                    <div className="settings-grid-2">
                      <label className="field-col">
                        <span>Kind</span>
                        <select value={memForm.kind} onChange={(e) => setMemForm({ ...memForm, kind: e.target.value as MemoryEntry['kind'] })}>
                          {MEMORY_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                        </select>
                      </label>
                      <label className="field-col">
                        <span>Title</span>
                        <input type="text" value={memForm.title} onChange={(e) => setMemForm({ ...memForm, title: e.target.value })} placeholder="Short title" />
                      </label>
                    </div>
                    <label className="field-col">
                      <span>Content</span>
                      <textarea rows={3} value={memForm.content} onChange={(e) => setMemForm({ ...memForm, content: e.target.value })} placeholder="Project fact, decision, command or rule the agent should know." />
                    </label>
                    <div className="settings-actions">
                      <button type="button" className="btn btn-small btn-primary" onClick={() => void submitMemory()} disabled={!memForm.title.trim() || !memForm.content.trim()}>
                        {memForm.id ? 'Save entry' : 'Add entry'}
                      </button>
                      {memForm.id && <button type="button" className="btn btn-small btn-secondary" onClick={() => setMemForm({ id: null, kind: 'note', title: '', content: '' })}>Cancel edit</button>}
                    </div>
                  </div>
                  <div className="settings-card">
                    <h4>Project memory ({memory.length})</h4>
                    {memory.length === 0 && <div className="settings-note">No memory entries for this project yet.</div>}
                    <div className="settings-list">
                      {memory.map((m) => (
                        <div key={m.id} className="settings-row">
                          <span className="mini-tag">{m.kind}</span>
                          <div className="settings-row-main">
                            <div className="settings-row-title">{m.title}</div>
                            <div className="settings-row-sub">{m.content}</div>
                          </div>
                          <button type="button" className="icon-btn small" title="Edit entry" onClick={() => setMemForm({ id: m.id, kind: m.kind, title: m.title, content: m.content })}><Pencil size={14} /></button>
                          <button type="button" className="icon-btn small" title="Delete entry" onClick={() => void removeMemory(m.id)}><Trash2 size={14} /></button>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {settingsTab === 'toolchains' && (
            <div className="settings-section">
              <div className="settings-note">Detected by real version probes at startup. The Bridge still validates each project operation before it runs.</div>
              <div className="settings-list">
                {toolchains.map((tc) => (
                  <div key={tc.id} className="settings-row">
                    <span className={`dot ${tc.installed ? 'ok' : 'off'}`} />
                    <div className="settings-row-main">
                      <div className="settings-row-title">{tc.name}{tc.version ? <span className="muted small mono"> · {tc.version}</span> : null}</div>
                      <div className="settings-row-sub">{tc.operations.join(', ')}</div>
                    </div>
                    <span className={`mini-tag ${tc.installed ? 'good' : ''}`}>{tc.installed ? 'Available' : 'Missing'}</span>
                  </div>
                ))}
                {toolchains.length === 0 && <div className="settings-note">No toolchain results were loaded.</div>}
              </div>
            </div>
          )}

          {settingsTab === 'appearance' && (
            <div className="settings-section">
              <div className="settings-card">
                <h4>Appearance</h4>
                <label className="field-col">
                  <span>Theme</span>
                  <select value={draft.appearance.theme} onChange={(e) => mutate((d) => { d.appearance.theme = e.target.value as AppSettings['appearance']['theme']; })}>
                    <option value="dark">Dark</option>
                    <option value="light">Light</option>
                    <option value="system">System</option>
                  </select>
                </label>
                <label className="check-row">
                  <input type="checkbox" checked={draft.visionEnabled} onChange={(e) => mutate((d) => { d.visionEnabled = e.target.checked; })} />
                  <span>Allow image attachments. Images are sent only when this is on and the selected model reports vision support.</span>
                </label>
              </div>
            </div>
          )}

          {settingsTab === 'limits' && (
            <div className="settings-section">
              <div className="settings-card">
                <h4>Agent limits</h4>
                <div className="settings-grid-2">
                  <label className="field-col">
                    <span>Max iterations (1 – 30)</span>
                    <input type="number" min={1} max={30} value={draft.agent.maxIterations} onChange={(e) => mutate((d) => { d.agent.maxIterations = Number(e.target.value); })} />
                  </label>
                  <label className="field-col">
                    <span>Max minutes (1 – 60)</span>
                    <input type="number" min={1} max={60} value={draft.agent.maxMinutes} onChange={(e) => mutate((d) => { d.agent.maxMinutes = Number(e.target.value); })} />
                  </label>
                  <label className="field-col">
                    <span>Max tool calls (1 – 100)</span>
                    <input type="number" min={1} max={100} value={draft.agent.maxToolCalls} onChange={(e) => mutate((d) => { d.agent.maxToolCalls = Number(e.target.value); })} />
                  </label>
                  <label className="field-col">
                    <span>Max output tokens (256 – 16384)</span>
                    <input type="number" min={256} max={16384} step={256} value={draft.agent.maxOutputTokens} onChange={(e) => mutate((d) => { d.agent.maxOutputTokens = Number(e.target.value); })} />
                  </label>
                </div>
                <div className="settings-note">These limits bound each agent task. Out-of-range values are clamped when saved.</div>
              </div>
              <div className="settings-card">
                <h4>SUBAGENTS</h4>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={draft.subagents?.enabled ?? false}
                    onChange={(e) => mutate((d) => { d.subagents = { ...(d.subagents ?? DEFAULT_SETTINGS.subagents), enabled: e.target.checked }; })}
                  />
                  <span>Enable specialist agents <strong>{draft.subagents?.enabled ? 'ON' : 'OFF'}</strong></span>
                </label>
                <div className="settings-note">Allow the primary coding agent to delegate research, code inspection, and verification to specialist helpers using your local AI provider. When OFF, Source Forge runs one autonomous coding agent and does not send run_subagent to the model.</div>
                <details className="settings-advanced">
                  <summary>Advanced controls</summary>
                  <div className="settings-grid-2">
                    <label className="field-col">
                      <span>Max concurrent helpers (1 – 3)</span>
                      <input
                        type="number"
                        min={1}
                        max={3}
                        value={draft.subagents?.maxConcurrent ?? 1}
                        onChange={(e) => mutate((d) => { d.subagents = { ...(d.subagents ?? DEFAULT_SETTINGS.subagents), maxConcurrent: Number(e.target.value) }; })}
                      />
                    </label>
                    <label className="field-col">
                      <span>Max steps per helper (1 – 8)</span>
                      <input
                        type="number"
                        min={1}
                        max={8}
                        value={draft.subagents?.maxSteps ?? 6}
                        onChange={(e) => mutate((d) => { d.subagents = { ...(d.subagents ?? DEFAULT_SETTINGS.subagents), maxSteps: Number(e.target.value) }; })}
                      />
                    </label>
                    <label className="field-col">
                      <span>Timeout per helper (ms, 5000 – 600000)</span>
                      <input
                        type="number"
                        min={5000}
                        max={600000}
                        step={5000}
                        value={draft.subagents?.timeoutMs ?? 90000}
                        onChange={(e) => mutate((d) => { d.subagents = { ...(d.subagents ?? DEFAULT_SETTINGS.subagents), timeoutMs: Number(e.target.value) }; })}
                      />
                    </label>
                    <label className="field-col">
                      <span>Result budget tokens (200 – 4000)</span>
                      <input
                        type="number"
                        min={200}
                        max={4000}
                        step={100}
                        value={draft.subagents?.returnBudgetTokens ?? 700}
                        onChange={(e) => mutate((d) => { d.subagents = { ...(d.subagents ?? DEFAULT_SETTINGS.subagents), returnBudgetTokens: Number(e.target.value) }; })}
                      />
                    </label>
                  </div>
                </details>
                <div className="settings-note">Helpers run read-only and never write files or open approvals. Default concurrency 1 keeps a single local model from using parallel GPU slots.</div>
              </div>
            </div>
          )}

          {settingsTab === 'about' && (
            <div className="settings-section">
              <div className="settings-card">
                <h4>About Source Forge</h4>
                <dl className="info-grid">
                  <dt>Version</dt><dd className="mono">v{appVersion}</dd>
                  <dt>Description</dt><dd>Local-first desktop coding studio. Connects to LM Studio or Temu Borg for inference and to Tim's MCP Bridge for project tools.</dd>
                  <dt>Data folder</dt><dd className="mono">{dataDir || '—'}</dd>
                  <dt>Active provider</dt><dd>{providerLabel(draft.provider)}</dd>
                  <dt>Project</dt><dd>{workspace ? `${workspace.name} · ${workspace.path}` : 'none'}</dd>
                </dl>
              </div>
            </div>
          )}
        </div>
        <footer className="modal-foot settings-foot">
          <span className="settings-foot-note">{dirty ? 'Unsaved changes' : 'All changes saved'}</span>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
          <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <LoaderCircle size={14} className="spin" /> : <CheckCircle2 size={14} />} {saving ? 'Saving…' : 'Save changes'}
          </button>
        </footer>
      </div>
    </div>
  );
}

function OnboardingModal({ ctrl, onClose }: { ctrl: Controller; onClose: () => void }) {
  const { setOnboardingOpen } = ctrl.setters;
  const { updateSettings } = ctrl.actions;
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  return (
    <div className="modal-backdrop" ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Welcome">
      <div className="modal modal-sm">
        <header className="modal-head"><h2>Welcome to Source Forge</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close">×</button></header>
        <div className="modal-body">
          <p>Source Forge is a local-first coding studio. It connects to LM Studio for local inference and to Tim's MCP Bridge for project tools.</p>
          <p>It will not write or run anything without your approval.</p>
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Remind me later</button>
          <button type="button" className="btn btn-primary" onClick={() => { void updateSettings({ onboardingComplete: true }).then(() => setOnboardingOpen(false)); }}>Get started</button>
        </footer>
      </div>
    </div>
  );
}

function NewProjectModal({ ctrl, onClose, onCreate }: { ctrl: Controller; onClose: () => void; onCreate: (name: string, template: string) => void }) {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState<string>('vanilla-web');
  const { toast } = ctrl.actions;
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const handleCreate = async () => {
    if (!name.trim()) { toast('warning', 'Enter a project name.'); return; }
    try {
      await onCreate(name.trim(), template);
      onClose();
    } catch (err) {
      toast('error', String(err));
    }
  };
  return (
    <div className="modal-backdrop" ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="New project">
      <div className="modal modal-sm">
        <header className="modal-head"><h2>New project</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close">×</button></header>
        <div className="modal-body">
          <label className="field"><span>Project name</span><input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="my-app" autoFocus /></label>
          <label className="field"><span>Starter template</span>
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              <option value="vanilla-web">Vanilla web app</option>
              <option value="node-cli">Node CLI</option>
              <option value="rust-cli">Rust CLI</option>
            </select>
          </label>
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={handleCreate}>Create</button>
        </footer>
      </div>
    </div>
  );
}

function ApprovalModal({ ctrl, onDismiss, onApprove, onApproveSession, onDeny }: { ctrl: Controller; onDismiss: () => void; onApprove: () => void; onApproveSession: () => void; onDeny: () => void }) {
  const { pendingApproval, resolvingApproval } = ctrl;
  const dialogRef = useDialogFocus<HTMLDivElement>(onDismiss, Boolean(pendingApproval) && !resolvingApproval);
  if (!pendingApproval) return null;
  return (
    <div className="modal-backdrop" ref={dialogRef} tabIndex={-1} role="alertdialog" aria-modal="true" aria-labelledby="approval-title">
      <div className="modal">
        <header className="modal-head">
          <h2 id="approval-title">Review and approve</h2>
          <button type="button" className="icon-btn" onClick={onDismiss} aria-label="Close" disabled={resolvingApproval}>×</button>
        </header>
        <div className="modal-body">
          <p className="small">This action needs your approval before Source Forge runs it through the Bridge. Nothing is executed until you approve.</p>
          {pendingApproval.summary && <p className="approval-summary">{pendingApproval.summary}</p>}
          {pendingApproval.command && <pre className="approval-command">{pendingApproval.command}</pre>}
          {resolvingApproval && <div className="approval-in-progress">Resolving your decision…</div>}
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn btn-secondary" onClick={onDeny} disabled={resolvingApproval}>Deny</button>
          {pendingApproval.kind !== 'elicitation' && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onApproveSession}
              disabled={resolvingApproval}
              title={pendingApproval.command ? 'Allow this exact command for the rest of this app session' : 'Allow edits to this exact path for the rest of this app session'}
            >
              Allow for this session
            </button>
          )}
          <button type="button" className="btn btn-primary" onClick={onApprove} disabled={resolvingApproval}>Approve and run</button>
        </footer>
      </div>
    </div>
  );
}
