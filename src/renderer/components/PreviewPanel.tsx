import { useEffect, useRef, useState } from 'react';
import {
  Bug, CircleStop, Crosshair, ExternalLink, Globe2, LoaderCircle, Monitor, Play, RefreshCw, Smartphone, Tablet, TerminalSquare, Trash2, X, Wrench,
} from 'lucide-react';
import type { PreviewSession } from '../../shared/contracts';
import { buildPickerScript, isAllowedPreviewPickerUrl, sanitizePickedElement } from '../../shared/previewPicker';
import type { Controller } from '../state/useController';
import { usePreviewSession } from '../state/liveStore';

const WebviewTag = 'webview' as unknown as React.ElementType;

interface ConsoleLine {
  id: number;
  level: number;
  message: string;
  line: number;
  source: string;
}

function levelName(level: number): string {
  if (level >= 3) return 'error';
  if (level === 2) return 'warning';
  return 'log';
}

function PreviewWebview({
  session, partition, webviewRef, onConsole, onFail, onLoading,
}: {
  session: PreviewSession;
  partition: string;
  webviewRef: React.MutableRefObject<HTMLElement | null>;
  onConsole: (line: Omit<ConsoleLine, 'id'>) => void;
  onFail?: (message: string) => void;
  onLoading?: (loading: boolean) => void;
}) {
  const [ready, setReady] = useState(false);
  const cbRef = useRef({ onConsole, onFail, onLoading });
  cbRef.current = { onConsole, onFail, onLoading };

  useEffect(() => {
    const el = webviewRef.current;
    if (!el) return;
    setReady(false);
    const onDomReady = () => {
      setReady(true);
      try {
        void (el as unknown as { executeJavaScript?: (code: string) => Promise<unknown> }).executeJavaScript?.(`(function(){ if(window.__sfErrHook) return; window.__sfErrHook=true; window.addEventListener('error', function(e){ try{ var stack = e.error && e.error.stack ? String(e.error.stack) : ''; console.error('[uncaught] ' + (e.message||'error') + ' @ ' + (e.filename||'') + ':' + (e.lineno||0) + (stack ? '\\n' + stack : '')); }catch(_){} }); window.addEventListener('unhandledrejection', function(e){ try{ console.error('[unhandledrejection] ' + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason)); }catch(_){} }); })();`).catch(() => undefined);
      } catch {
        /* error bridge is best effort */
      }
    };
    const onConsoleMessage = (event: Event & { level?: number; message?: string; lineNumber?: number; sourceId?: string }) => {
      cbRef.current.onConsole({ level: event.level ?? 0, message: event.message ?? '', line: event.lineNumber ?? 0, source: event.sourceId ?? '' });
    };
    const onFailLoad = (event: Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean }) => {
      if (event.errorCode === -3 || event.isMainFrame === false) return; // aborted loads are normal on refresh
      cbRef.current.onFail?.(event.errorDescription ?? `Load failed (${event.errorCode ?? 'unknown'})`);
    };
    const onStart = () => cbRef.current.onLoading?.(true);
    const onStop = () => cbRef.current.onLoading?.(false);
    el.addEventListener('dom-ready', onDomReady);
    el.addEventListener('console-message', onConsoleMessage);
    el.addEventListener('did-fail-load', onFailLoad);
    el.addEventListener('did-start-loading', onStart);
    el.addEventListener('did-stop-loading', onStop);
    return () => {
      el.removeEventListener('dom-ready', onDomReady);
      el.removeEventListener('console-message', onConsoleMessage);
      el.removeEventListener('did-fail-load', onFailLoad);
      el.removeEventListener('did-start-loading', onStart);
      el.removeEventListener('did-stop-loading', onStop);
    };
  }, [session.id, session.url, partition, webviewRef]);

  return (
    <WebviewTag
      ref={webviewRef}
      className="preview-webview"
      src={session.url ?? 'about:blank'}
      partition={partition}
      data-ready={ready ? '1' : '0'}
    />
  );
}

export function PreviewPanel({ ctrl, active }: { ctrl: Controller; active: boolean }) {
  const { previewCommands, previewCommandIndex, workspace, runningTask } = ctrl;
  const preview = usePreviewSession(workspace?.id ?? null);
  const { setPreviewCommandIndex } = ctrl.setters;
  const { runProject, stopPreview, toast, queueAgentPrompt } = ctrl.actions;
  const { setPickedElement } = ctrl.setters;
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [showConsole, setShowConsole] = useState(false);
  const [consoleLines, setConsoleLines] = useState<ConsoleLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null);
  const webviewRef = useRef<HTMLElement | null>(null);
  const consoleId = useRef(0);
  const [pickerActive, setPickerActive] = useState(false);
  const pickerAllowed = Boolean(preview?.url && isAllowedPreviewPickerUrl(preview.url));

  const togglePicker = async () => {
    const el = webviewRef.current as unknown as { executeJavaScript?: (code: string) => Promise<unknown> } | null;
    if (pickerActive) {
      setPickerActive(false);
      try {
        await el?.executeJavaScript?.('window.__sfPickerCleanup && window.__sfPickerCleanup(); window.__sfPickerResult && window.__sfPickerResult(null); window.__sfPickerResult = null;');
      } catch {
        /* picker was not injected */
      }
      return;
    }
    if (!pickerAllowed || !el?.executeJavaScript) return;
    setPickerActive(true);
    try {
      const raw = await el.executeJavaScript(`new Promise((resolve) => { window.__sfPickerResult = resolve; ${buildPickerScript()} })`);
      const pick = sanitizePickedElement(raw);
      if (pick) {
        setPickedElement(pick);
        toast('info', `Picked <${pick.tag}>${pick.component ? ` in ${pick.component}` : ''}. It is attached to the prompt.`);
      }
    } catch {
      toast('warning', 'Element picker could not inspect the preview page.');
    } finally {
      setPickerActive(false);
    }
  };

  useEffect(() => {
    if (!preview || preview.kind !== 'web' || !preview.url) {
      setLoadError(null);
      setLoading(false);
    }
  }, [preview?.id, preview?.kind, preview?.url]);

  if (!workspace) {
    return (
      <div className="preview-empty">
        <div className="empty-illustration"><Globe2 size={34} /></div>
        <h2>No running application yet</h2>
        <p>Open or create a project in the Workspace panel. Source Forge detects real launch commands from the project files and shows the running web app here.</p>
      </div>
    );
  }

  const hasCommands = previewCommands.length > 0;
  const running = Boolean(preview && ['starting', 'running'].includes(preview.status));
  const webRunning = Boolean(preview && preview.kind === 'web' && preview.status === 'running' && preview.url);
  const nativeRunning = Boolean(preview && preview.kind === 'native' && ['starting', 'running'].includes(preview.status));
  const selectedCommand = previewCommands[Math.min(previewCommandIndex, Math.max(0, previewCommands.length - 1))];

  const handleConsole = (line: Omit<ConsoleLine, 'id'>) => {
    setConsoleLines((prev) => [...prev.slice(-199), { ...line, id: ++consoleId.current }]);
  };

  const errorLines = consoleLines.filter((l) => l.level >= 3);
  const latestError = errorLines[errorLines.length - 1] ?? null;
  const errorKey = latestError ? `console:${latestError.id}` : loadError ? `load:${loadError}` : null;
  const showSendPill = Boolean(errorKey) && dismissedErrorKey !== errorKey;

  const sendErrorToAgent = () => {
    const url = preview?.url ?? 'the preview';
    const parts: string[] = [`The preview at ${url} reported a runtime error.`];
    if (loadError) parts.push(`Load error: ${loadError}`);
    if (errorLines.length) {
      parts.push('Recent console errors:');
      for (const line of errorLines.slice(-5)) {
        parts.push(`- ${line.message}${line.source ? ` (${line.source.split('/').pop()}:${line.line})` : ''}`);
      }
    }
    parts.push('Inspect the relevant files, diagnose the root cause, and fix it.');
    queueAgentPrompt(parts.join('\n'), 'preview');
    setDismissedErrorKey(errorKey);
    toast('info', 'Error sent to the conversation composer.');
  };

  const clearConsole = () => setConsoleLines([]);
  const reload = () => {
    setLoadError(null);
    setConsoleLines([]);
    try {
      (webviewRef.current as unknown as { reload?: () => void })?.reload?.();
    } catch {
      /* webview not ready */
    }
  };
  const openWindow = async () => {
    if (!preview?.url) return;
    try {
      const opened = await ctrl.api.app.openPreviewWindow(preview.url);
      if (!opened) toast('warning', 'The preview window could not open. Check that the preview URL is local.');
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="preview-wrap">
      <div className="preview-toolbar">
        <div className="preview-title-block">
          <span className="preview-title">{preview ? preview.title : 'Preview'}</span>
          {preview ? (
            <span className={`preview-status ${preview.status}`}>
              {preview.status === 'running' ? (preview.kind === 'native' ? 'Process running' : 'Live') : preview.status === 'starting' ? 'Starting…' : preview.status === 'stopped' ? 'Stopped' : preview.status === 'failed' ? 'Failed' : 'Exited'}
            </span>
          ) : (
            <span className="preview-status idle">Not running</span>
          )}
        </div>
        <div className="preview-toolbar-right">
          {showSendPill && (
            <span className="send-agent-wrap">
              <button type="button" className="send-agent-pill" onClick={sendErrorToAgent} title="Queue this preview error as a prompt in the conversation composer">
                <Wrench size={13} /> Fix in chat
              </button>
              <button type="button" className="pill-dismiss" onClick={() => setDismissedErrorKey(errorKey)} title="Dismiss"><X size={12} /></button>
            </span>
          )}
          {webRunning && (
            <>
              <div className="viewport-group" role="group" aria-label="Preview viewport">
                <button type="button" className={`vp-btn ${viewport === 'desktop' ? 'active' : ''}`} onClick={() => setViewport('desktop')} title="Desktop viewport"><Monitor size={14} /></button>
                <button type="button" className={`vp-btn ${viewport === 'tablet' ? 'active' : ''}`} onClick={() => setViewport('tablet')} title="Tablet viewport (820 px)"><Tablet size={14} /></button>
                <button type="button" className={`vp-btn ${viewport === 'mobile' ? 'active' : ''}`} onClick={() => setViewport('mobile')} title="Mobile viewport (390 px)"><Smartphone size={14} /></button>
              </div>
              <button type="button" className="icon-btn small" onClick={reload} title="Reload preview"><RefreshCw size={15} /></button>
              <button type="button" className={`icon-btn small ${showConsole ? 'active' : ''}`} onClick={() => setShowConsole((v) => !v)} title="Toggle preview developer console">
                <Bug size={15} />{consoleLines.length > 0 && <span className="icon-count">{consoleLines.length}</span>}
              </button>
              <button type="button" className="icon-btn small" onClick={openWindow} title="Open preview in a separate isolated window"><ExternalLink size={15} /></button>
              <button type="button" className="btn btn-small btn-secondary" onClick={() => void stopPreview()}><CircleStop size={14} /> Stop</button>
            </>
          )}
          {nativeRunning && (
            <button type="button" className="btn btn-small btn-secondary" onClick={() => void stopPreview()}><CircleStop size={14} /> Stop process</button>
          )}
          {!running && hasCommands && (
            <button type="button" className="btn btn-small btn-primary" onClick={() => void runProject(previewCommandIndex)}><Play size={13} fill="currentColor" /> Run again</button>
          )}
        </div>
      </div>

      {webRunning && preview?.url ? (
        <div className="preview-stage">
          <div className={`browser-frame ${viewport}`}>
            <div className="browser-bar">
              <div className="browser-dots"><span /><span /><span /></div>
              <div className="browser-url" title={preview.url}>
                <Globe2 size={12} />{preview.url}
                {loading && <LoaderCircle size={12} className="spin" />}
                <button
                  type="button"
                  className={`picker-btn ${pickerActive ? 'active' : ''}`}
                  disabled={!pickerAllowed}
                  onClick={() => void togglePicker()}
                  title={pickerAllowed ? 'Pick an element in the preview to attach it to the prompt' : 'Element picker is available only for loopback preview URLs'}
                  aria-label="Pick element in preview"
                ><Crosshair size={13} /></button>
              </div>
              <div className="browser-tag">isolated preview</div>
            </div>
            <div className="webview-host">
              <PreviewWebview
                key={`${preview.id}:${preview.url}`}
                session={preview}
                partition={`source-forge-preview-${preview.id}`}
                webviewRef={webviewRef}
                onConsole={handleConsole}
                onFail={(message) => setLoadError(message)}
                onLoading={setLoading}
              />
              {loadError && (
                <div className="preview-load-error">
                  <strong>Preview could not load</strong>
                  <span>{loadError}</span>
                  <button type="button" className="btn btn-small btn-secondary" onClick={reload}><RefreshCw size={13} /> Retry</button>
                </div>
              )}
            </div>
            {showConsole && (
              <div className="console-drawer">
                <div className="console-head">
                  <span><TerminalSquare size={13} /> Preview console</span>
                  <button type="button" className="text-btn" onClick={clearConsole}><Trash2 size={12} /> Clear</button>
                </div>
                <div className="console-body">
                  {consoleLines.length === 0 && <div className="console-empty">No console messages yet. Messages from the preview page appear here.</div>}
                  {consoleLines.map((line) => (
                    <div key={line.id} className={`console-line ${levelName(line.level)}`}>
                      <span className="console-level">{levelName(line.level)}</span>
                      <span className="console-msg">{line.message}</span>
                      {line.source && <span className="console-src">{line.source.split('/').pop()}:{line.line}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          {preview.error && <div className="preview-warning">{preview.error}</div>}
        </div>
      ) : nativeRunning && preview ? (
        <div className="preview-stage native-stage">
          <div className="native-card">
            <div className="native-card-head">
              <div className="native-icon"><Monitor size={24} /></div>
              <div>
                <h2>{preview.title}</h2>
                <p>Native process launched by Source Forge. It runs in its own window; it is not embedded in a browser view.</p>
              </div>
            </div>
            <div className="native-grid">
              <div><span className="k">Status</span><span className={`v status-${preview.status}`}>{preview.status}</span></div>
              <div><span className="k">Process</span><span className="v mono">PID {preview.pid ?? '—'}</span></div>
              <div><span className="k">Exit code</span><span className="v mono">{preview.exitCode ?? 'still running'}</span></div>
              <div><span className="k">Detected from</span><span className="v">{preview.detectedFrom}</span></div>
            </div>
            <div className="cmd-line"><span className="cmd-prompt">$</span><code>{preview.command} {preview.args.join(' ')}</code></div>
            <div className="native-log">
              <div className="native-log-head">Process output</div>
              <pre>{preview.logTail || 'No output yet.'}</pre>
            </div>
            {preview.error && <div className="form-error">{preview.error}</div>}
          </div>
        </div>
      ) : (
        <div className="preview-empty">
          <div className="empty-illustration"><Globe2 size={34} /></div>
          <h2>{preview && ['failed', 'exited', 'stopped'].includes(preview.status) ? 'Preview is not running' : 'Run your application'}</h2>
          <p>
            {preview?.error
              ? preview.error
              : preview && ['failed', 'exited'].includes(preview.status)
                ? `The last process ${preview.status === 'failed' ? 'failed' : 'exited'}${preview.exitCode !== null ? ` with code ${preview.exitCode}` : ''}. Read its output, fix the problem, then run it again.`
                : hasCommands
                  ? 'Choose a launch command detected from your project files. Web apps open in an isolated preview; native apps start as real processes.'
                  : 'No verified launch command was detected from this project\'s manifests yet. You can still use Code, Changes, Terminal and the agent.'}
          </p>
          {hasCommands && (
            <div className="cmd-list">
              {previewCommands.map((cmd, i) => (
                <button key={`${cmd.label}:${i}`} type="button" className={`cmd-card ${i === previewCommandIndex ? 'selected' : ''}`} onClick={() => setPreviewCommandIndex(i)}>
                  <div className="cmd-card-top">
                    <span className={`cmd-kind ${cmd.kind}`}>{cmd.kind === 'web' ? 'Web preview' : 'Native process'}</span>
                    <span className="cmd-radio">{i === previewCommandIndex && <span />}</span>
                  </div>
                  <div className="cmd-card-title">{cmd.label}</div>
                  <code className="cmd-card-code">{cmd.command} {cmd.args.join(' ')}</code>
                  <div className="cmd-card-source">{cmd.detectedFrom}</div>
                </button>
              ))}
            </div>
          )}
          {hasCommands && (
            <button type="button" className="btn btn-primary run-big" onClick={() => void runProject(previewCommandIndex)}><Play size={15} fill="currentColor" /> Run {selectedCommand ? selectedCommand.label : 'project'}</button>
          )}
          {preview && preview.logTail && (
            <div className="preview-log">
              <div className="native-log-head">Last process output</div>
              <pre>{preview.logTail}</pre>
            </div>
          )}
          {runningTask && <div className="preview-note">The agent is working on this project. Preview updates when you run the app.</div>}
        </div>
      )}
    </div>
  );
}
