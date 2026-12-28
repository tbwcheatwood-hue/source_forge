import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/db';
import { CoreRuntime } from '../src/core/runtime';
import { GitService } from '../src/core/files';
import { WorkspaceService } from '../src/core/files';
import { detectVerificationGate } from '../src/core/verification';
import { buildTaskExport } from '../src/core/export';
import { redactSecrets, redactSecretsDeep } from '../src/core/util';
import { ApprovalCoordinator } from '../src/core/agent/approvals';
import { ToolExecutor } from '../src/core/agent/tools';
import { AgentService } from '../src/core/agent';
import type { ActiveRun, AgentDeps } from '../src/core/agent/types';
import type { AppSettings, BridgeTool, ToolReceipt, Workspace } from '../src/shared/contracts';
import { delay, makeSettings, makeWorkspace, silentEvents } from './helpers';

function tempDir(t: { after: (fn: () => void | Promise<void>) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-followup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: cwd } });
}

function initRepo(dir: string): void {
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-m', 'initial');
}

async function waitFor<T>(fn: () => T | undefined, ms = 1500): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = fn();
    if (value !== undefined) return value;
    await delay(5);
  }
  throw new Error('Timed out waiting for condition');
}

describe('Real local Git actions', { concurrency: 1 }, () => {
  it('stages, unstages, commits, creates and checks out branches, and reverts files', async (t) => {
    const dir = tempDir(t);
    initRepo(dir);
    const ws: Workspace = { ...makeWorkspace(dir, 'ws_git'), hasGit: true, gitBranch: 'main' };
    const svc = new GitService();

    const created = await svc.createBranch(ws, 'feature/test');
    assert.equal(created.ok, true, created.message);
    let branches = await svc.branches(ws);
    assert.ok(branches.available);
    assert.ok(branches.branches.includes('feature/test'));
    assert.equal(branches.current, 'feature/test');

    writeFileSync(join(dir, 'b.txt'), 'new file\n');
    const staged = await svc.stage(ws, ['b.txt']);
    assert.equal(staged.ok, true, staged.message);
    let status = await svc.status(ws);
    assert.ok(status.files.some((f) => f.path === 'b.txt' && f.staged));

    const unstage = await svc.unstage(ws, ['b.txt']);
    assert.equal(unstage.ok, true, unstage.message);
    status = await svc.status(ws);
    assert.ok(!status.files.find((f) => f.path === 'b.txt')?.staged);

    await svc.stage(ws, ['b.txt']);
    const committed = await svc.commit(ws, 'Add b file');
    assert.equal(committed.ok, true, committed.message);
    status = await svc.status(ws);
    assert.equal(status.files.length, 0);
    assert.equal(git(dir, 'log', '-1', '--pretty=%s').trim(), 'Add b file');

    writeFileSync(join(dir, 'a.txt'), 'dirty\n');
    const reverted = await svc.discard(ws, 'a.txt');
    assert.equal(reverted.ok, true, reverted.message);
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n');

    writeFileSync(join(dir, 'untracked.txt'), 'temp\n');
    const removed = await svc.discard(ws, 'untracked.txt');
    assert.equal(removed.ok, true, removed.message);
    assert.equal(existsSync(join(dir, 'untracked.txt')), false);

    const bad = await svc.createBranch(ws, '../escape');
    assert.equal(bad.ok, false);
    const unsafePath = await svc.stage(ws, ['../outside.txt']);
    assert.equal(unsafePath.ok, false);

    const checkedOut = await svc.checkoutBranch(ws, 'main');
    assert.equal(checkedOut.ok, true, checkedOut.message);
    branches = await svc.branches(ws);
    assert.equal(branches.current, 'main');
  });
});

describe('One verification gate per task', { concurrency: 1 }, () => {
  it('detects one gate from project config and filters by allowed operations', (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'tsc', typecheck: 'tsc --noEmit' } }));
    const ws = { ...makeWorkspace(dir, 'ws_gate'), kind: 'node' as const };
    const testGate = detectVerificationGate(ws, ['test', 'build']);
    assert.equal(testGate.operation, 'test');
    assert.equal(testGate.command, 'npm test');
    const buildOnly = detectVerificationGate(ws, ['build']);
    assert.equal(buildOnly.operation, 'build');
    assert.equal(buildOnly.command, 'npm run build');
    const none = detectVerificationGate(ws, []);
    assert.equal(none.operation, '');
  });

  it('runs a real operator verification through the Bridge and only the gate sets verified', async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'tsc' } }));
    writeFileSync(join(dir, '.sourceforge.json'), JSON.stringify({ commands: { test: 'npm test' } }));
    const ws: Workspace = { ...makeWorkspace(dir, 'ws_verify'), kind: 'node' };
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_verify', workspaceId: ws.id, goal: 'verify gate', mode: 'build', agentMode: 'act', model: 'fake', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    store.updateTask('task_verify', { state: 'completed' });
    const settings: AppSettings = makeSettings({
      bridge: { command: '', writeEnabled: true, allowedOperations: ['test', 'build'] },
    });
    let exitCode = 0;
    const bridgeStatus = { state: 'connected' as const, workspaceId: ws.id, workspacePath: dir, readOnly: false, codingMode: true, killSwitch: false, canWrite: true };
    const bridge = {
      getStatus: () => bridgeStatus,
      tools: () => [] as BridgeTool[],
      callTool: async (_ws: string, name: string) => {
        if (name === 'build_plan') return { available: true, command: 'npm test', cwd: '.', requires_approval: true };
        if (name === 'build_run') return { run_id: 'run_1', status: 'completed', outcome: exitCode === 0 ? 'ok' : 'failed', exit_code: exitCode, stdout: 'ok', stderr: '', diagnostics: [] };
        throw new Error(`unexpected tool ${name}`);
      },
      callToolData: async (_ws: string, name: string) => {
        if (name === 'build_run') return { run_id: 'run_1', status: 'completed', outcome: exitCode === 0 ? 'ok' : 'failed', exit_code: exitCode, stdout: 'all good\n', stderr: '', diagnostics: [] };
        throw new Error(`unexpected data tool ${name}`);
      },
    };
    const { emit } = silentEvents();
    const deps = {
      store, providers: {} as never, bridge, files: new WorkspaceService(),
      git: { status: async () => ({ available: false, branch: null, files: [] }) },
      getSettings: () => settings, getWorkspace: (id: string) => (id === ws.id ? ws : null), emit,
    } as unknown as AgentDeps;
    const agents = new AgentService(deps);

    const passed = await agents.verifyTask('task_verify');
    assert.equal(passed.verification?.status, 'passed');
    assert.equal(passed.verification?.operation, 'test');
    assert.equal(passed.verification?.source, 'operator');
    assert.equal(passed.task.verified, true);
    assert.match(passed.verification?.output ?? '', /all good/);
    assert.equal(passed.receipts.filter((r) => r.toolName === 'run_check').length, 1);

    exitCode = 1;
    const failed = await agents.verifyTask('task_verify');
    assert.equal(failed.verification?.status, 'failed');
    assert.equal(failed.verification?.exitCode, 1);
    assert.equal(failed.task.verified, false);
  });
});

describe('Session approvals and redaction', { concurrency: 1 }, () => {
  it('redacts secrets in stored approval copies while execution keeps original inputs', async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const ws: Workspace = { ...makeWorkspace(dir, 'ws_session'), kind: 'node' };
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_session', workspaceId: ws.id, goal: 'run check', mode: 'build', agentMode: 'act', model: 'fake', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    const settings = makeSettings({ bridge: { command: '', writeEnabled: true, allowedOperations: ['test'] } });
    const { events, emit } = silentEvents();
    const bridge = {
      getStatus: () => ({ state: 'connected', readOnly: false, codingMode: true, killSwitch: false }),
      tools: () => [],
      callTool: async (_ws: string, name: string) => {
        if (name === 'build_plan') return { available: true, command: 'npm test', cwd: '.' };
        throw new Error(`unexpected ${name}`);
      },
      callToolData: async () => ({ outcome: 'ok', exit_code: 0, stdout: 'pass auth=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', stderr: '', diagnostics: [] }),
    };
    const files = new WorkspaceService();
    const deps = {
      store, bridge, files, getSettings: () => settings, getWorkspace: () => ws, emit,
      git: { status: async () => ({ available: false, branch: null, files: [] }) },
    } as unknown as AgentDeps;
    const approvals = new ApprovalCoordinator({ store, emit });
    const tools = new ToolExecutor(deps, approvals);
    const task = store.getTask('task_session')!;
    const receipt: ToolReceipt = {
      id: 'rcpt_session', taskId: task.id, toolCallId: 'call_1', toolName: 'run_check', bridgeTool: 'build_run',
      argsJson: '{}', argsHash: 'hash', resultJson: null, summary: '', status: 'running', risk: 'execute', approvalId: null,
      suspicious: false, startedAt: new Date().toISOString(), finishedAt: null, durationMs: null, exitCode: null, stdout: null, stderr: null,
    };
    store.createReceipt(receipt);
    const run: ActiveRun = { abort: new AbortController(), stopReason: null };
    const ctx = { task, workspace: ws, receipt, run };

    const first = tools.executeTool(ctx, 'run_check', { operation: 'test' }, true);
    const approvalEvent = await waitFor(() => events.find((e) => e.type === 'approval:new'));
    if (!approvalEvent || approvalEvent.type !== 'approval:new') throw new Error('Expected approval:new');
    const approval = approvalEvent.approval;
    if (!approval) throw new Error('Expected approval payload');
    assert.ok(!approval.summary.includes('ghp_') || approval.summary.includes('ghp_***'), 'stored summary is redacted');
    assert.equal(store.getApproval(approval.id)?.status, 'pending');

    await approvals.resolveApproval({ approvalId: approval.id, decision: 'approve', rememberForSession: true });
    const firstOutcome = await first;
    assert.equal(firstOutcome.ok, true, firstOutcome.summary);
    assert.match(firstOutcome.summary, /test passed/);
    assert.ok(!String(firstOutcome.stdout ?? '').includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ'), 'receipt output is redacted');

    const before = events.filter((e) => e.type === 'approval:new').length;
    receipt.id = 'rcpt_session_2';
    receipt.toolCallId = 'call_2';
    receipt.status = 'running';
    store.createReceipt(receipt);
    const second = await tools.executeTool({ ...ctx, receipt }, 'run_check', { operation: 'test' }, true);
    assert.equal(second.ok, true, second.summary);
    assert.match(second.summary, /Auto-approved/);
    assert.equal(events.filter((e) => e.type === 'approval:new').length, before, 'session approval avoids a second prompt');

    approvals.clearSessionRules();
    assert.equal(approvals.isSessionAllowed(ws.id, 'exec:npm test'), false);
  });

  it('redacts tokens, credentials and headers in strings and nested objects', () => {
    const raw = 'token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 key AKIAIOSFODNN7EXAMPLE url postgres://user:supersecret@db.example/app password=hunter2';
    const clean = redactSecrets(raw);
    for (const secret of ['ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'AKIAIOSFODNN7EXAMPLE', 'supersecret', 'hunter2']) {
      assert.ok(!clean.includes(secret), `${secret} is redacted`);
    }
    const nested = redactSecretsDeep({ headers: { Authorization: 'Bearer abc.def.ghi' }, note: 'use ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', count: 3 });
    assert.ok(!JSON.stringify(nested).includes('ghp_'), 'nested token redacted');
    assert.equal(nested.count, 3);
  });
});

describe('Task history search, export and memory proposals', { concurrency: 1 }, () => {
  it('searches goals/messages/approvals and exports redacted Markdown with verification', async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const dataDir = tempDir(t);
    const { emit } = silentEvents();
    const settings = makeSettings();
    const runtime = new CoreRuntime({ dataDir, emit, helperPath: '/bin/true', initialSettings: settings });
    t.after(() => runtime.shutdown());
    const ws = await runtime.openWorkspace(dir);
    runtime.store.createTask({
      id: 'task_hist', workspaceId: ws.id, goal: 'Fix database migration', mode: 'build', model: 'fake', provider: 'lmstudio', projectRoot: dir, baseRevision: null,
    });
    runtime.store.addMessage({
      id: 'msg_hist', taskId: 'task_hist', role: 'assistant', content: 'Applied migration with postgres://user:supersecret@host/app and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', createdAt: new Date().toISOString(),
    });
    runtime.store.updateTask('task_hist', {
      state: 'completed',
      verification: {
        operation: 'test', command: 'npm test', status: 'passed', exitCode: 0, checkedAt: new Date().toISOString(),
        summary: 'operator test passed · exit 0', output: 'tests passed', source: 'operator',
      },
    });

    const results = runtime.searchTasks(ws.id, 'database');
    assert.equal(results.length, 1);
    assert.equal(results[0].task.id, 'task_hist');
    assert.ok(results[0].matches.some((m) => m.type === 'goal'));
    const messageResults = runtime.searchTasks(ws.id, 'migration');
    assert.ok(messageResults[0].matches.some((m) => m.type === 'message'));
    const secretSearch = runtime.searchTasks(ws.id, 'supersecret');
    for (const match of secretSearch[0]?.matches ?? []) assert.ok(!match.text.includes('supersecret'), 'search snippets are redacted');
    const literal = runtime.searchTasks(ws.id, '%');
    assert.equal(literal.length, 0, 'LIKE wildcards are matched literally');

    const exported = runtime.exportTask('task_hist');
    assert.match(exported.filename, /^source-forge-task-task_hist\.md$/);
    assert.match(exported.markdown, /## Verification output/);
    assert.match(exported.markdown, /tests passed/);
    assert.match(exported.markdown, /Fix database migration/);
    assert.ok(!exported.markdown.includes('supersecret'));
    assert.ok(!exported.markdown.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'));

    const detail = runtime.store.getTaskDetail('task_hist')!;
    const built = buildTaskExport(detail);
    assert.equal(built.markdown, exported.markdown);
  });

  it('creates pending memory proposals and only writes memory after accept', async (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const dataDir = tempDir(t);
    const { events, emit } = silentEvents();
    const runtime = new CoreRuntime({ dataDir, emit, helperPath: '/bin/true', initialSettings: makeSettings() });
    t.after(() => runtime.shutdown());
    const ws = await runtime.openWorkspace(dir);

    runtime.store.upsertMemoryProposal({
      id: 'prop_1', workspaceId: ws.id, taskId: null, kind: 'fix', title: 'Use UTC timestamps', content: 'Always store timestamps in UTC.', provenance: 'task:task_x',
    });
    const same = runtime.store.upsertMemoryProposal({
      id: 'prop_2', workspaceId: ws.id, taskId: null, kind: 'fix', title: 'Use UTC timestamps', content: 'Always store timestamps in UTC (updated).', provenance: 'task:task_x',
    });
    assert.equal(same.id, 'prop_1', 'pending proposal is updated instead of duplicated');
    assert.equal(runtime.listMemoryProposals(ws.id).length, 1);
    assert.equal(runtime.store.listMemory(ws.id).length, 0, 'proposals do not write memory by themselves');

    const accepted = runtime.acceptMemoryProposal('prop_1');
    assert.equal(accepted.status, 'accepted');
    const memory = runtime.store.listMemory(ws.id);
    assert.equal(memory.length, 1);
    assert.equal(memory[0].title, 'Use UTC timestamps');
    assert.equal(memory[0].provenance, 'task:task_x');
    assert.equal(runtime.listMemoryProposals(ws.id).length, 0);

    runtime.store.upsertMemoryProposal({
      id: 'prop_3', workspaceId: ws.id, taskId: null, kind: 'pattern', title: 'Naming', content: 'Use camelCase.', provenance: 'task:task_y',
    });
    const dismissed = runtime.dismissMemoryProposal('prop_3');
    assert.equal(dismissed.status, 'dismissed');
    assert.equal(runtime.store.listMemory(ws.id).length, 1);
  });

  it('enforces MCP tool disable list in search and tool exposure', async (t) => {
    const dir = tempDir(t);
    const ws: Workspace = { ...makeWorkspace(dir, 'ws_mcp'), kind: 'folder' };
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_mcp', workspaceId: ws.id, goal: 'mcp', mode: 'build', agentMode: 'act', model: 'fake', provider: 'lmstudio', projectRoot: dir, baseRevision: null,
    });
    const { emit } = silentEvents();
    const bridgeTools: BridgeTool[] = [
      { name: 'read_notes', description: 'Read project notes from the team wiki', inputSchema: { type: 'object', properties: {} }, readOnly: true, approval: 'never' },
      { name: 'write_note', description: 'Write a note to the team wiki', inputSchema: { type: 'object', properties: {} }, readOnly: false, approval: 'always' },
    ];
    const deps = {
      store, files: new WorkspaceService(), emit,
      git: { status: async () => ({ available: false, branch: null, files: [] }) },
      bridge: { getStatus: () => ({ state: 'connected', readOnly: false, codingMode: true, killSwitch: false }), tools: () => bridgeTools },
      getSettings: () => makeSettings(), getWorkspace: () => ws,
    } as unknown as AgentDeps;
    const approvals = new ApprovalCoordinator({ store, emit });
    const tools = new ToolExecutor(deps, approvals);
    const task = store.getTask('task_mcp')!;
    const receipt: ToolReceipt = {
      id: 'rcpt_mcp', taskId: task.id, toolCallId: 'call_1', toolName: 'search_tools', bridgeTool: null,
      argsJson: '{}', argsHash: 'h', resultJson: null, summary: '', status: 'running', risk: 'read', approvalId: null,
      suspicious: false, startedAt: new Date().toISOString(), finishedAt: null, durationMs: null, exitCode: null, stdout: null, stderr: null,
    };
    const run: ActiveRun = { abort: new AbortController(), stopReason: null };
    const found = await tools.executeTool({ task, workspace: ws, receipt, run }, 'search_tools', { query: 'notes' }, true);
    assert.equal(found.ok, true);
    assert.ok(tools.availableToolNames(task, true).includes('read_notes'), 'MCP tool becomes available after search_tools');

    store.setMeta(`mcp-disabled:${ws.id}`, JSON.stringify(['read_notes']));
    assert.ok(!tools.availableToolNames(task, true).includes('read_notes'), 'disabled tool is hidden from the model');
    const hidden = await tools.executeTool({ task, workspace: ws, receipt, run }, 'search_tools', { query: 'notes' }, true);
    assert.equal(hidden.ok, true);
    assert.ok(!JSON.stringify(hidden.result).includes('read_notes'), 'disabled tool is not offered by search_tools');
    const validation = tools.validateToolArgs(task, true, 'read_notes', {});
    assert.equal(validation.ok, false, 'disabled MCP tool cannot be called');
  });
});
