import type {
  AppEvent, ApprovalRequest, ApprovalRules, ToolReceipt,
} from '../../shared/contracts';
import type { Store } from '../db';
import { argsHash, newId, nowIso, redactSecrets } from '../util';
import type { BridgeElicitation } from '../mcp';

/**
 * Strict allowlist for read-only shell commands. Any chaining, redirection,
 * substitution, escaping or non-allowlisted program returns false.
 */
/** Parse a simple command line into tokens. Returns null for chaining, redirection, substitution, quoting or escape problems. */
export function parseSimpleCommand(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (/[\n\r;|&><`$(){}]/.test(trimmed)) return null;
  if (trimmed.includes('\\')) return null;
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (const ch of trimmed) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  if (!tokens.length) return null;
  return tokens;
}

export function isStrictlyReadOnlyCommand(command: string): boolean {
  const tokens = parseSimpleCommand(command);
  if (!tokens) return false;
  const [cmd, ...args] = tokens;
  // Only bare allowlisted program names are accepted; paths cannot smuggle in another binary.
  if (cmd.includes('/') || cmd.includes('\\')) return false;
  const base = cmd.replace(/\.exe$/i, '').toLowerCase();
  const forbiddenFlag = args.some((a) => /^(--output|--ext-diff|--exec-path|--upload-pack|--receive-pack|--pre|--pre=|--pager)/.test(a) || a === '-c');
  if (forbiddenFlag) return false;
  const simpleReadOnly = new Set(['ls', 'pwd', 'wc', 'head', 'tail', 'stat', 'file', 'cat', 'echo']);
  if (simpleReadOnly.has(base)) return true;
  if (base === 'git') {
    if (args.some((a) => /^(--open-files-in-pager|-O)/.test(a))) return false;
    const subIndex = args.findIndex((a) => !a.startsWith('-'));
    const sub = subIndex >= 0 ? args[subIndex] : '';
    const rest = subIndex >= 0 ? args.slice(subIndex + 1) : [];
    if (!['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame', 'grep', 'describe', 'shortlog'].includes(sub)) return false;
    if (sub === 'branch') {
      // Only branch listings are read-only. Creation, deletion, rename, copy and upstream changes are refused.
      const safeFlag = /^--(list|show-current|all|remotes|verbose|no-color|color|column|sort|format|abbrev|no-abbrev|contains|no-contains|merged|no-merged|points-at)/;
      const simpleFlags = new Set(['-a', '-r', '-v', '-vv', '--show-current']);
      // Positional arguments (patterns or commits) are only safe in an explicit listing mode.
      // A flag such as --format or -a alone still lets `git branch --format=x newbranch` create a branch.
      const explicitListing = rest.some((a) => a === '--list' || a === '-l' || /^--(contains|no-contains|merged|no-merged|points-at)(=|$)/.test(a));
      const hasPositional = rest.some((a) => !a.startsWith('-'));
      const safe = rest.every((a) => simpleFlags.has(a) || safeFlag.test(a) || (explicitListing && !a.startsWith('-')));
      return safe && (!hasPositional || explicitListing);
    }
    return true;
  }
  if (base === 'rg') return !args.some((a) => /^(--pre(=|$)|--pre-glob|--hostname-bin|--search-zip|-z)/.test(a));
  if (base === 'grep') return true;
  if (base === 'find') return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a));
  if (base === 'npm' || base === 'pnpm' || base === 'yarn') {
    if (args[0] === 'test') return args.slice(1).every((a) => !a.startsWith('-') || a === '--' || a === '--runInBand');
    if (args[0] === 'run' && typeof args[1] === 'string' && /^test(:|$)/.test(args[1])) {
      return args.slice(2).every((a) => !a.startsWith('-') || a === '--' || a === '--runInBand');
    }
    return false;
  }
  if (base === 'pytest') return true;
  if (base === 'cargo') return args[0] === 'test';
  if (base === 'go') return args[0] === 'test';
  if (base === 'node') {
    // Require the test runner and refuse flags that evaluate code, load custom reporters or preload modules.
    return args.includes('--test') && args.every((a) => !/^-(e|p|r)$/.test(a) && !/^--(eval|print|require|import|loader|experimental|input-type|env-file|test-reporter)/.test(a));
  }
  if (base === 'python' || base === 'python3') return args[0] === '-m' && (args[1] === 'pytest' || args[1] === 'unittest');
  return false;
}

/** True when a project-relative path is inside one of the auto-approved write folders. */
export function pathMatchesWriteDirs(relPath: string, dirs: string[]): boolean {
  const p = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!p) return false;
  const segments = p.split('/');
  if (segments.some((s) => !s || s === '..')) return false;
  for (const raw of dirs) {
    const d = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!d || d.includes('..') || d.startsWith('/') || /^[A-Za-z]:/.test(d)) continue;
    if (p === d || p.startsWith(`${d}/`)) return true;
  }
  return false;
}

/**
 * Approval rules come only from what the operator explicitly saved for this workspace.
 * A repository's .sourceforge.json approval presets are untrusted suggestions and never grant approval.
 */
export function resolveApprovalRules(store: Store, workspace: { id: string; path?: string }): ApprovalRules {
  return store.getApprovalRules(workspace.id) ?? { autoApproveReadOnlyShell: false, autoApproveWriteDirs: [] };
}

export class ApprovalCoordinator {
  private waiters = new Map<string, (approved: boolean) => void>();
  /** Session-only allow rules: workspace id -> set of keys (path or command). Cleared on app restart. */
  private sessionAllows = new Map<string, Set<string>>();
  private approvalSessionKeys = new Map<string, { workspaceId: string; key: string }>();

  constructor(private deps: { store: Store; emit: (event: AppEvent) => void }) {}

  isSessionAllowed(workspaceId: string, key: string): boolean {
    return this.sessionAllows.get(workspaceId)?.has(key) === true;
  }

  allowForSession(workspaceId: string, key: string): void {
    if (!workspaceId || !key) return;
    const set = this.sessionAllows.get(workspaceId) ?? new Set<string>();
    set.add(key);
    this.sessionAllows.set(workspaceId, set);
  }

  clearSessionRules(workspaceId?: string): void {
    if (workspaceId) this.sessionAllows.delete(workspaceId);
    else this.sessionAllows.clear();
  }

  private emitTaskAndDetail(taskId: string): void {
    const task = this.deps.store.getTask(taskId);
    if (task) this.deps.emit({ type: 'task:update', taskId, task });
    const detail = this.deps.store.getTaskDetail(taskId);
    if (detail) this.deps.emit({ type: 'task:detail', taskId, detail });
  }

  waitForApproval(approval: ApprovalRequest): Promise<boolean> {
    return new Promise((resolve) => {
      this.waiters.set(approval.id, resolve);
    });
  }

  async requestApproval(input: {
    taskId: string;
    receipt: ToolReceipt;
    approval: ApprovalRequest;
    run: { stopReason: 'pause' | 'stop' | null };
    /** Session rule to add if the operator chooses "Allow for this session". */
    sessionKey?: string | null;
  }): Promise<boolean> {
    const { store, emit } = this.deps;
    const { taskId, receipt, approval, run, sessionKey } = input;
    // Stored copies are redacted for display and history. Execution inputs are kept separately and bound by argsHash.
    const safeApproval: ApprovalRequest = {
      ...approval,
      argumentsJson: redactSecrets(approval.argumentsJson),
      summary: redactSecrets(approval.summary),
      command: approval.command ? redactSecrets(approval.command) : null,
      files: approval.files.map((f) => ({ ...f, ...(f.diff ? { diff: redactSecrets(f.diff) } : {}) })),
    };
    if (sessionKey) this.approvalSessionKeys.set(approval.id, { workspaceId: approval.workspaceId, key: sessionKey });
    // Register the waiter before emitting approval:new so an immediate decision is never lost.
    const decision = this.waitForApproval(approval);
    store.createApproval(safeApproval);
    store.updateReceipt(receipt.id, { approvalId: approval.id, status: 'pending_approval' });
    receipt.approvalId = approval.id;
    receipt.status = 'pending_approval';
    store.updateTask(taskId, { state: 'waiting_for_approval', error: null });
    emit({ type: 'approval:new', approval: safeApproval, taskId });
    this.emitTaskAndDetail(taskId);
    const approved = await decision;
    if (run.stopReason) return false;
    if (approved) {
      store.updateReceipt(receipt.id, { status: 'running' });
      receipt.status = 'running';
    }
    store.updateTask(taskId, { state: 'executing' });
    const task = store.getTask(taskId);
    if (task) emit({ type: 'task:update', taskId, task });
    return approved;
  }

  async resolveApproval(input: { approvalId: string; decision: 'approve' | 'deny'; rememberForSession?: boolean }): Promise<void> {
    const { store } = this.deps;
    const approval = store.getApproval(input.approvalId);
    if (!approval) throw new Error('Approval request not found.');
    if (approval.status !== 'pending') throw new Error(`This approval is already ${approval.status}.`);
    const decision = input.decision === 'approve' ? 'approved' : 'denied';
    if (decision === 'approved' && input.rememberForSession) {
      const entry = this.approvalSessionKeys.get(approval.id);
      if (entry) this.allowForSession(entry.workspaceId, entry.key);
    }
    this.approvalSessionKeys.delete(approval.id);
    store.decideApproval(approval.id, decision);
    const waiter = this.waiters.get(approval.id);
    this.waiters.delete(approval.id);
    this.deps.emit({ type: 'approval:resolved', approvalId: approval.id, approvalStatus: decision, taskId: approval.taskId });
    waiter?.(decision === 'approved');
    const task = store.getTask(approval.taskId);
    if (task) this.deps.emit({ type: 'task:update', taskId: task.id, task });
  }

  expireTaskApprovals(taskId: string): void {
    const { store } = this.deps;
    for (const approval of store.listApprovals(taskId)) {
      if (approval.status !== 'pending') continue;
      store.decideApproval(approval.id, 'expired');
      this.approvalSessionKeys.delete(approval.id);
      const waiter = this.waiters.get(approval.id);
      this.waiters.delete(approval.id);
      this.deps.emit({ type: 'approval:resolved', approvalId: approval.id, approvalStatus: 'expired', taskId });
      waiter?.(false);
    }
  }

  async handleElicitation(
    workspaceId: string,
    request: BridgeElicitation,
    taskId: string,
    taskProjectRoot: string,
    options: { markWaiting?: boolean } = {},
  ): Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }> {
    const { store, emit } = this.deps;
    const markWaiting = options.markWaiting === true;
    if (markWaiting) {
      store.updateTask(taskId, { state: 'waiting_for_approval', error: null });
      this.emitTaskAndDetail(taskId);
    }
    const approval: ApprovalRequest = {
      id: newId('appr'), taskId, toolCallId: null, kind: 'elicitation', toolName: 'bridge/elicitation', bridgeTool: 'elicitation/create',
      argumentsJson: JSON.stringify({ message: request.message, requestedSchema: request.requestedSchema }),
      argsHash: argsHash('elicitation', { message: request.message, requestedSchema: request.requestedSchema }, workspaceId),
      workspaceId, workspacePath: taskProjectRoot, summary: `Bridge requests operator confirmation: ${request.message.slice(0, 300)}`,
      risk: 'external', files: [], command: null, createdAt: nowIso(), decidedAt: null, status: 'pending',
    };
    approval.summary = redactSecrets(approval.summary);
    approval.argumentsJson = redactSecrets(approval.argumentsJson);
    // Register the waiter before emitting approval:new so an immediate decision is never lost.
    const decision = this.waitForApproval(approval);
    store.createApproval(approval);
    emit({ type: 'approval:new', approval, taskId });
    const approved = await decision;
    this.waiters.delete(approval.id);
    if (markWaiting) {
      const current = store.getTask(taskId);
      if (current?.state === 'waiting_for_approval') {
        store.updateTask(taskId, { state: 'executing', error: null });
        this.emitTaskAndDetail(taskId);
      }
    }
    return approved ? { action: 'accept', content: {} } : { action: 'decline' };
  }
}
