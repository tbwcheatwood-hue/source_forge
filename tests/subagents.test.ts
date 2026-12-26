import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppSettings, SubagentRole } from '../src/shared/contracts';
import { Store } from '../src/main/db';
import { buildStableSystemPrefix, buildSystemPrompt } from '../src/main/services/agent/context';
import {
  SUBAGENT_RETURN_BUDGET_CHARS, SubagentManager, clampSubagentResult, effectiveSubagentSettings, isAllowedVerifierCommand, runSubagentToolDef, runVerifierCommand,
  stripSubagentTools, subagentToolDefs,
} from '../src/main/services/agent/subagents';
import { ToolExecutor } from '../src/main/services/agent/tools';
import { buildToolCatalog } from '../src/main/services/agent/toolCatalog';
import type { AgentDeps } from '../src/main/services/agent/types';
import { GitService, WorkspaceService } from '../src/main/services/files';
import { invalidToolDefs, type LlmMessage, type ProviderService } from '../src/main/services/providers';
import { DEFAULT_SETTINGS } from '../src/shared/defaults';
import { makeSettings, makeWorkspace, silentEvents, delay } from './helpers';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-subagent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface StreamReply {
  content: string;
  toolCalls?: { id: string; name: string; arguments: string }[];
  finishReason?: string;
}

interface ChatCapture {
  messages: LlmMessage[];
  tools: { function: { name: string } }[];
}

type ChatHandler = (ctx: { messages: LlmMessage[]; tools: { function: { name: string } }[]; call: number }) => Promise<StreamReply>;

function setupManager(
  t: { after: (fn: () => void) => void },
  opts: {
    subagents?: Partial<AppSettings['subagents']>;
    chatStream: ChatHandler;
    files?: (dir: string) => void;
  },
) {
  const dir = tempDir(t);
  if (opts.files) opts.files(dir);
  writeFileSync(join(dir, 'README.md'), '# Demo project\nhello world\nsecond line\n');
  const ws = makeWorkspace(dir, 'ws_sub');
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.upsertWorkspace(ws);
  store.createTask({
    id: 'task_sub', workspaceId: ws.id, goal: 'test goal', mode: 'build', model: 'fake-model', provider: 'lmstudio',
    projectRoot: dir, baseRevision: null,
  });
  const settings = makeSettings({
    subagents: { enabled: true, maxConcurrent: 1, timeoutMs: 90000, ...(opts.subagents ?? {}) },
  });
  const { events, emit } = silentEvents();
  const captured: ChatCapture[] = [];
  let calls = 0;
  const providers = {
    chatStream: async (_kind: string, _cfg: unknown, messages: LlmMessage[], tools: { function: { name: string } }[], _signal: AbortSignal) => {
      calls += 1;
      captured.push({ messages: JSON.parse(JSON.stringify(messages)) as LlmMessage[], tools: JSON.parse(JSON.stringify(tools)) as { function: { name: string } }[] });
      const reply = await opts.chatStream({ messages, tools, call: calls });
      return { content: reply.content, toolCalls: reply.toolCalls ?? [], finishReason: reply.finishReason ?? 'stop' };
    },
  } as unknown as ProviderService;
  const manager = new SubagentManager({
    store, providers, git: new GitService(), files: new WorkspaceService(),
    getSettings: () => settings, emit,
  });
  const runSub = (role: SubagentRole, overrides: Partial<Parameters<SubagentManager['run']>[0]> = {}) => {
    const controller = new AbortController();
    return manager.run({
      role, task: `Find info for ${role}`, conversationId: 'task_sub', turnId: 'turn_1', taskId: 'task_sub', toolCallId: 'call_sub_1',
      workspace: ws, signal: controller.signal, ...overrides,
    });
  };
  return { dir, ws, store, settings, events, captured, manager, runSub };
}

function finalScout(summary = 'Done exploring.'): StreamReply {
  return { content: JSON.stringify({ status: 'ok', summary, findings: [{ path: 'README.md', lines: '1-2', detail: 'Has a heading.' }], truncated: false }) };
}

function finalVerifier(status: 'pass' | 'fail' = 'pass', summary = 'All good.'): StreamReply {
  return { content: JSON.stringify({ status, summary, commands_run: [], failures: status === 'fail' ? [{ path: 'src/a.ts', line: 3, error: 'boom' }] : [], truncated: false }) };
}

describe('Subagent depth-1 and read-only guardrails', { concurrency: 1 }, () => {
  it('never exposes run_subagent in any subagent tool definition', () => {
    for (const role of ['scout', 'verifier'] as SubagentRole[]) {
      const defs = subagentToolDefs(role);
      const names = defs.map((d) => d.function.name);
      assert.ok(!names.includes('run_subagent'), `${role} tools must not contain run_subagent`);
      assert.ok(!names.includes('write_file'), `${role} tools must not contain write_file`);
      assert.ok(!names.includes('run_check'), `${role} tools must not contain run_check`);
      assert.ok(names.includes('read_file'));
      assert.strictEqual(names.includes('run_verify_command'), role === 'verifier');
    }
    const stripped = stripSubagentTools([
      runSubagentToolDef(),
      ...subagentToolDefs('scout'),
    ]);
    assert.ok(!stripped.some((d) => d.function.name === 'run_subagent'));
    assert.ok(!subagentToolDefs('scout').some((d) => d.function.name === 'run_verify_command'));
  });

  it('hard-blocks write, recursive delegation and out-of-scope reads, and never writes files', async (t) => {
    const before = '# Demo project\nhello world\nsecond line\n';
    let call = 0;
    const ctx = setupManager(t, {
      chatStream: async () => {
        call += 1;
        if (call === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'README.md', content: 'HACKED' }) },
              { id: 'c2', name: 'run_subagent', arguments: JSON.stringify({ role: 'scout', task: 'nested' }) },
              { id: 'c3', name: 'read_file', arguments: JSON.stringify({ path: 'src/other.ts' }) },
              { id: 'c4', name: 'read_file', arguments: JSON.stringify({ path: 'README.md', start_line: 2, end_line: 3 }) },
            ],
          };
        }
        return finalScout();
      },
    });
    const result = await ctx.runSub('scout', { scope: ['README.md'] });
    assert.strictEqual(result.result.status, 'ok');
    assert.strictEqual(readFileSync(join(ctx.dir, 'README.md'), 'utf8'), before, 'scout must never modify files');
    // Child request never includes run_subagent, and blocked calls return TOOL_NOT_ALLOWED.
    const childTools = ctx.captured[0].tools.map((d) => d.function.name);
    assert.ok(!childTools.includes('run_subagent'));
    assert.ok(!childTools.includes('write_file'));
    const secondMessages = ctx.captured[1].messages;
    const toolMessages = secondMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    const writeResult = toolMessages.find((m) => m.includes('write_file'));
    assert.ok(writeResult && writeResult.includes('TOOL_NOT_ALLOWED'));
    const nested = toolMessages.find((m) => m.includes('run_subagent'));
    assert.ok(nested && nested.includes('TOOL_NOT_ALLOWED'));
    const outOfScope = toolMessages.find((m) => m.includes('OUT_OF_SCOPE'));
    assert.ok(outOfScope, 'read outside scope is blocked');
    const scopedRead = toolMessages.find((m) => m.includes('"start_line":2'));
    assert.ok(scopedRead && scopedRead.includes('second line'));
    assert.strictEqual(ctx.store.listSubagentRuns('task_sub').length, 1);
    const types = ctx.events.map((e) => e.type);
    assert.ok(types.includes('subagent:start'));
    assert.ok(types.includes('subagent:step'));
    assert.ok(types.includes('subagent:complete'));
  });

  it('rejects shell-injection payloads in verifier commands and accepts allowlisted checks', () => {
    const allowed = [
      'npm test', 'npm run test:unit', 'npm run typecheck', 'npm run type-check', 'npm run lint', 'npm run build',
      'pnpm test', 'yarn test', 'tsc --noEmit', 'git status', 'git diff -- src/a.ts', 'node --test', 'pytest -q',
    ];
    for (const cmd of allowed) assert.strictEqual(isAllowedVerifierCommand(cmd), true, `expected allowed: ${cmd}`);
    const rejected = [
      'rm -rf /', 'npm test && rm -rf /', 'npm test; rm -rf /', 'npm test || rm -rf /', 'npm test | sh',
      'npm test > out.txt', 'echo hi > file', 'cat < secret', 'echo $(rm -rf /)', 'ls `id`', 'npm test\nrm -rf /',
      'npm run deploy', 'npm test -- --inspect', 'node -e "process.exit(1)"', 'tsc', 'tsc --noEmit && rm x',
      'git push', 'git commit -m x', 'npm run test -- --reporter=evil', 'bash -c ls', 'sh script.sh',
    ];
    for (const cmd of rejected) assert.strictEqual(isAllowedVerifierCommand(cmd), false, `expected rejected: ${cmd}`);
    // Repository config cannot expand the verifier allowlist.
    assert.strictEqual(isAllowedVerifierCommand('node scripts/check.js'), false);
    assert.strictEqual(isAllowedVerifierCommand('node scripts/check.js && rm x'), false);
  });

  it('verifier records real command exit codes and trims failures', async (t) => {
    let call = 0;
    const ctx = setupManager(t, {
      files: (dir) => {
        writeFileSync(join(dir, 'fail.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => assert.equal(1, 2));\n");
      },
      chatStream: async () => {
        call += 1;
        if (call === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'v1', name: 'run_verify_command', arguments: JSON.stringify({ command: 'node --test' }) },
              { id: 'v2', name: 'run_verify_command', arguments: JSON.stringify({ command: 'npm test && rm -rf /' }) },
            ],
          };
        }
        const huge = 'X'.repeat(20_000);
        return {
          content: JSON.stringify({
            status: 'fail', summary: 'One test fails.', commands_run: [{ command: 'node --test', exit_code: 1 }],
            failures: [{ path: 'fail.test.mjs', line: 3, error: huge }], truncated: false,
          }),
        };
      },
    });
    const result = await ctx.runSub('verifier');
    assert.strictEqual(result.result.role, 'verifier');
    assert.strictEqual(result.result.status, 'fail');
    assert.deepEqual(result.result.commands_run, [{ command: 'node --test', exit_code: 1 }]);
    const toolMessages = ctx.captured[1].messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    assert.ok(toolMessages.some((m) => m.includes('"exit_code":1') && /fails|fail/.test(m)), 'real node --test failure output was captured');
    assert.ok(toolMessages.some((m) => m.includes('COMMAND_NOT_ALLOWED')), 'injection payload is hard-blocked');
    assert.ok(JSON.stringify(result.result).length <= SUBAGENT_RETURN_BUDGET_CHARS);
    assert.ok((result.result.failures?.[0]?.error ?? '').length <= 400);
  });
});

describe('Subagent concurrency semaphore', { concurrency: 1 }, () => {
  async function runPair(t: { after: (fn: () => void) => void }, limit: number) {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const ctx = setupManager(t, {
      subagents: { maxConcurrent: limit },
      chatStream: async ({ messages }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const lastUser = messages.find((m) => m.role === 'user');
        order.push(String(lastUser?.content ?? ''));
        await delay(35);
        active -= 1;
        return finalScout('done');
      },
    });
    const results = await Promise.all([
      ctx.runSub('scout', { task: 'first task' }),
      ctx.runSub('scout', { task: 'second task' }),
    ]);
    return { maxActive, order, results };
  }

  it('runs subagent calls strictly sequentially with maxConcurrent = 1', async (t) => {
    const { maxActive, results } = await runPair(t, 1);
    assert.strictEqual(maxActive, 1);
    assert.strictEqual(results[0].result.status, 'ok');
    assert.strictEqual(results[1].result.status, 'ok');
  });

  it('runs at most two subagents at once with maxConcurrent = 2', async (t) => {
    const { maxActive } = await runPair(t, 2);
    assert.strictEqual(maxActive, 2);
  });
});

describe('Subagent limits and cancellation', { concurrency: 1 }, () => {
  it('stops at maxSteps and returns a bounded partial result with truncated true', async (t) => {
    const ctx = setupManager(t, {
      chatStream: async () => ({
        content: '',
        toolCalls: [{ id: `r${Math.random().toString(36).slice(2, 6)}`, name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) }],
      }),
    });
    const { result, run } = await ctx.runSub('scout', { maxSteps: 2 });
    assert.strictEqual(run.stepCount, 2);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.status, 'partial');
    assert.match(result.summary, /step limit/i);
    assert.ok(JSON.stringify(result).length <= SUBAGENT_RETURN_BUDGET_CHARS);
    const persisted = ctx.store.getSubagentRun(run.id)!;
    assert.strictEqual(persisted.truncated, true);
    assert.strictEqual(persisted.trace.length, 2);
    assert.ok(persisted.trace[0].actionSummary.includes('read_file'));
  });

  it('stops on timeout with a partial truncated report', async (t) => {
    const ctx = setupManager(t, {
      subagents: { timeoutMs: 40 },
      chatStream: async () => {
        await delay(250);
        return finalScout('too late');
      },
    });
    const start = Date.now();
    const { result } = await ctx.runSub('scout');
    assert.ok(Date.now() - start < 1500, 'timeout stops the run quickly');
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.status, 'partial');
    assert.match(result.summary, /timed out/i);
    assert.ok(JSON.stringify(result).length <= SUBAGENT_RETURN_BUDGET_CHARS);
  });

  it('cancels on parent AbortSignal, emits subagent:cancel and reaps verifier commands', async (t) => {
    const ctx = setupManager(t, {
      chatStream: async () => {
        await delay(400);
        return finalScout('too late');
      },
    });
    const controller = new AbortController();
    const pending = ctx.runSub('scout', { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const { result, run } = await pending;
    assert.strictEqual(run.status, 'cancelled');
    assert.strictEqual(result.truncated, true);
    assert.match(result.summary, /cancelled/i);
    assert.ok(ctx.events.some((e) => e.type === 'subagent:cancel'));
    assert.ok(JSON.stringify(result).length <= SUBAGENT_RETURN_BUDGET_CHARS);

    // A running verifier command is killed as a process group when the parent aborts.
    const cmdAbort = new AbortController();
    const cmdStart = Date.now();
    setTimeout(() => cmdAbort.abort(), 120);
    const cmdResult = await runVerifierCommand({ command: 'sleep 30', cwd: ctx.dir, signal: cmdAbort.signal });
    assert.strictEqual(cmdResult.aborted, true);
    assert.ok(Date.now() - cmdStart < 3000, 'verifier command is reaped on abort');
  });
});

describe('Subagent stable system prefix', { concurrency: 1 }, () => {
  it('produces byte-for-byte identical static prefixes with no timestamp or run-ID drift', async (t) => {
    const ctx = setupManager(t, { chatStream: async () => finalScout() });
    const prefixA = buildStableSystemPrefix({ files: new WorkspaceService() }, ctx.ws);
    const prefixB = buildStableSystemPrefix({ files: new WorkspaceService() }, ctx.ws);
    assert.strictEqual(prefixA, prefixB);
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(prefixA), 'no date in static prefix');
    assert.ok(!/\b[0-9a-f]{8}-[0-9a-f]{4}-/.test(prefixA), 'no UUID in static prefix');
    assert.ok(prefixA.includes('Shared read-only tool definitions'));
    assert.ok(prefixA.includes('read_file'));

    // The parent prompt starts with the exact same prefix.
    const store = ctx.store;
    const files = new WorkspaceService();
    const deps = {
      store, files,
      git: { status: async () => ({ available: false, branch: null, files: [] }) },
      bridge: { getStatus: () => ({ state: 'connected', readOnly: false }) },
      getSettings: () => ctx.settings,
    } as unknown as AgentDeps;
    const task = store.getTask('task_sub')!;
    const cap = {
      provider: 'lmstudio' as const, model: 'fake-model', listed: true, completionOk: true, toolCallOk: true, toolRoundTripOk: true,
      streamingOk: true, supportsVision: false, checked: true, verifiedAt: null, error: null, steps: [],
    };
    const parentPrompt = await buildSystemPrompt(deps, {
      task, workspace: ctx.ws, cap, toolsEnabled: true, bridgeError: null, availableTools: ['list_files', 'read_file', 'search_text', 'run_subagent'],
    });
    assert.ok(parentPrompt.startsWith(prefixA), 'parent system prompt begins with the stable prefix');

    // Two separate subagent spawns get identical system message content.
    await ctx.runSub('scout', { task: 'first' });
    await ctx.runSub('verifier', { task: 'second' });
    const sysA = String(ctx.captured[0].messages[0].content);
    const sysB = String(ctx.captured[1].messages[0].content);
    assert.ok(sysA.startsWith(prefixA));
    assert.ok(sysB.startsWith(prefixA));
    assert.strictEqual(sysA.split('\n\n').slice(0, prefixA.split('\n\n').length).join('\n\n'), sysB.split('\n\n').slice(0, prefixA.split('\n\n').length).join('\n\n'));
  });
});

describe('Subagents are optional and OFF by default', { concurrency: 1 }, () => {
  it('defaults OFF and a project file cannot enable them while the global switch is OFF', (t) => {
    assert.strictEqual(DEFAULT_SETTINGS.subagents.enabled, false);
    const dir = tempDir(t);
    writeFileSync(join(dir, '.sourceforge.json'), JSON.stringify({ subagents: { enabled: true } }));
    const ws = makeWorkspace(dir, 'ws_off');
    const settings = makeSettings({ subagents: { enabled: false, maxConcurrent: 1, timeoutMs: 90000 } });
    assert.strictEqual(effectiveSubagentSettings(settings, ws).enabled, false);
  });

  it('rejects run_subagent when disabled, hides it from tools, and does no hidden inference', async (t) => {
    const ctx = setupManager(t, { subagents: { enabled: false }, chatStream: async () => finalScout() });
    assert.strictEqual(ctx.manager.isEnabled(ctx.ws), false);
    await assert.rejects(() => ctx.runSub('scout'), /disabled/i);
    assert.equal(ctx.captured.length, 0, 'no inference request is sent when subagents are disabled');
    assert.equal(ctx.store.listSubagentRuns('task_sub').length, 0);
    assert.ok(!ctx.events.some((e) => e.type.startsWith('subagent:')));

    const task = ctx.store.getTask('task_sub')!;
    const executor = new ToolExecutor({
      store: ctx.store,
      bridge: { getStatus: () => ({ state: 'connected', readOnly: false, codingMode: true, killSwitch: false }) } as never,
      files: new WorkspaceService(),
      getSettings: () => ctx.settings,
      emit: (e) => ctx.events.push(e),
    }, {} as never, ctx.manager);
    assert.ok(!executor.availableToolNames(task, true).includes('run_subagent'));
    assert.ok(!executor.toolDefs(task, true).some((d) => d.function.name === 'run_subagent'));
    const validation = executor.validateToolArgs(task, true, 'run_subagent', { role: 'scout', task: 'x' });
    assert.equal(validation.ok, false);
    const outcome = await executor.executeTool(
      { task, workspace: ctx.ws, receipt: { toolCallId: 'call_x' } as never, run: { abort: new AbortController(), stopReason: null } },
      'run_subagent', { role: 'scout', task: 'x', scope: [], max_steps: 6 }, true,
    );
    assert.equal(outcome.ok, false);
    assert.match(JSON.stringify(outcome.result), /SUBAGENTS_DISABLED/);
  });

  it('advertises run_subagent only when enabled', () => {
    const off = buildToolCatalog(makeSettings({ subagents: { enabled: false, maxConcurrent: 1, timeoutMs: 90000 } }));
    assert.ok(!off.some((d) => d.function.name === 'run_subagent'));
    const on = buildToolCatalog(makeSettings({ subagents: { enabled: true, maxConcurrent: 1, timeoutMs: 90000 } }));
    assert.ok(on.some((d) => d.function.name === 'run_subagent'));
    assert.deepEqual(invalidToolDefs(on), []);
  });
});

describe('Subagent payload clamping', { concurrency: 1 }, () => {
  it('trims oversized structured output within the configured return budget', async (t) => {
    const hugeSummary = 'S'.repeat(20_000);
    const hugeFindings = Array.from({ length: 40 }, (_, i) => ({ path: `src/file-${i}.ts`, lines: '1-200', detail: 'D'.repeat(1000) }));
    const clamped = clampSubagentResult({ role: 'scout', status: 'ok', summary: hugeSummary, findings: hugeFindings, truncated: false });
    assert.ok(JSON.stringify(clamped).length <= SUBAGENT_RETURN_BUDGET_CHARS);
    assert.strictEqual(clamped.truncated, true);
    assert.strictEqual(clamped.role, 'scout');
    assert.strictEqual(clamped.status, 'ok');
    assert.ok(clamped.summary.length > 0);

    const clampedVerifier = clampSubagentResult({
      role: 'verifier', status: 'fail', summary: hugeSummary,
      commands_run: [{ command: 'npm test', exit_code: 1 }],
      failures: Array.from({ length: 30 }, (_, i) => ({ path: `src/f${i}.ts`, line: i + 1, error: 'E'.repeat(2000) })),
      truncated: false,
    });
    assert.ok(JSON.stringify(clampedVerifier).length <= SUBAGENT_RETURN_BUDGET_CHARS);
    assert.strictEqual(clampedVerifier.truncated, true);

    // End-to-end: an oversized model answer is clamped before it reaches the parent.
    const ctx = setupManager(t, {
      chatStream: async () => ({
        content: JSON.stringify({ status: 'ok', summary: hugeSummary, findings: hugeFindings, truncated: false }),
      }),
    });
    const { result, run } = await ctx.runSub('scout');
    assert.ok(JSON.stringify(result).length <= SUBAGENT_RETURN_BUDGET_CHARS);
    assert.strictEqual(result.truncated, true);
    assert.ok(run.rawTokensUsed > 0);
    const stored = ctx.store.listSubagentRuns('task_sub');
    assert.strictEqual(stored.length, 1);
    assert.ok(JSON.stringify(stored[0].result).length <= SUBAGENT_RETURN_BUDGET_CHARS);
  });
});
