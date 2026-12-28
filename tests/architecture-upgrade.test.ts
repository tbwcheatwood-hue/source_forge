import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppEvent, TaskSummary, Workspace } from '../src/shared/contracts';
import { CoreRuntime } from '../src/core/runtime';
import { Store } from '../src/core/db';
import { FileLockedError, GitService, WorkspaceService } from '../src/core/files';
import { captureTurnCheckpoint } from '../src/core/checkpoints';
import { AgentService } from '../src/core/agent';
import { ApprovalCoordinator } from '../src/core/agent/approvals';
import { buildStableSystemPrefix } from '../src/core/agent/context';
import { buildToolCatalog } from '../src/core/agent/toolCatalog';
import { ToolExecutor } from '../src/core/agent/tools';
import { SubagentManager } from '../src/core/agent/subagents';
import { McpToolIndex, MAX_ACTIVE_MCP_TOOLS } from '../src/core/mcpToolIndex';
import { getWorkspaceMcpConfig, parseMcpConfigText, trustWorkspaceMcp } from '../src/core/mcp';
import { buildRepoMap, clearRepoMapCache } from '../src/core/repoMap';
import { buildSkillCatalog, discoverSkills, loadSkillContent, parseSkillFrontmatter } from '../src/core/skills';
import { LspManager } from '../src/core/lsp';
import { findLocalUrl, ProcessRunner } from '../src/core/processes';
import { buildPickerScript, formatPickedElementContext, isAllowedPreviewPickerUrl, sanitizePickedElement } from '../src/shared/previewPicker';
import { defaultSettings } from '../src/core/settings';
import { isGitAvailable, resetGitAvailabilityCache, restoreShadowCheckpoint, shadowChangedPaths, shadowGitDir } from '../src/core/shadowGit';
import { newId, nowIso, sha256 } from '../src/core/util';
import { delay, makeSettings, makeWorkspace, silentEvents } from './helpers';

function tempDir(t: { after: (fn: () => void) => void }, prefix = 'sf-arch-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTask(store: Store, ws: Workspace, overrides: Partial<TaskSummary> & { id?: string } = {}): TaskSummary {
  const id = overrides.id ?? newId('task');
  store.createTask({
    id, workspaceId: ws.id, goal: overrides.goal ?? 'Test task', mode: overrides.mode ?? 'build',
    agentMode: overrides.agentMode ?? 'act', model: 'fake-model', provider: 'lmstudio', projectRoot: ws.path, baseRevision: null,
  });
  return store.getTask(id)!;
}

function bridgeStatus() {
  return { state: 'connected' as const, workspaceId: null, workspacePath: null, protocolVersion: '1', serverName: 'fake', serverVersion: '1', transport: 'stdio' as const, toolCount: 2, readOnly: false, codingMode: true, killSwitch: false, writeTools: [], readOnlyTools: [], elicitationSupported: false, sandbox: null, error: null, checkedAt: nowIso() };
}

function makeExecutor(opts: {
  store: Store; ws: Workspace; files: WorkspaceService; settings?: ReturnType<typeof makeSettings>;
  lsp?: LspManager | null; tools?: { name: string; description?: string; inputSchema?: Record<string, unknown>; readOnly?: boolean; approval?: string }[];
}) {
  const settings = opts.settings ?? makeSettings({ bridge: { command: '', writeEnabled: true, allowedOperations: ['test'] }, subagents: { enabled: false, maxConcurrent: 1, timeoutMs: 90000 } });
  const events: AppEvent[] = [];
  const bridge = {
    getStatus: () => bridgeStatus(),
    tools: () => opts.tools ?? [],
    callTool: async (_ws: string, name: string, args: Record<string, unknown>) => ({ ok: true, name, args }),
    callToolData: async (_ws: string, name: string, args: Record<string, unknown>) => ({ ok: true, name, args }),
  };
  const deps = {
    store: opts.store, bridge, files: opts.files, getSettings: () => settings, emit: (e: AppEvent) => events.push(e), lsp: opts.lsp ?? null,
  };
  const approvals = new ApprovalCoordinator({ store: opts.store, emit: (e: AppEvent) => events.push(e) });
  const executor = new ToolExecutor(deps as never, approvals, undefined, { lsp: opts.lsp ?? null });
  return { executor, approvals, events, deps, settings };
}

function toolCtx(task: TaskSummary, ws: Workspace) {
  return {
    task, workspace: ws,
    receipt: { id: newId('rcpt'), toolCallId: newId('call'), status: 'running', approvalId: null } as never,
    run: { abort: new AbortController(), stopReason: null },
  };
}

// ---------------------------------------------------------------------------
// Phase 1: headless core + SQLite WAL + serialized writes
// ---------------------------------------------------------------------------
describe('Architecture upgrade: headless core and SQLite WAL', { concurrency: 1 }, () => {
  it('keeps src/core free of electron imports and runs headless', async (t) => {
    const root = join(process.cwd(), 'src', 'core');
    const stack = [root];
    let scanned = 0;
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) stack.push(abs);
        else if (entry.name.endsWith('.ts')) {
          scanned += 1;
          const text = readFileSync(abs, 'utf8');
          assert.ok(!/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/.test(text), `${abs} must not import electron`);
        }
      }
    }
    assert.ok(scanned > 10);

    const dataDir = tempDir(t);
    const { emit } = silentEvents();
    const runtime = new CoreRuntime({
      dataDir, emit, helperPath: join(dataDir, 'missing-helper.py'),
      initialSettings: defaultSettings(), idleReapIntervalMs: 600_000,
    });
    try {
      assert.ok(runtime.store);
      assert.ok(runtime.agents);
      assert.equal(runtime.settings.subagents.enabled, false, 'subagents stay OFF by default');
      await Promise.all(Array.from({ length: 40 }, (_, i) => runtime.store.enqueueWrite(() => runtime.store.setMeta(`serial:${i}`, String(i)))));
      for (let i = 0; i < 40; i += 1) assert.equal(runtime.store.getMeta(`serial:${i}`), String(i));
      for (let i = 0; i < 20; i += 1) runtime.store.queueBatchedWrite(`batch:${i}`, () => runtime.store.setMeta(`batched:${i}`, String(i)));
      runtime.store.flushBatchedWrites();
      assert.equal(runtime.store.getMeta('batched:19'), '19');
    } finally {
      await runtime.shutdown();
    }
  });

  it('uses WAL, idempotent migrations and batched writes without SQLITE_BUSY', (t) => {
    const dir = tempDir(t);
    const file = join(dir, 'forge.db');
    const first = new Store(file);
    first.upsertWorkspace(makeWorkspace(dir, 'ws_wal2'));
    const second = new Store(file);
    const third = new Store(file);
    try {
      const raw = new DatabaseSync(file);
      try {
        const mode = raw.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
        const version = raw.prepare('PRAGMA user_version;').get() as { user_version: number };
        assert.equal(String(mode.journal_mode).toLowerCase(), 'wal');
        assert.equal(Number(version.user_version), 6);
        const migrations = raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[];
        assert.deepEqual(migrations.map((m) => Number(m.version)), [1, 2, 3, 4, 5, 6]);
        const tables = new Set((raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
        assert.ok(tables.has('locked_files'));
        assert.ok(tables.has('shadow_checkpoints'));
      } finally {
        raw.close();
      }
      second.queueMessageUpdate('missing', 'x');
      for (let i = 0; i < 100; i += 1) second.queueBatchedWrite(`ops:${i}`, () => second.setMeta(`ops:${i}`, String(i)));
      second.flushBatchedWrites();
      assert.equal(third.getMeta('ops:99'), '99');
      assert.equal(second.listLockedFiles('ws_wal2').length, 0);
    } finally {
      first.close();
      second.close();
      third.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 2: Plan/Act enforcement + file locking
// ---------------------------------------------------------------------------
describe('Architecture upgrade: Plan/Act mode and file locking', { concurrency: 1 }, () => {
  it('hard-strips write, patch and mutating MCP tools in Plan mode', (t) => {
    const dir = tempDir(t);
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_plan');
    store.upsertWorkspace(ws);
    const files = new WorkspaceService();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    const bridgeTools = [
      { name: 'bridge_read_notes', description: 'read notes', inputSchema: { type: 'object', properties: {} }, readOnly: true, approval: 'ask' },
      { name: 'bridge_write_file', description: 'write file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, readOnly: false, approval: 'ask' },
    ];
    const { executor } = makeExecutor({ store, ws, files, tools: bridgeTools });
    const task = makeTask(store, ws, { mode: 'build', agentMode: 'plan' });
    const planNames = executor.availableToolNames(task, true);
    for (const name of ['write_file', 'search_replace', 'run_check', 'bridge_write_file']) assert.ok(!planNames.includes(name), `${name} stripped in Plan`);
    assert.ok(planNames.includes('read_file'));
    assert.ok(planNames.includes('update_plan'));
    const planDefs = executor.toolDefs(task, true).map((d) => d.function.name);
    assert.ok(!planDefs.includes('write_file') && !planDefs.includes('search_replace'));
    for (const name of ['write_file', 'search_replace', 'run_check']) {
      const v = executor.validateToolArgs(task, true, name, { path: 'src/a.ts', content: 'x' });
      assert.equal(v.ok, false);
      if (!v.ok) assert.match(v.error, /PLAN_MODE_READ_ONLY/);
    }

    // Act restores write/check tools subject to Bridge policy.
    store.updateTask(task.id, { agentMode: 'act' });
    const actTask = store.getTask(task.id)!;
    assert.equal(actTask.agentMode, 'act');
    const actNames = executor.availableToolNames(actTask, true);
    for (const name of ['write_file', 'search_replace', 'run_check']) assert.ok(actNames.includes(name), `${name} available in Act`);
    assert.ok(!actNames.includes('bridge_write_file'), 'MCP tools stay deferred before search_tools');
    assert.ok(!executor.toolDefs(actTask, true).some((d) => d.function.name === 'bridge_write_file'));

    return (async () => {
      const ctx = toolCtx(actTask, ws);
      const directWrite = await executor.executeTool(toolCtx(task, ws), 'write_file', { path: 'src/a.ts', content: 'blocked' }, true);
      assert.equal(directWrite.ok, false, 'Plan blocks mutating tools even when executeTool is called directly');
      assert.match(JSON.stringify(directWrite.result), /PLAN_MODE_READ_ONLY/);
      assert.equal(readFileSync(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n');
      const search = await executor.executeTool(ctx, 'search_tools', { query: 'write file' }, true);
      assert.equal(search.ok, true);
      const searchJson = JSON.stringify(search.result);
      assert.match(searchJson, /bridge_write_file/);
      assert.ok(executor.toolDefs(actTask, true).some((d) => d.function.name === 'bridge_write_file'), 'selected schema injected on demand');
      assert.ok(!executor.toolDefs(actTask, true).some((d) => d.function.name === 'bridge_read_notes'), 'unrequested schema stays out');

      // Mutating MCP tools are blocked again when Plan mode is active, even if previously activated.
      store.updateTask(task.id, { agentMode: 'plan' });
      const planAgain = store.getTask(task.id)!;
      const blocked = await executor.executeTool(toolCtx(planAgain, ws), 'bridge_write_file', { path: 'src/a.ts' }, true);
      assert.equal(blocked.ok, false);
      assert.match(JSON.stringify(blocked.result), /PLAN_MODE_READ_ONLY/);
      assert.ok(!executor.toolDefs(planAgain, true).some((d) => d.function.name === 'bridge_write_file'));
      const planSearch = await executor.executeTool(toolCtx(planAgain, ws), 'search_tools', { query: 'write' }, true);
      assert.ok(!JSON.stringify(planSearch.result).includes('bridge_write_file'), 'mutating MCP tools filtered out of Plan search');

      // Ask mode is always read-only, even if a mutating MCP tool was activated earlier.
      store.updateTask(task.id, { mode: 'ask', agentMode: 'act' });
      const askTask = store.getTask(task.id)!;
      assert.ok(!executor.availableToolNames(askTask, true).includes('bridge_write_file'));
      const askBlocked = await executor.executeTool(toolCtx(askTask, ws), 'bridge_write_file', { path: 'src/a.ts' }, true);
      assert.equal(askBlocked.ok, false);
      assert.ok(!/"ok":true/.test(JSON.stringify(askBlocked.result)));
    })();
  });

  it('bounds the active MCP LRU and keeps tool catalog definitions valid', () => {
    const index = new McpToolIndex();
    index.indexBridgeTools('ws_x', [
      { name: 'alpha', description: 'alpha tool', inputSchema: { type: 'object', properties: {} }, readOnly: true, approval: 'ask' },
      { name: 'beta', description: 'beta tool', inputSchema: { type: 'object', properties: {} }, readOnly: false, approval: 'ask' },
    ]);
    assert.equal(index.search('ws_x', 'alpha', 5)[0].name, 'alpha');
    for (let i = 0; i < 12; i += 1) index.activate('task_x', [`tool_${i}`]);
    assert.equal(index.active('task_x').length, MAX_ACTIVE_MCP_TOOLS);
    assert.equal(MAX_ACTIVE_MCP_TOOLS, 8);
    assert.ok(!index.active('task_x').includes('tool_0'), 'oldest entries evicted');
    assert.ok(index.toolDef('ws_x', 'alpha'));
    const defs = buildToolCatalog(makeSettings({ bridge: { command: '', writeEnabled: false, allowedOperations: [] } }), { subagents: false });
    assert.ok(defs.every((d) => !d.function.name.startsWith('bridge_')), 'bridge schemas never enter the static tool catalog');
    assert.ok(defs.some((d) => d.function.name === 'search_tools'));
    assert.ok(!defs.some((d) => d.function.name === 'run_subagent'));
  });

  it('rejects locked files after symlink resolution with FILE_LOCKED', (t) => {
    const dir = tempDir(t);
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_lock');
    store.upsertWorkspace(ws);
    store.setApprovalRules(ws.id, { autoApproveReadOnlyShell: false, autoApproveWriteDirs: [] });
    writeFileSync(join(dir, 'a.txt'), 'original\n');
    writeFileSync(join(dir, 'b.txt'), 'other\n');
    symlinkSync(join(dir, 'a.txt'), join(dir, 'link.txt'));
    store.setFileLocked(ws.id, 'a.txt', true);
    const files = new WorkspaceService();
    files.setLockProvider((id) => store.listLockedFiles(id));

    assert.throws(() => files.write(ws, 'a.txt', 'changed\n', sha256(Buffer.from('original\n'))), /FILE_LOCKED: a.txt is locked by the user/);
    assert.throws(() => files.searchReplace(ws, 'a.txt', [{ old_str: 'original', new_str: 'changed' }]), FileLockedError);
    assert.throws(() => files.write(ws, 'link.txt', 'via symlink\n', null), /FILE_LOCKED/);
    assert.throws(() => files.searchReplace(ws, 'link.txt', [{ old_str: 'original', new_str: 'x' }]), /FILE_LOCKED/);
    assert.throws(() => files.rename(ws, 'a.txt', 'c.txt'), /FILE_LOCKED/);
    assert.throws(() => files.rename(ws, 'b.txt', 'a.txt'), /FILE_LOCKED/);
    assert.throws(() => files.remove(ws, 'a.txt'), /FILE_LOCKED/);
    assert.throws(() => files.write(ws, 'a.txt', 'user overwrite\n', sha256(Buffer.from('original\n'))), /FILE_LOCKED/);
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'original\n');
    // After unlocking, writes work again through the resolved path.
    const resolved = files.resolveInWorkspace(ws, 'link.txt');
    assert.equal(resolved.rel, 'a.txt');
    store.setFileLocked(ws.id, 'a.txt', false);
    files.write(ws, 'a.txt', 'unlocked\n', sha256(Buffer.from('original\n')));
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'unlocked\n');
  });

  it('returns a structured FILE_LOCKED tool error for agent edits', async (t) => {
    const dir = tempDir(t);
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_lock_tool');
    store.upsertWorkspace(ws);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    store.setApprovalRules(ws.id, { autoApproveReadOnlyShell: false, autoApproveWriteDirs: ['src'] });
    const files = new WorkspaceService();
    files.setLockProvider((id) => store.listLockedFiles(id));
    store.setFileLocked(ws.id, 'src/a.ts', true);
    const { executor } = makeExecutor({ store, ws, files });
    const task = makeTask(store, ws, { mode: 'build', agentMode: 'act' });
    const outcome = await executor.executeTool(toolCtx(task, ws), 'search_replace', { path: 'src/a.ts', edits: [{ old_str: '1', new_str: '2' }] }, true);
    assert.equal(outcome.ok, false);
    assert.match(JSON.stringify(outcome.result), /FILE_LOCKED: src\/a\.ts is locked by the user/);
    assert.equal(readFileSync(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n');
  });
});

// ---------------------------------------------------------------------------
// Phase 3: 3-way shadow git checkpoints
// ---------------------------------------------------------------------------
describe('Architecture upgrade: 3-way shadow Git checkpoints', { concurrency: 1 }, () => {
  function setupAgent(t: { after: (fn: () => void) => void }) {
    const dir = tempDir(t);
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_shadow');
    store.upsertWorkspace(ws);
    const files = new WorkspaceService();
    files.setLockProvider((id) => store.listLockedFiles(id));
    const { emit } = silentEvents();
    const deps = {
      store, providers: {} as never, bridge: { getStatus: () => bridgeStatus() } as never, git: new GitService(), files,
      getSettings: () => makeSettings({ bridge: { command: '', writeEnabled: true, allowedOperations: [] } }),
      getWorkspace: (id: string) => store.getWorkspace(id), emit,
    };
    const agents = new AgentService(deps as never);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
    writeFileSync(join(dir, 'a.txt'), 'v1\n');
    writeFileSync(join(dir, 'b.txt'), 'keep\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
    return { dir, store, ws, files, agents, events: emit };
  }

  function makeTurn(store: Store, ws: Workspace, taskId: string, turnId: string): TaskSummary {
    const task = makeTask(store, ws, { id: taskId, mode: 'ask', agentMode: 'act' });
    store.addMessage({ id: turnId, taskId, role: 'user', content: 'Change files', createdAt: nowIso() });
    store.addMessage({ id: `${turnId}_a`, taskId, role: 'assistant', content: 'Done', createdAt: new Date(Date.now() + 5).toISOString() });
    store.setLlmMessages(taskId, [{ role: 'system', content: 's' }, { role: 'user', content: 'Change files' }, { role: 'assistant', content: 'Done' }]);
    return task;
  }

  it('snapshots into an isolated shadow repo without touching the user .git', async (t) => {
    const ctx = setupAgent(t);
    const gitHeadBefore = readFileSync(join(ctx.dir, '.git', 'HEAD'));
    const gitIndexBefore = readFileSync(join(ctx.dir, '.git', 'index'));
    const task = makeTurn(ctx.store, ctx.ws, 'task_shadow', 'turn_shadow');
    const cp = captureTurnCheckpoint(ctx.store, ctx.files, ctx.ws, { taskId: task.id, turnId: 'turn_shadow', llmIndex: 1, label: 'Before write' });
    assert.ok(cp.shadowCommit, 'shadow commit recorded when git is available');
    const dbShadow = ctx.store.getShadowCheckpoint(task.id, 'turn_shadow');
    assert.equal(dbShadow?.commitHash, cp.shadowCommit);
    assert.ok(existsSync(shadowGitDir(ctx.ws)));
    assert.deepEqual(readFileSync(join(ctx.dir, '.git', 'HEAD')), gitHeadBefore);
    assert.deepEqual(readFileSync(join(ctx.dir, '.git', 'index')), gitIndexBefore);

    writeFileSync(join(ctx.dir, 'a.txt'), 'v2\n');
    writeFileSync(join(ctx.dir, 'c.txt'), 'new\n');
    rmSync(join(ctx.dir, 'b.txt'));
    const changes = shadowChangedPaths(ctx.ws, cp.shadowCommit!);
    assert.deepEqual(changes.map((c) => `${c.action}:${c.path}`).sort(), ['added:c.txt', 'deleted:b.txt', 'modified:a.txt']);
    const restored = restoreShadowCheckpoint(ctx.ws, cp.shadowCommit!);
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(join(ctx.dir, 'a.txt'), 'utf8'), 'v1\n');
    assert.equal(readFileSync(join(ctx.dir, 'b.txt'), 'utf8'), 'keep\n');
    assert.equal(existsSync(join(ctx.dir, 'c.txt')), false);
    assert.deepEqual(readFileSync(join(ctx.dir, '.git', 'HEAD')), gitHeadBefore);
    assert.deepEqual(readFileSync(join(ctx.dir, '.git', 'index')), gitIndexBefore);
  });

  it('supports files_only, chat_only and files_and_chat rewind scopes', async (t) => {
    if (!isGitAvailable()) return;
    const ctx = setupAgent(t);

    // 1) files_only keeps the chat history.
    makeTurn(ctx.store, ctx.ws, 'task_files', 'turn_files');
    const cpFiles = captureTurnCheckpoint(ctx.store, ctx.files, ctx.ws, { taskId: 'task_files', turnId: 'turn_files', llmIndex: 1, label: 'Before' });
    assert.ok(cpFiles.shadowCommit);
    writeFileSync(join(ctx.dir, 'a.txt'), 'changed\n');
    writeFileSync(join(ctx.dir, 'new.txt'), 'created\n');
    rmSync(join(ctx.dir, 'b.txt'));
    const filesOnly = await ctx.agents.rewindTask('task_files', 'turn_files', 'files');
    assert.equal(filesOnly.ok, true, filesOnly.message);
    assert.equal(filesOnly.scope, 'files');
    assert.equal(readFileSync(join(ctx.dir, 'a.txt'), 'utf8'), 'v1\n');
    assert.equal(readFileSync(join(ctx.dir, 'b.txt'), 'utf8'), 'keep\n');
    assert.equal(existsSync(join(ctx.dir, 'new.txt')), false);
    assert.ok(ctx.store.listMessages('task_files').some((m) => m.id === 'turn_files'), 'chat history preserved');
    assert.ok(ctx.store.listMessages('task_files').some((m) => m.id === 'turn_files_a'), 'assistant lesson preserved');

    // 2) chat_only leaves disk files untouched.
    makeTurn(ctx.store, ctx.ws, 'task_chat', 'turn_chat');
    captureTurnCheckpoint(ctx.store, ctx.files, ctx.ws, { taskId: 'task_chat', turnId: 'turn_chat', llmIndex: 1, label: 'Before' });
    writeFileSync(join(ctx.dir, 'a.txt'), 'v_disk\n');
    const chatOnly = await ctx.agents.rewindTask('task_chat', 'turn_chat', 'chat');
    assert.equal(chatOnly.ok, true, chatOnly.message);
    assert.equal(chatOnly.scope, 'chat');
    assert.equal(readFileSync(join(ctx.dir, 'a.txt'), 'utf8'), 'v_disk\n', 'disk files untouched by chat_only');
    assert.ok(!ctx.store.listMessages('task_chat').some((m) => m.id === 'turn_chat'), 'chat truncated');
    assert.equal(ctx.store.getTask('task_chat')?.turnId, null);

    // 3) files_and_chat restores both.
    writeFileSync(join(ctx.dir, 'a.txt'), 'v1\n');
    makeTurn(ctx.store, ctx.ws, 'task_both', 'turn_both');
    captureTurnCheckpoint(ctx.store, ctx.files, ctx.ws, { taskId: 'task_both', turnId: 'turn_both', llmIndex: 1, label: 'Before' });
    writeFileSync(join(ctx.dir, 'a.txt'), 'v_both\n');
    writeFileSync(join(ctx.dir, 'extra.txt'), 'extra\n');
    const both = await ctx.agents.rewindTask('task_both', 'turn_both', 'both');
    assert.equal(both.ok, true, both.message);
    assert.equal(readFileSync(join(ctx.dir, 'a.txt'), 'utf8'), 'v1\n');
    assert.equal(existsSync(join(ctx.dir, 'extra.txt')), false);
    assert.ok(!ctx.store.listMessages('task_both').some((m) => m.id === 'turn_both'));
    assert.equal(ctx.store.getTurnCheckpointByTurn('task_both', 'turn_both'), null);
    assert.equal(ctx.store.getShadowCheckpoint('task_both', 'turn_both'), null);
  });

  it('refuses to overwrite locked files on rewind and falls back to blobs without git', async (t) => {
    if (!isGitAvailable()) return;
    const ctx = setupAgent(t);
    makeTurn(ctx.store, ctx.ws, 'task_lockrw', 'turn_lockrw');
    captureTurnCheckpoint(ctx.store, ctx.files, ctx.ws, { taskId: 'task_lockrw', turnId: 'turn_lockrw', llmIndex: 1, label: 'Before' });
    writeFileSync(join(ctx.dir, 'a.txt'), 'v_locked\n');
    ctx.store.setFileLocked(ctx.ws.id, 'a.txt', true);
    const blocked = await ctx.agents.rewindTask('task_lockrw', 'turn_lockrw', 'files');
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /FILE_LOCKED/);
    assert.equal(readFileSync(join(ctx.dir, 'a.txt'), 'utf8'), 'v_locked\n');
    assert.ok(ctx.store.listMessages('task_lockrw').some((m) => m.id === 'turn_lockrw'), 'chat kept when files rewind fails');

    // Without git on PATH the checkpoint still works through content-addressed blobs.
    ctx.store.setFileLocked(ctx.ws.id, 'a.txt', false);
    writeFileSync(join(ctx.dir, 'a.txt'), 'v1\n');
    makeTurn(ctx.store, ctx.ws, 'task_nogit', 'turn_nogit');
    const oldPath = process.env.PATH;
    process.env.PATH = '';
    resetGitAvailabilityCache();
    try {
      const cp = captureTurnCheckpoint(ctx.store, ctx.files, ctx.ws, { taskId: 'task_nogit', turnId: 'turn_nogit', llmIndex: 1, label: 'Before' });
      assert.equal(cp.shadowCommit, undefined);
      writeFileSync(join(ctx.dir, 'a.txt'), 'nongit_change\n');
      const result = await ctx.agents.rewindTask('task_nogit', 'turn_nogit', 'files');
      assert.equal(result.ok, true, result.message);
      assert.equal(readFileSync(join(ctx.dir, 'a.txt'), 'utf8'), 'v1\n');
    } finally {
      process.env.PATH = oldPath;
      resetGitAvailabilityCache();
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 4: deferred MCP search + open standards
// ---------------------------------------------------------------------------
describe('Architecture upgrade: deferred MCP search and open standards', { concurrency: 1 }, () => {
  it('parses mcpServers and VS Code servers keys with workspace trust', (t) => {
    const standard = parseMcpConfigText(JSON.stringify({
      mcpServers: {
        local: { command: 'node', args: ['server.js'], env: { TOKEN: 'secret' } },
        remote: { type: 'http', url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer x' } },
      },
    }));
    assert.deepEqual(standard.map((s) => `${s.name}:${s.type}`), ['local:stdio', 'remote:http']);
    assert.equal(standard[0].command, 'node');
    assert.deepEqual(standard[0].args, ['server.js']);
    assert.equal(standard[1].url, 'http://127.0.0.1:9000/mcp');
    assert.deepEqual(standard[1].headers?.Authorization, 'Bearer x');

    const vscode = parseMcpConfigText(JSON.stringify({ servers: { py: { type: 'stdio', command: 'python3', args: ['-m', 'srv'] } } }));
    assert.equal(vscode.length, 1);
    assert.equal(vscode[0].name, 'py');
    assert.deepEqual(parseMcpConfigText('{bad json'), []);

    const dir = tempDir(t);
    const home = tempDir(t, 'sf-home-');
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_mcp');
    store.upsertWorkspace(ws);
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'node', args: ['server.js'] } } }));
    const before = getWorkspaceMcpConfig(store, ws, home);
    assert.equal(before.hasWorkspaceConfig, true);
    assert.equal(before.needsTrust, true);
    assert.equal(before.trusted, false);
    const after = trustWorkspaceMcp(store, ws, home);
    assert.equal(after.needsTrust, false);
    assert.equal(after.trusted, true);
    assert.equal(after.source, 'workspace');

    const emptyDir = tempDir(t);
    const wsGlobal = makeWorkspace(emptyDir, 'ws_global');
    mkdirSync(join(home, '.sourceforge'), { recursive: true });
    writeFileSync(join(home, '.sourceforge', 'mcp.json'), JSON.stringify({ servers: { g: { command: 'node' } } }));
    const globalCfg = getWorkspaceMcpConfig(store, wsGlobal, home);
    assert.equal(globalCfg.hasWorkspaceConfig, false);
    assert.equal(globalCfg.source, 'global');
    assert.equal(globalCfg.needsTrust, false);
    assert.equal(globalCfg.servers[0].name, 'g');

    // Workspace servers merge over same-name global entries.
    writeFileSync(join(emptyDir, '.mcp.json'), JSON.stringify({ mcpServers: { g: { type: 'http', url: 'http://127.0.0.1:7000/mcp' }, w: { type: 'http', url: 'http://127.0.0.1:7001/mcp' } } }));
    const mergedCfg = getWorkspaceMcpConfig(store, wsGlobal, home);
    assert.deepEqual(mergedCfg.servers.map((s) => `${s.name}:${s.type}`), ['g:http', 'w:http']);
    assert.equal(mergedCfg.servers[0].url, 'http://127.0.0.1:7000/mcp');
    assert.equal(mergedCfg.source, 'workspace');
    assert.equal(mergedCfg.needsTrust, false, 'HTTP-only workspace config needs no stdio trust');
  });

  it('discovers SKILL.md lazily, enforces folder-name match and injects only a tiny catalog', (t) => {
    const dir = tempDir(t);
    const home = tempDir(t, 'sf-home-');
    const ws = makeWorkspace(dir, 'ws_skills');
    mkdirSync(join(dir, '.agents', 'skills', 'release-notes', 'references'), { recursive: true });
    writeFileSync(join(dir, '.agents', 'skills', 'release-notes', 'SKILL.md'), [
      '---',
      'name: release-notes',
      'description: Draft concise release notes from git history',
      'allowed-tools: [read_file, search_text]',
      'argument-hint: "[version]"',
      '---',
      'SECRET_BODY_INSTRUCTIONS',
      'Read references/style.md before drafting.',
    ].join('\n'));
    writeFileSync(join(dir, '.agents', 'skills', 'release-notes', 'references', 'style.md'), 'STYLE_REFERENCE_CONTENT');
    mkdirSync(join(dir, '.agents', 'skills', 'wrong-folder'), { recursive: true });
    writeFileSync(join(dir, '.agents', 'skills', 'wrong-folder', 'SKILL.md'), '---\nname: other-name\ndescription: Mismatch\n---\nBody');
    mkdirSync(join(dir, '.sourceforge', 'skills', 'forked'), { recursive: true });
    writeFileSync(join(dir, '.sourceforge', 'skills', 'forked', 'SKILL.md'), '---\nname: forked\ndescription: Runs in a read-only fork\ncontext: fork\nallowed-tools: read_file\n---\nFORK_BODY');

    const skills = discoverSkills(ws, home);
    assert.deepEqual(skills.map((s) => s.name), ['forked', 'release-notes']);
    const release = skills.find((s) => s.name === 'release-notes')!;
    assert.deepEqual(release.allowedTools, ['read_file', 'search_text']);
    assert.equal(release.argumentHint, '[version]');
    assert.equal(release.context, 'inline');
    const fork = skills.find((s) => s.name === 'forked')!;
    assert.equal(fork.context, 'fork');

    const catalog = buildSkillCatalog(skills);
    assert.match(catalog, /release-notes: Draft concise release notes/);
    assert.ok(!catalog.includes('SECRET_BODY_INSTRUCTIONS'), 'catalog omits the body');
    assert.ok(!catalog.includes('FORK_BODY'));
    assert.ok(!catalog.includes('other-name'));
    assert.equal(parseSkillFrontmatter('---\nname: x\ndescription: y\ncontext: fork\n---\nbody').data.context, 'fork');

    const full = loadSkillContent(release);
    assert.match(full, /SECRET_BODY_INSTRUCTIONS/);
    assert.match(full, /STYLE_REFERENCE_CONTENT/);
  });

  it('runs context: fork skills in a read-only depth-1 helper only when subagents are enabled', async (t) => {
    const dir = tempDir(t);
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_fork');
    store.upsertWorkspace(ws);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const captured: { tools: string[]; messages: unknown[] }[] = [];
    const providers = {
      chatStream: async (_p: string, _cfg: unknown, messages: unknown, tools: { function: { name: string } }[]) => {
        captured.push({ tools: tools.map((d) => d.function.name), messages: messages as unknown[] });
        return { content: JSON.stringify({ status: 'ok', summary: 'Fork summary only', findings: [] }), toolCalls: [] };
      },
      contextWindow: async () => 8192,
    };
    let enabled = false;
    const manager = new SubagentManager({
      store, providers: providers as never, git: new GitService(), files: new WorkspaceService(),
      getSettings: () => makeSettings({ subagents: { enabled, maxConcurrent: 1, timeoutMs: 90000 } }), emit: () => {},
    });
    const forkInput = {
      skill: { name: 'forked', instructions: 'FORK_BODY do analysis', allowedTools: ['read_file', 'write_file', 'run_check', 'run_subagent'] },
      task: 'Review src', workspace: ws, signal: new AbortController().signal,
      conversationId: 'task_fork', turnId: 'turn_fork', taskId: 'task_fork',
    };
    const disabled = await manager.runSkillFork(forkInput);
    assert.equal(disabled.ok, false);
    assert.equal(disabled.status, 'disabled');
    assert.equal(captured.length, 0, 'subagents OFF must not start hidden inference');

    enabled = true;
    const result = await manager.runSkillFork(forkInput);
    assert.equal(result.ok, true);
    assert.equal(result.summary, 'Fork summary only');
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].tools, ['read_file'], 'write_file, run_check and run_subagent are stripped from fork');
    const sys = String((captured[0].messages[0] as { content: string }).content);
    assert.match(sys, /isolated read-only depth-1/i);
    assert.match(sys, /FORK_BODY do analysis/);
  });
});

// ---------------------------------------------------------------------------
// Phase 5: adaptive edits + compact repo map
// ---------------------------------------------------------------------------
describe('Architecture upgrade: search_replace and repo map', { concurrency: 1 }, () => {
  it('preserves CRLF/LF and trailing newlines, writes atomically and explains bad anchors', (t) => {
    const dir = tempDir(t);
    const ws = makeWorkspace(dir, 'ws_edit');
    const files = new WorkspaceService();
    writeFileSync(join(dir, 'crlf.ts'), 'line1\r\nconst a = 1;\r\nline3\r\n');
    const res = files.searchReplace(ws, 'crlf.ts', [{ old_str: 'const a = 1;', new_str: 'const a = 2;\nconst b = 3;' }]);
    assert.equal(res.editsApplied, 1);
    assert.equal(readFileSync(join(dir, 'crlf.ts'), 'utf8'), 'line1\r\nconst a = 2;\r\nconst b = 3;\r\nline3\r\n');
    assert.equal(readdirSync(dir).some((n) => n.includes('.tmp')), false, 'no temp file left behind');

    writeFileSync(join(dir, 'lf.ts'), 'one\ntwo\nthree');
    files.searchReplace(ws, 'lf.ts', [{ old_str: 'two', new_str: 'TWO' }]);
    assert.equal(readFileSync(join(dir, 'lf.ts'), 'utf8'), 'one\nTWO\nthree', 'LF and missing trailing newline preserved');

    writeFileSync(join(dir, 'dup.ts'), 'alpha\nfoo = 1\nbeta\nfoo = 1\ngamma\n');
    assert.throws(
      () => files.searchReplace(ws, 'dup.ts', [{ old_str: 'foo = 1', new_str: 'foo = 2' }]),
      (err: Error) => /matches 2 locations/.test(err.message) && /lines 2, 4/.test(err.message) && /2\| foo = 1/.test(err.message),
    );
    assert.equal(readFileSync(join(dir, 'dup.ts'), 'utf8'), 'alpha\nfoo = 1\nbeta\nfoo = 1\ngamma\n', 'ambiguous edit writes nothing');

    writeFileSync(join(dir, 'miss.ts'), 'line 1\nexport function greet(name) {\n  return "hi " + name;\n}\nline 5\n');
    assert.throws(
      () => files.searchReplace(ws, 'miss.ts', [{ old_str: 'export function greet(person) {', new_str: 'x' }]),
      (err: Error) => /not found/.test(err.message) && /Closest lines:/.test(err.message) && /\d+\|/.test(err.message),
    );
  });

  it('builds a deterministic, capped repo map inside the byte-identical static prefix', (t) => {
    clearRepoMapCache();
    const dir = tempDir(t);
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, '.gitignore'), 'ignored.ts\n');
    writeFileSync(join(dir, 'AGENTS.md'), 'Use tabs and keep functions small.\n');
    writeFileSync(join(dir, 'src', 'app.tsx'), 'export function App() { return null; }\nexport const helper = (x: number) => x + 1;\nexport interface Props { name: string }\n');
    writeFileSync(join(dir, 'src', 'util.py'), 'def parse_value(x):\n    return x\n\nclass Loader:\n    pass\n');
    writeFileSync(join(dir, 'src', 'lib.rs'), 'pub fn run_task() {}\npub struct Config {}\n');
    writeFileSync(join(dir, 'src', 'ignored.ts'), 'export const hiddenSymbol = 1;\n');
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.ts'), 'export const depSymbol = 1;\n');
    mkdirSync(join(dir, '.agents', 'skills', 'small'), { recursive: true });
    writeFileSync(join(dir, '.agents', 'skills', 'small', 'SKILL.md'), '---\nname: small\ndescription: A small skill\n---\nBODY_NOT_IN_PREFIX');
    const ws = makeWorkspace(dir, 'ws_map');

    const mapA = buildRepoMap(ws);
    const mapB = buildRepoMap(ws);
    assert.equal(mapA, mapB, 'repo map is deterministic');
    assert.match(mapA, /src\/app\.tsx: App, helper, Props/);
    assert.match(mapA, /src\/util\.py: parse_value, Loader/);
    assert.match(mapA, /src\/lib\.rs: run_task, Config/);
    assert.ok(!mapA.includes('hiddenSymbol'), 'gitignored files excluded');
    assert.ok(!mapA.includes('depSymbol'), 'node_modules excluded');
    assert.ok(buildRepoMap(ws, { maxTokens: 200 }).length <= 800, 'repo map obeys token cap');

    const prefixA = buildStableSystemPrefix({ files: new WorkspaceService() }, ws);
    const prefixB = buildStableSystemPrefix({ files: new WorkspaceService() }, ws);
    assert.equal(prefixA, prefixB, 'static prefix is byte-identical');
    assert.match(prefixA, /<repo-map>/);
    assert.match(prefixA, /Use tabs and keep functions small\./);
    assert.match(prefixA, /small: A small skill/);
    assert.ok(!prefixA.includes('BODY_NOT_IN_PREFIX'), 'skill body stays lazy');
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(prefixA), 'no timestamps in static prefix');
  });
});

describe('Architecture upgrade: approval previews for search_replace', { concurrency: 1 }, () => {
  it('shows a real diff, blocks stale files changed during approval, and applies after approval', async (t) => {
    const dir = tempDir(t);
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_approve');
    store.upsertWorkspace(ws);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    store.setApprovalRules(ws.id, { autoApproveReadOnlyShell: false, autoApproveWriteDirs: [] });
    const files = new WorkspaceService();
    files.setLockProvider((id) => store.listLockedFiles(id));
    const { executor, approvals } = makeExecutor({ store, ws, files });
    const task = makeTask(store, ws, { mode: 'build', agentMode: 'act' });
    const waitPending = async () => {
      for (let i = 0; i < 100; i += 1) {
        const pending = store.listApprovals(task.id).find((a) => a.status === 'pending');
        if (pending) return pending;
        await delay(10);
      }
      throw new Error('pending approval was not created');
    };

    const first = executor.executeTool(toolCtx(task, ws), 'search_replace', { path: 'src/a.ts', edits: [{ old_str: 'const a = 1', new_str: 'const a = 2' }], summary: 'bump a' }, true);
    const approval = await waitPending();
    assert.match(String(approval.files[0].diff ?? ''), /-export const a = 1;/);
    assert.match(String(approval.files[0].diff ?? ''), /\+export const a = 2;/);
    assert.equal(approval.files[0].added ?? 0, 1);
    assert.equal(approval.files[0].removed ?? 0, 1);
    assert.equal(readFileSync(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n', 'nothing is written before approval');
    // A human edit lands while the approval is pending: approving must not overwrite it.
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\nexport const extra = 9;\n');
    await approvals.resolveApproval({ approvalId: approval.id, decision: 'approve' });
    const stale = await first;
    assert.equal(stale.ok, false);
    assert.match(JSON.stringify(stale.result), /STALE_PATCH/);
    assert.equal(readFileSync(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\nexport const extra = 9;\n');

    const second = executor.executeTool(toolCtx(task, ws), 'search_replace', { path: 'src/a.ts', edits: [{ old_str: 'extra = 9', new_str: 'extra = 10' }], summary: 'bump extra' }, true);
    const approval2 = await waitPending();
    assert.match(String(approval2.files[0].diff ?? ''), /\+export const extra = 10;/);
    await approvals.resolveApproval({ approvalId: approval2.id, decision: 'approve' });
    const applied = await second;
    assert.equal(applied.ok, true, JSON.stringify(applied.result));
    assert.equal(readFileSync(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\nexport const extra = 10;\n');
    const patch = store.listWorkspacePatches(ws.id).find((p) => p.status === 'applied');
    assert.ok(patch);
    assert.equal(patch.bridgePatchId, null, 'local search_replace remains a local patch with no Bridge undo record');
  });
});

// ---------------------------------------------------------------------------
// Phase 6: LSP diagnostics loop
// ---------------------------------------------------------------------------
describe('Architecture upgrade: LSP diagnostics loop', { concurrency: 1 }, () => {
  function writeLspServer(dir: string, mode: 'diagnostics' | 'silent', pidFile: string): { script: string; pidFile: string } {
    const script = join(dir, `mock-lsp-${mode}.cjs`);
    writeFileSync(script, `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const mode = ${JSON.stringify(mode)};
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const i = buf.indexOf('\\r\\n\\r\\n');
    if (i < 0) return;
    const header = buf.subarray(0, i).toString('ascii');
    const m = /content-length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.subarray(i + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < i + 4 + len) return;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString('utf8'));
    buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, publishDiagnostics: true } } });
    } else if (msg.method === 'initialized') {
      // notification, no reply
    } else if (mode === 'diagnostics' && (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange' || msg.method === 'textDocument/didSave')) {
      const uri = msg.params.textDocument.uri;
      const diagnostics = [];
      for (let n = 0; n < 15; n += 1) {
        diagnostics.push({ range: { start: { line: n, character: 0 }, end: { line: n, character: 1 } }, severity: n % 2 ? 2 : 1, code: 'E' + n, source: 'mock', message: 'Problem ' + n });
      }
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } });
    }
  }
});
`);
    return { script, pidFile };
  }

  it('sends didOpen/didChange, caps diagnostics in edit output, respects timeout and kills servers', async (t) => {
    const dir = tempDir(t);
    const pidFile = join(dir, 'lsp.pid');
    const server = writeLspServer(dir, 'diagnostics', pidFile);
    const lsp = new LspManager({ servers: { typescript: { command: process.execPath, args: [server.script] } }, timeoutMs: 1800, idleMs: 60_000 });
    const store = new Store(':memory:');
    const ws = makeWorkspace(dir, 'ws_lsp');
    store.upsertWorkspace(ws);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const count = 1;\n');
    store.setApprovalRules(ws.id, { autoApproveReadOnlyShell: false, autoApproveWriteDirs: ['src'] });
    const files = new WorkspaceService();
    files.setLockProvider((id) => store.listLockedFiles(id));
    const { executor } = makeExecutor({ store, ws, files, lsp });
    const task = makeTask(store, ws, { mode: 'build', agentMode: 'act' });
    try {
      const outcome = await executor.executeTool(toolCtx(task, ws), 'search_replace', { path: 'src/app.ts', edits: [{ old_str: '1', new_str: '2' }] }, true);
      assert.equal(outcome.ok, true, JSON.stringify(outcome.result));
      const resultObj = outcome.result as { diagnostics?: string };
      const block = String(resultObj.diagnostics ?? '');
      assert.match(block, /<lsp-diagnostics count="15" shown="10">/);
      assert.match(block, /src\/app\.ts:1:1 error \[E0\] Problem 0/);
      const lineCount = block.split('\n').filter((l) => l.startsWith('src/app.ts:')).length;
      assert.equal(lineCount, 10, 'diagnostics capped at top 10');
      const serverPid = Number(readFileSync(pidFile, 'utf8'));
      await lsp.disposeAll();
      assert.equal(lsp.activeServerCount(), 0);
      await delay(250);
      let stillAlive = false;
      try {
        process.kill(serverPid, 0);
        stillAlive = true;
      } catch {
        /* expected: ESRCH */
      }
      assert.equal(stillAlive, false, 'LSP child process is reaped on shutdown');
    } finally {
      await lsp.disposeAll();
    }
  });

  it('degrades silently when the language server is not installed', async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'app.ts'), 'export const x = 1;\n');
    const lsp = new LspManager({ servers: { typescript: { command: join(dir, 'missing-lsp-binary'), args: [] } }, timeoutMs: 200 });
    try {
      const block = await lsp.diagnosticsBlock(dir, join(dir, 'app.ts'), 'app.ts', 'export const x = 1;\n', 200);
      assert.equal(block, '', 'missing server must not report a clean result');
    } finally {
      await lsp.disposeAll();
    }
  });

  it('does not stall when a language server never publishes diagnostics', async (t) => {
    const dir = tempDir(t);
    const server = writeLspServer(dir, 'silent', join(dir, 'silent.pid'));
    const lsp = new LspManager({ servers: { typescript: { command: process.execPath, args: [server.script] } }, timeoutMs: 250, idleMs: 60_000 });
    try {
      writeFileSync(join(dir, 'slow.ts'), 'export const x = 1;\n');
      const started = Date.now();
      const result = await lsp.diagnosticsFor(realpathSync(dir), join(dir, 'slow.ts'), 'export const x = 2;\n', 250);
      const elapsed = Date.now() - started;
      assert.equal(result.timedOut, true);
      assert.deepEqual(result.diagnostics, []);
      assert.ok(elapsed < 2000, `timeout stayed bounded (${elapsed} ms)`);
      const block = await lsp.diagnosticsBlock(realpathSync(dir), join(dir, 'slow.ts'), 'slow.ts', 'x', 200);
      assert.equal(block, '', 'a timed-out server must not be reported as clean');
    } finally {
      await lsp.disposeAll();
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 7: preview picker + process/idle reaping
// ---------------------------------------------------------------------------
describe('Architecture upgrade: preview picker and process reaping', { concurrency: 1 }, () => {
  it('restricts picker to loopback origins and sanitizes/clamps payloads', () => {
    for (const url of ['http://localhost:5173', 'http://127.0.0.1:3000/page', 'https://[::1]:8080/x', 'http://[::1]:5173']) {
      assert.equal(isAllowedPreviewPickerUrl(url), true, url);
    }
    for (const url of ['https://example.com', 'http://192.168.1.5:3000', 'javascript:alert(1)', 'file:///etc/passwd', '', null, undefined, 'not a url']) {
      assert.equal(isAllowedPreviewPickerUrl(url as string), false, String(url));
    }
    const longHtml = '<div class="x">' + 'A'.repeat(3000) + '</div>';
    const pick = sanitizePickedElement({
      selector: 'div.card > button#go', tag: 'BUTTON', component: 'SubmitButton', sourceFile: 'src/Button.tsx', line: 42,
      rect: { x: 10.123, y: 20.456, width: 120.5, height: 40 }, outerHTML: longHtml, extra: 'dropped',
    });
    assert.ok(pick);
    assert.equal(pick.outerHtml.length, 1024, 'outerHTML capped at ~1KB');
    assert.equal(pick.tag, 'button');
    assert.equal(pick.component, 'SubmitButton');
    assert.equal(pick.line, 42);
    assert.deepEqual(pick.rect, { x: 10.12, y: 20.46, width: 120.5, height: 40 });
    assert.equal('extra' in (pick as unknown as Record<string, unknown>), false);
    assert.equal(sanitizePickedElement({ selector: '', tag: 'div' }), null);
    assert.equal(sanitizePickedElement(null), null);
    const ctx = formatPickedElementContext(pick);
    assert.match(ctx, /<picked-element>/);
    assert.match(ctx, /Component: SubmitButton \(src\/Button\.tsx:42\)/);
    assert.match(ctx, /Selector: div\.card > button#go/);
    const script = buildPickerScript();
    assert.doesNotThrow(() => new Function(script), 'injected picker script must be valid JavaScript');
    assert.match(script, /__sfPickerCleanup/);
    assert.match(script, /data-sf-picker/);
    assert.match(script, /__reactFiber\$/);
    assert.match(script, /__vueParentComponent/);
  });

  it('parses loopback dev-server URLs from output', () => {
    assert.equal(findLocalUrl('Local: http://localhost:5173/'), 'http://localhost:5173/');
    assert.equal(findLocalUrl('  ➜  ready at http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
    assert.equal(findLocalUrl('listening on http://[::1]:8080/app'), 'http://[::1]:8080/app');
    assert.equal(findLocalUrl('see https://example.com:443'), null);
    assert.equal(findLocalUrl('no url here'), null);
  });

  it('reaps the full child process tree on idle timeout and workspace switch', async (t) => {
    const dir = tempDir(t);
    const spawnScript = join(dir, 'spawn-tree.cjs');
    writeFileSync(spawnScript, `
const { spawn } = require('child_process');
const fs = require('fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[2], String(child.pid));
setInterval(() => {}, 1000);
`);
    const waitForPid = async (file: string): Promise<number> => {
      for (let i = 0; i < 100; i += 1) {
        if (existsSync(file)) {
          const text = readFileSync(file, 'utf8').trim();
          if (text) return Number(text);
        }
        await delay(30);
      }
      throw new Error(`pid file not written: ${file}`);
    };
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitDead = async (pid: number): Promise<boolean> => {
      for (let i = 0; i < 80; i += 1) {
        if (!alive(pid)) return true;
        await delay(30);
      }
      return !alive(pid);
    };

    const ws = makeWorkspace(dir, 'ws_proc');
    const pid1File = join(dir, 'child1.pid');
    const reaped: string[] = [];
    const runner = new ProcessRunner(() => undefined, { idleMs: 900, onIdleReap: (session) => reaped.push(session.workspaceId) });
    try {
      const session = await runner.start(ws, [{ label: 'Test server', command: process.execPath, args: [spawnScript, pid1File], kind: 'native', detectedFrom: 'test' }], 0);
      assert.equal(session.status, 'starting');
      const childPid = await waitForPid(pid1File);
      assert.equal(alive(childPid), true, 'grandchild started');
      const idle = runner.reapIdle(Date.now() + 5000);
      assert.deepEqual(idle, ['ws_proc']);
      assert.equal(await waitDead(childPid), true, 'idle reaping kills the whole process tree');
      await delay(60);
      assert.deepEqual(reaped, ['ws_proc']);
      assert.equal(runner.status('ws_proc'), null);
    } finally {
      await runner.stop('ws_proc');
      runner.forceKillAll();
    }

    // Switching workspaces stops servers that are not in the active workspace.
    const pidAFile = join(dir, 'childA.pid');
    const pidBFile = join(dir, 'childB.pid');
    const runner2 = new ProcessRunner(() => undefined, { idleMs: 60_000 });
    const wsA = makeWorkspace(dir, 'ws_a');
    const wsB = makeWorkspace(dir, 'ws_b');
    try {
      await runner2.start(wsA, [{ label: 'Server A', command: process.execPath, args: [spawnScript, pidAFile], kind: 'native', detectedFrom: 'test' }], 0);
      await runner2.start(wsB, [{ label: 'Server B', command: process.execPath, args: [spawnScript, pidBFile], kind: 'native', detectedFrom: 'test' }], 0);
      const pidA = await waitForPid(pidAFile);
      const pidB = await waitForPid(pidBFile);
      const stopped = runner2.stopAllExcept('ws_b');
      assert.deepEqual(stopped, ['ws_a']);
      assert.equal(await waitDead(pidA), true, 'inactive workspace server tree stopped');
      assert.equal(alive(pidB), true, 'active workspace server kept');
    } finally {
      runner2.stopAll();
      await delay(120);
      runner2.forceKillAll();
    }
  });
});
