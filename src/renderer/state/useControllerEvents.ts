import { useEffect, type MutableRefObject } from 'react';
import type {
  AppEvent, BridgeStatus, ConnectionTest, ProviderKind, SourceForgeApi, TaskDetail, TaskSummary, Workspace,
} from '../../shared/contracts';
import { liveStore } from './liveStore';
import { isActiveWorkspaceEvent } from './guards';

export interface ControllerEventsDeps {
  api: SourceForgeApi;
  activeWsRef: MutableRefObject<Workspace | null>;
  activeTaskRef: MutableRefObject<string | null>;
  suppressAutoSelectRef: MutableRefObject<boolean>;
  toast: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  refreshChanges: () => Promise<void>;
  refreshMemory: () => Promise<void>;
  refreshProposals: () => Promise<void>;
  refreshOpenTabsFromDisk: (paths?: string[]) => Promise<void>;
  refreshTreeAndGit: (ws: Workspace) => Promise<void>;
  loadTask: (taskId: string) => Promise<void>;
  setTasks: React.Dispatch<React.SetStateAction<TaskSummary[]>>;
  setDetail: React.Dispatch<React.SetStateAction<TaskDetail | null>>;
  setActiveTaskId: React.Dispatch<React.SetStateAction<string | null>>;
  setPendingApproval: React.Dispatch<React.SetStateAction<TaskDetail['approvals'][number] | null>>;
  setBridge: React.Dispatch<React.SetStateAction<BridgeStatus>>;
  setProviderStatuses: React.Dispatch<React.SetStateAction<Record<ProviderKind, ConnectionTest | null>>>;
  mergeCap: (cap: import('../../shared/contracts').ModelCapabilities) => void;
}

/**
 * App event bridge. High-frequency streaming deltas and preview heartbeats go to
 * the external live store, so App/Sidebar/CodePanel do not re-render on each token.
 */
export function useControllerEvents(deps: ControllerEventsDeps): void {
  const {
    api, activeWsRef, activeTaskRef, suppressAutoSelectRef, toast,
    refreshChanges, refreshMemory, refreshProposals, refreshOpenTabsFromDisk, refreshTreeAndGit, loadTask,
    setTasks, setDetail, setActiveTaskId, setPendingApproval, setBridge, setProviderStatuses, mergeCap,
  } = deps;

  useEffect(() => {
    const off = api.onEvent((ev: AppEvent) => {
      const active = activeWsRef.current;
      switch (ev.type) {
        case 'task:update': {
          if (ev.task) {
            if (!isActiveWorkspaceEvent(active?.id, ev.task.workspaceId)) break;
            setTasks((prev) => {
              const next = prev.filter((t) => t.id !== ev.task!.id);
              next.unshift(ev.task!);
              return next.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
            });
            if (ev.task.id === activeTaskRef.current) {
              setDetail((prev) => (prev && prev.task.id === ev.task!.id ? { ...prev, task: ev.task! } : prev));
            }
            if (['completed', 'failed', 'cancelled', 'paused', 'outcome_unknown'].includes(ev.task.state)) {
              liveStore.clearStream(ev.task.id);
              liveStore.clearContext(ev.task.id);
              void refreshProposals();
            }
          } else if (ev.taskId) {
            if (!isActiveWorkspaceEvent(active?.id, ev.workspaceId)) break;
            setTasks((prev) => prev.filter((t) => t.id !== ev.taskId));
            liveStore.clearStream(ev.taskId);
            liveStore.clearSubagents(ev.taskId);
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
          const stream = liveStore.getStream(ev.detail.task.id);
          if (stream && ev.detail.messages.some((m) => m.id === stream.messageId)) {
            liveStore.clearStream(ev.detail.task.id, stream.messageId);
          }
          liveStore.syncSubagents(ev.detail.task.id, ev.detail.subagentRuns ?? []);
          setTasks((prev) => {
            const next = prev.filter((t) => t.id !== ev.detail!.task.id);
            next.unshift(ev.detail!.task);
            return next.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
          });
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
        case 'context:update': {
          if (!ev.taskId) break;
          if (ev.contextUsedTokens === undefined || ev.contextWindowTokens === undefined) break;
          liveStore.setContext(ev.taskId, {
            usedTokens: ev.contextUsedTokens,
            windowTokens: ev.contextWindowTokens,
            maxOutputTokens: ev.contextMaxOutputTokens ?? 0,
            iteration: ev.contextIteration ?? 0,
          });
          break;
        }
        case 'capabilities:update': {
          if (ev.capability) mergeCap(ev.capability);
          break;
        }
        case 'message:delta': {
          if (!ev.taskId || ev.taskId !== activeTaskRef.current || !ev.messageId || !ev.delta) break;
          liveStore.appendStream(ev.taskId, ev.messageId, ev.delta);
          break;
        }
        case 'subagent:start': {
          liveStore.startSubagent(ev);
          break;
        }
        case 'subagent:step': {
          liveStore.stepSubagent(ev);
          break;
        }
        case 'subagent:complete': {
          liveStore.finishSubagent(ev, 'completed');
          break;
        }
        case 'subagent:error': {
          liveStore.finishSubagent(ev, 'error');
          break;
        }
        case 'subagent:cancel': {
          liveStore.finishSubagent(ev, 'cancelled');
          break;
        }
        case 'approval:new': {
          if (!ev.approval || !active || ev.approval.workspaceId !== active.id) break;
          setPendingApproval(ev.approval);
          if (ev.approval.taskId !== activeTaskRef.current) {
            activeTaskRef.current = ev.approval.taskId;
            setActiveTaskId(ev.approval.taskId);
            suppressAutoSelectRef.current = false;
            void loadTask(ev.approval.taskId).catch(() => undefined);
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
          if (ev.session) liveStore.setPreview(ev.session.workspaceId, ev.session);
          break;
        }
        case 'health:update': {
          if (!ev.connection) break;
          const connection = ev.connection;
          setProviderStatuses((prev) => ({ ...prev, [connection.kind]: connection }));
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
  }, [api, activeWsRef, activeTaskRef, suppressAutoSelectRef, toast, refreshChanges, refreshMemory, refreshProposals, refreshOpenTabsFromDisk, refreshTreeAndGit, loadTask, setTasks, setDetail, setActiveTaskId, setPendingApproval, setBridge, setProviderStatuses, mergeCap]);
}
