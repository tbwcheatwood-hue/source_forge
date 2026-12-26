/* eslint-disable */
/**
 * Opt-in live acceptance suite: temp projects + real LM Studio + real Tim's MCP Bridge.
 * Run with: npm run test:live
 * Optional env:
 *   SOURCE_FORGE_LIVE_MODEL      model id (default: openai/gpt-oss-20b)
 *   SOURCE_FORGE_LMSTUDIO_URL    OpenAI-compatible base URL (default: http://127.0.0.1:1234/v1)
 *   SOURCE_FORGE_BRIDGE_COMMAND  Bridge launcher (default: ~/.local/bin/tim-mcp-bridge)
 */
import { before, describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AppEvent, ApprovalRequest, ModelCapabilities } from '../src/shared/contracts';
import { Store } from '../src/main/db';
import { AgentService } from '../src/main/services/agent';
import { GitService, WorkspaceService } from '../src/main/services/files';
import { BridgeManager } from '../src/main/services/mcp';
import { ProviderService, type LlmTool, type StreamResult } from '../src/main/services/providers';
import type { AgentDeps } from '../src/main/services/agent/types';
import { makeSettings, makeWorkspace, delay } from './helpers';

const LIVE = process.env.SOURCE_FORGE_LIVE === '1';
const MODEL = process.env.SOURCE_FORGE_LIVE_MODEL || 'openai/gpt-oss-20b';
const LM_BASE = process.env.SOURCE_FORGE_LMSTUDIO_URL || 'http://127.0.0.1:1234/v1';
const BRIDGE_COMMAND = process.env.SOURCE_FORGE_BRIDGE_COMMAND || join(homedir(), '.local', 'bin', 'tim-mcp-bridge');

function baseSettings(overrides: { subagents?: boolean } = {}) {
  const base = makeSettings();
  return makeSettings({
    provider: 'lmstudio',
    providers: {
      ...base.providers,
      lmstudio: { ...base.providers.lmstudio, baseUrl: LM_BASE, model: MODEL, contextTokens: 8192 },
    },
    bridge: { command: BRIDGE_COMMAND, writeEnabled: true, allowedOperations: ['test'] },
    agent: { maxIterations: 6, maxMinutes: 5, maxToolCalls: 12, maxOutputTokens: 2048 },
    subagents: { enabled: overrides.subagents === true, maxConcurrent: 1, timeoutMs: 90000 },
  });
}

function manualCap(): ModelCapabilities {
  return {
    provider: 'lmstudio', model: MODEL, listed: true, completionOk: true, toolCallOk: true, toolRoundTripOk: true,
    streamingOk: true, buildToolsetOk: true, streamedToolCallOk: true, supportsVision: false, checked: true,
    verifiedAt: new Date().toISOString(), error: null, steps: [],
  };
}

function scriptedProvider(replies: StreamResult[]) {
  let turn = 0;
  return {
    contextWindow: async () => 8192,
    chatStream: async () => replies[Math.min(turn++, replies.length - 1)],
  };
}

function toolReply(name: string, args: Record<string, unknown>): StreamResult {
  return { content: '', toolCalls: [{ id: `call_${name}`, name, arguments: JSON.stringify(args) }], finishReason: 'tool_calls' };
}

function finalReply(text: string): StreamResult {
  return { content: text, toolCalls: [], finishReason: 'stop' };
}

const NODE_PROJECT: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'live-project', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'app.js': 'function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n',
  'app.test.js': [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { add } = require('./app.js');",
    "test('add returns the sum', () => { assert.equal(add(2, 3), 5); });",
    '',
  ].join('\n'),
};

interface LiveContext {
  root: string;
  projectDir: string;
  ws: ReturnType<typeof makeWorkspace>;
  store: Store;
  settings: ReturnType<typeof makeSettings>;
  bridge: BridgeManager;
  agents: AgentService;
  advertised: string[][];
  approvals: ApprovalRequest[];
  events: AppEvent[];
  recorded: { name: string; args: Record<string, unknown>; result?: unknown; error?: string }[];
}

function setupLive(
  t: { after: (fn: () => void | Promise<void>) => void },
  opts: {
    files?: Record<string, string>;
    subagents?: boolean;
    provider?: unknown;
    approvalDecision?: (approval: ApprovalRequest) => 'approve' | 'deny';
  } = {},
): LiveContext {
  const root = mkdtempSync(join(tmpdir(), 'sf-live-'));
  const projectDir = join(root, 'project');
  mkdirSync(projectDir, { recursive: true });
  for (const [name, content] of Object.entries(opts.files ?? NODE_PROJECT)) {
    const abs = join(projectDir, name);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  const ws = makeWorkspace(projectDir, `ws_live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  const store = new Store(join(root, 'db.sqlite'));
  store.upsertWorkspace(ws);
  store.saveCapabilities(manualCap());
  const settings = baseSettings({ subagents: opts.subagents });
  const bridge = new BridgeManager(() => settings, (id) => (id === ws.id ? ws : null), { reconnectBaseMs: 150, reconnectMaxAttempts: 1 });
  const recorded: LiveContext['recorded'] = [];
  const originalData = bridge.callToolData.bind(bridge);
  bridge.callToolData = async (workspaceId: string, name: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal) => {
    const entry: { name: string; args: Record<string, unknown>; result?: unknown; error?: string } = { name, args };
    recorded.push(entry);
    try {
      const result = await originalData(workspaceId, name, args, timeoutMs, signal);
      entry.result = result;
      return result;
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
  };
  const advertised: string[][] = [];
  const realProviders = new ProviderService(() => settings, () => {});
  const providers = opts.provider
    ? opts.provider
    : {
        contextWindow: (kind: Parameters<ProviderService['contextWindow']>[0], model: string) => realProviders.contextWindow(kind, model),
        chatStream: async (kind: Parameters<ProviderService['chatStream']>[0], cfg: Parameters<ProviderService['chatStream']>[1], messages: Parameters<ProviderService['chatStream']>[2], tools: LlmTool[], signal: AbortSignal, onDelta: (delta: string) => void, extra?: { maxTokens?: number }) => {
          advertised.push((tools ?? []).map((tool) => tool.function?.name ?? ''));
          return realProviders.chatStream(kind, cfg, messages, tools, signal, onDelta, extra);
        },
      };
  const approvals: ApprovalRequest[] = [];
  const events: AppEvent[] = [];
  let agents: AgentService;
  const deps = {
    store, providers, bridge, git: new GitService(), files: new WorkspaceService(),
    getSettings: () => settings,
    getWorkspace: (id: string) => (id === ws.id ? ws : null),
    emit: (event: AppEvent) => {
      events.push(event);
      if (event.type === 'approval:new' && event.approval) {
        const approval = event.approval;
        approvals.push(approval);
        const decision = opts.approvalDecision ? opts.approvalDecision(approval) : 'approve';
        void agents.resolveApproval({ approvalId: approval.id, decision });
      }
    },
  } as unknown as AgentDeps;
  agents = new AgentService(deps);
  bridge.setElicitationHandler((request, workspaceId) => agents.handleElicitation(workspaceId, request));
  const ctx: LiveContext = { root, projectDir, ws, store, settings, bridge, agents, advertised, approvals, events, recorded };
  t.after(async () => {
    try {
      bridge.disconnect(ws.id);
    } catch {
      /* ignore cleanup errors */
    }
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return ctx;
}

async function waitFor(check: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function runTask(ctx: LiveContext, goal: string, mode: 'ask' | 'plan' | 'build' = 'build'): Promise<string> {
  const result = await ctx.agents.sendTask({ workspaceId: ctx.ws.id, goal, mode, attachments: [] });
  await waitFor(() => !ctx.agents.isRunning(result.task.id), 240_000, `task ${result.task.id} to finish`);
  return result.task.id;
}

describe('Live acceptance: real LM Studio + Tim MCP Bridge', { skip: !LIVE, concurrency: 1 }, () => {
  before(async () => {
    const settings = baseSettings();
    const probe = new ProviderService(() => settings, () => {});
    const cap = await probe.probeModel('lmstudio', MODEL);
    assert.ok(cap.checked && cap.completionOk && cap.toolCallOk && cap.toolRoundTripOk, `probe failed: ${cap.error ?? cap.steps.map((s) => `${s.name}: ${s.ok ? 'ok' : s.detail}`).join('; ')}`);
    assert.ok(cap.buildToolsetOk, `full Build tool set probe failed: ${cap.steps.find((s) => s.name === 'Accepts the full Build tool set')?.detail}`);
    assert.ok(cap.streamedToolCallOk, `streamed Build tool call probe failed: ${cap.steps.find((s) => s.name === 'Streams a tool call with valid arguments')?.detail}`);
    assert.ok(existsSync(BRIDGE_COMMAND), `Bridge launcher not found at ${BRIDGE_COMMAND}`);
  });

  it('Build with subagents OFF fixes a failing test and passes run_check', { timeout: 260_000 }, async (t) => {
    const ctx = setupLive(t, { subagents: false });
    const taskId = await runTask(ctx, 'Read app.js. Fix add so that add(2, 3) returns 5. Do not change app.test.js. Then run the test check with run_check.');
    const content = readFileSync(join(ctx.projectDir, 'app.js'), 'utf8');
    const task = ctx.store.getTask(taskId);
    assert.match(content, /return\s+a\s*\+\s*b/, `app.js was fixed (state=${task?.state}, error=${task?.error})`);
    const checks = ctx.store.listReceipts(taskId).filter((r) => r.toolName === 'run_check');
    assert.ok(checks.some((r) => r.exitCode === 0 && r.status === 'ok'), 'run_check passed with exit code 0');
    assert.ok(ctx.advertised.length > 0, 'the model was called');
    assert.ok(ctx.advertised.every((names) => !names.includes('run_subagent')), 'run_subagent is never advertised while subagents are OFF');
    assert.equal(ctx.approvals.filter((a) => a.kind === 'elicitation').length, 0, 'no duplicate Bridge elicitation approval');
  });

  it('Build with subagents ON advertises run_subagent and passes run_check', { timeout: 260_000 }, async (t) => {
    const ctx = setupLive(t, { subagents: true });
    const taskId = await runTask(ctx, 'Use run_subagent with role scout to inspect app.js. Then fix app.js so add(2, 3) returns 5, do not change app.test.js, and run the test check with run_check.');
    const content = readFileSync(join(ctx.projectDir, 'app.js'), 'utf8');
    const task = ctx.store.getTask(taskId);
    assert.match(content, /return\s+a\s*\+\s*b/, `app.js was fixed (state=${task?.state}, error=${task?.error})`);
    assert.ok(ctx.advertised.some((names) => names.includes('run_subagent')), 'run_subagent is advertised when subagents are ON');
    const checks = ctx.store.listReceipts(taskId).filter((r) => r.toolName === 'run_check');
    assert.ok(checks.some((r) => r.exitCode === 0 && r.status === 'ok'), 'run_check passed with exit code 0');
    assert.equal(ctx.approvals.filter((a) => a.kind === 'elicitation').length, 0, 'no duplicate Bridge elicitation approval');
  });

  it('operator approval applies a real Bridge write once, and denial keeps the file unchanged', { timeout: 90_000 }, async (t) => {
    const files = { ...NODE_PROJECT, 'note.txt': 'before\n' };
    const writeTurn = toolReply('write_file', { path: 'note.txt', content: 'after\n', summary: 'Update note' });

    const approvedCtx = setupLive(t, {
      files,
      provider: scriptedProvider([writeTurn, finalReply('Updated note.txt.')]),
      approvalDecision: () => 'approve',
    });
    const approvedTask = await runTask(approvedCtx, 'Update note.txt to say after.');
    assert.equal(readFileSync(join(approvedCtx.projectDir, 'note.txt'), 'utf8'), 'after\n');
    const approvedReceipt = approvedCtx.store.listReceipts(approvedTask).find((r) => r.toolName === 'write_file');
    assert.equal(approvedReceipt?.status, 'ok');
    assert.equal(approvedCtx.approvals.filter((a) => a.kind === 'bridge_write').length, 1);
    assert.equal(approvedCtx.approvals.filter((a) => a.kind === 'elicitation').length, 0, 'only one operator approval is requested');

    const deniedCtx = setupLive(t, {
      files,
      provider: scriptedProvider([writeTurn, finalReply('The change was denied; note.txt is unchanged.')]),
      approvalDecision: () => 'deny',
    });
    const deniedTask = await runTask(deniedCtx, 'Update note.txt to say after.');
    assert.equal(readFileSync(join(deniedCtx.projectDir, 'note.txt'), 'utf8'), 'before\n');
    const deniedReceipt = deniedCtx.store.listReceipts(deniedTask).find((r) => r.toolName === 'write_file');
    assert.equal(deniedReceipt?.status, 'denied');
    assert.equal(deniedCtx.approvals.filter((a) => a.kind === 'bridge_write').length, 1);
    assert.equal(deniedCtx.approvals.filter((a) => a.kind === 'elicitation').length, 0);
  });

  it('a failing run_check returns the real failure output and marks the task failed', { timeout: 90_000 }, async (t) => {
    const ctx = setupLive(t, {
      provider: scriptedProvider([toolReply('run_check', { operation: 'test' }), finalReply('The check failed.')]),
    });
    const taskId = await runTask(ctx, 'Run the test check.');
    const receipt = ctx.store.listReceipts(taskId).find((r) => r.toolName === 'run_check');
    assert.equal(receipt?.status, 'error');
    assert.equal(receipt?.exitCode, 1);
    assert.match(receipt?.resultJson ?? '', /"exit_code":1/);
    assert.match(receipt?.stdout ?? '', /AssertionError|fail/i);
    const task = ctx.store.getTask(taskId);
    assert.equal(task?.state, 'failed');
    assert.match(task?.error ?? '', /still failing/i);
  });

  it('hard stop calls Bridge build_cancel for an in-flight check', { timeout: 90_000 }, async (t) => {
    const slowProject = {
      'package.json': JSON.stringify({ name: 'live-slow', version: '1.0.0', scripts: { test: 'node slow.js' } }, null, 2) + '\n',
      'slow.js': "console.log('slow test started');\nsetTimeout(() => { console.log('slow test finished'); }, 30000);\n",
    };
    const ctx = setupLive(t, {
      files: slowProject,
      provider: scriptedProvider([toolReply('run_check', { operation: 'test' }), finalReply('Stopped.')]),
    });
    const result = await ctx.agents.sendTask({ workspaceId: ctx.ws.id, goal: 'Run the slow test check.', mode: 'build', attachments: [] });
    const taskId = result.task.id;
    await waitFor(() => ctx.recorded.some((r) => r.name === 'build_run'), 20_000, 'build_run to start');
    await delay(1500);
    await ctx.agents.stop(taskId);
    await waitFor(() => !ctx.agents.isRunning(taskId), 30_000, 'task to cancel');
    const buildRun = ctx.recorded.find((r) => r.name === 'build_run');
    const cancel = ctx.recorded.find((r) => r.name === 'build_cancel');
    assert.ok(buildRun, 'build_run was sent to the Bridge');
    assert.ok(cancel, 'hard stop sent build_cancel to the Bridge');
    assert.equal(cancel.args.run_id, buildRun.args.run_id);
    assert.equal(cancel.args.approve, true);
    assert.ok(!cancel.error, `build_cancel failed: ${cancel.error}`);
    assert.equal((cancel.result as { ok?: boolean })?.ok, true, `build_cancel result: ${JSON.stringify(cancel.result)}`);
    assert.equal((cancel.result as { status?: string })?.status, 'cancelled', `build_cancel result: ${JSON.stringify(cancel.result)}`);
    assert.equal(ctx.store.getTask(taskId)?.state, 'cancelled');
  });

  it('a Bridge disconnect during a check fails the receipt and the task settles', { timeout: 90_000 }, async (t) => {
    const slowProject = {
      'package.json': JSON.stringify({ name: 'live-disconnect', version: '1.0.0', scripts: { test: 'node slow.js' } }, null, 2) + '\n',
      'slow.js': "console.log('slow test started');\nsetTimeout(() => { console.log('slow test finished'); }, 30000);\n",
    };
    const ctx = setupLive(t, {
      files: slowProject,
      provider: scriptedProvider([toolReply('run_check', { operation: 'test' }), finalReply('The Bridge disconnected.')]),
    });
    const result = await ctx.agents.sendTask({ workspaceId: ctx.ws.id, goal: 'Run the slow test check.', mode: 'build', attachments: [] });
    const taskId = result.task.id;
    await waitFor(() => ctx.recorded.some((r) => r.name === 'build_run'), 20_000, 'build_run to start');
    await delay(1200);
    ctx.bridge.disconnect(ctx.ws.id);
    await waitFor(() => !ctx.agents.isRunning(taskId), 30_000, 'task to settle after disconnect');
    const receipt = ctx.store.listReceipts(taskId).find((r) => r.toolName === 'run_check');
    assert.equal(receipt?.status, 'error');
    assert.match(`${receipt?.summary ?? ''} ${receipt?.resultJson ?? ''}`, /closed|disconnect|cancel|fail/i);
    const state = ctx.store.getTask(taskId)?.state;
    assert.ok(state !== 'executing' && state !== 'running_checks' && state !== 'planning', `task settled in state ${state}`);
  });
});
