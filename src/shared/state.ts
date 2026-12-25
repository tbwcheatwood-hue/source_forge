import type { TaskState } from './contracts';

export const TERMINAL_TASK_STATES: TaskState[] = ['completed', 'failed', 'cancelled', 'outcome_unknown'];

export function isActiveState(state: TaskState): boolean {
  return ['inspecting', 'planning', 'executing', 'waiting_for_approval', 'running_checks', 'reconnecting'].includes(state);
}

export function isTerminalState(state: TaskState): boolean {
  return TERMINAL_TASK_STATES.includes(state);
}

export function stateLabel(state: TaskState): string {
  const labels: Record<TaskState, string> = {
    ready: 'Ready',
    inspecting: 'Inspecting project',
    planning: 'Planning',
    executing: 'Executing',
    waiting_for_approval: 'Waiting for approval',
    running_checks: 'Running checks',
    reconnecting: 'Reconnecting',
    paused: 'Paused',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    outcome_unknown: 'Outcome unknown',
  };
  return labels[state];
}

/** States from which a crashed/interrupted task must not silently resume. */
export function recoveryState(hadRunningReceipt: boolean, previous: TaskState): TaskState {
  if (previous === 'waiting_for_approval' || hadRunningReceipt) return 'outcome_unknown';
  if (isActiveState(previous)) return 'paused';
  return previous;
}
