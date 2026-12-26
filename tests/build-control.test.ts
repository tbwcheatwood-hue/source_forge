import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppEvent } from '../src/shared/contracts';
import { Store } from '../src/main/db';
import { AgentService } from '../src/main/services/agent';
import { GitService, WorkspaceService } from '../src/main/services/files';
import type { ActiveRun, AgentDeps } from '../src/main/services/agent/types';
import { validateChatRequest, type LlmMessage } from '../src/main/services/providers';
import { makeSettings, makeWorkspace, silentEvents, delay } from './helpers';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await delay(15);
  }
  throw new Error('Timed out waiting for condition');
}

describe('Hard stop and Bridge approval binding', { concurrency: 1 }, () => {
  it('hard stop calls Bridge build_cancel for the in-flight build run and cancels the task', async (t) => {
    const dir = tempDir(t);
    const ws = makeWorkspace(dir, 'ws_stop');
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_stop', workspaceId: ws.id, goal: 'run tests', mode: 'build', model: 'fake-model', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    store.setLlmMessages('task_stop', [{ role: 'system', content: 'old' }, { role: 'user', content: 'run tests' }]);
    store.saveCapabilities({
      provider: 'lmstudio', model: 'fake-model', listed: true, completionOk: true, toolCallOk: true, toolRoundTripOk: true,
      streamingOk: true, supportsVision: false, checked: true, verifiedAt: null, error: null, steps: [],
      buildToolsetOk: true, streamedToolCallOk: true,
    });
    const settings = makeSettings({
      bridge: { command: '', writeEnabled: true, allowedOperations: ['test'] },
      subagents: { enabled: false, maxConcurrent: 1, timeoutMs: 90000 },
      agent: { maxIterations: 4, maxMinutes: 2, maxToolCalls: 6, maxOutputTokens: 1024 },
    });
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    let releaseBuildRun: ((payload: unknown) => void) | null = null;
    let buildRunStarted = false;
    const elicitActions: string[] = [];
    const bridge = {
      ensure: async () => undefined,
      getStatus: () => ({
        state: 'connected', workspaceId: ws.id, workspacePath: dir, readOnly: false, codingMode: true, killSwitch: false,
        readOnlyTools: [], writeTools: ['build_run', 'build_cancel'], toolCount: 3, protocolVersion: null, serverName: null,
        serverVersion: null, transport: 'stdio', elicitationSupported: false, sandbox: null, error: null, checkedAt: '',
      }),
      tools: () => [{ name: 'build_plan' }, { name: 'build_run' }, { name: 'build_cancel' }],
      callTool: async (_workspaceId: string, name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        if (name === 'build_plan') return { available: true, command: 'npm test', cwd: '.', requires_approval: false, tasks: [] };
        throw new Error(`Unexpected callTool ${name}`);
      },
      callToolData: async (_workspaceId: string, name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        if (name === 'build_run') {
          buildRunStarted = true;
          return await new Promise((resolve) => { releaseBuildRun = resolve; });
        }
        if (name === 'build_cancel') {
          // The Bridge may ask for operator approval after the loop has already ended.
          elicitActions.push((await agents.handleElicitation(ws.id, {
            message: 'Approve this single Tim MCP Bridge call? {"tool":"build_cancel"}', requestedSchema: {},
          })).action);
          releaseBuildRun?.({ ok: false, outcome: 'cancelled', exit_code: null, run_id: args.run_id, cancelled: true });
          return { ok: true, run_id: args.run_id, status: 'cancelled' };
        }
        return { ok: true };
      },
    };
    const providers = {
      contextWindow: async () => 100_000,
      chatStream: async () => ({
        content: '',
        toolCalls: [{ id: 'call_check', name: 'run_check', arguments: JSON.stringify({ operation: 'test' }) }],
        finishReason: 'tool_calls',
      }),
    };
    const { events, emit } = silentEvents();
    let agents: AgentService;
    const deps = {
      store, providers, bridge, git: new GitService(), files: new WorkspaceService(),
      getSettings: () => settings,
      getWorkspace: (id: string) => (id === ws.id ? ws : null),
      emit: (event: AppEvent) => {
        events.push(event);
        if (event.type === 'approval:new' && event.approval?.kind === 'bridge_execute') {
          void agents.resolveApproval({ approvalId: event.approval.id, decision: 'approve' });
        }
      },
    } as unknown as AgentDeps;
    agents = new AgentService(deps);

    await agents.sendTask({ taskId: 'task_stop', workspaceId: ws.id, goal: 'run the test check', mode: 'build', attachments: [] });
    await waitFor(() => buildRunStarted, 4000);
    const buildRunCall = calls.find((c) => c.name === 'build_run');
    assert.ok(buildRunCall, 'build_run was called');
    assert.ok(typeof buildRunCall.args.run_id === 'string' && buildRunCall.args.run_id.length > 0, 'a known run_id is sent to build_run');

    await agents.stop('task_stop');
    await waitFor(() => !agents.isRunning('task_stop'));
    const cancelCall = calls.find((c) => c.name === 'build_cancel');
    assert.ok(cancelCall, 'hard stop called Bridge build_cancel');
    assert.equal(cancelCall.args.run_id, buildRunCall.args.run_id);
    assert.equal(cancelCall.args.approve, true);
    assert.deepEqual(elicitActions, ['accept'], 'the build_cancel elicitation is accepted without a second prompt');
    assert.equal(store.getTask('task_stop')?.state, 'cancelled');
    assert.equal(validateChatRequest(store.getLlmMessages('task_stop') as unknown as LlmMessage[], []), null);
  });

  it('does not ask twice for a Bridge call Source Forge already approved, and binds unexpected prompts to the waiting task', async (t) => {
    const dir = tempDir(t);
    const ws = makeWorkspace(dir, 'ws_elicit');
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_elicit', workspaceId: ws.id, goal: 'edit file', mode: 'build', model: 'fake-model', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    const settings = makeSettings({ subagents: { enabled: false, maxConcurrent: 1, timeoutMs: 90000 } });
    const { events, emit } = silentEvents();
    const deps = {
      store, providers: {}, bridge: {}, git: new GitService(), files: new WorkspaceService(),
      getSettings: () => settings, getWorkspace: () => ws, emit,
    } as unknown as AgentDeps;
    const agents = new AgentService(deps);
    const runs = (agents as unknown as { runs: Map<string, ActiveRun> }).runs;

    // Simulate an in-flight Bridge build_run that Source Forge approved already.
    runs.set('task_elicit', { abort: new AbortController(), stopReason: null, bridgeApproval: { tool: 'build_run', workspaceId: ws.id } });
    const auto = await agents.handleElicitation(ws.id, {
      message: 'Approve this single Tim MCP Bridge call? {"workspace":"/tmp","tool":"build_run"}',
      requestedSchema: {},
    });
    assert.equal(auto.action, 'accept');
    assert.equal(store.listApprovals('task_elicit').length, 0, 'no second approval dialog for an approved call');

    // A hard stop declines an unrelated pending Bridge confirmation.
    runs.set('task_elicit', { abort: new AbortController(), stopReason: 'stop', bridgeApproval: { tool: 'build_cancel', workspaceId: ws.id } });
    const declined = await agents.handleElicitation(ws.id, {
      message: 'Approve this single Tim MCP Bridge call? {"tool":"ide_patch_apply"}',
      requestedSchema: {},
    });
    assert.equal(declined.action, 'decline');

    // The build_cancel confirmation itself is accepted during a hard stop.
    const cancelAccepted = await agents.handleElicitation(ws.id, {
      message: 'Approve this single Tim MCP Bridge call? {"tool":"build_cancel"}',
      requestedSchema: {},
    });
    assert.equal(cancelAccepted.action, 'accept');

    // An unexpected prompt from the Bridge waits for the operator and marks the task as waiting.
    runs.set('task_elicit', { abort: new AbortController(), stopReason: null });
    const pending = agents.handleElicitation(ws.id, {
      message: 'Approve this single Tim MCP Bridge call? {"tool":"ide_write_file"}',
      requestedSchema: {},
    });
    await waitFor(() => store.getTask('task_elicit')?.state === 'waiting_for_approval');
    const approval = store.listApprovals('task_elicit').find((a) => a.status === 'pending');
    assert.ok(approval, 'the unexpected Bridge prompt is shown to the operator');
    await agents.resolveApproval({ approvalId: approval.id, decision: 'approve' });
    assert.equal((await pending).action, 'accept');
    assert.equal(store.getTask('task_elicit')?.state, 'executing');
    assert.ok(events.some((e) => e.type === 'approval:new'));
  });
});

describe('Workspace run slot', { concurrency: 1 }, () => {
  it('rejects a second task in the same workspace while a run is active', async (t) => {
    const dir = tempDir(t);
    const ws = makeWorkspace(dir, 'ws_slot');
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_slot_1', workspaceId: ws.id, goal: 'first', mode: 'ask', model: 'fake-model', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    store.setLlmMessages('task_slot_1', [{ role: 'system', content: 'old' }, { role: 'user', content: 'first' }]);
    store.saveCapabilities({
      provider: 'lmstudio', model: 'fake-model', listed: true, completionOk: true, toolCallOk: false, toolRoundTripOk: false,
      streamingOk: false, supportsVision: false, checked: true, verifiedAt: null, error: null, steps: [],
    });
    const settings = makeSettings({
      subagents: { enabled: false, maxConcurrent: 1, timeoutMs: 90000 },
      agent: { maxIterations: 4, maxMinutes: 2, maxToolCalls: 6, maxOutputTokens: 1024 },
    });
    const bridge = { getStatus: () => ({ state: 'disconnected', workspaceId: ws.id, workspacePath: dir, readOnly: null, codingMode: null, killSwitch: null }) };
    const providers = {
      contextWindow: async () => 100_000,
      chatStream: (_kind: string, _cfg: unknown, _messages: unknown, _tools: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
    };
    const deps = {
      store, providers, bridge, git: new GitService(), files: new WorkspaceService(),
      getSettings: () => settings, getWorkspace: (id: string) => (id === ws.id ? ws : null), emit: () => undefined,
    } as unknown as AgentDeps;
    const agents = new AgentService(deps);

    await agents.sendTask({ taskId: 'task_slot_1', workspaceId: ws.id, goal: 'run first', mode: 'ask', attachments: [] });
    await waitFor(() => agents.isRunning('task_slot_1'));
    await assert.rejects(
      () => agents.sendTask({ workspaceId: ws.id, goal: 'start second', mode: 'ask', attachments: [] }),
      /Another task is already running in this project/,
    );
    assert.equal(store.listTasks(ws.id).length, 1, 'the rejected task was never created');
    agents.pause('task_slot_1');
    await waitFor(() => !agents.isRunning('task_slot_1'));
    // After the slot is released a new task can start.
    const next = await agents.sendTask({ workspaceId: ws.id, goal: 'now allowed', mode: 'ask', attachments: [] });
    await waitFor(() => agents.isRunning(next.task.id));
    agents.pause(next.task.id);
    await waitFor(() => !agents.isRunning(next.task.id));
  });
});
