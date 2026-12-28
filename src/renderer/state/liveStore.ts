import { useSyncExternalStore } from 'react';
import type {
  AppEvent, PreviewSession, SubagentResultStatus, SubagentRole, SubagentRun, SubagentRunStatus, SubagentStep, SubagentStructuredResult,
} from '../../shared/contracts';

export interface StreamingMessage {
  taskId: string;
  messageId: string;
  content: string;
}

export interface LiveSubagentRun {
  id: string;
  conversationId: string;
  turnId: string;
  toolCallId: string | null;
  role: SubagentRole;
  task: string;
  scope: string[];
  status: SubagentRunStatus;
  stepNumber: number;
  maxSteps: number;
  stepCount: number;
  steps: SubagentStep[];
  actionSummary: string | null;
  result: SubagentStructuredResult | null;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

const EMPTY_SUBAGENT_RUNS: LiveSubagentRun[] = [];

export interface LiveContextUsage {
  taskId: string;
  usedTokens: number;
  windowTokens: number;
  maxOutputTokens: number;
  iteration: number;
}

interface LiveState {
  streams: Record<string, StreamingMessage>;
  previews: Record<string, PreviewSession>;
  subagents: Record<string, LiveSubagentRun[]>;
  contexts: Record<string, LiveContextUsage>;
}

/**
 * External store for high-frequency live updates (streaming assistant tokens,
 * dev-server process heartbeats and subagent step ticks). Components subscribe with
 * selector hooks so these updates never re-render App, Sidebar, or CodePanel.
 */
class LiveStore {
  private state: LiveState = { streams: {}, previews: {}, subagents: {}, contexts: {} };
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): LiveState => this.state;

  private emit(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        /* subscriber errors must not break live updates */
      }
    }
  }

  appendStream(taskId: string, messageId: string, delta: string): void {
    const current = this.state.streams[taskId];
    const next: StreamingMessage = current && current.messageId === messageId
      ? { ...current, content: current.content + delta }
      : { taskId, messageId, content: delta };
    this.state = { ...this.state, streams: { ...this.state.streams, [taskId]: next } };
    this.emit();
  }

  getStream(taskId: string | null | undefined): StreamingMessage | null {
    if (!taskId) return null;
    return this.state.streams[taskId] ?? null;
  }

  clearStream(taskId: string, messageId?: string): void {
    const current = this.state.streams[taskId];
    if (!current) return;
    if (messageId && current.messageId !== messageId) return;
    const streams = { ...this.state.streams };
    delete streams[taskId];
    this.state = { ...this.state, streams };
    this.emit();
  }

  setPreview(workspaceId: string, session: PreviewSession): void {
    this.state = { ...this.state, previews: { ...this.state.previews, [workspaceId]: session } };
    this.emit();
  }

  clearPreview(workspaceId: string): void {
    if (!(workspaceId in this.state.previews)) return;
    const previews = { ...this.state.previews };
    delete previews[workspaceId];
    this.state = { ...this.state, previews };
    this.emit();
  }

  getPreview(workspaceId: string | null | undefined): PreviewSession | null {
    if (!workspaceId) return null;
    return this.state.previews[workspaceId] ?? null;
  }

  setContext(taskId: string, usage: Omit<LiveContextUsage, 'taskId'>): void {
    this.state = { ...this.state, contexts: { ...this.state.contexts, [taskId]: { ...usage, taskId } } };
    this.emit();
  }

  clearContext(taskId: string): void {
    if (!(taskId in this.state.contexts)) return;
    const contexts = { ...this.state.contexts };
    delete contexts[taskId];
    this.state = { ...this.state, contexts };
    this.emit();
  }

  getContext(taskId: string | null | undefined): LiveContextUsage | null {
    if (!taskId) return null;
    return this.state.contexts[taskId] ?? null;
  }

  // ---- live subagent state (isolated from React controller state) -------
  private conversationKey(ev: Pick<AppEvent, 'conversationId' | 'taskId'>): string | null {
    return ev.conversationId ?? ev.taskId ?? null;
  }

  private putSubagentRun(conversationId: string, run: LiveSubagentRun): void {
    const list = this.state.subagents[conversationId] ?? [];
    const idx = list.findIndex((r) => r.id === run.id);
    const next = idx >= 0 ? list.map((r, i) => (i === idx ? run : r)) : [...list, run];
    this.state = { ...this.state, subagents: { ...this.state.subagents, [conversationId]: next } };
    this.emit();
  }

  private findSubagentRun(conversationId: string, runId: string): LiveSubagentRun | null {
    return (this.state.subagents[conversationId] ?? []).find((r) => r.id === runId) ?? null;
  }

  startSubagent(ev: AppEvent): void {
    const conversationId = this.conversationKey(ev);
    if (!conversationId || !ev.subagentRunId) return;
    this.putSubagentRun(conversationId, {
      id: ev.subagentRunId, conversationId, turnId: ev.turnId ?? conversationId, toolCallId: ev.toolCallId ?? null,
      role: ev.subagentRole === 'verifier' ? 'verifier' : 'scout', task: ev.subagentTask ?? '', scope: ev.scope ?? [],
      status: 'running', stepNumber: 0, maxSteps: ev.maxSteps ?? 6, stepCount: 0, steps: [],
      actionSummary: null, result: null, durationMs: null, startedAt: ev.startedAt ?? new Date().toISOString(), finishedAt: null, error: null,
    });
  }

  stepSubagent(ev: AppEvent): void {
    const conversationId = this.conversationKey(ev);
    if (!conversationId || !ev.subagentRunId) return;
    const run = this.findSubagentRun(conversationId, ev.subagentRunId);
    if (!run) return;
    const stepNumber = ev.stepNumber ?? run.stepNumber + 1;
    const actionSummary = ev.actionSummary ?? '';
    const steps = [...run.steps, { stepNumber, actionSummary, at: new Date().toISOString() }];
    this.putSubagentRun(conversationId, {
      ...run,
      stepNumber: Math.max(stepNumber, run.stepNumber),
      maxSteps: ev.maxSteps ?? run.maxSteps,
      stepCount: Math.max(steps.length, run.stepCount),
      steps,
      actionSummary,
    });
  }

  finishSubagent(ev: AppEvent, status: SubagentRunStatus): void {
    const conversationId = this.conversationKey(ev);
    if (!conversationId || !ev.subagentRunId) return;
    const run = this.findSubagentRun(conversationId, ev.subagentRunId);
    const result = ev.structuredResult ?? run?.result ?? null;
    const stepCount = ev.stepCount ?? run?.stepCount ?? 0;
    this.putSubagentRun(conversationId, {
      id: ev.subagentRunId, conversationId, turnId: ev.turnId ?? run?.turnId ?? conversationId,
      toolCallId: ev.toolCallId ?? run?.toolCallId ?? null,
      role: ev.subagentRole ?? run?.role ?? 'scout', task: ev.subagentTask ?? run?.task ?? '', scope: ev.scope ?? run?.scope ?? [],
      status, stepNumber: Math.max(stepCount, run?.stepNumber ?? 0), maxSteps: ev.maxSteps ?? run?.maxSteps ?? 6,
      stepCount: Math.max(stepCount, run?.stepCount ?? 0), steps: run?.steps ?? [],
      actionSummary: run?.actionSummary ?? null, result, durationMs: ev.durationMs ?? run?.durationMs ?? null,
      startedAt: ev.startedAt ?? run?.startedAt ?? new Date().toISOString(), finishedAt: new Date().toISOString(),
      error: ev.error ?? null,
    });
  }

  /** Reconcile live run cards with persisted SQLite rows (after detail loads, rewind or removal). */
  syncSubagents(conversationId: string, runs: SubagentRun[]): void {
    const live = this.state.subagents[conversationId] ?? EMPTY_SUBAGENT_RUNS;
    const next: LiveSubagentRun[] = runs.map((r) => {
      const existing = live.find((l) => l.id === r.id) ?? null;
      const merged: LiveSubagentRun = {
        id: r.id, conversationId: r.conversationId, turnId: r.turnId, toolCallId: r.toolCallId, role: r.role,
        task: r.task, scope: r.scope,
        status: r.status,
        stepNumber: r.status === 'running' && existing ? Math.max(existing.stepNumber, r.stepCount) : (r.trace.length || r.stepCount),
        maxSteps: r.maxSteps,
        stepCount: r.status === 'running' && existing ? Math.max(existing.stepCount, r.stepCount) : r.stepCount,
        steps: r.status === 'running' && existing && existing.steps.length > r.trace.length ? existing.steps : r.trace,
        actionSummary: r.status === 'running' && existing ? existing.actionSummary : null,
        result: r.result, durationMs: r.durationMs, startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error,
      };
      if (existing && sameLiveSubagent(existing, merged)) return existing;
      return merged;
    });
    const sameLength = next.length === live.length;
    const sameItems = sameLength && next.every((n, i) => n === live[i]);
    if (sameItems) return;
    if (!next.length) {
      const subagents = { ...this.state.subagents };
      delete subagents[conversationId];
      this.state = { ...this.state, subagents };
      this.emit();
      return;
    }
    this.state = { ...this.state, subagents: { ...this.state.subagents, [conversationId]: next } };
    this.emit();
  }

  clearSubagents(conversationId: string): void {
    if (!(conversationId in this.state.subagents)) return;
    const subagents = { ...this.state.subagents };
    delete subagents[conversationId];
    this.state = { ...this.state, subagents };
    this.emit();
  }

  getSubagentRuns(conversationId: string | null | undefined): LiveSubagentRun[] {
    if (!conversationId) return EMPTY_SUBAGENT_RUNS;
    return this.state.subagents[conversationId] ?? EMPTY_SUBAGENT_RUNS;
  }
}

function sameLiveSubagent(a: LiveSubagentRun, b: LiveSubagentRun): boolean {
  return a.status === b.status
    && a.stepNumber === b.stepNumber
    && a.stepCount === b.stepCount
    && a.maxSteps === b.maxSteps
    && a.durationMs === b.durationMs
    && a.task === b.task
    && a.error === b.error
    && a.toolCallId === b.toolCallId
    && a.steps.length === b.steps.length
    && JSON.stringify(a.result) === JSON.stringify(b.result);
}

export const liveStore = new LiveStore();

export function useStreamingMessage(taskId: string | null | undefined): StreamingMessage | null {
  return useSyncExternalStore(
    liveStore.subscribe,
    () => liveStore.getStream(taskId),
    () => null,
  );
}

export function useContextUsage(taskId: string | null | undefined): LiveContextUsage | null {
  return useSyncExternalStore(
    liveStore.subscribe,
    () => liveStore.getContext(taskId),
    () => null,
  );
}

export function usePreviewSession(workspaceId: string | null | undefined): PreviewSession | null {
  return useSyncExternalStore(
    liveStore.subscribe,
    () => liveStore.getPreview(workspaceId),
    () => null,
  );
}

export function useSubagentRuns(conversationId: string | null | undefined): LiveSubagentRun[] {
  return useSyncExternalStore(
    liveStore.subscribe,
    () => liveStore.getSubagentRuns(conversationId),
    () => EMPTY_SUBAGENT_RUNS,
  );
}
