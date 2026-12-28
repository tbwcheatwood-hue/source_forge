import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { diffLines } from 'diff';
import { applyHunkDecisions } from '../../shared/diffHunks';
import type {
  AgentMode, ApprovalRequest, Attachment, PatchRecord, RewindResult, RewindScope, RollbackResult, TaskDetail, TaskMode, TaskSummary,
} from '../../shared/contracts';
import { isActiveState } from '../../shared/state';
import { newId, nowIso, sha256 } from '../util';
import { restoreTurnCheckpoint } from '../checkpoints';
import { discoverSkills, loadSkillContent, parseSkillTrigger } from '../skills';
import { restoreShadowCheckpoint, shadowChangedPaths } from '../shadowGit';
import { detectVerificationGate } from '../verification';
import type { BridgeElicitation } from '../mcp';
import { repairChatHistory, type LlmMessage } from '../providers';
import { ApprovalCoordinator } from './approvals';
import { buildSystemPrompt, buildUserContent, compactLlmMessages } from './context';
import { runAgentLoop } from './loop';
import { SubagentManager } from './subagents';
import { ToolExecutor } from './tools';
import type { ActiveRun, AgentDeps } from './types';

export type { AgentDeps } from './types';

export class AgentService {
  private runs = new Map<string, ActiveRun>();
  /** Task that owns each workspace run slot. Set synchronously before awaits so two runs never share one workspace. */
  private workspaceOwners = new Map<string, string>();
  /** Task that should receive the next Bridge elicitation for a workspace when no loop is running (for example rollback). */
  private elicitationTask = new Map<string, string>();
  /** Short-lived operator approvals that must be accepted by the Bridge even after the run finishes (for example build_cancel). */
  private approvedElicitations = new Map<string, number>();
  private approvals: ApprovalCoordinator;
  private subagents: SubagentManager;
  private tools: ToolExecutor;

  constructor(private deps: AgentDeps) {
    this.approvals = new ApprovalCoordinator({ store: deps.store, emit: deps.emit });
    this.subagents = new SubagentManager({
      store: deps.store, providers: deps.providers, git: deps.git, files: deps.files, getSettings: deps.getSettings, emit: deps.emit,
    });
    this.tools = new ToolExecutor(deps, this.approvals, this.subagents, { lsp: deps.lsp ?? null });
  }

  private launch(taskId: string, workspaceId: string): void {
    if (this.runs.has(taskId)) return;
    const run: ActiveRun = { abort: new AbortController(), stopReason: null };
    this.runs.set(taskId, run);
    this.workspaceOwners.set(workspaceId, taskId);
    void runAgentLoop(taskId, this.deps, this.tools, this.approvals, run).finally(() => {
      if (this.runs.get(taskId) === run) this.runs.delete(taskId);
      if (this.workspaceOwners.get(workspaceId) === taskId) this.workspaceOwners.delete(workspaceId);
    });
  }

  private assertWorkspaceFree(workspaceId: string, taskId: string): void {
    const owner = this.workspaceOwners.get(workspaceId);
    if (owner && owner !== taskId) throw new Error('Another task is already running in this project. Pause or stop it before starting another task.');
  }

  // ---- public API -------------------------------------------------------
  async sendTask(input: { taskId?: string; workspaceId: string; goal: string; mode: TaskMode; agentMode?: AgentMode; attachments?: Attachment[] }): Promise<{ task: TaskSummary }> {
    const { store, getSettings, getWorkspace } = this.deps;
    const workspace = getWorkspace(input.workspaceId);
    if (!workspace) throw new Error('Open a project before sending a task.');
    let goal = input.goal.trim();
    if (!goal) throw new Error('Describe what you want to build, fix or understand.');
    if (!['ask', 'plan', 'build'].includes(input.mode)) throw new Error('Unknown task mode.');
    const requestedMode: AgentMode = input.agentMode === 'plan' ? 'plan' : input.agentMode === 'act' ? 'act' : 'act';
    const skills = discoverSkills(workspace);
    const skillName = parseSkillTrigger(goal, skills);
    const skill = skillName ? skills.find((s) => s.name === skillName) : undefined;
    if (skill) {
      const forkAllowed = skill.context === 'fork' && this.subagents.isEnabled(workspace);
      goal = forkAllowed
        ? `/load_skill ${skill.name} ${goal.replace(/^\/[^\s]+\s*/, '')}`.trim()
        : `${goal}\n\n<skill name="${skill.name}">\n${loadSkillContent(skill)}\n</skill>`;
    }
    const settings = getSettings();
    const cfg = settings.providers[settings.provider];
    if (!cfg.model) throw new Error(`Select a ${settings.provider === 'lmstudio' ? 'LM Studio' : 'Temu Borg'} model first.`);
    if (input.taskId) {
      const existing = store.getTask(input.taskId);
      if (!existing) throw new Error('Task not found.');
      if (existing.workspaceId !== workspace.id) throw new Error('Task belongs to a different project.');
      if (this.runs.has(existing.id) || isActiveState(existing.state)) throw new Error('This task is still running. Pause or stop it before sending another message.');
      if (existing.state === 'outcome_unknown') throw new Error('This task was interrupted with an unknown tool outcome. Use Reconcile in the conversation before continuing.');
      if (existing.state === 'paused') throw new Error('This task is paused. Press Resume in the conversation to continue it.');
      this.assertWorkspaceFree(workspace.id, existing.id);
      // No awaits before launch(): launch() reserves the workspace slot synchronously.
      const attachments = input.attachments ?? [];
      const llm = store.getLlmMessages(existing.id);
      const userContent = buildUserContent(goal, attachments, settings, store.getCapabilities(settings.provider, cfg.model));
      const turnStartIndex = llm.length;
      llm.push({ role: 'user', content: userContent });
      store.setLlmMessages(existing.id, llm);
      const userMessageId = newId('msg');
      store.addMessage({
        id: userMessageId, taskId: existing.id, role: 'user', content: goal,
        attachments: attachments.map((a) => ({ ...a, dataUrl: undefined, text: undefined })), createdAt: nowIso(),
      });
      store.updateTask(existing.id, {
        state: 'ready', error: null, mode: input.mode, model: cfg.model, provider: settings.provider, verified: null,
        turnId: userMessageId, turnStartIndex,
        ...(input.agentMode ? { agentMode: requestedMode } : {}),
      });
      this.emitTask(existing.id);
      this.emitDetail(existing.id);
      this.launch(existing.id, workspace.id);
      return { task: store.getTask(existing.id)! };
    }
    const id = newId('task');
    this.assertWorkspaceFree(workspace.id, id);
    this.workspaceOwners.set(workspace.id, id);
    try {
      const baseRevision = await this.deps.git.headRevision(workspace);
      const task = store.createTask({
        id, workspaceId: workspace.id, goal, mode: input.mode, agentMode: requestedMode, model: cfg.model, provider: settings.provider,
        projectRoot: workspace.path, baseRevision, attachments: input.attachments ?? [],
      });
      const attachments = input.attachments ?? [];
      const systemPrompt = await buildSystemPrompt(this.deps, {
        task, workspace, cap: store.getCapabilities(settings.provider, cfg.model), toolsEnabled: false, bridgeError: null,
        availableTools: [],
      });
      const userContent = buildUserContent(goal, attachments, settings, store.getCapabilities(settings.provider, cfg.model));
      store.setLlmMessages(id, [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]);
      const userMessageId = newId('msg');
      store.addMessage({
        id: userMessageId, taskId: id, role: 'user', content: goal,
        attachments: attachments.map((a) => ({ ...a, dataUrl: undefined, text: undefined })), createdAt: nowIso(),
      });
      store.updateTask(id, { turnId: userMessageId, turnStartIndex: 1 });
      this.emitDetail(id);
      this.launch(id, workspace.id);
      return { task: store.getTask(id) ?? task };
    } catch (err) {
      if (this.workspaceOwners.get(workspace.id) === id) this.workspaceOwners.delete(workspace.id);
      throw err;
    }
  }

  pause(taskId: string): void {
    const run = this.runs.get(taskId);
    if (!run) return;
    run.stopReason = 'pause';
    run.abort.abort();
    this.approvals.expireTaskApprovals(taskId);
  }

  /** Hard stop: end the task now and cancel any in-flight Bridge build_run with build_cancel. */
  async stop(taskId: string): Promise<void> {
    const run = this.runs.get(taskId);
    if (!run) return;
    run.stopReason = 'stop';
    const active = run.activeBridgeRun ? { ...run.activeBridgeRun } : null;
    const cancelMarker = active ? { tool: 'build_cancel', workspaceId: active.workspaceId } : null;
    const cancelKey = active ? `${active.workspaceId}:build_cancel` : null;
    if (cancelMarker) run.bridgeApproval = cancelMarker;
    if (cancelKey) this.approvedElicitations.set(cancelKey, Date.now() + 30_000);
    run.abort.abort();
    this.approvals.expireTaskApprovals(taskId);
    if (active) {
      try {
        await this.deps.bridge.callToolData(active.workspaceId, 'build_cancel', { run_id: active.runId, approve: true }, 15000);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // The check may have finished between the click and this call; that is not an error for the operator.
        if (!/RUN_NOT_FOUND|no active build run/i.test(message)) {
          this.deps.emit({ type: 'toast', level: 'warning', message: `Hard stop could not cancel the Bridge build run: ${message}` });
        }
      } finally {
        if (cancelMarker && run.bridgeApproval === cancelMarker) run.bridgeApproval = null;
        if (cancelKey) this.approvedElicitations.delete(cancelKey);
      }
    }
  }

  resume(taskId: string): void {
    const task = this.deps.store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (this.runs.has(taskId)) return;
    if (task.state === 'outcome_unknown') throw new Error('Reconcile the interrupted tool outcome before continuing.');
    if (!['paused', 'failed', 'cancelled', 'ready'].includes(task.state)) throw new Error(`Task cannot resume from ${task.state}.`);
    this.assertWorkspaceFree(task.workspaceId, taskId);
    this.workspaceOwners.set(task.workspaceId, taskId);
    try {
      this.deps.store.updateTask(taskId, { state: 'ready', error: null });
      this.emitTask(taskId);
      this.launch(taskId, task.workspaceId);
    } catch (err) {
      if (this.workspaceOwners.get(task.workspaceId) === taskId) this.workspaceOwners.delete(task.workspaceId);
      throw err;
    }
  }

  reconcile(taskId: string, action: 'continue' | 'cancel'): TaskDetail {
    const { store } = this.deps;
    const task = store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (this.runs.has(taskId)) throw new Error('Stop the running task before reconciling it.');
    if (action === 'cancel') {
      store.expirePendingApprovals(taskId);
      store.markRunningReceipts(taskId, 'unknown', 'Operator cancelled the task after an interrupted run.');
      store.updateTask(taskId, { state: 'cancelled', error: 'Cancelled by operator after an interrupted run.' });
    } else {
      store.expirePendingApprovals(taskId);
      store.markRunningReceipts(taskId, 'unknown', 'Outcome acknowledged as unknown by operator. The tool was not retried.');
      store.updateTask(taskId, { state: 'paused', error: null });
      const llm = store.getLlmMessages(taskId);
      const unknownReceipts = store.listReceipts(taskId).filter((r) => r.status === 'unknown');
      for (const r of unknownReceipts) {
        const has = llm.some((m) => m.role === 'tool' && m.tool_call_id === r.toolCallId);
        if (!has && llm.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && (m.tool_calls as { id: string }[]).some((tc) => tc.id === r.toolCallId))) {
          llm.push({ role: 'tool', tool_call_id: r.toolCallId, content: JSON.stringify({ ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'The app was interrupted while this tool was running. Its outcome is unknown. Inspect the workspace before retrying. Do not assume it succeeded or failed.' } }) });
        }
      }
      repairChatHistory(llm as unknown as LlmMessage[]);
      store.setLlmMessages(taskId, llm);
    }
    this.emitTask(taskId);
    this.emitDetail(taskId);
    return store.getTaskDetail(taskId)!;
  }

  /** Apply a changed subagent setting: abort running helpers immediately when disabled. */
  cancelSubagents(): void {
    this.subagents.cancelActive();
  }

  async resolveApproval(input: { approvalId: string; decision: 'approve' | 'deny'; rememberForSession?: boolean }): Promise<void> {
    await this.approvals.resolveApproval(input);
  }

  /** Clear in-memory session approvals (called when a project closes). */
  clearSessionApprovals(workspaceId?: string): void {
    this.approvals.clearSessionRules(workspaceId);
  }

  /**
   * Operator-triggered verification gate. Runs one real project check through the Bridge
   * without starting a model turn. Only the detected gate operation can set verified=true.
   */
  async verifyTask(taskId: string, requestedOperation?: string): Promise<TaskDetail> {
    const { store, getWorkspace, getSettings } = this.deps;
    const task = store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (this.runs.has(taskId)) throw new Error('Stop the running task before running a verification check.');
    const workspace = getWorkspace(task.workspaceId);
    if (!workspace) throw new Error('The project is not open. Reopen it before running a verification check.');
    const settings = getSettings();
    const gate = detectVerificationGate(workspace, settings.bridge.allowedOperations);
    const operation = typeof requestedOperation === 'string' && requestedOperation.trim() ? requestedOperation.trim() : gate.operation;
    if (!operation) throw new Error(gate.reason || 'No verification operation is available for this project.');
    const status = this.deps.bridge.getStatus(workspace.id);
    if (!settings.bridge.writeEnabled || status.readOnly || !status.codingMode || status.killSwitch || status.state !== 'connected') {
      throw new Error('Bridge execution is off, read-only or not connected. Enable Bridge writes and connect it before running a verification check.');
    }
    this.assertWorkspaceFree(workspace.id, taskId);
    const previousState = task.state;
    const run: ActiveRun = { abort: new AbortController(), stopReason: null };
    this.runs.set(taskId, run);
    this.workspaceOwners.set(workspace.id, taskId);
    try {
      const { outcome } = await this.tools.runOperatorCheck(task, workspace, operation, run);
      const verifiedNow = outcome.exitCode !== undefined ? (outcome.ok ? true : false) : task.verified;
      const runs = store.listReceipts(taskId).filter((r) => r.toolName === 'run_check' && ['ok', 'error'].includes(r.status) && r.exitCode !== null);
      store.updateTask(taskId, {
        state: previousState === 'running_checks' ? 'completed' : previousState,
        verified: gate.operation && operation === gate.operation ? verifiedNow : task.verified,
        checksPassed: runs.filter((r) => r.exitCode === 0).length,
        checksTotal: runs.length,
        error: outcome.ok ? (previousState === 'failed' ? null : task.error) : task.error,
      });
      this.emitTask(taskId);
      this.emitDetail(taskId);
      this.deps.emit({ type: 'toast', level: outcome.ok ? 'success' : 'error', message: outcome.summary });
    } finally {
      if (store.getTask(taskId)?.state === 'running_checks') {
        store.updateTask(taskId, { state: previousState === 'running_checks' ? 'completed' : previousState });
        this.emitTask(taskId);
      }
      if (this.runs.get(taskId) === run) this.runs.delete(taskId);
      if (this.workspaceOwners.get(workspace.id) === taskId) this.workspaceOwners.delete(workspace.id);
    }
    return store.getTaskDetail(taskId)!;
  }

  async handleElicitation(workspaceId: string, request: BridgeElicitation): Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }> {
    const requestedTool = /"tool"\s*:\s*"([^"]+)"/.exec(request.message)?.[1] ?? null;
    const now = Date.now();
    for (const [key, until] of this.approvedElicitations) {
      if (until <= now) this.approvedElicitations.delete(key);
    }
    if (requestedTool && (this.approvedElicitations.get(`${workspaceId}:${requestedTool}`) ?? 0) > now) {
      return { action: 'accept', content: {} };
    }
    // A Bridge call that Source Forge already approved must not ask the operator a second time.
    for (const [, run] of this.runs) {
      const marker = run.bridgeApproval;
      if (!marker || marker.workspaceId !== workspaceId) continue;
      if (requestedTool && marker.tool !== requestedTool) continue;
      if (marker.tool === 'build_cancel' || !run.stopReason) return { action: 'accept', content: {} };
      // A hard stop declined anything that was not yet approved by the Bridge.
      return { action: 'decline' };
    }
    // Operator-initiated calls outside a loop (for example patch rollback) bind to the known task.
    const bound = this.elicitationTask.get(workspaceId) ?? null;
    let taskId = bound;
    let markWaiting = false;
    if (!taskId) {
      const active = Array.from(this.runs.entries()).find(([id, run]) => !run.stopReason && this.deps.store.getTask(id)?.workspaceId === workspaceId);
      if (!active) return { action: 'decline' };
      taskId = active[0];
      markWaiting = true;
    }
    const task = this.deps.store.getTask(taskId);
    if (!task) return { action: 'decline' };
    return this.approvals.handleElicitation(workspaceId, request, taskId, task.projectRoot, { markWaiting });
  }

  /** Manually compact older conversation turns into a structured summary. */
  compactTask(taskId: string): TaskDetail {
    const { store } = this.deps;
    const task = store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (this.runs.has(taskId)) throw new Error('Stop the task before compacting the conversation.');
    const llm = store.getLlmMessages(taskId) as unknown as LlmMessage[];
    const compacted = compactLlmMessages(llm, 6);
    if (!compacted.compacted) {
      throw new Error('This conversation is short enough that it does not need compaction yet.');
    }
    store.setLlmMessages(taskId, compacted.messages);
    store.addMessage({ id: newId('msg'), taskId, role: 'system', content: 'Older conversation turns were compacted into a structured summary.', createdAt: nowIso() });
    this.emitDetail(taskId);
    return store.getTaskDetail(taskId)!;
  }

  /** Persist the hard Plan/Act mode switch for a conversation. */
  setAgentMode(taskId: string, mode: AgentMode): TaskSummary {
    const { store } = this.deps;
    const task = store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (mode !== 'plan' && mode !== 'act') throw new Error('Unknown agent mode.');
    if (this.runs.has(taskId)) throw new Error('Stop the task before changing Plan/Act mode.');
    store.updateTask(taskId, { agentMode: mode });
    this.emitTask(taskId);
    return store.getTask(taskId)!;
  }

  /**
   * 3-way rewind per turn: restore files only (keep chat lessons), truncate chat only
   * (keep disk files), or both (default). Uses the isolated shadow Git checkpoint when
   * available and falls back to the content-addressed turn snapshot.
   */
  async rewindTask(taskId: string, turnId: string, scope: RewindScope = 'both'): Promise<RewindResult> {
    const { store, files, getWorkspace, emit } = this.deps;
    const task = store.getTask(taskId);
    if (!task) throw new Error('Task not found.');
    if (this.runs.has(taskId)) throw new Error('Stop the task before rewinding it.');
    const effectiveScope: RewindScope = scope === 'files' || scope === 'chat' || scope === 'both' ? scope : 'both';
    const checkpoint = store.getTurnCheckpointByTurn(taskId, turnId);
    const detail = store.getTaskDetail(taskId);
    if (!checkpoint) {
      return { ok: false, message: 'No pre-turn checkpoint exists for this turn. Nothing was changed.', files: [], detail, scope: effectiveScope };
    }
    const workspace = getWorkspace(task.workspaceId);
    if (!workspace) return { ok: false, message: 'The project is not open. Reopen it before rewinding.', files: [], detail, scope: effectiveScope };

    let restored: RewindResult['files'] = [];
    const touchesFiles = effectiveScope === 'files' || effectiveScope === 'both';
    const touchesChat = effectiveScope === 'chat' || effectiveScope === 'both';
    if (touchesFiles) {
      // Preflight locked files before changing anything on disk or truncating the chat.
      const lockCandidates = new Set<string>();
      if (checkpoint.shadowCommit) {
        try {
          for (const change of shadowChangedPaths(workspace, checkpoint.shadowCommit)) lockCandidates.add(change.path);
        } catch {
          /* fall back to blob restore, which also checks locks */
        }
      } else {
        // Blob fallback also deletes files created after the checkpoint, so include current files.
        try {
          for (const entry of files.walkFiles(workspace, 6000, 1024 * 1024)) lockCandidates.add(entry.rel);
        } catch {
          /* restore preflight also checks locks */
        }
      }
      for (const entry of checkpoint.files) lockCandidates.add(entry.path);
      const locked = Array.from(lockCandidates).filter((p) => Boolean(files.isPathLocked(workspace.id, p, true)));
      if (locked.length) {
        return {
          ok: false,
          message: `FILE_LOCKED: ${locked.join(', ')} locked by the user. Nothing was changed.`,
          files: [], detail, scope: effectiveScope,
        };
      }
      let usedShadow = false;
      if (checkpoint.shadowCommit) {
        const shadow = restoreShadowCheckpoint(workspace, checkpoint.shadowCommit);
        if (shadow.ok) {
          restored = shadow.files;
          usedShadow = true;
        }
      }
      if (!usedShadow) restored = restoreTurnCheckpoint(store, files, workspace, checkpoint);
      const failed = restored.filter((r) => r.action === 'failed');
      if (failed.length) {
        return {
          ok: false,
          message: `Rewind could not restore ${failed.length} file${failed.length === 1 ? '' : 's'}: ${failed.map((f) => f.path).join(', ')}. ${touchesChat ? 'The conversation was not truncated.' : 'Some files were kept as they are.'}`,
          files: restored, detail, scope: effectiveScope,
        };
      }
    }
    if (touchesChat) {
      // Truncate everything from the start of this turn (including read-only receipts that ran before the first write).
      const turnStart = detail?.messages.find((m) => m.id === turnId)?.createdAt ?? checkpoint.createdAt;
      store.transaction(() => {
        store.deleteMessagesFrom(taskId, turnId);
        const llm = store.getLlmMessages(taskId);
        const cut = Math.max(0, Math.min(checkpoint.llmIndex, llm.length));
        store.setLlmMessages(taskId, llm.slice(0, cut));
        store.deleteReceiptsFrom(taskId, turnStart);
        store.deleteApprovalsFrom(taskId, turnStart);
        store.deleteSubagentRunsFrom(taskId, turnStart);
        store.deleteTurnCheckpointsFrom(taskId, turnStart);
        store.gcCheckpointBlobs();
        store.markPatchesUndoneFrom(taskId, turnStart);
        store.updateTask(taskId, {
          state: 'ready', error: null, verified: null,
          filesChanged: store.countAppliedPatchFiles(taskId),
          turnId: null, turnStartIndex: null,
        });
      });
    }
    const changedPaths = restored.filter((r) => r.action !== 'unchanged').map((r) => r.path);
    if (changedPaths.length) emit({ type: 'file:changed', workspaceId: workspace.id, paths: changedPaths });
    if (touchesFiles || changedPaths.length) emit({ type: 'changes:update', workspaceId: workspace.id });
    const message = effectiveScope === 'files'
      ? `Restored ${changedPaths.length || restored.length} file change${(changedPaths.length || restored.length) === 1 ? '' : 's'} to the pre-turn state. Chat history was kept.`
      : effectiveScope === 'chat'
        ? 'Conversation truncated from that turn. Disk files were not changed.'
        : 'Workspace restored to the pre-turn state. The conversation was truncated from that turn.';
    emit({ type: 'toast', level: 'success', message });
    this.emitTask(taskId);
    this.emitDetail(taskId);
    return {
      ok: true,
      message,
      files: restored,
      detail: store.getTaskDetail(taskId),
      scope: effectiveScope,
    };
  }

  /** Review applied patches for staleness against current files. */
  refreshPatchStaleness(workspace: { id: string; path: string }): PatchRecord[] {
    const { store } = this.deps;
    const patches = store.listWorkspacePatches(workspace.id);
    for (const patch of patches) {
      if (patch.status !== 'applied') continue;
      let stale = false;
      for (const file of patch.files) {
        const abs = join(workspace.path, file.path);
        try {
          const current = existsSync(abs) && statSync(abs).isFile() ? sha256(readFileSync(abs)) : null;
          if (current !== file.newSha256) stale = true;
        } catch {
          stale = true;
        }
      }
      if (stale !== patch.stale) {
        store.updatePatch(patch.id, { stale });
        patch.stale = stale;
      }
    }
    return patches;
  }

  /** Apply per-hunk accept/reject decisions to an applied patch file. */
  applyPatchHunks(input: { patchId: string; path: string; decisions: ('accept' | 'reject')[] }): PatchRecord {
    const { store, files, getWorkspace, emit } = this.deps;
    const patch = store.getPatch(input.patchId);
    if (!patch) throw new Error('Patch not found.');
    if (patch.status !== 'applied') throw new Error(`Patch is ${patch.status}; hunk decisions apply only to applied patches.`);
    const workspace = getWorkspace(patch.workspaceId);
    if (!workspace) throw new Error('Project is not open.');
    const index = patch.files.findIndex((f) => f.path === input.path);
    if (index < 0) throw new Error('That file is not part of this patch.');
    const file = patch.files[index];
    const abs = join(workspace.path, file.path);
    const currentExists = existsSync(abs) && statSync(abs).isFile();
    const currentSha = currentExists ? sha256(readFileSync(abs)) : null;
    if (currentSha !== file.newSha256) {
      throw new Error('This file changed after the patch was applied. Hunk decisions were not written; review the newer edits first.');
    }
    const merged = applyHunkDecisions(file.oldContent, file.newContent, input.decisions);
    const written = files.write(workspace, file.path, merged, currentSha);
    let added = 0;
    let removed = 0;
    for (const change of diffLines(file.oldContent, merged)) {
      const count = change.count ?? change.value.split('\n').length - (change.value.endsWith('\n') ? 1 : 0);
      if (change.added) added += count;
      else if (change.removed) removed += count;
    }
    const updatedFiles = patch.files.slice();
    updatedFiles[index] = {
      ...file,
      newContent: merged,
      newSha256: written.sha256,
      added,
      removed,
    };
    const allOriginal = updatedFiles.every((f) => f.newContent === f.oldContent);
    store.updatePatch(patch.id, {
      files: updatedFiles,
      status: allOriginal ? 'undone' : 'applied',
      stale: false,
      undoneAt: allOriginal ? nowIso() : null,
    });
    this.refreshPatchStaleness(workspace);
    emit({ type: 'changes:update', workspaceId: workspace.id });
    emit({ type: 'file:changed', workspaceId: workspace.id, paths: [file.path] });
    this.emitDetail(patch.taskId);
    return store.getPatch(patch.id)!;
  }

  async rollbackPatch(patchId: string): Promise<RollbackResult> {
    const { store, bridge, files, getSettings, getWorkspace } = this.deps;
    const patch = store.getPatch(patchId);
    if (!patch) throw new Error('Patch not found.');
    if (patch.status !== 'applied') return { ok: false, status: 'failed', message: `Patch is ${patch.status}; there is nothing to undo.`, files: [] };
    const workspace = getWorkspace(patch.workspaceId);
    if (!workspace) return { ok: false, status: 'failed', message: 'Project is not open.', files: [] };
    this.refreshPatchStaleness(workspace);
    const fresh = store.getPatch(patchId)!;
    const conflicts: RollbackResult['files'] = [];
    for (const file of fresh.files) {
      const abs = join(workspace.path, file.path);
      let current: string | null = null;
      try {
        if (existsSync(abs) && statSync(abs).isFile()) current = sha256(readFileSync(abs));
      } catch {
        current = null;
      }
      if (current !== file.newSha256) conflicts.push({ path: file.path, action: 'conflict' });
    }
    if (conflicts.length) {
      if (!fresh.stale) store.updatePatch(patchId, { stale: true });
      this.deps.emit({ type: 'changes:update', workspaceId: workspace.id });
      this.deps.emit({ type: 'toast', level: 'error', message: 'Rollback stopped: files changed after this patch. Your newer edits were kept.' });
      return {
        ok: false, status: 'conflict',
        message: 'Files changed after this patch was applied. Source Forge did not overwrite them. Review the conflicting files and revert manually if needed.',
        files: conflicts,
      };
    }
    // Local search_replace patches have no Bridge undo record; restore from the recorded content.
    if (!fresh.bridgePatchId) {
      try {
        for (const file of fresh.files) {
          const abs = join(workspace.path, file.path);
          const currentSha = existsSync(abs) && statSync(abs).isFile() ? sha256(readFileSync(abs)) : null;
          if (file.action === 'create') {
            files.remove(workspace, file.path);
          } else {
            files.write(workspace, file.path, file.oldContent, currentSha);
          }
        }
        store.updatePatch(patchId, { status: 'undone', undoneAt: nowIso(), stale: false });
        this.deps.emit({ type: 'changes:update', workspaceId: workspace.id });
        this.deps.emit({ type: 'file:changed', workspaceId: workspace.id, paths: fresh.files.map((f) => f.path) });
        this.emitDetail(patch.taskId);
        this.deps.emit({ type: 'toast', level: 'success', message: `Rolled back ${fresh.files.length} file${fresh.files.length === 1 ? '' : 's'} safely.` });
        return {
          ok: true, status: 'undone', message: 'Local patch rolled back from its recorded base content.',
          files: fresh.files.map((f) => ({ path: f.path, action: f.action === 'create' ? 'removed' : 'restored' })),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.emit({ type: 'toast', level: 'error', message: `Rollback failed: ${message}` });
        return { ok: false, status: 'failed', message: `Local rollback failed: ${message}`, files: [] };
      }
    }
    const settings = getSettings();
    if (!settings.bridge.writeEnabled) {
      return { ok: false, status: 'failed', message: 'Bridge write access is off. Enable it in Settings > Bridge to undo a Bridge-owned patch.', files: [] };
    }
    try {
      if (!fresh.bridgePatchId) throw new Error('This patch has no Bridge undo record.');
      this.elicitationTask.set(workspace.id, patch.taskId);
      try {
        await bridge.callTool(workspace.id, 'ide_patch_undo', { patch_id: fresh.bridgePatchId, approve: true }, 60000);
      } finally {
        this.elicitationTask.delete(workspace.id);
      }
      store.updatePatch(patchId, { status: 'undone', undoneAt: nowIso(), stale: false });
      this.deps.emit({ type: 'changes:update', workspaceId: workspace.id });
      this.deps.emit({ type: 'file:changed', workspaceId: workspace.id, paths: fresh.files.map((f) => f.path) });
      this.emitDetail(patch.taskId);
      this.deps.emit({ type: 'toast', level: 'success', message: `Rolled back ${fresh.files.length} file${fresh.files.length === 1 ? '' : 's'} safely.` });
      return {
        ok: true, status: 'undone', message: 'Patch rolled back. The Bridge restored the original files (or removed files the patch created).',
        files: fresh.files.map((f) => ({ path: f.path, action: f.action === 'create' ? 'removed' : 'restored' })),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.emit({ type: 'toast', level: 'error', message: `Rollback failed: ${message}` });
      return { ok: false, status: 'failed', message: `Bridge refused or failed the undo: ${message}`, files: [] };
    }
  }

  // ---- notifications ----------------------------------------------------
  private emitTask(taskId: string): void {
    const task = this.deps.store.getTask(taskId);
    if (task) this.deps.emit({ type: 'task:update', taskId, task });
  }

  private emitDetail(taskId: string): void {
    const detail = this.deps.store.getTaskDetail(taskId);
    if (detail) this.deps.emit({ type: 'task:detail', taskId, detail });
  }

  /** Test hook: no hidden state machines, just a check that a task is actively running. */
  isRunning(taskId: string): boolean {
    return this.runs.has(taskId);
  }
}

export type { ApprovalRequest };
