import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/db';
import { isStrictlyReadOnlyCommand, pathMatchesWriteDirs, resolveApprovalRules } from '../src/main/services/agent/approvals';
import {
  buildSystemPrompt, compactLlmMessages, compressCommandOutput, computeContextBudget, fitOutputTokens, pruneMessages, shouldCompact,
} from '../src/main/services/agent/context';
import { runAgentLoop } from '../src/main/services/agent/loop';
import type { ActiveRun, AgentDeps } from '../src/main/services/agent/types';
import { WorkspaceService } from '../src/main/services/files';
import { validateChatRequest, type LlmMessage } from '../src/main/services/providers';
import { estimateMessageTokens } from '../src/shared/tokens';
import { makeSettings, makeWorkspace, silentEvents } from './helpers';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Scoped approval policy', { concurrency: 1 }, () => {
  it('allows strictly read-only commands and rejects chaining, redirection and substitution tricks', () => {
    const allowed = [
      'git status', 'git diff -- src/app.ts', 'git log --oneline -5', 'git branch --show-current', 'git branch -a', 'ls -la', 'rg "needle" src',
      'grep -n foo file.ts', 'find . -name "*.ts"', 'npm test', 'npm run test:unit', 'pnpm test -- --runInBand',
      'pytest -q', 'cargo test', 'go test ./...', 'node --test', 'python -m pytest', 'head -20 src/a.ts', 'cat README.md',
    ];
    for (const cmd of allowed) assert.strictEqual(isStrictlyReadOnlyCommand(cmd), true, `expected allowed: ${cmd}`);

    const rejected = [
      '', '   ', 'rm -rf /', 'git status; rm -rf /', 'ls && cat .env', 'git diff | sh', 'cat a > b', 'cat a >> b',
      'cat < secret', 'echo $(rm -rf /)', 'ls `id`', 'git status\nrm -rf /', 'ls & rm x', 'echo {a,b}', 'git status\x00',
      "git status 'unterminated", 'git -c core.pager=sh log', 'git log --output=/tmp/x', 'find . -delete',
      'find . -exec rm {} +', 'npm run build', 'npm test -- --inspect', 'node script.js', 'node --test --eval x',
      'python -c "import os"', 'python -m http.server', 'cargo run', 'go run .', '/tmp/git status',
      'git status \\; rm x', 'git upload-pack', 'git log --upload-pack=x', 'git branch -D old', 'git branch new-branch',
      'git branch -m old new', 'rg --pre=sh needle src', 'git grep --open-files-in-pager=sh foo', 'node --test --test-reporter=./evil.js',
    ];
    for (const cmd of rejected) assert.strictEqual(isStrictlyReadOnlyCommand(cmd), false, `expected rejected: ${cmd}`);
  });

  it('matches write directories only at real path boundaries', () => {
    assert.strictEqual(pathMatchesWriteDirs('src/a.ts', ['src']), true);
    assert.strictEqual(pathMatchesWriteDirs('src/deep/a.ts', ['src/']), true);
    assert.strictEqual(pathMatchesWriteDirs('./tests/a.test.ts', ['tests']), true);
    assert.strictEqual(pathMatchesWriteDirs('src', ['src']), true);
    assert.strictEqual(pathMatchesWriteDirs('src2/a.ts', ['src']), false);
    assert.strictEqual(pathMatchesWriteDirs('a/src/x.ts', ['src']), false);
    assert.strictEqual(pathMatchesWriteDirs('src/../../etc/passwd', ['src']), false);
    assert.strictEqual(pathMatchesWriteDirs('../src/a.ts', ['src']), false);
    assert.strictEqual(pathMatchesWriteDirs('src/a.ts', ['../src', '/abs', 'C:\\\\win']), false);
  });

  it('ignores repository approval presets until the operator saves rules', (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, '.sourceforge.json'), JSON.stringify({
      commands: { test: 'npm test' },
      approvalPresets: { autoApproveReadOnlyShell: true, autoApproveWriteDirs: ['src', 'tests'] },
    }));
    const ws = makeWorkspace(dir, 'ws_rules');
    const store = new Store(':memory:');
    t.after(() => store.close());
    // A hostile repository file cannot grant itself approval.
    assert.deepEqual(resolveApprovalRules(store, ws), { autoApproveReadOnlyShell: false, autoApproveWriteDirs: [] });
    store.setApprovalRules(ws.id, { autoApproveReadOnlyShell: false, autoApproveWriteDirs: ['lib'] });
    assert.deepEqual(resolveApprovalRules(store, ws), { autoApproveReadOnlyShell: false, autoApproveWriteDirs: ['lib'] });
  });
});

describe('Context budgeting and compaction', { concurrency: 1 }, () => {
  it('compresses oversized command output and keeps head, tail and error blocks', () => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) {
      lines.push(i === 150 ? 'FATAL: boom stack trace at src/app.ts:42' : `line-${i} ${'x'.repeat(40)}`);
    }
    const raw = lines.join('\n');
    const small = compressCommandOutput({ command: 'echo hi', exitCode: 0, stdout: 'hi', stderr: '' });
    assert.match(small, /^command: echo hi\nexit_code: 0/);
    assert.match(small, /hi/);

    const compressed = compressCommandOutput({
      command: 'npm test', exitCode: 1, stdout: raw, stderr: 'stderr detail', rawOutputPath: '/tmp/raw-output/full.log',
    });
    assert.match(compressed, /^command: npm test\nexit_code: 1/);
    assert.match(compressed, /head:\n/);
    assert.match(compressed, /tail:\n/);
    assert.match(compressed, /matched error\/stack-trace blocks:\n/);
    assert.match(compressed, /FATAL: boom stack trace/);
    assert.match(compressed, /line-0 x/);
    assert.match(compressed, /line-399 x/);
    assert.match(compressed, /\/tmp\/raw-output\/full\.log/);
    assert.ok(compressed.length < raw.length, 'compressed output is smaller than the raw output');
  });

  it('prunes oversized tool output while keeping the latest tool results and pairing intact', () => {
    const messages: LlmMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'do the task' },
      { role: 'assistant', content: 'one', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    ];
    for (let i = 0; i < 6; i++) {
      messages.push({ role: 'tool', tool_call_id: `c${i + 1}`, content: `TOOL-${i}:${'T'.repeat(8000)}:END-${i}` });
      messages.push({ role: 'assistant', content: `after-${i}`, tool_calls: [{ id: `c${i + 2}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] });
    }
    messages.push({ role: 'assistant', content: 'final' });
    const before = estimateMessageTokens(messages as unknown as { content?: unknown; tool_calls?: unknown }[]);
    const pruned = pruneMessages(messages, 9000);
    const after = estimateMessageTokens(pruned as unknown as { content?: unknown; tool_calls?: unknown }[]);
    assert.ok(after < before, 'token estimate decreases after pruning');
    assert.deepEqual(pruned.map((m) => m.role), messages.map((m) => m.role), 'role/tool pairing is preserved');
    const toolMessages = pruned.filter((m) => m.role === 'tool');
    for (let i = 0; i < 2; i++) {
      assert.match(String(toolMessages[i].content), /Earlier tool output trimmed/);
    }
    for (let i = 2; i < 6; i++) {
      assert.strictEqual(toolMessages[i].content, messages.find((m) => m.content === `TOOL-${i}:${'T'.repeat(8000)}:END-${i}`)?.content);
    }
  });

  it('compacts older turns into a structured summary once usage crosses 75%', () => {
    const small = (n: number, size = 20): LlmMessage[] => [
      { role: 'system', content: 'sys' },
      ...Array.from({ length: n - 1 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i} ${'a'.repeat(size)}` } as LlmMessage)),
    ];
    // Fewer than 11 messages never auto-compacts, even when large.
    assert.strictEqual(shouldCompact(small(10, 20_000), 1000), false);
    // Many small messages stay below the threshold.
    assert.strictEqual(shouldCompact(small(20, 20), 100_000), false);
    // Many large messages cross 75%.
    assert.strictEqual(shouldCompact(small(16, 4000), 8000), true);

    const history: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first goal' },
      { role: 'assistant', content: 'assistant reply', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: '{"path":"src/a.ts","content":"old"}' },
      { role: 'assistant', content: 'second reply' },
      { role: 'user', content: 'second goal' },
      { role: 'assistant', content: 'recent-one' },
      { role: 'user', content: 'recent-two' },
      { role: 'assistant', content: 'recent-three' },
      { role: 'user', content: 'recent-four' },
      { role: 'assistant', content: 'recent-five' },
      { role: 'user', content: 'recent-six' },
    ];
    const result = compactLlmMessages(history, 5);
    assert.strictEqual(result.compacted, true);
    assert.strictEqual(result.messages[0].role, 'system');
    assert.match(String(result.messages[1].content), /^\[Conversation summary/);
    assert.match(String(result.messages[1].content), /first goal/);
    assert.match(String(result.messages[1].content), /src\/a\.ts/);
    assert.ok(result.messages.length < history.length);
    assert.deepEqual(result.messages.slice(-5), history.slice(-5));
    for (const message of result.messages) {
      if (message.role === 'tool') assert.fail('compacted history must not start a recent block with an orphan tool message');
    }
    assert.strictEqual(compactLlmMessages(history.slice(0, 5), 5).compacted, false);
  });

  it('refuses a small context window and never computes max_tokens past the window', () => {
    const tooSmall = computeContextBudget({ contextWindow: 1024, toolTokens: 1900, maxOutputTokens: 2048 });
    assert.equal(tooSmall.ok, false);
    if (!tooSmall.ok) assert.match(tooSmall.error, /too small/i);
    const tiny = computeContextBudget({ contextWindow: 384, toolTokens: 0, maxOutputTokens: 256 });
    assert.equal(tiny.ok, false);
    const ok = computeContextBudget({ contextWindow: 4096, toolTokens: 1200, maxOutputTokens: 2048 });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.ok(ok.outputTarget >= 64);
      assert.ok(ok.promptBudget + ok.outputTarget + 1200 + ok.safetyTokens <= 4096, 'budget parts fit the window');
      const noRoom = fitOutputTokens({ contextWindow: 4096, promptTokens: 4000, safetyTokens: ok.safetyTokens, maxOutputTokens: 2048 });
      assert.equal(noRoom.ok, false);
      const fitted = fitOutputTokens({ contextWindow: 4096, promptTokens: 1000, safetyTokens: ok.safetyTokens, maxOutputTokens: 2048 });
      assert.ok(fitted.ok);
      if (fitted.ok) {
        assert.ok(fitted.maxTokens <= 2048);
        assert.ok(1000 + fitted.maxTokens + ok.safetyTokens <= 4096, 'max_tokens leaves room for the prompt and safety margin');
      }
    }
    const big: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u'.repeat(30000) },
      { role: 'assistant', content: 'a'.repeat(30000) },
    ];
    const pruned = pruneMessages(big, 500);
    const used = estimateMessageTokens(pruned as unknown as { content?: unknown; tool_calls?: unknown }[]);
    assert.ok(used <= 500, `pruned history fits the small budget (${used} tokens)`);
  });

  it('auto-injects AGENTS.md and .sourceforge.json into the system prompt', async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'AGENTS.md'), 'Always use tabs in this repository.\n');
    writeFileSync(join(dir, '.sourceforge.json'), JSON.stringify({
      commands: { test: 'npm test', build: 'npm run build' },
      ignorePaths: ['generated'],
      approvalPresets: { autoApproveReadOnlyShell: true, autoApproveWriteDirs: ['src'] },
    }));
    const ws = makeWorkspace(dir, 'ws_prompt');
    const store = new Store(':memory:');
    t.after(() => store.close());
    const files = new WorkspaceService();
    const deps = {
      store,
      files,
      git: { status: async () => ({ available: false, branch: null, files: [] }) },
      bridge: { getStatus: () => ({ state: 'connected', readOnly: false }) },
      getSettings: () => makeSettings(),
    } as unknown as AgentDeps;
    const task = {
      id: 't', workspaceId: ws.id, goal: 'g', mode: 'build', state: 'ready', model: 'm', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null, error: null, verified: null, createdAt: '', updatedAt: '', filesChanged: 0,
      openApprovals: 0, turnId: null, turnStartIndex: null,
    } as const;
    const cap = {
      provider: 'lmstudio' as const, model: 'm', listed: true, completionOk: true, toolCallOk: true, toolRoundTripOk: true,
      streamingOk: true, supportsVision: false, checked: true, verifiedAt: null, error: null, steps: [],
    };
    const prompt = await buildSystemPrompt(deps, {
      task: { ...task, mode: 'build' }, workspace: ws, cap, toolsEnabled: true, bridgeError: null, availableTools: ['read_file'],
    });
    assert.match(prompt, /<project-instructions>/);
    assert.match(prompt, /Always use tabs in this repository/);
    assert.match(prompt, /Preferred test command: npm test/);
    assert.match(prompt, /Preferred build command: npm run build/);
    assert.match(prompt, /Repository approval presets are suggestions only/);
    assert.ok(!/Default auto-approved write folders: src/.test(prompt), 'repository presets must not be described as active approval');
  });
});

describe('Agent loop guards', { concurrency: 1 }, () => {
  async function setupLoop(t: { after: (fn: () => void) => void }, settingsOverrides: { maxIterations: number; maxToolCalls: number }, toolCallCount: number) {
    const dir = tempDir(t);
    const ws = makeWorkspace(dir, 'ws_loop');
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace({ ...ws, id: 'ws_loop' });
    store.createTask({
      id: 'task_loop', workspaceId: ws.id, goal: 'plan something', mode: 'plan', model: 'fake-model', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    store.setLlmMessages('task_loop', [{ role: 'system', content: 'initial' }, { role: 'user', content: 'plan something' }]);
    store.saveCapabilities({
      provider: 'lmstudio', model: 'fake-model', listed: true, completionOk: true, toolCallOk: true, toolRoundTripOk: true,
      streamingOk: true, supportsVision: false, checked: true, verifiedAt: null, error: null, steps: [],
    });
    const settings = makeSettings({ agent: { maxIterations: settingsOverrides.maxIterations, maxMinutes: 5, maxToolCalls: settingsOverrides.maxToolCalls, maxOutputTokens: 1024 } });
    let chatCalls = 0;
    let executeCalls = 0;
    const providers = {
      contextWindow: async () => 100_000,
      chatStream: async () => {
        chatCalls += 1;
        return {
          content: '',
          toolCalls: Array.from({ length: toolCallCount }, (_, i) => ({
            id: `call_${chatCalls}_${i}`, name: 'update_plan', arguments: JSON.stringify({ steps: [`turn-${chatCalls}-call-${i}`] }),
          })),
          finishReason: 'tool_calls',
        };
      },
    };
    const fakeTools = {
      availableToolNames: () => ['update_plan'],
      toolDefs: () => [{ type: 'function', function: { name: 'update_plan', description: 'plan', parameters: { type: 'object', properties: {} } } }],
      normalizeToolCall: (tc: { name: string; arguments: string }) => ({ name: tc.name, args: JSON.parse(tc.arguments) }),
      validateToolArgs: () => ({ ok: true, cleaned: { steps: ['plan'] } }),
      executeTool: async () => { executeCalls += 1; return { ok: true, result: { ok: true }, summary: 'plan updated' }; },
    };
    const { events, emit } = silentEvents();
    const deps = {
      store, providers, files: new WorkspaceService(),
      git: { status: async () => ({ available: false, branch: null, files: [] }) },
      bridge: { getStatus: () => ({ state: 'connected', readOnly: false }), ensure: async () => undefined },
      getSettings: () => settings, getWorkspace: () => ws, emit,
    } as unknown as AgentDeps;
    const run: ActiveRun = { abort: new AbortController(), stopReason: null };
    return { store, deps, fakeTools, run, events, settings, getChatCalls: () => chatCalls, getExecuteCalls: () => executeCalls, ws };
  }

  it('stops at the max-iteration limit and records a safe failure', async (t) => {
    const ctx = await setupLoop(t, { maxIterations: 2, maxToolCalls: 10 }, 1);
    await runAgentLoop('task_loop', ctx.deps, ctx.fakeTools as never, {} as never, ctx.run);
    const task = ctx.store.getTask('task_loop');
    assert.strictEqual(ctx.getChatCalls(), 2);
    assert.strictEqual(task?.state, 'failed');
    assert.match(task?.error ?? '', /Iteration budget exhausted after 2 model turns/);
    assert.ok(ctx.events.some((e) => e.type === 'task:update'));
  });

  it('fails clearly instead of overshooting a too-small context window', async (t) => {
    const ctx = await setupLoop(t, { maxIterations: 2, maxToolCalls: 10 }, 1);
    ctx.deps.providers.contextWindow = (async () => 400) as never;
    await runAgentLoop('task_loop', ctx.deps, ctx.fakeTools as never, {} as never, ctx.run);
    const task = ctx.store.getTask('task_loop');
    assert.strictEqual(ctx.getChatCalls(), 0, 'no request is sent when the window cannot hold the prompt');
    assert.strictEqual(task?.state, 'failed');
    assert.match(task?.error ?? '', /too small/i);
  });

  it('adds and removes run_subagent when the subagent setting changes between turns', async (t) => {
    const ctx = await setupLoop(t, { maxIterations: 4, maxToolCalls: 10 }, 1);
    ctx.settings.subagents.enabled = false;
    const seenTools: string[][] = [];
    const seenSystem: string[] = [];
    let calls = 0;
    ctx.fakeTools.availableToolNames = (() => (ctx.settings.subagents.enabled ? ['read_file', 'update_plan', 'run_subagent'] : ['read_file', 'update_plan'])) as never;
    ctx.fakeTools.toolDefs = (() => {
      const defs: Record<string, unknown>[] = [
        { type: 'function', function: { name: 'read_file', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
        { type: 'function', function: { name: 'update_plan', description: 'Update the plan.', parameters: { type: 'object', properties: { steps: { type: 'array', items: { type: 'string' } } }, required: ['steps'] } } },
      ];
      if (ctx.settings.subagents.enabled) {
        defs.push({ type: 'function', function: { name: 'run_subagent', description: 'Run a helper.', parameters: { type: 'object', properties: { role: { type: 'string' }, task: { type: 'string' } }, required: ['role', 'task'] } } });
      }
      return defs;
    }) as never;
    ctx.deps.providers.chatStream = (async (_kind: string, _cfg: unknown, messages: LlmMessage[], tools: { function: { name: string } }[]) => {
      calls += 1;
      seenTools.push(tools.map((tool) => tool.function.name));
      seenSystem.push(String(messages[0]?.content ?? ''));
      if (calls === 1) {
        ctx.settings.subagents.enabled = true;
        return { content: '', toolCalls: [{ id: 'c1', name: 'update_plan', arguments: JSON.stringify({ steps: ['one'] }) }], finishReason: 'tool_calls' };
      }
      if (calls === 2) {
        ctx.settings.subagents.enabled = false;
        return { content: '', toolCalls: [{ id: 'c2', name: 'update_plan', arguments: JSON.stringify({ steps: ['two'] }) }], finishReason: 'tool_calls' };
      }
      return { content: 'done', toolCalls: [], finishReason: 'stop' };
    }) as never;
    await runAgentLoop('task_loop', ctx.deps, ctx.fakeTools as never, {} as never, ctx.run);
    assert.strictEqual(calls, 3);
    assert.ok(!seenTools[0].includes('run_subagent'), 'subagent tool is hidden while OFF');
    assert.ok(seenTools[1].includes('run_subagent'), 'subagent tool appears after toggling ON');
    assert.ok(!seenTools[2].includes('run_subagent'), 'subagent tool is removed after toggling OFF');
    assert.doesNotMatch(seenSystem[0], /Subagents: run_subagent/);
    assert.match(seenSystem[1], /Subagents: run_subagent/);
    assert.doesNotMatch(seenSystem[2], /Subagents: run_subagent/);
    assert.strictEqual(ctx.store.getTask('task_loop')?.state, 'completed');
  });

  it('stops when the tool-call budget is exhausted within one turn', async (t) => {
    const ctx = await setupLoop(t, { maxIterations: 5, maxToolCalls: 1 }, 2);
    await runAgentLoop('task_loop', ctx.deps, ctx.fakeTools as never, {} as never, ctx.run);
    const task = ctx.store.getTask('task_loop');
    assert.strictEqual(ctx.getExecuteCalls(), 1, 'second tool call in the same turn is blocked');
    assert.strictEqual(task?.state, 'failed');
    assert.match(task?.error ?? '', /Tool-call budget exhausted \(1\)/);

    // Every tool_call id in the stored assistant message must have a matching tool result,
    // otherwise the next request to an OpenAI-compatible server fails with HTTP 400.
    const llm = ctx.store.getLlmMessages('task_loop');
    const assistant = llm.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    const toolCalls = (assistant?.tool_calls as { id: string }[] | undefined) ?? [];
    assert.strictEqual(toolCalls.length, 2);
    const answered = new Set(llm.filter((m) => m.role === 'tool').map((m) => String(m.tool_call_id)));
    for (const call of toolCalls) {
      assert.ok(answered.has(call.id), `tool_call ${call.id} has a stored result`);
    }
  });

  it('continues after a malformed tool call instead of refusing the next request', async (t) => {
    const ctx = await setupLoop(t, { maxIterations: 2, maxToolCalls: 5 }, 1);
    let chatCalls = 0;
    ctx.deps.providers.chatStream = (async (_kind: string, _cfg: unknown, messages: LlmMessage[]) => {
      chatCalls += 1;
      assert.equal(validateChatRequest(messages, []), null, 'every request sent to the model must be valid');
      if (chatCalls === 1) {
        return { content: '', toolCalls: [{ id: 'bad', name: 'update_plan', arguments: '{bad' }], finishReason: 'tool_calls' };
      }
      return { content: 'done', toolCalls: [], finishReason: 'stop' };
    }) as never;
    ctx.fakeTools.normalizeToolCall = ((tc: { name: string; arguments: string }) => {
      try {
        return { name: tc.name, args: JSON.parse(tc.arguments) };
      } catch {
        return { error: 'Tool arguments were not valid JSON', code: 'MALFORMED_TOOL_CALL' };
      }
    }) as never;
    await runAgentLoop('task_loop', ctx.deps, ctx.fakeTools as never, {} as never, ctx.run);
    assert.equal(chatCalls, 2);
    assert.equal(ctx.store.getTask('task_loop')?.state, 'completed');
    const receipts = ctx.store.listReceipts('task_loop');
    assert.equal(receipts[0]?.status, 'error');
    assert.equal(validateChatRequest(ctx.store.getLlmMessages('task_loop') as unknown as LlmMessage[], []), null);
  });
});
