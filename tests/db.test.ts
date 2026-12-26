import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/main/db';
import { nowIso } from '../src/main/util';
import { makeWorkspace } from './helpers';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Store WAL and migrations', { concurrency: 1 }, () => {
  it('enables WAL mode and reports schema version 4', (t) => {
    const dir = tempDir(t);
    const file = join(dir, 'forge.db');
    const store = new Store(file);
    store.upsertWorkspace(makeWorkspace(dir, 'ws_wal'));
    store.close();

    const raw = new DatabaseSync(file);
    try {
      const mode = raw.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
      const version = raw.prepare('PRAGMA user_version;').get() as { user_version: number };
      assert.strictEqual(String(mode.journal_mode).toLowerCase(), 'wal');
      assert.strictEqual(Number(version.user_version), 4);
      const indexes = new Set((raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name));
      assert.ok(indexes.has('idx_checkpoints_task'), 'checkpoints(task_id) index exists');
      assert.ok(indexes.has('idx_patches_task'), 'patches(task_id, seq) index exists');
    } finally {
      raw.close();
    }
  });

  it('upgrades a v1 database in place without losing existing data', (t) => {
    const dir = tempDir(t);
    const file = join(dir, 'legacy.db');
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
        has_git INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_opened_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, goal TEXT NOT NULL, mode TEXT NOT NULL,
        state TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL, project_root TEXT NOT NULL,
        base_revision TEXT, error TEXT, verified INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        llm_messages TEXT NOT NULL DEFAULT '[]', plan TEXT NOT NULL DEFAULT '[]', attachments TEXT NOT NULL DEFAULT '[]',
        files_changed INTEGER NOT NULL DEFAULT 0, checks_passed INTEGER, checks_total INTEGER
      );
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, tool_call_id TEXT, tool_name TEXT,
        attachments TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE receipts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, bridge_tool TEXT, args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL, result_json TEXT, summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        risk TEXT NOT NULL, approval_id TEXT, suspicious INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER, exit_code INTEGER,
        stdout TEXT, stderr TEXT
      );
      CREATE TABLE approvals (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
        tool_call_id TEXT, kind TEXT NOT NULL, tool_name TEXT NOT NULL, bridge_tool TEXT,
        arguments_json TEXT NOT NULL, args_hash TEXT NOT NULL, workspace_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL, summary TEXT NOT NULL, risk TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]', command TEXT, created_at TEXT NOT NULL,
        decided_at TEXT, status TEXT NOT NULL
      );
      CREATE TABLE checkpoints (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, workspace_id TEXT NOT NULL, patch_id TEXT,
        label TEXT NOT NULL, files_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE patches (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL, checkpoint_id TEXT, bridge_patch_id TEXT, title TEXT NOT NULL,
        files_json TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, applied_at TEXT, undone_at TEXT
      );
      CREATE TABLE memory (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        content TEXT NOT NULL, provenance TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE model_capabilities (
        provider TEXT NOT NULL, model TEXT NOT NULL, payload TEXT NOT NULL, checked_at TEXT NOT NULL,
        PRIMARY KEY (provider, model)
      );
    `);
    const now = nowIso();
    legacy.prepare('INSERT INTO workspaces(id,name,path,kind,has_git,created_at,last_opened_at) VALUES(?,?,?,?,?,?,?)').run('ws_old', 'Old', dir, 'node', 0, now, now);
    legacy.prepare(`INSERT INTO tasks(id,workspace_id,goal,mode,state,model,provider,project_root,base_revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('task_old', 'ws_old', 'Legacy goal', 'ask', 'completed', 'm', 'lmstudio', dir, null, now, now);
    legacy.prepare(`INSERT INTO messages(id,task_id,role,content,created_at) VALUES(?,?,?,?,?)`).run('msg_old', 'task_old', 'user', 'hello from v1', now);
    legacy.close();

    const store = new Store(file);
    try {
      const ws = store.getWorkspace('ws_old');
      assert.ok(ws, 'legacy workspace survives migration');
      const task = store.getTask('task_old');
      assert.ok(task, 'legacy task survives migration');
      assert.strictEqual(task.goal, 'Legacy goal');
      assert.strictEqual(task.turnId, null);
      assert.strictEqual(store.listMessages('task_old')[0]?.content, 'hello from v1');

      // New v2 tables and columns work on the upgraded database.
      store.createReceipt({
        id: 'rcpt_1', taskId: 'task_old', toolCallId: 'call_1', toolName: 'run_check', bridgeTool: null,
        argsJson: '{}', argsHash: 'h', resultJson: null, summary: '', status: 'ok', risk: 'read', approvalId: null,
        suspicious: false, startedAt: now, finishedAt: null, durationMs: null, exitCode: null, stdout: null, stderr: null,
        rawOutputPath: '/tmp/raw.log',
      });
      assert.strictEqual(store.listReceipts('task_old')[0]?.rawOutputPath, '/tmp/raw.log');

      store.putBlob('abc', Buffer.from('blob-content'));
      assert.strictEqual(store.getBlob('abc')?.toString('utf8'), 'blob-content');

      const rules = store.setApprovalRules('ws_old', { autoApproveReadOnlyShell: true, autoApproveWriteDirs: ['src', '/abs', '../bad', 'src'] });
      assert.deepEqual(rules.autoApproveWriteDirs, ['src']);
      assert.deepEqual(store.getApprovalRules('ws_old'), { autoApproveReadOnlyShell: true, autoApproveWriteDirs: ['src'] });

      store.createTurnCheckpoint({
        id: 'tchk_1', taskId: 'task_old', workspaceId: 'ws_old', turnId: 'msg_old', label: 'Before write_file',
        llmIndex: 1, files: [{ path: 'a.txt', existed: true, sha256: 'abc' }], createdAt: now,
      });
      assert.strictEqual(store.listTurnCheckpoints('task_old').length, 1);

      // New v3 table works on the upgraded database.
      store.createSubagentRun({
        id: 'sub_mig', conversationId: 'task_old', turnId: 'msg_old', toolCallId: 'call_sub', role: 'scout', task: 'find it',
        scope: ['src'], status: 'completed', startedAt: now, finishedAt: now, durationMs: 12, stepCount: 1, maxSteps: 6,
        trace: [{ stepNumber: 1, actionSummary: 'read_file src/a.ts', at: now }],
        result: { role: 'scout', status: 'ok', summary: 'found', findings: [], truncated: false },
        truncated: false, rawTokensUsed: 42, error: null,
      });
      assert.strictEqual(store.listSubagentRuns('task_old')[0]?.result?.summary, 'found');
    } finally {
      store.close();
    }

    // Re-opening is idempotent and does not re-run migrations.
    const reopened = new Store(file);
    try {
      assert.strictEqual(reopened.getTask('task_old')?.goal, 'Legacy goal');
      assert.strictEqual(reopened.listTurnCheckpoints('task_old').length, 1);
    } finally {
      reopened.close();
    }
  });
});

describe('Store batched writes', { concurrency: 1 }, () => {
  it('coalesces queued message updates and flushes them atomically', (t) => {
    const dir = tempDir(t);
    const store = new Store(join(dir, 'batch.db'));
    store.upsertWorkspace(makeWorkspace(dir, 'ws_batch'));
    store.createTask({
      id: 'task_b', workspaceId: 'ws_batch', goal: 'stream', mode: 'ask', model: 'm', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    const now = nowIso();
    store.addMessage({ id: 'm1', taskId: 'task_b', role: 'assistant', content: '', createdAt: now });
    store.addMessage({ id: 'm2', taskId: 'task_b', role: 'assistant', content: '', createdAt: now });

    let finalText = '';
    for (let i = 0; i < 500; i++) {
      finalText += `token-${i} `;
      store.queueMessageUpdate('m1', finalText);
    }
    store.queueMessageUpdate('m2', 'second message final');

    // Before the timer or an explicit flush, nothing has been written yet.
    assert.strictEqual(store.listMessages('task_b').find((m) => m.id === 'm1')?.content, '');

    store.flushBatchedWrites();
    const messages = store.listMessages('task_b');
    assert.strictEqual(messages.find((m) => m.id === 'm1')?.content, finalText);
    assert.strictEqual(messages.find((m) => m.id === 'm2')?.content, 'second message final');

    // A direct update cancels any stale queued value, and close() flushes pending work.
    store.queueMessageUpdate('m1', 'should-not-win');
    store.updateMessage('m1', 'authoritative');
    store.queueMessageUpdate('m2', 'pending-before-close');
    store.close();
    const verify = new Store(join(dir, 'batch.db'));
    try {
      const after = verify.listMessages('task_b');
      assert.strictEqual(after.find((m) => m.id === 'm1')?.content, 'authoritative');
      assert.strictEqual(after.find((m) => m.id === 'm2')?.content, 'pending-before-close');
    } finally {
      verify.close();
    }
  });
});

describe('Store maintenance', { concurrency: 1 }, () => {
  it('collects unreferenced checkpoint blobs and recovers interrupted subagent runs', (t) => {
    const dir = tempDir(t);
    const store = new Store(join(dir, 'maint.db'));
    t.after(() => store.close());
    const ws = makeWorkspace(dir, 'ws_maint');
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_maint', workspaceId: ws.id, goal: 'maintain', mode: 'build', model: 'm', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    const now = nowIso();
    store.putBlob('ref_blob', Buffer.from('keep'));
    store.putBlob('orphan_blob', Buffer.from('drop'));
    store.createTurnCheckpoint({
      id: 'tchk_maint', taskId: 'task_maint', workspaceId: ws.id, turnId: 'turn_maint', label: 'Before write_file',
      llmIndex: 0, files: [{ path: 'a.txt', existed: true, sha256: 'ref_blob' }], createdAt: now,
    });
    assert.strictEqual(store.gcCheckpointBlobs(), 1);
    assert.strictEqual(store.getBlob('ref_blob')?.toString('utf8'), 'keep');
    assert.strictEqual(store.getBlob('orphan_blob'), null);

    store.createSubagentRun({
      id: 'sub_interrupted', conversationId: 'task_maint', turnId: 'turn_maint', toolCallId: 'call_1', role: 'scout', task: 'find',
      scope: [], status: 'running', startedAt: now, finishedAt: null, durationMs: null, stepCount: 1, maxSteps: 6,
      trace: [], result: null, truncated: false, rawTokensUsed: 0, error: null,
    });
    store.updateTask('task_maint', { state: 'executing' });
    const recovered = store.recoverInterruptedTasks();
    assert.ok(recovered.some((r) => r.taskId === 'task_maint'));
    const subRun = store.getSubagentRun('sub_interrupted');
    assert.strictEqual(subRun?.status, 'error');
    assert.match(subRun?.error ?? '', /Interrupted/);

    // Deleting the task removes its checkpoints and then collects their now-unreferenced blobs.
    store.deleteTask('task_maint');
    assert.strictEqual(store.getBlob('ref_blob'), null);
  });

  it('deletes raw tool output files when a task is removed', (t) => {
    const dir = tempDir(t);
    const store = new Store(join(dir, 'raw.db'));
    t.after(() => store.close());
    const ws = makeWorkspace(dir, 'ws_raw');
    store.upsertWorkspace(ws);
    store.createTask({
      id: 'task_raw', workspaceId: ws.id, goal: 'raw', mode: 'build', model: 'm', provider: 'lmstudio',
      projectRoot: dir, baseRevision: null,
    });
    const rawDir = join(dir, 'tool-output');
    mkdirSync(rawDir, { recursive: true });
    const rawFile = join(rawDir, 'rcpt_raw.log');
    writeFileSync(rawFile, 'full log');
    store.createReceipt({
      id: 'rcpt_raw', taskId: 'task_raw', toolCallId: 'call_1', toolName: 'run_check', bridgeTool: null,
      argsJson: '{}', argsHash: 'h', resultJson: null, summary: '', status: 'ok', risk: 'read', approvalId: null,
      suspicious: false, startedAt: nowIso(), finishedAt: null, durationMs: null, exitCode: 0, stdout: null, stderr: null,
      rawOutputPath: rawFile,
    });
    assert.ok(existsSync(rawFile));
    store.deleteTask('task_raw');
    assert.equal(existsSync(rawFile), false, 'raw output log is removed with its task');
  });
});
