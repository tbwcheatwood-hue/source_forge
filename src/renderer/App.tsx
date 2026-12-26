import { useEffect, useRef, useState } from 'react';
import { Code2, GitCompareArrows, Globe2, Terminal as TerminalIcon } from 'lucide-react';
import { TopBar } from './components/TopBar';
import { WorkspaceSidebar, Rail } from './components/Sidebar';
import { PreviewPanel } from './components/PreviewPanel';
import { CodePanel } from './components/CodePanel';
import { ChangesPanel } from './components/ChangesPanel';
import { TerminalPanel } from './components/TerminalPanel';
import { ConversationPanel } from './components/ConversationPanel';
import { useController, type Controller, type MainTab } from './state/useController';

import type { Workspace } from '../shared/contracts';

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
  const { settings, workspace, tab, activeFile, pendingReveal, preview, previewCommands, previewCommandIndex, changes, gitStatus, memory, bridge, toasts, settingsOpen, onboardingOpen, newProjectOpen, runningTask, hasPendingApproval } = controller;
  const { setTab, setActiveFile, setSettingsOpen, setOnboardingOpen, setNewProjectOpen, setPendingReveal, setPendingApproval } = controller.setters;
  const { toast, openFile, createEntry, renameEntry, deleteEntry, attachActiveFile, attachImage, rollbackPatch, retryBridge, addMemory, updateMemory, removeMemory, resolveApproval, runProject, stopPreview } = controller.actions;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const theme = settings.appearance?.theme ?? 'dark';

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
  }, [settings.appearance?.theme]);

  useEffect(() => {
    if (theme !== 'system') return;
    const handleNativeThemeChange = () => {
      const html = document.documentElement;
      if (html) html.dataset.theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    };
    const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    if (mq) mq.addEventListener('change', handleNativeThemeChange);
    return () => { if (mq) mq.removeEventListener('change', handleNativeThemeChange); };
  }, [settings.appearance?.theme]);

  useEffect(() => {
    if (!workspace) return;
    void (controller.setters as { refreshWorkspaceTree?: (() => void) | undefined }).refreshWorkspaceTree?.();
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
    <div className="app" ref={rootRef}>
      <TopBar ctrl={controller} zen={false} onToggleZen={() => {}} />
      <div className="workbench">
        <Rail ctrl={controller} sidebarCollapsed={false} onToggleSidebar={() => {}} onQuickSearch={() => {}} />
        <WorkspaceSidebar ctrl={controller} focusSignal={0} />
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
              <PreviewPanel ctrl={controller} active={tab === 'preview'} />
            </section>
            <section className={`panel ${tab === 'code' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Code">
              <CodePanel ctrl={controller} active={tab === 'code'} theme={theme} />
            </section>
            <section className={`panel ${tab === 'changes' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Changes">
              <ChangesPanel ctrl={controller} active={tab === 'changes'} />
            </section>
            <section className={`panel ${tab === 'terminal' ? 'active' : 'inactive'}`} role="tabpanel" aria-label="Terminal">
              <TerminalPanel ctrl={controller} active={tab === 'terminal'} theme={theme} />
            </section>
          </div>
        </main>
        <ConversationPanel ctrl={controller} />
      </div>
      <aside className="toast-stack" aria-live="polite" aria-atomic="true">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.level}`} role="alert">
            <span>{t.message}</span>
            <button type="button" className="toast-close" onClick={() => controller.actions.dismissToast(t.id)} aria-label="Dismiss">×</button>
          </div>
        ))}
      </aside>
      {settingsOpen && <SettingsModal ctrl={controller} onClose={() => setSettingsOpen(false)} />}
      {onboardingOpen && <OnboardingModal ctrl={controller} onClose={() => setOnboardingOpen(false)} />}
      {newProjectOpen && <NewProjectModal ctrl={controller} onClose={() => setNewProjectOpen(false)} onCreate={(name, template) => { setNewProjectOpen(false); void controller.actions.createProject(name, workspace?.path ?? '', template); }} />}
      {hasPendingApproval && <ApprovalModal ctrl={controller} onDismiss={() => setPendingApproval(null)} onApprove={() => resolveApproval('approve')} onDeny={() => resolveApproval('deny')} />}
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

async function reloadAllDirtyTabs() {
}

function SettingsModal({ ctrl, onClose }: { ctrl: Controller; onClose: () => void }) {
  const { appearance } = ctrl.settings;
  const settingsTab = ctrl.settingsTab;
  const setSettingsTab = ctrl.setters.setSettingsTab;
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Settings">
      <div className="modal">
        <header className="modal-head">
          <h2>Settings</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </header>
        <nav className="modal-tabs">
          {(['models', 'bridge', 'permissions', 'memory', 'toolchains', 'appearance', 'limits', 'about'] as const).map((t) => (
            <button key={t} type="button" className={`modal-tab ${settingsTab === t ? 'active' : ''}`} onClick={() => setSettingsTab(t)}>{t}</button>
          ))}
        </nav>
        <div className="modal-body">
          {settingsTab === 'appearance' && (
            <section>
              <h3>Appearance</h3>
              <label className="field"><span>Theme</span>
                <select value={appearance.theme} onChange={(e) => void ctrl.actions.updateSettings({ appearance: { theme: e.target.value as 'dark' | 'light' | 'system' } })}>
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                  <option value="system">System</option>
                </select>
              </label>
            </section>
          )}
          {settingsTab === 'about' && (
            <section>
              <h3>About</h3>
              <p className="mono small">Source Forge v1.0.0</p>
              <p className="small">Local-first desktop coding studio.</p>
            </section>
          )}
          {settingsTab === 'models' && (
            <section>
              <h3>Models</h3>
              <p className="small muted">Configure in the Settings panel. Provider probe is available there too.</p>
            </section>
          )}
        </div>
        <footer className="modal-foot"><button type="button" className="btn btn-secondary" onClick={onClose}>Close</button></footer>
      </div>
    </div>
  );
}

function OnboardingModal({ ctrl, onClose }: { ctrl: Controller; onClose: () => void }) {
  const { setOnboardingOpen } = ctrl.setters;
  const { updateSettings } = ctrl.actions;
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Welcome">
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
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="New project">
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

function ApprovalModal({ ctrl, onDismiss, onApprove, onDeny }: { ctrl: Controller; onDismiss: () => void; onApprove: () => void; onDeny: () => void }) {
  const { pendingApproval, resolvingApproval } = ctrl;
  if (!pendingApproval) return null;
  return (
    <div className="modal-backdrop" role="alertdialog" aria-modal="true" aria-labelledby="approval-title">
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
          <button type="button" className="btn btn-primary" onClick={onApprove} disabled={resolvingApproval}>Approve and run</button>
        </footer>
      </div>
    </div>
  );
}
