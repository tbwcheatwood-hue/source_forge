import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, BookOpen, CheckCircle2, ChevronDown, ChevronUp, CircleStop, Clock3, Code2, FileCode2, FileDown, FileText, FlaskConical, History,
  ImagePlus, Info, ListChecks, LoaderCircle, MessageSquare, Paperclip, Pause, Play, Plus, RotateCcw, Send, ShieldAlert, ShieldCheck, ShieldX,
  Sparkles, Trash2, X, XCircle,
} from 'lucide-react';
import type {
  ApprovalRequest, Attachment, ChatMessage, SubagentRole, SubagentRun, SubagentRunStatus, TaskDetail, TaskMode, ToolReceipt, TurnCheckpoint,
} from '../../shared/contracts';
import { capIsToolReady, cleanError, clockTime, modeLabel, relativeTime, truncate } from '../lib';
import type { Controller } from '../state/useController';
import type { RewindScope } from '../../shared/contracts';
import { formatPickedElementContext } from '../../shared/previewPicker';
import { useContextUsage, useStreamingMessage, useSubagentRuns, type LiveSubagentRun, type StreamingMessage } from '../state/liveStore';
import { BrandMark } from './Brand';

function MarkdownLite({ text }: { text: string }) {
  const parts = text.split(/```/);
  return (
    <div className="md-lite">
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          const lines = part.replace(/^\r?\n/, '').split(/\r?\n/);
          const first = lines[0]?.trim() ?? '';
          const hasLang = /^[A-Za-z0-9_+#.-]+$/.test(first) && first.length <= 16;
          const code = (hasLang ? lines.slice(1) : lines).join('\n').replace(/\s+$/, '');
          return <pre key={i} className="md-code"><code>{code}</code></pre>;
        }
        if (!part) return null;
        const paragraphs = part.split(/\n{2,}/);
        return paragraphs.map((p, j) => {
          const inline = p.split(/(`[^`\n]+`)/g).map((chunk, k) => (chunk.startsWith('`') && chunk.endsWith('`') && chunk.length > 2 ? <code key={k} className="md-inline">{chunk.slice(1, -1)}</code> : <span key={k}>{chunk}</span>));
          return <p key={`${i}-${j}`}>{inline}</p>;
        });
      })}
    </div>
  );
}

function receiptIcon(toolName: string) {
  if (toolName === 'write_file') return <FileCode2 size={16} />;
  if (toolName === 'run_check') return <FlaskConical size={16} />;
  if (toolName === 'search_text') return <FileText size={16} />;
  if (toolName === 'update_plan') return <ListChecks size={16} />;
  if (toolName === 'list_files') return <BookOpen size={16} />;
  return <FileText size={16} />;
}

function receiptAction(toolName: string): string {
  if (toolName === 'write_file') return 'Changed file';
  if (toolName === 'run_check') return 'Project check';
  if (toolName === 'list_files') return 'Project tour';
  if (toolName === 'read_file') return 'Read file';
  if (toolName === 'search_text') return 'Search';
  if (toolName === 'update_plan') return 'Plan';
  return toolName;
}

function statusVisual(status: ToolReceipt['status']) {
  if (status === 'ok') return { Icon: CheckCircle2, cls: 'ok', label: 'Done' };
  if (status === 'error') return { Icon: XCircle, cls: 'err', label: 'Failed' };
  if (status === 'denied') return { Icon: ShieldX, cls: 'denied', label: 'Denied' };
  if (status === 'pending_approval') return { Icon: Clock3, cls: 'pending', label: 'Needs approval' };
  if (status === 'unknown') return { Icon: AlertTriangle, cls: 'unknown', label: 'Outcome unknown' };
  return { Icon: LoaderCircle, cls: 'running', label: 'Running' };
}

function approvalBadge(approval: ApprovalRequest | undefined): { text: string; cls: string } | null {
  if (!approval) return null;
  if (approval.status === 'approved') return { text: 'Approved by you', cls: 'ok' };
  if (approval.status === 'denied') return { text: 'Denied by you', cls: 'denied' };
  if (approval.status === 'expired') return { text: 'Approval expired', cls: 'expired' };
  return { text: 'Awaiting your approval', cls: 'pending' };
}

function ReceiptCard({ receipt, approvals }: { receipt: ToolReceipt; approvals: ApprovalRequest[] }) {
  const [open, setOpen] = useState(false);
  const visual = statusVisual(receipt.status);
  const Icon = visual.Icon;
  const approval = receipt.approvalId ? approvals.find((a) => a.id === receipt.approvalId) : undefined;
  const badge = approvalBadge(approval);
  let prettyArgs = receipt.argsJson;
  try { prettyArgs = JSON.stringify(JSON.parse(receipt.argsJson), null, 2); } catch { /* keep raw */ }
  let prettyResult = receipt.resultJson ?? '';
  try { prettyResult = JSON.stringify(JSON.parse(prettyResult), null, 2); } catch { /* keep raw */ }
  const hasDetail = Boolean(prettyArgs || prettyResult || receipt.stdout || receipt.stderr);
  return (
    <div className={`receipt-card ${receipt.status === 'pending_approval' ? 'pending' : ''}`}>
      <button type="button" className="receipt-head" onClick={() => hasDetail && setOpen((v) => !v)} aria-expanded={open}>
        <span className={`receipt-icon ${receipt.toolName === 'run_check' ? 'check' : receipt.toolName === 'write_file' ? 'write' : ''}`}>{receiptIcon(receipt.toolName)}</span>
        <span className="receipt-main">
          <span className="receipt-title">{receiptAction(receipt.toolName)}<span className="receipt-tool-name">{receipt.toolName}</span></span>
          <span className="receipt-summary">{receipt.summary || (receipt.status === 'running' ? 'Working…' : visual.label)}</span>
        </span>
        <span className="receipt-side">
          {badge && <span className={`receipt-approval ${badge.cls}`}>{badge.cls === 'ok' ? <ShieldCheck size={11} /> : badge.cls === 'pending' ? <Clock3 size={11} /> : <ShieldX size={11} />}{badge.text}</span>}
          {receipt.suspicious && <span className="receipt-suspicious" title="Repository or tool content matched an untrusted-instruction pattern. It was treated as data only."><AlertTriangle size={11} /> Flagged content</span>}
          <span className={`receipt-status ${visual.cls}`}><Icon size={16} className={receipt.status === 'running' || receipt.status === 'pending_approval' ? 'spin' : ''} /><span>{visual.label}</span></span>
          {hasDetail && <span className="receipt-chevron">{open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>}
        </span>
      </button>
      {open && hasDetail && (
        <div className="receipt-detail">
          <div className="receipt-detail-cols">
            <div>
              <div className="receipt-detail-label">Arguments</div>
              <pre>{truncate(prettyArgs, 5000)}</pre>
            </div>
            <div>
              <div className="receipt-detail-label">Result{receipt.exitCode !== null ? ` · exit ${receipt.exitCode}` : ''}{receipt.durationMs !== null ? ` · ${(receipt.durationMs / 1000).toFixed(2)}s` : ''}</div>
              <pre>{truncate(prettyResult || '(no result recorded yet)', 7000)}</pre>
            </div>
          </div>
          {receipt.stderr && receipt.stderr !== receipt.stdout && (
            <div>
              <div className="receipt-detail-label">Standard error</div>
              <pre className="receipt-err">{truncate(receipt.stderr, 5000)}</pre>
            </div>
          )}
          {receipt.rawOutputPath && (
            <div className="receipt-detail-label">Full raw output saved locally: <span className="mono">{receipt.rawOutputPath}</span></div>
          )}
        </div>
      )}
    </div>
  );
}

function formatSubagentDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  return ms >= 10_000 ? `${(ms / 1000).toFixed(0)}s` : `${(ms / 1000).toFixed(1)}s`;
}

function SubagentCard({ receipt, run, live }: { receipt: ToolReceipt; run?: SubagentRun; live?: LiveSubagentRun }) {
  const [open, setOpen] = useState(false);
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(receipt.argsJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    /* keep empty args */
  }
  const role: SubagentRole = (live?.role ?? run?.role ?? args.role) === 'verifier' ? 'verifier' : 'scout';
  const taskText = String(live?.task ?? run?.task ?? args.task ?? '').trim() || 'Subagent task';
  const status: SubagentRunStatus = live?.status ?? run?.status
    ?? (receipt.status === 'running' ? 'running' : receipt.status === 'denied' ? 'cancelled' : receipt.status === 'error' ? 'error' : 'completed');
  const result = live?.result ?? run?.result ?? null;
  const steps = live?.steps?.length ? live.steps : run?.trace ?? [];
  const running = status === 'running';
  const stepNumber = live?.stepNumber ?? run?.stepCount ?? 0;
  const maxSteps = live?.maxSteps ?? run?.maxSteps ?? 6;
  const stepCount = live?.stepCount ?? run?.stepCount ?? steps.length;
  const durationMs = live?.durationMs ?? run?.durationMs ?? receipt.durationMs;
  let badge: { text: string; cls: string };
  if (running) badge = { text: `Step ${Math.max(1, stepNumber || 1)}/${maxSteps}`, cls: 'running' };
  else if (status === 'error' || result?.status === 'error') badge = { text: 'Error', cls: 'err' };
  else if (status === 'cancelled') badge = { text: 'Stopped', cls: 'denied' };
  else if (result?.status === 'partial') badge = { text: `Partial · ${stepCount} step${stepCount === 1 ? '' : 's'}`, cls: 'pending' };
  else if (role === 'verifier' && result?.status === 'pass') badge = { text: 'Pass', cls: 'ok' };
  else if (role === 'verifier' && result?.status === 'fail') badge = { text: 'Fail', cls: 'err' };
  else badge = { text: `Done · ${stepCount} step${stepCount === 1 ? '' : 's'}${durationMs !== null && durationMs !== undefined ? ` · ${formatSubagentDuration(durationMs)}` : ''}`, cls: 'ok' };
  const hasDetail = steps.length > 0 || Boolean(result) || Boolean(live?.error ?? run?.error);
  return (
    <div className={`receipt-card subagent-card ${running ? 'subagent-running' : ''}`}>
      <button type="button" className="receipt-head" onClick={() => hasDetail && setOpen((v) => !v)} aria-expanded={open}>
        <span className={`receipt-icon subagent-icon ${role === 'verifier' ? 'check' : ''}`}>{role === 'verifier' ? <FlaskConical size={16} /> : <BookOpen size={16} />}</span>
        <span className="receipt-main">
          <span className="receipt-title">
            <span className={`subagent-role-pill ${role}`}>{role === 'verifier' ? 'Verifier' : 'Scout'}</span>
            <span className="subagent-task">{truncate(taskText.replace(/\s+/g, ' '), 72)}</span>
          </span>
          <span className="receipt-summary">{running ? (live?.actionSummary || 'Exploring read-only…') : (result?.summary ?? run?.error ?? receipt.summary) || 'Finished'}</span>
        </span>
        <span className="receipt-side">
          <span className={`receipt-status ${badge.cls}`}>{running && <LoaderCircle size={14} className="spin" />}<span>{badge.text}</span></span>
          {hasDetail && <span className="receipt-chevron">{open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>}
        </span>
      </button>
      {open && hasDetail && (
        <div className="receipt-detail subagent-detail">
          <div className="receipt-detail-label">Steps</div>
          {steps.length > 0 ? (
            <ol className="subagent-steps">
              {steps.map((s) => (
                <li key={`${s.stepNumber}-${s.at}`}><span className="subagent-step-num">{s.stepNumber}</span><span>{s.actionSummary}</span></li>
              ))}
            </ol>
          ) : (
            <div className="subagent-empty">No steps recorded yet.</div>
          )}
          {result && (
            <div className="subagent-summary">
              <div className="receipt-detail-label">Summary</div>
              <p className="subagent-summary-text">{result.summary || '(no summary)'}</p>
              {result.findings && result.findings.length > 0 && (
                <ul className="subagent-list">
                  {result.findings.map((f, i) => (
                    <li key={i}><span className="mono">{f.path}{f.lines ? `:${f.lines}` : ''}</span> — {f.detail}</li>
                  ))}
                </ul>
              )}
              {result.commands_run && result.commands_run.length > 0 && (
                <div className="subagent-commands">
                  {result.commands_run.map((c, i) => (
                    <div key={i}><span className="mono">{c.command}</span> <span className={c.exit_code === 0 ? 'ok-text' : 'err-text'}>exit {c.exit_code ?? '—'}</span></div>
                  ))}
                </div>
              )}
              {result.failures && result.failures.length > 0 && (
                <ul className="subagent-list failures">
                  {result.failures.map((f, i) => (
                    <li key={i}><span className="mono">{f.path}{f.line ? `:${f.line}` : ''}</span> — {f.error}</li>
                  ))}
                </ul>
              )}
              {result.truncated && <div className="subagent-truncated">Result was trimmed or stopped early (truncated).</div>}
            </div>
          )}
          {status === 'error' && (live?.error ?? run?.error) && <div className="subagent-error">{live?.error ?? run?.error}</div>}
        </div>
      )}
    </div>
  );
}

type TimelineEntry =
  | { kind: 'message'; ts: number; order: number; message: ChatMessage }
  | { kind: 'receipt'; ts: number; order: number; receipt: ToolReceipt };

function Timeline({ detail, running, streaming, turnCheckpoints, onRewind, rewinding, liveSubagents }: {
  detail: TaskDetail;
  running: boolean;
  streaming: StreamingMessage | null;
  turnCheckpoints: TurnCheckpoint[];
  onRewind: (turnId: string, scope: RewindScope) => Promise<void>;
  rewinding: boolean;
  liveSubagents: LiveSubagentRun[];
}) {
  const [rewindMenuTurn, setRewindMenuTurn] = useState<string | null>(null);
  const prevUserByMsg = useMemo(() => {
    const map = new Map<string, string>();
    let lastUser: string | null = null;
    for (const m of detail.messages) {
      if (m.role === 'user') lastUser = m.id;
      else if (m.role === 'assistant' && lastUser) map.set(m.id, lastUser);
    }
    return map;
  }, [detail.messages]);
  // One rewind control per user turn: show it on the last assistant message of that turn only.
  const lastAssistantByTurn = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of detail.messages) {
      if (m.role !== 'assistant') continue;
      const turnId = prevUserByMsg.get(m.id) ?? m.id;
      map.set(turnId, m.id);
    }
    return map;
  }, [detail.messages, prevUserByMsg]);
  const items = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    detail.messages.forEach((message, index) => {
      if (message.role === 'tool') return;
      entries.push({ kind: 'message', ts: new Date(message.createdAt).getTime() || 0, order: index, message });
    });
    if (streaming && !detail.messages.some((m) => m.id === streaming.messageId)) {
      entries.push({
        kind: 'message', ts: Number.MAX_SAFE_INTEGER, order: 100000,
        message: { id: streaming.messageId, taskId: detail.task.id, role: 'assistant', content: streaming.content, createdAt: new Date().toISOString() },
      });
    }
    detail.receipts.forEach((receipt, index) => {
      entries.push({ kind: 'receipt', ts: new Date(receipt.startedAt).getTime() || 0, order: 1000 + index, receipt });
    });
    return entries.sort((a, b) => (a.ts - b.ts) || (a.order - b.order));
  }, [detail, streaming]);
  const lastAssistantId = useMemo(() => {
    for (let i = detail.messages.length - 1; i >= 0; i--) if (detail.messages[i].role === 'assistant') return detail.messages[i].id;
    return null;
  }, [detail.messages]);

  return (
    <>
      {items.map((item) => {
        if (item.kind === 'receipt') {
          if (item.receipt.toolName === 'run_subagent') {
            const run = (detail.subagentRuns ?? []).find((r) => r.toolCallId === item.receipt.toolCallId);
            const live = liveSubagents.find((l) => l.toolCallId === item.receipt.toolCallId || (run && l.id === run.id));
            return <SubagentCard key={`r-${item.receipt.id}`} receipt={item.receipt} run={run} live={live} />;
          }
          return <ReceiptCard key={`r-${item.receipt.id}`} receipt={item.receipt} approvals={detail.approvals} />;
        }
        const m = item.message;
        if (m.role === 'system') {
          return <div key={`m-${m.id}`} className="runtime-note"><Info size={13} /><span>{m.content}</span></div>;
        }
        if (m.role === 'user') {
          return (
            <div key={`m-${m.id}`} className="msg user">
              <div className="msg-body">
                <div className="bubble user-bubble">{m.content}</div>
                {m.attachments && m.attachments.length > 0 && (
                  <div className="msg-atts">{m.attachments.map((a) => <span key={a.id} className="attach-chip static"><Paperclip size={11} />{a.name}</span>)}</div>
                )}
                <div className="msg-time">
                  {clockTime(m.createdAt)}
                </div>
              </div>
              <div className="avatar user-avatar"><span>You</span></div>
            </div>
          );
        }
        const isStreamingMsg = Boolean(running && streaming && m.id === streaming.messageId);
        const showTyping = isStreamingMsg ? !m.content : running && m.id === lastAssistantId && !m.content;
        const assistantTurnId = prevUserByMsg.get(m.id) ?? m.id;
        const assistantCheckpoint = turnCheckpoints.find((c) => c.turnId === assistantTurnId);
        const isLastAssistantInTurn = lastAssistantByTurn.get(assistantTurnId) === m.id;
        const menuOpen = rewindMenuTurn === m.id;
        return (
          <div key={`m-${m.id}`} className="msg assistant">
            <div className="avatar sf-avatar"><BrandMark size={17} /></div>
            <div className="msg-body">
              <div className="bubble assistant-bubble">
                {showTyping ? <span className="typing"><span /><span /><span /></span> : <MarkdownLite text={m.content} />}
              </div>
              <div className="msg-time">
                {clockTime(m.createdAt)}{showTyping || isStreamingMsg ? ' · generating' : ''}
                {assistantCheckpoint && !running && isLastAssistantInTurn && (
                  <span className="rewind-wrap">
                    <button
                      type="button"
                      className="rewind-icon-btn"
                      disabled={rewinding}
                      title="Rewind to before this turn"
                      aria-label="Rewind to before this turn"
                      onClick={() => setRewindMenuTurn(menuOpen ? null : m.id)}
                    ><RotateCcw size={11} /></button>
                    {menuOpen && (
                      <span className="rewind-popover" role="menu">
                        <button type="button" role="menuitem" disabled={rewinding} onClick={() => { setRewindMenuTurn(null); void onRewind(assistantTurnId, 'files'); }}>Files only</button>
                        <button type="button" role="menuitem" disabled={rewinding} onClick={() => { setRewindMenuTurn(null); void onRewind(assistantTurnId, 'chat'); }}>Chat only</button>
                        <button type="button" role="menuitem" disabled={rewinding} onClick={() => { setRewindMenuTurn(null); void onRewind(assistantTurnId, 'both'); }}>Files &amp; Chat</button>
                      </span>
                    )}
                  </span>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

export function ConversationPanel({ ctrl }: { ctrl: Controller }) {
  const { workspace, detail, activeTaskId, tasks, currentCap, currentProvider, currentModel, bridge, runningTask, hasPendingApproval, probeRunning, pendingApproval, queuedPrompt, agentMode, pickedElement, openTabs, verificationGate } = ctrl;
  const { selectTask, newTask, sendTask, pauseTask, stopTask, resumeTask, reconcileTask, removeTask, attachActiveFile, attachImage, probeSelectedModel, retryBridge, rewindTask, clearQueuedPrompt, toast, setAgentMode, verifyTask, exportTask } = ctrl.actions;
  const { setPickedElement } = ctrl.setters;
  const streaming = useStreamingMessage(detail?.task.id ?? null);
  const liveSubagents = useSubagentRuns(detail?.task.id ?? null);
  const liveContext = useContextUsage(activeTaskId);
  const { setSettingsOpen, setSettingsTab, setTab } = ctrl.setters;
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<TaskMode>('ask');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [sending, setSending] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [attachBusy, setAttachBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const autoScroll = useRef(true);
  const userPickedMode = useRef(false);

  const toolReady = capIsToolReady(currentCap);
  const bridgeWritable = bridge.state === 'connected' && bridge.readOnly === false && bridge.codingMode === true && !bridge.killSwitch;
  const state = detail?.task.state ?? null;
  const paused = state === 'paused';
  const outcomeUnknown = state === 'outcome_unknown';
  const canSendState = !runningTask && !paused && !outcomeUnknown;
  const buildBlocked = mode === 'build' && !toolReady
    ? (currentCap?.checked ? 'This model can chat but is not verified for reliable tool use. Build mode needs a verified tool-calling model.' : 'Test the selected model before using Build mode. A listed model is not automatically tool-capable.')
    : mode === 'build' && !bridgeWritable
      ? (bridge.state !== 'connected' ? 'Tim\'s MCP Bridge is not connected. Build mode cannot inspect, edit or run checks without it.' : bridge.readOnly ? 'The Bridge is in read-only mode. Enable write access in Settings > Bridge to let Build mode edit files.' : bridge.killSwitch ? 'The Bridge kill switch is engaged.' : 'The Bridge is not in coding mode.')
      : null;

  useEffect(() => {
    if (userPickedMode.current) return;
    if (mode !== 'build' && toolReady && bridgeWritable && !activeTaskId) setMode('build');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolReady, bridgeWritable, activeTaskId]);

  useEffect(() => {
    if (detail) setMode(detail.task.mode);
    else if (!toolReady) setMode('ask');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTaskId]);

  useEffect(() => {
    setInput('');
    setAttachments([]);
    setErrorText(null);
    setHistoryOpen(false);
    userPickedMode.current = false;
    autoScroll.current = true;
  }, [activeTaskId, workspace?.id]);

  useEffect(() => {
    if (!queuedPrompt) return;
    setInput(queuedPrompt.text);
    if (queuedPrompt.mode) {
      userPickedMode.current = true;
      setMode(queuedPrompt.mode);
    }
    clearQueuedPrompt();
    autoScroll.current = true;
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
      el.focus();
    }, 40);
  }, [queuedPrompt, clearQueuedPrompt]);

  useEffect(() => {
    if (!historyOpen) return;
    const close = (e: MouseEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) setHistoryOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [historyOpen]);

  const timelineKey = detail ? `${detail.task.id}:${detail.messages.length}:${detail.receipts.length}:${detail.task.state}` : 'none';
  useEffect(() => {
    if (!autoScroll.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [timelineKey]);

  useEffect(() => {
    if (!autoScroll.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [detail?.messages, detail?.receipts]);

  useEffect(() => {
    if (!autoScroll.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streaming?.messageId, streaming?.content]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    autoScroll.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  };

  const pickMode = (next: TaskMode) => {
    userPickedMode.current = true;
    setMode(next);
  };

  const handleRewind = async (turnId: string, scope: RewindScope) => {
    if (scope !== 'chat' && openTabs.some((t) => t.dirty)) {
      if (!window.confirm('You have unsaved editor buffers. Rewind restores files on disk and will discard those unsaved edits. Continue?')) return;
    }
    setRewinding(true);
    try {
      await rewindTask(turnId, scope);
    } finally {
      setRewinding(false);
    }
  };

  const runVerificationGate = async (operation?: string) => {
    setVerifyBusy(true);
    try {
      await verifyTask(operation);
    } finally {
      setVerifyBusy(false);
    }
  };

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
  };

  const handleSend = async () => {
    if (sendDisabled) return;
    const baseGoal = input.trim();
    if (!baseGoal) return;
    const goal = pickedElement ? `${baseGoal}\n\n${formatPickedElementContext(pickedElement)}` : baseGoal;
    const atts = attachments;
    const pick = pickedElement;
    setSending(true);
    setErrorText(null);
    setInput('');
    setAttachments([]);
    setPickedElement(null);
    window.setTimeout(resizeTextarea, 0);
    autoScroll.current = true;
    try {
      await sendTask(goal, mode, atts, agentMode);
    } catch (err) {
      const message = cleanError(err);
      setErrorText(message);
      setInput(baseGoal);
      setAttachments(atts);
      setPickedElement(pick);
      toast('error', message);
    } finally {
      setSending(false);
      textareaRef.current?.focus();
    }
  };

  const sendDisabled = sending || !input.trim() || !workspace || !canSendState || hasPendingApproval || Boolean(buildBlocked);

  const addAttachment = (att: Attachment | null) => {
    if (!att) return;
    setAttachments((prev) => [...prev.filter((a) => a.name !== att.name), att]);
    if (att.kind === 'image' && !(ctrl.settings.visionEnabled && currentCap?.supportsVision)) {
      toast('warning', 'Image attached. It will NOT be sent unless vision is enabled in Settings and the model reports vision support.');
    }
  };

  const onAttachFile = async () => {
    setAttachBusy(true);
    addAttachment(await attachActiveFile());
    setAttachBusy(false);
  };
  const onAttachImage = async () => {
    setAttachBusy(true);
    addAttachment(await attachImage());
    setAttachBusy(false);
  };

  const samples: { title: string; detail: string; prompt: string; mode: TaskMode }[] = [
    { title: 'Explain this project', detail: 'Find the entry point and how the pieces fit.', prompt: 'Explain how this project is organized, what the main entry point is, and how I can run and test it.', mode: 'ask' },
    { title: 'Plan a feature', detail: 'Files, steps and acceptance criteria. No edits.', prompt: 'Propose a small, useful feature for this project. List the files to change, the acceptance criteria, and how to verify it. Do not modify files.', mode: 'plan' },
    { title: 'Build a feature', detail: 'Implement, run checks, verify with real output.', prompt: 'Add a small useful feature that fits this project. Read the code first, implement it, run the relevant project checks, and report the real results.', mode: toolReady && bridgeWritable ? 'build' : 'ask' },
  ];

  return (
    <aside className="agent">
      <div className="agent-head">
        <div className="agent-head-left">
          <div className="agent-head-icon"><MessageSquare size={17} /></div>
          <div className="agent-head-text">
            <h2>Conversation</h2>
            <span title={detail?.task.goal}>{detail ? truncate(detail.task.goal, 38) : workspace ? 'New task' : 'No project open'}</span>
          </div>
        </div>
        <div className="agent-head-right" ref={historyRef}>
          {ctrl.settings.subagents?.enabled && (
            <span className="mini-tag" title="Specialist helpers are enabled in Settings > Agent">
              {liveSubagents.some((r) => r.status === 'running') ? 'Subagent working' : 'Subagents on'}
            </span>
          )}
          <button type="button" className="icon-btn small" onClick={() => setHistoryOpen((v) => !v)} title="Task history" disabled={!workspace}><History size={16} /></button>
          <button type="button" className="icon-btn small" onClick={() => void exportTask()} title="Export this task record (secrets redacted)" disabled={!detail}><FileDown size={16} /></button>
          <button type="button" className="icon-btn small" onClick={newTask} title="Start a new task" disabled={!workspace || runningTask || hasPendingApproval}><Plus size={17} /></button>
          {historyOpen && (
            <div className="dropdown history-menu">
              <div className="dropdown-label">Tasks in this project</div>
              {tasks.length === 0 && <div className="menu-empty">No tasks yet.</div>}
              {tasks.slice(0, 10).map((t) => (
                <button key={t.id} type="button" className={`dropdown-item ${t.id === activeTaskId ? 'active' : ''}`} onClick={() => { setHistoryOpen(false); void selectTask(t.id); }}>
                  <span className="dropdown-item-main"><span className="dropdown-item-title">{truncate(t.goal, 58)}</span><span className="dropdown-item-sub">{modeLabel(t.mode)} · {t.state.replace(/_/g, ' ')} · {relativeTime(t.updatedAt)}</span></span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {detail && (
        <div className="agent-context-bar">
          <span className={`task-state-chip ${state ?? 'ready'}`}><span className={`task-dot ${runningTask ? 'run' : state === 'completed' ? 'ok' : state === 'failed' || state === 'outcome_unknown' ? 'err' : 'idle'}`} />{state === 'ready' ? 'Ready' : state === 'inspecting' ? 'Inspecting project' : state === 'planning' ? 'Planning' : state === 'executing' ? 'Executing' : state === 'waiting_for_approval' ? 'Waiting for approval' : state === 'running_checks' ? 'Running checks' : state === 'reconnecting' ? 'Reconnecting' : state === 'paused' ? 'Paused' : state === 'completed' ? 'Completed' : state === 'failed' ? 'Failed' : state === 'cancelled' ? 'Cancelled' : 'Outcome unknown'}</span>
          <span className="mode-chip">{modeLabel(detail.task.mode)}</span>
          <span className="model-chip" title={`${currentProvider === 'lmstudio' ? 'LM Studio' : 'Temu Borg'} · ${detail.task.model}`}>{truncate(detail.task.model, 24)}</span>
        </div>
      )}

      {detail && verificationGate && detail.task.mode === 'build' && (
        <div className={`verify-bar ${detail.verification ? (detail.verification.status === 'passed' ? 'passed' : 'failed') : 'idle'}`}>
          <FlaskConical size={13} />
          <span className="verify-gate-text" title={verificationGate.reason}>
            Verify gate: <strong>{verificationGate.operation || 'none'}</strong>
            {verificationGate.command ? <span className="mono muted"> · {truncate(verificationGate.command, 34)}</span> : null}
          </span>
          {detail.verification && <span className={`badge ${detail.verification.status === 'passed' ? 'green' : 'red'}`}>{detail.verification.status}</span>}
          <button
            type="button"
            className="text-btn"
            disabled={!verificationGate.operation || runningTask || verifyBusy}
            title={verificationGate.operation ? `Run the real ${verificationGate.operation} check now` : verificationGate.reason}
            onClick={() => void runVerificationGate()}
          >
            {verifyBusy ? 'Running…' : detail.verification ? 'Run again' : 'Run check'}
          </button>
        </div>
      )}

      <div className="conv-scroll" ref={scrollRef} onScroll={onScroll}>
        {!workspace && (
          <div className="conv-welcome">
            <div className="empty-illustration"><Sparkles size={28} /></div>
            <h3>Open a project to start</h3>
            <p>The conversation is scoped to one project. Open a folder in the Workspace panel and describe what you want to build, fix or understand.</p>
          </div>
        )}
        {workspace && !detail && (
          <div className="conv-welcome">
            <div className="welcome-mark"><BrandMark size={30} /></div>
            <h3>What should we build?</h3>
            <p>Describe a goal in plain English. Source Forge inspects the real project, proposes changes, asks your approval and runs actual checks. Pick a starting point or write your own.</p>
            <div className="prompt-cards">
              {samples.map((s) => (
                <button key={s.title} type="button" className="prompt-card" onClick={() => { setInput(s.prompt); pickMode(s.mode); window.setTimeout(() => { resizeTextarea(); textareaRef.current?.focus(); }, 20); }}>
                  <span className="prompt-card-icon">{s.mode === 'ask' ? <MessageSquare size={15} /> : s.mode === 'plan' ? <ListChecks size={15} /> : <Code2 size={15} />}</span>
                  <span className="prompt-card-main"><span className="prompt-card-title">{s.title}</span><span className="prompt-card-detail">{s.detail}</span></span>
                  <ArrowRight size={14} className="prompt-card-arrow" />
                </button>
              ))}
            </div>
            <div className="welcome-note"><ShieldCheck size={13} /> File writes and checks always pause for your approval. Nothing is written from streamed text.</div>
          </div>
        )}
        {workspace && detail && (
          <div className="timeline">
            <Timeline
              detail={detail}
              running={runningTask}
              streaming={streaming}
              turnCheckpoints={detail.turnCheckpoints ?? []}
              onRewind={handleRewind}
              rewinding={rewinding}
              liveSubagents={liveSubagents}
            />

            {paused && (
              <div className="banner blue">
                <Pause size={16} />
                <div><strong>Task paused</strong><span>All recorded tool results and approved changes are kept. Resume continues from the saved state.</span></div>
                <button type="button" className="btn btn-small btn-primary" onClick={() => void resumeTask()}><Play size={13} fill="currentColor" /> Resume</button>
              </div>
            )}
            {outcomeUnknown && (
              <div className="banner amber">
                <AlertTriangle size={16} />
                <div>
                  <strong>Interrupted task · outcome unknown</strong>
                  <span>Source Forge restarted while a tool call was in flight. It will not retry automatically. Review the changes and files first, then choose how to continue.</span>
                  <div className="banner-actions">
                    <button type="button" className="btn btn-small btn-secondary" onClick={() => setTab('changes')}>Review changes</button>
                    <button type="button" className="btn btn-small btn-secondary" onClick={() => void reconcileTask('continue')}>Acknowledge &amp; pause</button>
                    <button type="button" className="btn btn-small btn-danger" onClick={() => void reconcileTask('cancel')}>Cancel task</button>
                  </div>
                </div>
              </div>
            )}
            {state === 'failed' && detail.task.error && !runningTask && (
              <div className="banner red">
                <XCircle size={16} />
                <div><strong>Task stopped</strong><span>{detail.task.error}</span></div>
                <button type="button" className="btn btn-small btn-secondary" onClick={() => void resumeTask()}><RotateCcw size={13} /> Retry run</button>
              </div>
            )}
            {state === 'cancelled' && !runningTask && (
              <div className="banner gray">
                <CircleStop size={16} />
                <div><strong>Cancelled by you</strong><span>Applied changes and tool receipts remain for review. You can undo patches in Changes or resume with a new instruction.</span></div>
              </div>
            )}
            {detail.verification && (
              <details className="verify-output">
                <summary>{detail.verification.operation} {detail.verification.status} · exit {detail.verification.exitCode ?? '—'} · {detail.verification.summary}</summary>
                <pre>{truncate(detail.verification.output, 6000)}</pre>
              </details>
            )}
            {state === 'completed' && detail.task.verified === true && (
              <div className="banner green"><ShieldCheck size={16} /><div><strong>Verified</strong><span>The {verificationGate?.operation ?? 'project'} verification gate passed after the last edit. Preview is not launched automatically: press Run to launch the app.</span></div></div>
            )}
            {state === 'completed' && detail.task.verified === false && (
              <div className="banner amber"><AlertTriangle size={16} /><div><strong>Completed without a passing verification</strong><span>The agent stopped while a check was failing or unverified. Read the real check output before trusting the change.</span></div></div>
            )}
            {runningTask && !pendingApproval && (
              <div className="agent-working"><LoaderCircle size={14} className="spin" /><span>{[state === 'inspecting' ? 'Inspecting project' : state === 'planning' ? 'Planning' : state === 'executing' ? 'Executing' : state === 'waiting_for_approval' ? 'Waiting for approval' : state === 'running_checks' ? 'Running checks' : state === 'reconnecting' ? 'Reconnecting' : state === 'paused' ? 'Paused' : 'Executing']}...</span><span className="muted">Use Pause or Hard stop below. No hidden reasoning is shown.</span></div>
            )}
          </div>
        )}
      </div>

      <div className="composer">
        {workspace && !detail && !toolReady && (
          <div className="composer-info">
            <Info size={13} />
            <span>{currentCap?.checked ? 'This model is chat-only. It can discuss the project but cannot inspect files.' : 'This model has not been tested. Ask/Plan runs as read-only chat without project tools.'}</span>
            <button type="button" className="text-btn" onClick={() => void probeSelectedModel()} disabled={probeRunning || !currentModel}>{probeRunning ? 'Testing…' : 'Test model'}</button>
          </div>
        )}
        {workspace && mode === 'build' && buildBlocked && (
          <div className="composer-warning">
            <AlertTriangle size={14} />
            <span>{buildBlocked}</span>
            <div className="composer-warning-actions">
              {!toolReady && <button type="button" className="text-btn" onClick={() => void probeSelectedModel()} disabled={probeRunning || !currentModel}>{probeRunning ? 'Testing…' : 'Test model'}</button>}
              {toolReady && bridge.state !== 'connected' && <button type="button" className="text-btn" onClick={() => void retryBridge()}>Reconnect</button>}
              {toolReady && bridge.state === 'connected' && !bridgeWritable && <button type="button" className="text-btn" onClick={() => { setSettingsTab('bridge'); setSettingsOpen(true); }}>Bridge settings</button>}
              <button type="button" className="text-btn" onClick={() => pickMode('ask')}>Use Ask instead</button>
            </div>
          </div>
        )}
        {errorText && <div className="composer-error"><XCircle size={13} /><span>{errorText}</span><button type="button" className="text-btn" onClick={() => setErrorText(null)}>Dismiss</button></div>}
        <div className={`composer-box ${runningTask ? 'running' : ''}`}>
          {(attachments.length > 0 || pickedElement) && (
            <div className="composer-atts">
              {pickedElement && (
                <span className="attach-chip element-chip" title={`${pickedElement.selector}${pickedElement.component ? ` · ${pickedElement.component}` : ''}`}>
                  <span className="element-chip-tag">&lt;{pickedElement.tag}&gt;</span>
                  <span>{truncate(pickedElement.component || pickedElement.selector, 28)}</span>
                  <button type="button" onClick={() => setPickedElement(null)} title="Remove picked element"><X size={11} /></button>
                </span>
              )}
              {attachments.map((a) => (
                <span key={a.id} className="attach-chip">
                  {a.kind === 'image' && a.dataUrl ? <img src={a.dataUrl} alt="" /> : <Paperclip size={11} />}
                  <span>{truncate(a.name, 28)}</span>
                  <button type="button" onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))} title="Remove attachment"><X size={11} /></button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="composer-input"
            value={input}
            onChange={(e) => { setInput(e.target.value); resizeTextarea(); }}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!runningTask) void setAgentMode(agentMode === 'plan' ? 'act' : 'plan');
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={!workspace ? 'Open a project to start…' : paused ? 'Task is paused. Press Resume above or start a new task.' : outcomeUnknown ? 'Reconcile the interrupted task first.' : hasPendingApproval ? 'Approve or deny the pending request first…' : detail ? 'Describe a change or ask a question…' : 'Describe what you want to build or fix…'}
            disabled={!workspace || paused || outcomeUnknown || hasPendingApproval}
            rows={1}
            aria-label="Task composer"
            spellCheck={false}
          />
          <div className="composer-meta">
            <div className="composer-left">
              <button type="button" className="icon-btn small" onClick={() => void onAttachFile()} disabled={!workspace || attachBusy} title="Attach the file open in Code"><Paperclip size={16} /></button>
              <button type="button" className="icon-btn small" onClick={() => void onAttachImage()} disabled={!workspace || attachBusy} title="Attach a screenshot (sent only when vision is enabled and supported)"><ImagePlus size={16} /></button>
              <div className="mode-toggle" role="group" aria-label="Task mode">
                {(['ask', 'plan', 'build'] as TaskMode[]).map((m) => (
                  <button key={m} type="button" className={`mode-btn ${mode === m ? 'active' : ''} mode-${m}`} onClick={() => pickMode(m)} title={m === 'ask' ? 'Read-only questions and explanations' : m === 'plan' ? 'Read-only analysis and proposed plan' : 'Execute the task with approved edits and checks'}>
                    {m === 'ask' ? 'Ask' : m === 'plan' ? 'Plan' : 'Build'}
                  </button>
                ))}
              </div>
            </div>
            <div className="composer-right">
              <div className="agent-mode-toggle" role="group" aria-label="Plan or Act" title="Tab in the prompt box toggles Plan and Act">
                <button type="button" className={`agent-mode-btn ${agentMode === 'plan' ? 'active' : ''}`} disabled={runningTask} onClick={() => void setAgentMode('plan')} title="Plan: read-only tools only (Tab)">Plan</button>
                <button type="button" className={`agent-mode-btn ${agentMode === 'act' ? 'active' : ''}`} disabled={runningTask} onClick={() => void setAgentMode('act')} title="Act: edit and command tools are available (Tab)">Act</button>
              </div>
              {runningTask ? (
                <>
                  <button type="button" className="btn btn-small btn-secondary" onClick={() => void pauseTask()} title="Pause at a safe boundary. A running Bridge check keeps running until Hard stop."><Pause size={13} /> Pause</button>
                  <button type="button" className="btn btn-small btn-danger" onClick={() => void stopTask()} title="Hard stop: stop the agent now and cancel any active Bridge check with build_cancel"><CircleStop size={13} /> Hard stop</button>
                </>
              ) : (
                <button type="button" className="send-btn" onClick={() => void handleSend()} disabled={sendDisabled} title={buildBlocked ? buildBlocked : hasPendingApproval ? 'Resolve the approval request first' : 'Send task (Enter)'}>
                  {sending ? <LoaderCircle size={17} className="spin" /> : <Send size={17} />}
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="composer-foot">
          <span>{mode === 'build' ? 'Build' : mode === 'plan' ? 'Plan' : 'Ask'} · {agentMode === 'plan' ? 'Plan (read-only)' : 'Act'} · {mode === 'build' && agentMode === 'act' ? 'edits require approval' : 'read-only tools'}{liveContext ? ` · context ${Math.round((liveContext.usedTokens / Math.max(1, liveContext.windowTokens)) * 100)}%` : ''}</span>
          <span>{!toolReady ? 'Chat only (no verified tools)' : bridge.state === 'connected' ? (bridge.readOnly ? 'Bridge read-only' : 'Bridge coding mode') : 'Bridge offline'} · {currentProvider === 'lmstudio' ? 'LM Studio' : 'Temu Borg'}</span>
        </div>
      </div>
    </aside>
  );
}
