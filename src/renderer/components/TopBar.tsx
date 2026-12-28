import { useEffect, useRef, useState } from 'react';
import {
  Check, ChevronDown, Command as CommandIcon, Cpu, FlaskConical, Link2, LoaderCircle, Minus, Play, RefreshCw, Settings, Square, WifiOff, X,
} from 'lucide-react';
import type { ProviderKind } from '../../shared/contracts';
import { providerLabel } from '../../shared/defaults';
import { capIsToolReady, capLabel, truncate } from '../lib';
import type { Controller } from '../state/useController';
import { useContextUsage, usePreviewSession } from '../state/liveStore';
import { BrandMark } from './Brand';

interface Props {
  ctrl: Controller;
}

function formatTokens(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function TopBar({ ctrl }: Props) {
  const { currentProvider, currentModel, currentCap, providerStatuses, models, providerBusy, probeRunning, bridge, runningTask, contextUsage, workspace } = ctrl;
  const { setSettingsOpen, setSettingsTab, setPaletteOpen } = ctrl.setters;
  const { setProvider, selectModel, probeSelectedModel, refreshProvider, runProject, stopActive, retryBridge } = ctrl.actions;
  const [modelMenu, setModelMenu] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const healthRef = useRef<HTMLDivElement>(null);
  const preview = usePreviewSession(workspace?.id ?? null);
  const liveContext = useContextUsage(ctrl.activeTaskId);

  useEffect(() => {
    if (!modelMenu && !healthOpen) return;
    const close = (e: MouseEvent) => {
      if (modelMenu && menuRef.current && !menuRef.current.contains(e.target as Node)) setModelMenu(false);
      if (healthOpen && healthRef.current && !healthRef.current.contains(e.target as Node)) setHealthOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [modelMenu, healthOpen]);

  const status = providerStatuses[currentProvider];
  const busy = providerBusy[currentProvider];
  const connected = Boolean(status?.ok);
  const connText = busy ? 'Checking…' : status ? (status.ok ? 'Connected' : status.reachable ? 'Auth error' : 'Offline') : 'Not checked';
  const connClass = busy ? 'checking' : connected ? 'ok' : 'off';
  const bridgeConnected = bridge.state === 'connected';
  const bridgeText = bridge.state === 'connecting' ? 'Connecting…' : bridgeConnected ? (bridge.readOnly ? 'Read-only' : 'Connected') : bridge.state === 'error' ? 'Offline' : 'Offline';
  const bridgeClass = bridge.state === 'connecting' ? 'checking' : bridgeConnected ? 'ok' : 'off';
  const previewActive = Boolean(preview && ['starting', 'running'].includes(preview.status));
  const modelOptions = models[currentProvider] ?? [];

  // Single compact health dot: green when provider + Bridge are healthy, amber when degraded,
  // red when neither is reachable.
  let health: 'ok' | 'warn' | 'err' = 'warn';
  if (connected && bridgeConnected) health = 'ok';
  else if (!connected && !bridgeConnected && !busy && !status?.reachable && bridge.state !== 'connecting') health = 'err';
  const healthTitle = `Provider: ${connText} · Bridge: ${bridgeText}`;

  const shownUsed = liveContext ? liveContext.usedTokens : contextUsage.usedTokens;
  const shownLimit = liveContext && liveContext.windowTokens > 0 ? liveContext.windowTokens : contextUsage.limitTokens;
  const ratio = shownLimit > 0 ? shownUsed / shownLimit : 0;
  const tokenClass = ratio >= 0.9 ? 'danger' : ratio >= 0.75 ? 'warn' : '';
  const contextTitle = liveContext
    ? `Prompt usage from the last agent request: ${shownUsed.toLocaleString()} of ${shownLimit.toLocaleString()} tokens (tool schemas included). Output reserve ${liveContext.maxOutputTokens.toLocaleString()} tokens. Auto-compaction runs near 75% of the context window.`
    : `Estimated prompt usage: ${shownUsed.toLocaleString()} of ${shownLimit.toLocaleString()} tokens. Auto-compaction runs near 75% of the context window.`;

  return (
    <header className="topbar">
      <div className="brand">
        <BrandMark size={30} />
        <span className="brand-name">SOURCE FORGE</span>
        <span className="brand-tag">AI-native app builder for real software</span>
      </div>

      <div className="topbar-actions">
        <div className="provider-wrap">
          <select
            className="provider-select"
            aria-label="Inference provider"
            value={currentProvider}
            onChange={(e) => void setProvider(e.target.value as ProviderKind)}
            title="Switch inference provider"
          >
            <option value="lmstudio">LM Studio</option>
            <option value="temuborg">Temu Borg</option>
          </select>
          <button
            type="button"
            className={`conn-pill ${connClass === 'ok' ? 'ok' : connClass === 'checking' ? 'warn' : 'off'}`}
            onClick={() => { setSettingsTab('models'); setSettingsOpen(true); }}
            title={status ? `${status.endpoint} — ${status.detail}${status.error ? ` ${status.error}` : ''}` : 'Open model settings'}
          >
            <Cpu size={14} />
            <span className="conn-name">{providerLabel(currentProvider)}</span>
            <span className={`dot ${connClass}`} />
            <span className="conn-state">{connText}</span>
          </button>
        </div>

        <div className="model-wrap" ref={menuRef}>
          <button type="button" className="model-btn" onClick={() => setModelMenu((v) => !v)} title={currentModel || 'Select a model'}>
            <span className="model-btn-label">{currentModel ? truncate(currentModel, 26) : 'Select model'}</span>
            <ChevronDown size={14} />
          </button>
          {modelMenu && (
            <div className="model-menu" role="menu">
              <div className="model-menu-head">
                <div>
                  <div className="model-menu-title">{providerLabel(currentProvider)} models</div>
                  <div className="model-menu-sub">{status?.endpoint ?? ''}</div>
                </div>
                <button type="button" className="icon-btn small" title="Refresh model list" onClick={() => void refreshProvider(currentProvider, currentModel)}>
                  <LoaderCircle size={14} className={busy ? 'spin' : ''} />
                </button>
              </div>
              <div className="model-menu-list">
                {modelOptions.length === 0 && (
                  <div className="menu-empty">
                    {busy ? 'Loading models…' : status?.error ? status.error : 'No models were listed by this endpoint.'}
                  </div>
                )}
                {modelOptions.map((m) => {
                  const cap = ctrl.caps.find((c) => c.provider === currentProvider && c.model === m.id);
                  const selected = m.id === currentModel;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={`model-option ${selected ? 'selected' : ''}`}
                      onClick={() => { void selectModel(currentProvider, m.id); setModelMenu(false); }}
                    >
                      <span className="model-option-check">{selected && <Check size={14} />}</span>
                      <span className="model-option-main">
                        <span className="model-option-name">{m.id}</span>
                        <span className="model-meta">
                          {m.state && <span className={`mini-tag ${m.state === 'loaded' ? 'loaded' : ''}`}>{m.state === 'loaded' ? 'Loaded' : m.state}</span>}
                          {m.type === 'vlm' && <span className="mini-tag">Vision</span>}
                          {m.contextLength && <span className="mini-tag">{formatTokens(m.contextLength)} ctx</span>}
                          {cap && <span className={`mini-tag ${capIsToolReady(cap) ? 'good' : ''}`}>{capLabel(cap)}</span>}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="model-menu-foot">
                <div className="model-cap-line">
                  <span className={`cap-chip ${capIsToolReady(currentCap) ? 'good' : currentCap?.checked ? 'warn' : ''}`}>
                    {capLabel(currentCap)}
                  </span>
                  <span className="muted small">A listed model is not automatically tool-capable.</span>
                </div>
                <button
                  type="button"
                  className="btn btn-small btn-secondary"
                  disabled={!currentModel || probeRunning}
                  onClick={() => void probeSelectedModel(currentProvider, currentModel)}
                >
                  {probeRunning ? <LoaderCircle size={14} className="spin" /> : <FlaskConical size={14} />}
                  {probeRunning ? 'Testing model…' : 'Test selected model'}
                </button>
              </div>
            </div>
          )}
        </div>

        <span
          className={`token-pill ${tokenClass}`}
          title={contextTitle}
        >
          {formatTokens(shownUsed)}/{formatTokens(shownLimit)}
        </span>

        <button
          type="button"
          className={`conn-pill bridge ${bridgeClass === 'ok' ? 'ok' : bridgeClass === 'checking' ? 'warn' : 'off'}`}
          onClick={() => { setSettingsTab('bridge'); setSettingsOpen(true); }}
          title={bridgeConnected ? `Tim's MCP Bridge ${bridge.serverVersion ?? ''} · ${bridge.toolCount} tools · protocol ${bridge.protocolVersion}` : bridge.error ?? 'Bridge not connected. Set it up in Settings > Bridge.'}
        >
          {bridgeConnected ? <Link2 size={14} /> : <WifiOff size={14} />}
          <span className="conn-name">Bridge</span>
          <span className={`dot ${bridgeClass}`} />
          <span className="conn-state">{bridgeText}</span>
        </button>

        <div className="health-wrap" ref={healthRef}>
          <button
            type="button"
            className="icon-btn health-dot-btn"
            title={healthTitle}
            aria-label="Provider and Bridge health"
            aria-expanded={healthOpen}
            onClick={() => setHealthOpen((v) => !v)}
          >
            <span className={`health-dot ${health}`} />
          </button>
          {healthOpen && (
            <div className="health-popover" role="region" aria-label="Health status">
              <div className="health-row">
                <span className={`dot ${connClass}`} />
                <div className="health-row-main">
                  <div className="health-row-title">{providerLabel(currentProvider)}</div>
                  <div className="health-row-sub">{connText}{status?.latencyMs != null ? ` · ${status.latencyMs} ms` : ''}{status?.endpoint ? ` · ${status.endpoint}` : ''}</div>
                </div>
                <button type="button" className="icon-btn small" title="Reconnect provider" disabled={busy} onClick={() => void refreshProvider(currentProvider, currentModel)}>
                  <RefreshCw size={13} className={busy ? 'spin' : ''} />
                </button>
              </div>
              <div className="health-row">
                <span className={`dot ${bridgeClass}`} />
                <div className="health-row-main">
                  <div className="health-row-title">Tim&apos;s MCP Bridge</div>
                  <div className="health-row-sub">{bridgeConnected ? `${bridge.toolCount} tools · ${bridge.readOnly ? 'read-only' : 'write allowed'}` : bridge.error ?? (workspace ? bridgeText : 'Open a project to connect')}</div>
                </div>
                <button type="button" className="icon-btn small" title="Reconnect Bridge" disabled={!workspace || bridge.state === 'connecting'} onClick={() => void retryBridge()}>
                  <RefreshCw size={13} className={bridge.state === 'connecting' ? 'spin' : ''} />
                </button>
              </div>
              <div className="health-note">Background health checks are passive and never block agent turns.</div>
            </div>
          )}
        </div>

        <div className="toolbar-actions">
          <button type="button" className="icon-btn palette-trigger" onClick={() => setPaletteOpen(true)} title="Command palette (Ctrl+K)" aria-label="Open command palette">
            <CommandIcon size={15} />
            <kbd className="palette-hint">Ctrl K</kbd>
          </button>
          <button type="button" className="btn btn-primary run-btn" onClick={() => void runProject()} disabled={!ctrl.workspace} title={ctrl.workspace ? 'Run the project preview' : 'Open a project first'}>
            <Play size={15} fill="currentColor" /> Run
          </button>
          <button type="button" className="btn btn-secondary stop-btn" onClick={() => void stopActive()} disabled={!runningTask && !previewActive} title={runningTask ? 'Stop the agent' : 'Stop the running preview'}>
            <Square size={13} fill="currentColor" /> Stop
          </button>
          <button type="button" className="icon-btn" onClick={() => { setSettingsTab('models'); setSettingsOpen(true); }} title="Settings">
            <Settings size={18} />
          </button>
        </div>

        <div className="win-controls">
          <button type="button" className="win-btn" title="Minimize" onClick={() => ctrl.api.app.windowControl('minimize')}><Minus size={15} /></button>
          <button type="button" className="win-btn" title="Maximize" onClick={() => ctrl.api.app.windowControl('maximize')}><Square size={12} /></button>
          <button type="button" className="win-btn close" title="Close" onClick={() => ctrl.api.app.windowControl('close')}><X size={16} /></button>
        </div>
      </div>
    </header>
  );
}
