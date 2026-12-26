import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import {
  AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, CircleStop, Clipboard, Copy, Eraser, LoaderCircle, Plus, Send, SquareTerminal, TerminalSquare, X, XCircle,
} from 'lucide-react';
import type { TerminalSession, ToolReceipt } from '../../shared/contracts';
import { cleanError, receiptOutput, truncate } from '../lib';
import type { Controller } from '../state/useController';

function TerminalView({
  session, visible, register, theme,
}: {
  session: TerminalSession;
  visible: boolean;
  register: (id: string, term: Terminal | null) => void;
  theme: 'dark' | 'light';
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const api = window.sourceForge;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true, cursorStyle: 'bar', fontSize: 13, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace",
      lineHeight: 1.32, letterSpacing: 0, scrollback: 6000,       allowTransparency: false, convertEol: false,
      theme: theme === 'dark'
        ? { background: '#0a121f', foreground: '#d6e2f2', cursor: '#60a5fa', cursorAccent: '#0a121f', selectionBackground: '#1e3a5f', black: '#0a121f', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#c084fc', cyan: '#67e8f9', white: '#d6e2f2', brightBlack: '#64748b', brightRed: '#fca5a5', brightGreen: '#6ee7b7', brightYellow: '#fcd34d', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe', brightCyan: '#a5f3fc', brightWhite: '#f8fafc' }
        : { background: '#ffffff', foreground: '#172033', cursor: '#2563eb', cursorAccent: '#ffffff', selectionBackground: '#cfe2ff', black: '#172033', red: '#dc2626', green: '#059669', yellow: '#b45309', blue: '#2563eb', magenta: '#7c3aed', cyan: '#0891b2', white: '#e2e8f0', brightBlack: '#64748b' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    register(session.id, term);
    const inputSub = term.onData((data) => api.terminal.write(session.id, data));
    const resizeSub = term.onResize(({ cols, rows }) => api.terminal.resize(session.id, cols, rows));
    const doFit = () => {
      try {
        fit.fit();
      } catch {
        /* hidden or not measured yet */
      }
    };
    const raf = requestAnimationFrame(() => { doFit(); term.focus(); });
    const observer = new ResizeObserver(() => doFit());
    observer.observe(host);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      inputSub.dispose();
      resizeSub.dispose();
      register(session.id, null);
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // The terminal belongs to the session id; theme changes are applied below without recreating the PTY view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = theme === 'dark'
      ? { background: '#0a121f', foreground: '#d6e2f2', cursor: '#60a5fa', cursorAccent: '#0a121f', selectionBackground: '#1e3a5f' }
      : { background: '#ffffff', foreground: '#172033', cursor: '#2563eb', cursorAccent: '#ffffff', selectionBackground: '#cfe2ff' };
  }, [theme]);

  useEffect(() => {
    if (!visible) return;
    const term = termRef.current;
    if (!term) return;
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
      term.focus();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [visible]);

  return <div ref={hostRef} className="term-host" style={{ display: visible ? 'block' : 'none' }} />;
}

function RunCard({
  receipt, selected, query, registerRef,
}: {
  receipt: ToolReceipt;
  selected?: boolean;
  query: string;
  registerRef: (id: string, el: HTMLDivElement | null) => void;
}) {
  const [open, setOpen] = useState(true);
  const output = receiptOutput(receipt);
  const failed = receipt.exitCode !== null && receipt.exitCode !== 0;
  const lower = query.trim().toLowerCase();
  const lines = output.split('\n');
  const shown = lower ? lines.filter((l) => l.toLowerCase().includes(lower) || receipt.summary.toLowerCase().includes(lower)) : lines;
  const text = shown.join('\n') || '(no output captured)';
  return (
    <div ref={(el) => registerRef(receipt.id, el)} className={`run-card ${failed ? 'failed' : ''} ${selected ? 'selected' : ''}`}>
      <button type="button" className="run-card-head" onClick={() => setOpen((v) => !v)}>
        <span className={`run-icon ${failed ? 'err' : receipt.toolName === 'run_check' ? 'ok' : ''}`}>{receipt.toolName === 'run_check' ? failed ? <XCircle size={16} /> : <CheckCircle2 size={16} /> : <TerminalSquare size={16} />}</span>
        <span className="run-title-main">
          <span className="run-title">{receipt.summary || receipt.toolName}</span>
          <span className="run-sub">{receipt.toolName}{receipt.approvalId ? ' · approved by you' : ''} · {receipt.durationMs !== null ? `${(receipt.durationMs / 1000).toFixed(1)}s` : 'running'}</span>
        </span>
        <span className={`exit-badge ${receipt.exitCode === null ? 'none' : receipt.exitCode === 0 ? 'ok' : 'err'}`}>{receipt.exitCode === null ? receipt.status : `exit ${receipt.exitCode}`}</span>
        <span className="run-chevron">{open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}</span>
      </button>
      {open && (
        <div className="run-body">
          <div className="run-pre-head">
            <button type="button" className="text-btn" onClick={() => void navigator.clipboard.writeText(receiptOutput(receipt) || receipt.summary)}><Copy size={12} /> Copy log</button>
          </div>
          <pre className="run-pre">{text}</pre>
          {lower && shown.length === 0 && <div className="run-no-match">No lines contain “{query}”.</div>}
        </div>
      )}
    </div>
  );
}

export function TerminalPanel({ ctrl, active, theme = 'dark' }: { ctrl: Controller; active: boolean; theme?: 'dark' | 'light' | 'system' }) {
  const { workspace, detail } = ctrl;
  const { toast, queueAgentPrompt } = ctrl.actions;
  const api = ctrl.api;
  const [shellFailure, setShellFailure] = useState<{ id: number; title: string; exitCode: number; output: string } | null>(null);
  const [dismissedFailureId, setDismissedFailureId] = useState<number | null>(null);
  const buffersRef = useRef<Map<string, string>>(new Map());
  const sessionTitlesRef = useRef<Map<string, string>>(new Map());
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [activeSession, setActiveSession] = useState<string | null>(null);
  const [mode, setMode] = useState<'shells' | 'runs'>('shells');
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [errorCursor, setErrorCursor] = useState(0);
  const termsRef = useRef<Map<string, Terminal>>(new Map());
  const runRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const autoCreated = useRef<string | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSession;

  const register = useCallback((id: string, term: Terminal | null) => {
    if (term) termsRef.current.set(id, term);
    else termsRef.current.delete(id);
  }, []);

  const registerRun = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) runRefs.current.set(id, el);
    else runRefs.current.delete(id);
  }, []);

  const addSession = useCallback(async () => {
    if (!workspace) return;
    setCreating(true);
    try {
      const info = await api.terminal.create({ workspaceId: workspace.id, title: `shell ${sessions.length + 1}` });
      sessionTitlesRef.current.set(info.id, info.title);
      setSessions((prev) => [...prev, info]);
      setActiveSession(info.id);
      setMode('shells');
    } catch (err) {
      toast('error', cleanError(err));
    } finally {
      setCreating(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, workspace, sessions.length, toast]);

  useEffect(() => {
    if (!workspace) return;
    if (autoCreated.current === workspace.id) return;
    autoCreated.current = workspace.id;
    void addSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace?.id]);

  useEffect(() => {
    const offData = api.terminal.onData(({ sessionId, data }) => {
      const prev = buffersRef.current.get(sessionId) ?? '';
      buffersRef.current.set(sessionId, (prev + data).slice(-5000));
      termsRef.current.get(sessionId)?.write(data);
    });
    const offExit = api.terminal.onExit(({ sessionId, exitCode }) => {
      const term = termsRef.current.get(sessionId);
      term?.write(`\r\n\x1b[38;5;244m[process exited with code ${exitCode ?? 'unknown'}]\x1b[0m\r\n`);
      setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, alive: false } : s)));
      if (typeof exitCode === 'number' && exitCode !== 0) {
        const raw = buffersRef.current.get(sessionId) ?? '';
        const clean = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').trim();
        const output = clean.split('\n').slice(-30).join('\n').slice(-3000);
        setShellFailure({
          id: Date.now(),
          title: sessionTitlesRef.current.get(sessionId) ?? 'shell',
          exitCode,
          output,
        });
      }
    });
    return () => { offData(); offExit(); };
  }, [api]);

  const closeSession = async (id: string) => {
    const session = sessions.find((s) => s.id === id);
    if (session?.alive && !window.confirm(`Close terminal “${session.title}”? Its running processes will be stopped.`)) return;
    try {
      await api.terminal.close(id);
    } catch (err) {
      toast('error', cleanError(err));
    }
    buffersRef.current.delete(id);
    sessionTitlesRef.current.delete(id);
    const remaining = sessions.filter((s) => s.id !== id);
    setSessions(remaining);
    if (activeSession === id) setActiveSession(remaining.length ? remaining[remaining.length - 1].id : null);
  };

  const copyBuffer = async () => {
    const term = activeSession ? termsRef.current.get(activeSession) : null;
    if (!term) return;
    const selection = term.getSelection();
    if (selection) {
      await navigator.clipboard.writeText(selection).catch(() => undefined);
      toast('success', 'Copied selected terminal text.');
      return;
    }
    term.selectAll();
    const all = term.getSelection();
    term.clearSelection();
    await navigator.clipboard.writeText(all).catch(() => undefined);
    toast('success', 'Copied terminal buffer.');
  };

  const allRuns = useMemo(() => (detail?.receipts ?? []).filter((r) => r.toolName === 'run_check' || r.exitCode !== null || r.stdout || r.stderr).slice().reverse(), [detail?.receipts]);
  const q = query.trim().toLowerCase();
  const runs = allRuns.filter((r) => !q || r.summary.toLowerCase().includes(q) || receiptOutput(r).toLowerCase().includes(q) || r.toolName.toLowerCase().includes(q));
  const errorRuns = runs.filter((r) => (r.exitCode !== null && r.exitCode !== 0) || r.status === 'error');

  const gotoError = (direction: 1 | -1) => {
    if (!errorRuns.length) {
      toast('info', 'No failing task runs are in this list.');
      return;
    }
    const next = (errorCursor + direction + errorRuns.length) % errorRuns.length;
    setErrorCursor(next);
    const el = runRefs.current.get(errorRuns[next].id);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  if (!workspace) {
    return (
      <div className="terminal-empty">
        <div className="empty-illustration"><SquareTerminal size={30} /></div>
        <h2>No project open</h2>
        <p>Open a project to start an interactive terminal session or review task output.</p>
      </div>
    );
  }

  return (
    <div className="terminal-wrap">
      <div className="terminal-toolbar">
        <div className="term-view-toggle">
          <button type="button" className={mode === 'shells' ? 'active' : ''} onClick={() => setMode('shells')}><SquareTerminal size={14} /> Shells <span className="count-pill">{sessions.length}</span></button>
          <button type="button" className={mode === 'runs' ? 'active' : ''} onClick={() => setMode('runs')}><Clipboard size={14} /> Task output <span className="count-pill">{allRuns.length}</span></button>
        </div>
        {shellFailure && dismissedFailureId !== shellFailure.id && (
          <span className="send-agent-wrap">
            <button
              type="button"
              className="send-agent-pill"
              title="Queue the failing command output as a prompt in the conversation composer"
              onClick={() => {
                const prompt = [
                  `A terminal command exited with code ${shellFailure.exitCode} in ${shellFailure.title}.`,
                  shellFailure.output ? `Recent terminal output:\n${shellFailure.output}` : '',
                  'Diagnose the failure and fix it.',
                ].filter(Boolean).join('\n\n');
                queueAgentPrompt(prompt, 'terminal');
                setDismissedFailureId(shellFailure.id);
                toast('info', 'Terminal failure sent to the conversation composer.');
              }}
            ><Send size={13} /> Send to agent</button>
            <button type="button" className="pill-dismiss" onClick={() => setDismissedFailureId(shellFailure.id)} title="Dismiss"><X size={12} /></button>
          </span>
        )}
        {mode === 'shells' ? (
          <div className="terminal-tools">
            <button type="button" className="btn btn-small btn-secondary" onClick={() => void addSession()} disabled={creating}><Plus size={14} /> New shell</button>
            <button type="button" className="icon-btn small" onClick={() => void copyBuffer()} title="Copy terminal buffer or selection" disabled={!activeSession}><Copy size={14} /></button>
            <button type="button" className="icon-btn small" onClick={() => { const t = activeSession ? termsRef.current.get(activeSession) : null; t?.clear(); }} title="Clear terminal view" disabled={!activeSession}><Eraser size={14} /></button>
          </div>
        ) : (
          <div className="terminal-tools">
            <div className="search-box compact"><TerminalSquare size={13} className="search-icon" /><input value={query} onChange={(e) => { setQuery(e.target.value); setErrorCursor(0); }} placeholder="Filter output…" spellCheck={false} /></div>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => gotoError(-1)} title="Previous failing run"><ChevronUp size={14} /></button>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => gotoError(1)} title="Next failing run"><AlertTriangle size={14} /> {errorRuns.length ? `Error ${errorCursor + 1}/${errorRuns.length}` : 'Errors 0'}</button>
          </div>
        )}
      </div>

      {mode === 'shells' ? (
        <>
          <div className="term-tabs">
            {sessions.map((s) => (
              <div key={s.id} className={`term-tab ${s.id === activeSession ? 'active' : ''}`}>
                <button type="button" className="term-tab-main" onClick={() => setActiveSession(s.id)}>
                  <span className={`task-dot ${s.alive ? 'ok' : 'idle'}`} />
                  <span>{s.title}</span>
                  {!s.alive && <span className="term-dead">exited</span>}
                </button>
                <button type="button" className="term-tab-close" onClick={() => void closeSession(s.id)} title="Close terminal"><X size={12} /></button>
              </div>
            ))}
            <button type="button" className="term-add" onClick={() => void addSession()} title="New shell" disabled={creating}>{creating ? <LoaderCircle size={14} className="spin" /> : <Plus size={14} />}</button>
          </div>
          <div className="term-view">
            {sessions.length === 0 && (
              <div className="term-none">
                <p>No shell session is open.</p>
                <button type="button" className="btn btn-secondary" onClick={() => void addSession()}><Plus size={14} /> Start a shell</button>
              </div>
            )}
            {sessions.map((s) => (
              <TerminalView key={s.id} session={s} visible={active && mode === 'shells' && s.id === activeSession} register={register} theme={theme === 'system' ? 'dark' : theme} />
            ))}
          </div>
          <div className="terminal-foot">
            <span>Real PTY · working directory: <code className="mono">{workspace.path}</code></span>
            <span>Ctrl+C works. Commands here run directly in the project; agent writes and checks still go through Bridge approval.</span>
          </div>
        </>
      ) : (
        <div className="task-runs">
          {!detail && <div className="term-none"><p>No task selected. Task check output appears here after the agent runs an approved command.</p></div>}
          {detail && allRuns.length === 0 && (
            <div className="term-none"><p>No checked task runs yet. In Build mode, approved <code>run_check</code> calls record their exact command output, exit code and diagnostics here.</p></div>
          )}
          {detail && allRuns.length > 0 && runs.length === 0 && <div className="term-none"><p>No task output matches “{query}”.</p></div>}
          {runs.map((r) => <RunCard key={r.id} receipt={r} query={query} registerRef={registerRun} selected={errorRuns[errorCursor]?.id === r.id && errorRuns.length > 0} />)}
        </div>
      )}
    </div>
  );
}
