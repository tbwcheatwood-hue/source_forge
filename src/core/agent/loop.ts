import type { TaskSummary, ToolReceipt } from '../../shared/contracts';
import { estimateMessageTokens, estimateToolTokens } from '../../shared/tokens';
import { newId, nowIso, redactSecrets, sha256 } from '../util';
import { captureTurnCheckpoint } from '../checkpoints';
import { repairChatHistory, safeToolArguments, type LlmMessage } from '../providers';
import { detectVerificationGate } from '../verification';
import type { ApprovalCoordinator } from './approvals';
import { buildSystemPrompt, compactLlmMessages, computeContextBudget, fitOutputTokens, pruneMessages, shouldCompact } from './context';
import { RunInterrupted, type ActiveRun, type AgentDeps, type ToolContext } from './types';
import type { ToolExecutor } from './tools';

export async function runAgentLoop(
  taskId: string,
  deps: AgentDeps,
  tools: ToolExecutor,
  approvals: ApprovalCoordinator,
  run: ActiveRun,
): Promise<void> {
  const { store, providers, bridge, getSettings, getWorkspace, files } = deps;
  const startingTask = store.getTask(taskId);
  if (!startingTask) return;

  const emitTask = () => {
    const task = store.getTask(taskId);
    if (task) deps.emit({ type: 'task:update', taskId, task });
  };
  const emitDetail = () => {
    const detail = store.getTaskDetail(taskId);
    if (detail) deps.emit({ type: 'task:detail', taskId, detail });
  };
  const emitState = (state: TaskSummary['state']) => {
    store.updateTask(taskId, { state });
    emitTask();
  };

  try {
    const workspace = getWorkspace(startingTask.workspaceId);
    if (!workspace) throw new Error('The project for this task is no longer open.');
    const settings = getSettings();
    const task = store.getTask(taskId)!;
    const cap = store.getCapabilities(task.provider, task.model);
    const capReady = Boolean(cap?.checked && cap.completionOk);
    let toolsEnabled = Boolean(cap && cap.checked && cap.completionOk && cap.toolCallOk && cap.toolRoundTripOk && cap.buildToolsetOk !== false && cap.streamedToolCallOk !== false);
    let bridgeError: string | null = null;
    if (toolsEnabled) {
      try {
        await bridge.ensure(workspace.id);
      } catch (err) {
        bridgeError = err instanceof Error ? err.message : String(err);
        toolsEnabled = false;
        if (task.mode === 'build') throw new Error(`Tim's MCP Bridge is not connected: ${bridgeError}`);
      }
    }
    if (task.mode === 'build' && !capReady) {
      throw new Error(`Model ${task.model} has not completed a live probe. Run Test model in Settings and use a model with verified tool calling for Build mode.`);
    }
    if (task.mode === 'build' && !toolsEnabled && !bridgeError) {
      throw new Error(`Model ${task.model} is not verified for reliable tool calls. Switch models or use Ask/Plan read-only chat.`);
    }
    const incompatibleTools = new Set(cap?.incompatibleTools ?? []);
    const gate = detectVerificationGate(workspace, settings.bridge.allowedOperations);
    let availableTools = tools.availableToolNames(task, toolsEnabled);
    const initialContextWindow = (await providers.contextWindow(task.provider, task.model)) ?? settings.providers[task.provider].contextTokens;
    const system = await buildSystemPrompt(deps, { task, workspace, cap, toolsEnabled, bridgeError, availableTools, contextTokens: initialContextWindow });
    const messages = store.getLlmMessages(taskId) as unknown as LlmMessage[];
    if (!messages.length) throw new Error('Task has no stored conversation.');
    if (messages[0].role === 'system') messages[0] = { role: 'system', content: system };
    else messages.unshift({ role: 'system', content: system });
    if (messages[messages.length - 1]?.role === 'assistant') {
      messages.push({ role: 'user', content: '[Operator resumed the paused task. Continue from the current state. Do not repeat work that already has a recorded tool result.]' });
    }
    repairChatHistory(messages);
    store.setLlmMessages(taskId, messages);

    const t0 = Date.now();
    const maxIterations = Math.max(1, settings.agent.maxIterations);
    const maxToolCalls = Math.max(1, settings.agent.maxToolCalls);
    let toolCallsUsed = 0;
    let iteration = 0;
    const callCounts = new Map<string, number>();
    let lastErrorFingerprint = '';
    let repeatErrorCount = 0;
    let verificationNudges = 0;
    let malformedRetries = 0;
    let anyEdit = false;
    let lastCheckFailed = false;
    let lastCheckRan = false;
    let verifiedAfterEdit = false;
    let finalContent = '';
    let turnCheckpointCaptured = false;

    emitState(task.mode === 'ask' ? 'inspecting' : 'planning');

    while (iteration < maxIterations) {
      if (run.stopReason) throw new RunInterrupted();
      if (Date.now() - t0 > settings.agent.maxMinutes * 60_000) throw new Error(`Time budget exhausted after ${settings.agent.maxMinutes} minutes. The task stopped safely; review changes and resume if needed.`);
      iteration += 1;
      if (iteration > 1 && toolsEnabled) emitState('planning');

      // Apply subagent setting changes to each new inference turn (enable adds run_subagent, disable removes it).
      const freshAvailable = tools.availableToolNames(task, toolsEnabled);
      if (freshAvailable.join(',') !== availableTools.join(',')) {
        availableTools = freshAvailable;
        const refreshedSystem = await buildSystemPrompt(deps, { task, workspace, cap, toolsEnabled, bridgeError, availableTools, contextTokens: initialContextWindow });
        if (messages[0]?.role === 'system') messages[0] = { role: 'system', content: refreshedSystem };
        store.setLlmMessages(taskId, messages);
      }
      const iterationDefs = tools.toolDefs(task, toolsEnabled).filter((d) => !incompatibleTools.has(d.function.name));
      const actMode = (task.agentMode ?? 'act') === 'act' && task.mode !== 'plan';
      if (task.mode === 'build' && actMode && toolsEnabled && (iterationDefs.length === 0 || !iterationDefs.some((d) => d.function.name === 'write_file' || d.function.name === 'search_replace'))) {
        throw new Error('The full Build tool set is not compatible with this model. Re-run Test model in Settings or switch to a compatible model.');
      }

      // Context-window awareness: auto-compact older turns when prompt usage crosses ~75%.
      const contextWindow = (await providers.contextWindow(task.provider, task.model)) ?? settings.providers[task.provider].contextTokens;
      if (shouldCompact(messages, contextWindow)) {
        const compaction = compactLlmMessages(messages, 6);
        if (compaction.compacted) {
          messages.splice(0, messages.length, ...compaction.messages);
          store.setLlmMessages(taskId, messages);
          store.addMessage({
            id: newId('msg'), taskId, role: 'system',
            content: 'Earlier conversation turns were compacted into a structured summary to fit the model context window.',
            createdAt: nowIso(),
          });
          emitDetail();
        }
      }
      // Budget the prompt against the measured context window: tool schemas, the output reserve
      // and a safety margin for approximate token counts all count too. Fail clearly when the window is too small.
      const toolTokens = estimateToolTokens(iterationDefs);
      const budget = computeContextBudget({ contextWindow, toolTokens, maxOutputTokens: settings.agent.maxOutputTokens });
      if (!budget.ok) throw new Error(budget.error);
      const pruned = pruneMessages(messages, budget.promptBudget);
      // The system message is never dropped; if it alone is too large, trim it to fit the measured window.
      const systemBudgetTokens = Math.max(128, contextWindow - toolTokens - budget.safetyTokens - 256);
      if (pruned[0]?.role === 'system' && typeof pruned[0].content === 'string' && estimateMessageTokens(pruned as unknown as { content?: unknown; tool_calls?: unknown }[]) + toolTokens + budget.safetyTokens > contextWindow) {
        const maxSystemChars = Math.max(400, systemBudgetTokens * 4);
        if (pruned[0].content.length > maxSystemChars) {
          pruned[0] = { ...pruned[0], content: `${pruned[0].content.slice(0, maxSystemChars)}\n[System prompt truncated to fit the model context window.]` };
        }
      }
      const promptTokens = estimateMessageTokens(pruned as unknown as { content?: unknown; tool_calls?: unknown }[]) + toolTokens;
      const fit = fitOutputTokens({ contextWindow, promptTokens, safetyTokens: budget.safetyTokens, maxOutputTokens: settings.agent.maxOutputTokens });
      if (!fit.ok) throw new Error(fit.error);
      const maxTokens = fit.maxTokens;
      deps.emit({
        type: 'context:update', taskId, workspaceId: workspace.id,
        contextUsedTokens: promptTokens, contextWindowTokens: contextWindow, contextMaxOutputTokens: maxTokens, contextIteration: iteration,
      });
      const uiMessageId = newId('msg');
      let uiMessageCreated = false;
      let content = '';
      let streamResult;
      try {
        streamResult = await providers.chatStream(
          task.provider, settings.providers[task.provider], pruned, iterationDefs, run.abort.signal,
          (delta) => {
            content += delta;
            if (!uiMessageCreated) {
              uiMessageCreated = true;
              store.addMessage({ id: uiMessageId, taskId, role: 'assistant', content: '', createdAt: nowIso() });
            }
            store.queueMessageUpdate(uiMessageId, content);
            deps.emit({ type: 'message:delta', taskId, messageId: uiMessageId, delta });
          },
          { maxTokens },
        );
      } catch (err) {
        if (run.stopReason) {
          if (content.trim()) {
            const partial = `${content.trim()}\n\n[Interrupted before completion]`;
            if (!uiMessageCreated) {
              uiMessageCreated = true;
              store.addMessage({ id: uiMessageId, taskId, role: 'assistant', content: '', createdAt: nowIso() });
            }
            store.updateMessage(uiMessageId, partial);
            messages.push({ role: 'assistant', content: partial });
            store.setLlmMessages(taskId, messages);
          }
          throw new RunInterrupted();
        }
        throw err;
      }
      if (content) store.updateMessage(uiMessageId, content);
      if (run.stopReason) {
        if (content.trim()) {
          messages.push({ role: 'assistant', content: content.trim() });
          store.setLlmMessages(taskId, messages);
        }
        throw new RunInterrupted();
      }
      const toolCalls = streamResult.toolCalls ?? [];
      if (toolCalls.length && streamResult.content !== content) {
        content = streamResult.content;
        if (uiMessageCreated) store.updateMessage(uiMessageId, content);
      }
      // Keep history valid even when a local model sends malformed arguments, an empty name, or a reused call id.
      if (toolCalls.length) {
        const usedIds = new Set<string>();
        for (const m of messages) for (const call of m.tool_calls ?? []) if (call?.id) usedIds.add(call.id);
        for (const tc of toolCalls) {
          if (!tc.id || usedIds.has(tc.id)) tc.id = newId('call');
          usedIds.add(tc.id);
        }
      }
      const assistantLlm: LlmMessage = { role: 'assistant', content: content || null };
      if (toolCalls.length) {
        assistantLlm.tool_calls = toolCalls.map((tc) => ({ id: tc.id, type: 'function' as const, function: { name: tc.name || 'unknown_tool', arguments: safeToolArguments(tc.arguments) } }));
      }
      messages.push(assistantLlm);
      store.setLlmMessages(taskId, messages);

      if (!toolCalls.length) {
        const needsVerification = task.mode === 'build' && toolsEnabled && anyEdit && !verifiedAfterEdit;
        if (needsVerification && verificationNudges < 2) {
          verificationNudges += 1;
          const gateHint = gate.operation ? ` The verification gate for this project is the ${gate.operation} check${gate.command ? ` (${gate.command})` : ''}.` : '';
          const note = lastCheckRan && lastCheckFailed
            ? `Runtime verification: your last ${gate.operation || 'project'} check is still failing. Diagnose the failure, fix the implementation if needed, and run the ${gate.operation || 'relevant'} check again with run_check. Do not claim success.${gateHint}`
            : `Runtime verification: you changed files after the last passing verification gate. Run the ${gate.operation || 'most relevant'} check with run_check before finishing, and report its real result.${gateHint}`;
          messages.push({ role: 'user', content: note });
          store.setLlmMessages(taskId, messages);
          store.addMessage({ id: newId('msg'), taskId, role: 'system', content: note, createdAt: nowIso() });
          continue;
        }
        finalContent = content.trim();
        const unresolvedFailure = lastCheckFailed && !verifiedAfterEdit;
        const verified: boolean | null = task.mode !== 'build' ? null : unresolvedFailure ? false : anyEdit ? verifiedAfterEdit : lastCheckRan ? !lastCheckFailed : null;
        store.updateTask(taskId, {
          state: unresolvedFailure ? 'failed' : 'completed',
          error: unresolvedFailure ? 'The last project check is still failing. The task stopped without a passing verification.' : null,
          verified,
        });
        if (!unresolvedFailure && finalContent) rememberSuccess(task, workspace.id, finalContent);
        emitTask();
        emitDetail();
        return;
      }

      emitState('executing');
      let malformedThisTurn = false;
      for (let callIndex = 0; callIndex < toolCalls.length; callIndex++) {
        const tc = toolCalls[callIndex];
        const startedAt = nowIso();
        const receiptId = newId('rcpt');
        const parsed = tools.normalizeToolCall(tc);
        const baseReceipt: ToolReceipt = {
          id: receiptId, taskId, toolCallId: tc.id, toolName: tc.name || '(unnamed)', bridgeTool: null,
          argsJson: tc.arguments.slice(0, 100_000), argsHash: sha256(`${tc.name}\n${tc.arguments}`), resultJson: null,
          summary: '', status: 'running', risk: 'read', approvalId: null, suspicious: false, startedAt, finishedAt: null, durationMs: null, exitCode: null, stdout: null, stderr: null,
        };
        if (run.stopReason) {
          baseReceipt.status = 'denied';
          baseReceipt.summary = 'Not executed: operator interrupted the task.';
          baseReceipt.finishedAt = nowIso();
          baseReceipt.resultJson = JSON.stringify({ ok: false, error: { code: 'CANCELLED', message: 'Not executed because the operator paused or stopped the task.' } });
          store.createReceipt(baseReceipt);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: baseReceipt.resultJson });
          store.setLlmMessages(taskId, messages);
          emitDetail();
          continue;
        }
        if (toolCallsUsed >= maxToolCalls) {
          baseReceipt.status = 'error';
          baseReceipt.summary = 'Budget exhausted: tool-call limit reached.';
          baseReceipt.finishedAt = nowIso();
          baseReceipt.resultJson = JSON.stringify({ ok: false, error: { code: 'TOOL_BUDGET_EXHAUSTED', message: `Tool-call budget (${maxToolCalls}) is exhausted. Do not call more tools. Summarize what is done and what remains.` } });
          store.createReceipt(baseReceipt);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: baseReceipt.resultJson });
          // Answer every remaining tool_call id in this assistant message so the stored history stays valid for resume.
          for (let rest = callIndex + 1; rest < toolCalls.length; rest++) {
            messages.push({ role: 'tool', tool_call_id: toolCalls[rest].id, content: baseReceipt.resultJson });
          }
          store.setLlmMessages(taskId, messages);
          emitDetail();
          throw new Error(`Tool-call budget exhausted (${maxToolCalls}). The task stopped safely.`);
        }
        toolCallsUsed += 1;

        if ('error' in parsed) {
          if (parsed.code === 'MALFORMED_TOOL_CALL') malformedThisTurn = true;
          baseReceipt.status = 'error';
          baseReceipt.summary = parsed.error.slice(0, 180);
          baseReceipt.finishedAt = nowIso();
          baseReceipt.resultJson = JSON.stringify({ ok: false, error: { code: parsed.code, message: `${parsed.error} Emit one JSON object that matches the tool schema.` } });
          store.createReceipt(baseReceipt);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: baseReceipt.resultJson });
          store.setLlmMessages(taskId, messages);
          emitDetail();
          continue;
        }
        const validation = tools.validateToolArgs(task, toolsEnabled, parsed.name, parsed.args);
        if (!validation.ok) {
          baseReceipt.status = 'error';
          baseReceipt.summary = validation.error.slice(0, 180);
          baseReceipt.finishedAt = nowIso();
          baseReceipt.resultJson = JSON.stringify({ ok: false, error: { code: 'INVALID_ARGUMENTS', message: `${validation.error} Nothing was executed.` } });
          store.createReceipt(baseReceipt);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: baseReceipt.resultJson });
          store.setLlmMessages(taskId, messages);
          emitDetail();
          continue;
        }
        const cleaned = validation.cleaned;
        const canonicalArgs = JSON.stringify(cleaned);
        const callKey = `${parsed.name}:${sha256(canonicalArgs)}`;
        const seen = callCounts.get(callKey) ?? 0;
        if (seen >= 2) {
          baseReceipt.status = 'error';
          baseReceipt.summary = 'Repeated identical call blocked. Change strategy.';
          baseReceipt.finishedAt = nowIso();
          baseReceipt.resultJson = JSON.stringify({ ok: false, error: { code: 'REPEATED_CALL', message: 'You already made this exact call twice. It was not executed again. Change strategy or explain the blocker.' } });
          store.createReceipt(baseReceipt);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: baseReceipt.resultJson });
          store.setLlmMessages(taskId, messages);
          emitDetail();
          continue;
        }
        callCounts.set(callKey, seen + 1);

        // Per-turn atomic checkpoint: capture the workspace before the first mutating or shell tool in the turn.
        const mutating = typeof tools.mayMutateTool === 'function'
          ? tools.mayMutateTool(task, parsed.name)
          : (parsed.name === 'write_file' || parsed.name === 'search_replace' || parsed.name === 'run_check');
        if (!turnCheckpointCaptured && mutating) {
          turnCheckpointCaptured = true;
          try {
            const latestUser = store.listMessages(taskId).filter((m) => m.role === 'user').pop();
            const turnId = task.turnId ?? latestUser?.id ?? taskId;
            const llmIndex = task.turnStartIndex ?? Math.max(0, messages.findIndex((m) => m.role === 'user'));
            captureTurnCheckpoint(store, files, workspace, { taskId, turnId, llmIndex, label: `Before ${parsed.name}` });
          } catch (err) {
            deps.emit({ type: 'toast', level: 'warning', message: `Could not capture a turn checkpoint: ${err instanceof Error ? err.message : String(err)}` });
          }
        }

        baseReceipt.toolName = parsed.name;
        baseReceipt.argsJson = canonicalArgs;
        baseReceipt.argsHash = callKey.split(':')[1];
        baseReceipt.risk = parsed.name === 'write_file' || parsed.name === 'search_replace' ? 'write' : parsed.name === 'run_check' ? 'execute' : 'read';
        baseReceipt.bridgeTool = parsed.name === 'list_files' ? 'ide_list_files' : parsed.name === 'read_file' ? 'ide_read_file' : parsed.name === 'search_text' ? 'ide_search_text' : parsed.name === 'write_file' ? 'ide_patch_apply' : parsed.name === 'run_check' ? 'build_run' : null;
        store.createReceipt(baseReceipt);
        emitDetail();

        const ctx: ToolContext = { task: store.getTask(taskId)!, workspace, receipt: baseReceipt, run };
        const outcome = await tools.executeTool(ctx, parsed.name, cleaned, toolsEnabled);
        const durationMs = Date.now() - new Date(startedAt).getTime();
        const finishedAt = nowIso();
        let modelText: string;
        let displayResult: unknown = outcome.result;
        if (outcome.result && typeof outcome.result === 'object' && 'modelText' in (outcome.result as Record<string, unknown>)) {
          modelText = String((outcome.result as { modelText: string }).modelText);
          displayResult = (outcome.result as { displayResult: unknown }).displayResult;
        } else {
          modelText = JSON.stringify(outcome.result ?? { ok: outcome.ok });
        }
        if (modelText.length > 16000) modelText = `${modelText.slice(0, 16000)}\n[Tool output truncated to fit the context budget.]`;
        const storedReceipt = store.listReceipts(taskId).find((r) => r.id === receiptId);
        store.updateReceipt(receiptId, {
          status: outcome.ok ? 'ok' : (['denied', 'pending_approval'].includes(storedReceipt?.status ?? '') ? storedReceipt!.status : 'error'),
          summary: outcome.summary.slice(0, 300),
          resultJson: redactSecrets(JSON.stringify(displayResult ?? { ok: outcome.ok })).slice(0, 200_000),
          finishedAt, durationMs, exitCode: outcome.exitCode ?? null,
          stdout: outcome.stdout ? outcome.stdout.slice(-30_000) : null, stderr: outcome.stderr ? outcome.stderr.slice(-30_000) : null,
          rawOutputPath: outcome.rawOutputPath ?? null,
          suspicious: Boolean(outcome.suspicious),
        });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: redactSecrets(modelText) });
        store.setLlmMessages(taskId, messages);

        if ((parsed.name === 'write_file' || parsed.name === 'search_replace') && outcome.ok && !store.listReceipts(taskId).find((r) => r.id === receiptId)?.resultJson?.includes('no_change')) {
          anyEdit = true;
          verifiedAfterEdit = false;
        }
        if (parsed.name === 'run_check' && outcome.exitCode !== undefined) {
          lastCheckRan = true;
          lastCheckFailed = !outcome.ok;
          // Only a passing check of the project's detected gate operation verifies the task.
          if (outcome.ok && gate.operation && cleaned.operation === gate.operation) verifiedAfterEdit = true;
          const runs = store.listReceipts(taskId).filter((r) => r.toolName === 'run_check' && ['ok', 'error'].includes(r.status) && r.exitCode !== null);
          store.updateTask(taskId, { checksPassed: runs.filter((r) => r.exitCode === 0).length, checksTotal: runs.length });
        }
        if (!outcome.ok) {
          const fingerprint = sha256(`${parsed.name}:${canonicalArgs}:${outcome.summary}:${String(outcome.stderr ?? '').slice(-400)}`);
          if (fingerprint === lastErrorFingerprint) repeatErrorCount += 1;
          else {
            lastErrorFingerprint = fingerprint;
            repeatErrorCount = 1;
          }
          if (repeatErrorCount >= 2) {
            messages.push({ role: 'user', content: `Runtime verification: two consecutive tool calls ended with the same error (${outcome.summary}). Do not repeat the same call. Change strategy or stop and explain the blocker honestly.` });
            store.setLlmMessages(taskId, messages);
            repeatErrorCount = 0;
          }
        } else {
          lastErrorFingerprint = '';
          repeatErrorCount = 0;
        }
        emitTask();
        emitDetail();
      }
      if (malformedThisTurn && malformedRetries < 2 && !run.stopReason) {
        malformedRetries += 1;
        const repair = 'One tool call in your last message was malformed (bad JSON or a missing function name). It was not executed. Make one corrected tool call now with a single JSON object that matches the tool schema. Do not repeat the malformed call.';
        messages.push({ role: 'user', content: repair });
        store.setLlmMessages(taskId, messages);
        store.addMessage({ id: newId('msg'), taskId, role: 'system', content: 'Retrying once after a malformed tool call.', createdAt: nowIso() });
        emitDetail();
        continue;
      }
      if (run.stopReason) throw new RunInterrupted();
    }
    throw new Error(`Iteration budget exhausted after ${maxIterations} model turns. The task stopped safely; review the evidence and resume if needed.`);
  } catch (err) {
    if (err instanceof RunInterrupted || run.stopReason) {
      const state = run.stopReason === 'stop' ? 'cancelled' : 'paused';
      store.expirePendingApprovals(taskId);
      store.updateTask(taskId, { state, error: state === 'paused' ? 'Paused by operator. Resume to continue from the recorded state.' : null });
      emitTask();
      emitDetail();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    store.expirePendingApprovals(taskId);
    store.updateTask(taskId, { state: 'failed', error: redactSecrets(message).slice(0, 1200) });
    store.addMessage({ id: newId('msg'), taskId, role: 'system', content: `Run stopped: ${redactSecrets(message).slice(0, 800)}`, createdAt: nowIso() });
    emitTask();
    emitDetail();
  } finally {
    store.flushBatchedWrites();
  }

  function rememberSuccess(taskSummary: TaskSummary, workspaceId: string, finalMessage: string): void {
    const patches = store.listPatches(taskSummary.id).filter((p) => p.status === 'applied');
    if (!patches.length) return;
    const provenance = `task:${taskSummary.id}`;
    const content = redactSecrets(`Completed: ${taskSummary.goal}\nFiles: ${Array.from(new Set(patches.flatMap((p) => p.files.map((f) => f.path)))).join(', ')}\nOutcome: ${finalMessage.slice(0, 900)}`);
    const accepted = store.listMemory(workspaceId).find((m) => m.provenance === provenance);
    if (accepted) {
      store.updateMemory(accepted.id, { content });
      return;
    }
    // Suggest memory; the operator decides whether it becomes part of project memory.
    store.upsertMemoryProposal({
      id: newId('mprop'), workspaceId, taskId: taskSummary.id, kind: 'fix',
      title: redactSecrets(taskSummary.goal.slice(0, 100)), content, provenance,
    });
  }
}
