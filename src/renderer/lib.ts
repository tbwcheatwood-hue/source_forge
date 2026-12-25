import type { ApprovalRequest, ModelCapabilities, PatchRecord, TaskDetail, TaskSummary, ToolReceipt } from '../shared/contracts';

export function cleanError(err: unknown): string {
  let message = err instanceof Error ? err.message : String(err);
  message = message.replace(/^Error invoking remote method '[^']+':\s*/i, '').replace(/^(Error|Uncaught Error):\s*/i, '');
  return message || 'Something went wrong.';
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  const diff = Date.now() - date.getTime();
  if (Number.isNaN(diff)) return '';
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.round(diff / 86_400_000)}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function clockTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export function basename(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

export function dirname(path: string): string {
  const parts = path.split('/');
  parts.pop();
  return parts.join('/');
}

export function languageForPath(path: string): string {
  const ext = path.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    json: 'json', css: 'css', scss: 'scss', html: 'html', htm: 'html', md: 'markdown', py: 'python',
    rs: 'rust', go: 'go', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', java: 'java', cs: 'csharp',
    toml: 'ini', yml: 'yaml', yaml: 'yaml', sh: 'shell', bash: 'shell', sql: 'sql', xml: 'xml', txt: 'plaintext',
  };
  return map[ext] ?? 'plaintext';
}

export function toolTitle(toolName: string): string {
  const map: Record<string, string> = {
    list_files: 'Listed project files',
    read_file: 'Read file',
    search_text: 'Searched project',
    update_plan: 'Updated task plan',
    write_file: 'Updated file',
    run_check: 'Ran project check',
  };
  return map[toolName] ?? toolName;
}

export function modeLabel(mode: TaskSummary['mode']): string {
  return mode === 'ask' ? 'Ask' : mode === 'plan' ? 'Plan' : 'Build';
}

export function capIsToolReady(cap: ModelCapabilities | null | undefined): boolean {
  return Boolean(cap && cap.checked && cap.completionOk && cap.toolCallOk && cap.toolRoundTripOk);
}

export function capIsChatReady(cap: ModelCapabilities | null | undefined): boolean {
  return Boolean(cap && cap.checked && cap.completionOk);
}

export function capLabel(cap: ModelCapabilities | null | undefined): string {
  if (!cap || !cap.checked) return 'Not tested';
  if (capIsToolReady(cap)) return 'Tools verified';
  if (cap.completionOk) return 'Chat only';
  return 'Probe failed';
}

export interface EvidenceChecklistItem {
  label: string;
  detail: string;
  state: 'done' | 'failed' | 'active' | 'todo';
}

/** Build a checklist strictly from recorded evidence; no synthetic progress. */
export function evidenceChecklist(detail: TaskDetail | null): EvidenceChecklistItem[] {
  if (!detail) return [];
  const receipts = detail.receipts;
  const inspections = receipts.filter((r) => ['list_files', 'read_file', 'search_text'].includes(r.toolName) && r.status === 'ok');
  const writes = receipts.filter((r) => r.toolName === 'write_file' && r.status === 'ok');
  const appliedWrites = writes.filter((r) => !r.resultJson?.includes('no_change'));
  const checks = receipts.filter((r) => r.toolName === 'run_check' && ['ok', 'error'].includes(r.status));
  const lastCheck = checks[checks.length - 1];
  const state = detail.task.state;
  const running = ['inspecting', 'planning', 'executing', 'waiting_for_approval', 'running_checks', 'reconnecting'].includes(state);
  const items: EvidenceChecklistItem[] = [];
  items.push({
    label: 'Inspect project',
    detail: inspections.length ? `${inspections.length} read${inspections.length === 1 ? '' : 's'} recorded` : 'No project reads yet',
    state: inspections.length ? 'done' : running ? 'active' : 'todo',
  });
  if (detail.task.mode !== 'ask') {
    items.push({
      label: detail.task.mode === 'plan' ? 'Write plan' : 'Make approved changes',
      detail: appliedWrites.length ? `${appliedWrites.length} change${appliedWrites.length === 1 ? '' : 's'} applied` : detail.task.mode === 'plan' ? 'Plan mode is read-only' : 'No changes applied yet',
      state: detail.task.mode === 'plan' ? (detail.plan.length ? 'done' : running ? 'active' : 'todo') : appliedWrites.length ? 'done' : state === 'waiting_for_approval' ? 'active' : running ? 'active' : 'todo',
    });
    if (detail.task.mode === 'build') {
      items.push({
        label: 'Run project checks',
        detail: lastCheck ? lastCheck.summary || (lastCheck.exitCode === 0 ? 'Check passed' : 'Check failed') : 'No check run yet',
        state: lastCheck ? (lastCheck.exitCode === 0 ? 'done' : 'failed') : running ? 'active' : 'todo',
      });
      items.push({
        label: 'Verify result',
        detail: detail.task.verified === true ? 'Passing check after the last edit' : detail.task.verified === false ? 'Not verified by a passing check' : 'No verification recorded',
        state: detail.task.verified === true ? 'done' : detail.task.verified === false && !running ? 'failed' : detail.task.verified === false ? 'active' : 'todo',
      });
    }
  }
  return items;
}

export function summarizeChecks(detail: TaskDetail | null): { passed: number; total: number; lastExit: number | null } {
  const checks = (detail?.receipts ?? []).filter((r) => r.toolName === 'run_check' && ['ok', 'error'].includes(r.status) && r.exitCode !== null);
  return { passed: checks.filter((r) => r.exitCode === 0).length, total: checks.length, lastExit: checks.length ? checks[checks.length - 1].exitCode : null };
}

export function patchSummary(patch: Pick<PatchRecord, 'files'>): { added: number; removed: number } {
  return patch.files.reduce((acc, f) => ({ added: acc.added + f.added, removed: acc.removed + f.removed }), { added: 0, removed: 0 });
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function receiptOutput(receipt: ToolReceipt): string {
  const parts: string[] = [];
  if (receipt.stdout) parts.push(receipt.stdout);
  if (receipt.stderr && receipt.stderr !== receipt.stdout) parts.push(receipt.stderr);
  return parts.join('\n');
}

export function approvalTitle(approval: ApprovalRequest): string {
  if (approval.kind === 'bridge_execute') return 'Approve and run this check?';
  if (approval.kind === 'elicitation') return 'Bridge requests operator confirmation';
  if (approval.kind === 'rollback') return 'Approve rollback?';
  return 'Approve this file change?';
}
