import { useEffect, useRef, useState } from 'react';
import {
  Check, ChevronDown, Cpu, FlaskConical, Link2, LoaderCircle, Maximize2, Minus, Play, Settings, Square, WifiOff, X,
} from 'lucide-react';
import type { ProviderKind } from '../../shared/contracts';
import { providerLabel } from '../../shared/defaults';
import { capLabel, truncate } from '../lib';
import type { Controller } from '../state/useController';
import { BrandMark } from './Brand';

interface Props {
  ctrl: Controller;
  zen: boolean;
  onToggleZen: () => void;
}

export function TopBar({ ctrl, zen, onToggleZen }: Props) {
  const { settings, currentProvider, currentModel, currentCap, providerStatuses, models, providerBusy, probeRunning, bridge, preview, runningTask } = ctrl;
  const { setSettingsOpen, setSettingsTab } = ctrl.setters;
  const { setProvider, selectModel, probeSelectedModel, refreshProvider, runProject, stopActive } = ctrl.actions;
  const [modelMenu, setModelMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!modelMenu) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setModelMenu(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [modelMenu]);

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
                          {cap && <span className={`mini-tag ${cap.checked && cap.toolRoundTripOk && cap.toolCallOk ? 'good' : ''}`}>{capLabel(cap)}</span>}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="model-menu-foot">
                <div className="model-cap-line">
                  <span className={`cap-chip ${currentCap && currentCap.checked && currentCap.toolRoundTripOk && currentCap.toolCallOk ? 'good' : currentCap?.checked ? 'warn' : ''}`}>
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

        <div className="toolbar-actions">
          <button type="button" className="btn btn-primary run-btn" onClick={() => void runProject()} disabled={!ctrl.workspace} title={ctrl.workspace ? 'Run the project preview' : 'Open a project first'}>
            <Play size={15} fill="currentColor" /> Run
          </button>
          <button type="button" className="btn btn-secondary stop-btn" onClick={() => void stopActive()} disabled={!runningTask && !previewActive} title={runningTask ? 'Stop the agent' : 'Stop the running preview'}>
            <Square size={13} fill="currentColor" /> Stop
          </button>
          <button type="button" className="icon-btn" onClick={onToggleZen} title="Focus mode (hides side panels)">
            <Maximize2 size={17} />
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
