import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, unlinkSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import type {
  AgentMode,
  ApprovalRequest,
  ApprovalRules,
  ChatMessage,
  Checkpoint,
  MemoryEntry,
  MemoryProposal,
  ModelCapabilities,
  ShadowCheckpoint,
  PatchFile,
  PatchRecord,
  TaskDetail,
  TaskMode,
  TaskState,
  SubagentRun,
  SubagentRunStatus,
  SubagentStep,
  SubagentStructuredResult,
  TaskSummary,
  ToolReceipt,
  TurnCheckpoint,
  TurnCheckpointFile,
  TaskSearchMatch,
  TaskSearchResult,
  VerificationRecord,
  Workspace,
} from '../shared/contracts';
import { recoveryState } from '../shared/state';
import { nowIso, safeJsonParse } from './util';

type Row = Record<string, unknown>;

interface Migration {
  version: number;
  up: (db: DatabaseSync) => void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
          has_git INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_opened_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, goal TEXT NOT NULL, mode TEXT NOT NULL,
          state TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL, project_root TEXT NOT NULL,
          base_revision TEXT, error TEXT, verified INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          llm_messages TEXT NOT NULL DEFAULT '[]', plan TEXT NOT NULL DEFAULT '[]', attachments TEXT NOT NULL DEFAULT '[]',
          files_changed INTEGER NOT NULL DEFAULT 0, checks_passed INTEGER, checks_total INTEGER
        );
        CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
          role TEXT NOT NULL, content TEXT NOT NULL, tool_call_id TEXT, tool_name TEXT,
          attachments TEXT, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, seq);
        CREATE TABLE IF NOT EXISTS receipts (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
          tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, bridge_tool TEXT, args_json TEXT NOT NULL,
          args_hash TEXT NOT NULL, result_json TEXT, summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
          risk TEXT NOT NULL, approval_id TEXT, suspicious INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER, exit_code INTEGER,
          stdout TEXT, stderr TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_receipts_task ON receipts(task_id, seq);
        CREATE TABLE IF NOT EXISTS approvals (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
          tool_call_id TEXT, kind TEXT NOT NULL, tool_name TEXT NOT NULL, bridge_tool TEXT,
          arguments_json TEXT NOT NULL, args_hash TEXT NOT NULL, workspace_id TEXT NOT NULL,
          workspace_path TEXT NOT NULL, summary TEXT NOT NULL, risk TEXT NOT NULL,
          files_json TEXT NOT NULL DEFAULT '[]', command TEXT, created_at TEXT NOT NULL,
          decided_at TEXT, status TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_approvals_task ON approvals(task_id, seq);
        CREATE TABLE IF NOT EXISTS checkpoints (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, workspace_id TEXT NOT NULL, patch_id TEXT,
          label TEXT NOT NULL, files_json TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS patches (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL, checkpoint_id TEXT, bridge_patch_id TEXT, title TEXT NOT NULL,
          files_json TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, applied_at TEXT, undone_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_patches_ws ON patches(workspace_id, seq);
        CREATE TABLE IF NOT EXISTS memory (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
          content TEXT NOT NULL, provenance TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_ws ON memory(workspace_id);
        CREATE TABLE IF NOT EXISTS model_capabilities (
          provider TEXT NOT NULL, model TEXT NOT NULL, payload TEXT NOT NULL, checked_at TEXT NOT NULL,
          PRIMARY KEY (provider, model)
        );
      `);
    },
  },
  {
    version: 2,
    up: (db) => {
      const columns = (table: string): Set<string> => {
        try {
          return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)));
        } catch {
          return new Set();
        }
      };
      const taskCols = columns('tasks');
      if (!taskCols.has('turn_id')) db.exec('ALTER TABLE tasks ADD COLUMN turn_id TEXT;');
      if (!taskCols.has('turn_start_index')) db.exec('ALTER TABLE tasks ADD COLUMN turn_start_index INTEGER;');
      const receiptCols = columns('receipts');
      if (!receiptCols.has('raw_output_path')) db.exec('ALTER TABLE receipts ADD COLUMN raw_output_path TEXT;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS checkpoint_blobs (
          sha256 TEXT PRIMARY KEY, content BLOB NOT NULL, bytes INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS turn_checkpoints (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, workspace_id TEXT NOT NULL, turn_id TEXT NOT NULL,
          label TEXT NOT NULL, llm_index INTEGER NOT NULL, files_json TEXT NOT NULL, created_at TEXT NOT NULL,
          UNIQUE(task_id, turn_id)
        );
        CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_task ON turn_checkpoints(task_id, created_at);
        CREATE TABLE IF NOT EXISTS approval_rules (
          workspace_id TEXT PRIMARY KEY, rules_json TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 3,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS subagent_runs (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          conversation_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          tool_call_id TEXT,
          role TEXT NOT NULL,
          task TEXT NOT NULL,
          scope_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          duration_ms INTEGER,
          step_count INTEGER NOT NULL DEFAULT 0,
          max_steps INTEGER NOT NULL DEFAULT 6,
          trace_json TEXT NOT NULL DEFAULT '[]',
          result_json TEXT,
          truncated INTEGER NOT NULL DEFAULT 0,
          raw_tokens_used INTEGER NOT NULL DEFAULT 0,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_conv ON subagent_runs(conversation_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_tool ON subagent_runs(tool_call_id);
      `);
    },
  },
  {
    version: 4,
    up: (db) => {
      const cols = new Set((db.prepare('PRAGMA table_info(turn_checkpoints)').all() as Row[]).map((r) => String(r.name)));
      if (!cols.has('truncated')) db.exec('ALTER TABLE turn_checkpoints ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0;');
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_checkpoints_task ON checkpoints(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_patches_task ON patches(task_id, seq);
      `);
    },
  },
  {
    version: 5,
    up: (db) => {
      const cols = (table: string): Set<string> => {
        try {
          return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)));
        } catch {
          return new Set();
        }
      };
      if (!cols('tasks').has('agent_mode')) db.exec("ALTER TABLE tasks ADD COLUMN agent_mode TEXT NOT NULL DEFAULT 'act';");
      db.exec(`
        CREATE TABLE IF NOT EXISTS locked_files (
          workspace_id TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (workspace_id, path)
        );
        CREATE TABLE IF NOT EXISTS shadow_checkpoints (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL, commit_hash TEXT NOT NULL, created_at TEXT NOT NULL,
          UNIQUE(conversation_id, turn_id)
        );
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 6,
    up: (db) => {
      const cols = (table: string): Set<string> => {
        try {
          return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)));
        } catch {
          return new Set();
        }
      };
      if (!cols('tasks').has('verification_json')) db.exec('ALTER TABLE tasks ADD COLUMN verification_json TEXT;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_proposals (
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, task_id TEXT, kind TEXT NOT NULL,
          title TEXT NOT NULL, content TEXT NOT NULL, provenance TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_memory_proposals_ws ON memory_proposals(workspace_id, created_at);
      `);
    },
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
const DEFAULT_RULES: ApprovalRules = { autoApproveReadOnlyShell: false, autoApproveWriteDirs: [] };

export class Store {
  private db: DatabaseSync;
  private pendingMessageUpdates = new Map<string, string>();
  private pendingBatchedOps = new Map<string, () => void>();
  private batchTimer: NodeJS.Timeout | null = null;
  private writeTail: Promise<void> = Promise.resolve();

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // WAL for one writer plus concurrent readers; NORMAL keeps commits fast without corrupting on crash.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    const version = Number(this.scalar('PRAGMA user_version') ?? 0);
    if (version >= SCHEMA_VERSION) return;
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue;
      this.transaction(() => {
        migration.up(this.db);
        this.db.exec(`PRAGMA user_version = ${migration.version};`);
      });
    }
    try {
      const stmt = this.db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(?, ?)');
      for (const migration of MIGRATIONS) stmt.run(migration.version, nowIso());
    } catch {
      /* schema_migrations exists from v5 onward */
    }
  }

  /**
   * Single serialized write queue. All async mutation jobs (token deltas, log batches,
   * event commits) run one at a time in call order on this connection.
   */
  enqueueWrite<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.writeTail.then(fn, fn);
    this.writeTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Queue a low-priority write that is flushed together with streaming updates. */
  queueBatchedWrite(key: string, fn: () => void): void {
    this.pendingBatchedOps.set(key, fn);
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      this.flushBatchedWrites();
    }, 150);
    this.batchTimer.unref?.();
  }

  /** Run a synchronous function inside one SQLite transaction. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* transaction already closed */
      }
      throw err;
    }
  }

  /** Queue a streaming message content update; flushed in one transaction on a short timer. */
  queueMessageUpdate(id: string, content: string): void {
    this.pendingMessageUpdates.set(id, content);
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      this.flushBatchedWrites();
    }, 150);
    this.batchTimer.unref?.();
  }

  /** Flush all queued high-frequency writes atomically. */
  flushBatchedWrites(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (!this.pendingMessageUpdates.size && !this.pendingBatchedOps.size) return;
    const pending = Array.from(this.pendingMessageUpdates.entries());
    const ops = Array.from(this.pendingBatchedOps.values());
    this.pendingMessageUpdates.clear();
    this.pendingBatchedOps.clear();
    try {
      this.transaction(() => {
        const stmt = this.db.prepare('UPDATE messages SET content = ? WHERE id = ?');
        for (const [id, content] of pending) stmt.run(content, id);
        for (const op of ops) op();
      });
    } catch {
      /* database is closing or busy; the final direct update still runs */
    }
  }

  private scalar(sql: string): unknown {
    const row = this.db.prepare(sql).get() as Row | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  close(): void {
    this.flushBatchedWrites();
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  getJsonMeta<T>(key: string, fallback: T): T {
    const raw = this.getMeta(key);
    return raw ? safeJsonParse<T>(raw, fallback) : fallback;
  }

  // ---- workspaces -------------------------------------------------------
  private workspaceFromRow(r: Row): Workspace {
    return {
      id: String(r.id),
      name: String(r.name),
      path: String(r.path),
      kind: String(r.kind),
      hasGit: Boolean(r.has_git),
      gitBranch: this.getMeta(`branch:${String(r.id)}`),
      createdAt: String(r.created_at),
      lastOpenedAt: String(r.last_opened_at),
    };
  }

  listWorkspaces(): Workspace[] {
    return (this.db.prepare('SELECT * FROM workspaces ORDER BY last_opened_at DESC').all() as Row[]).map((r) => this.workspaceFromRow(r));
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Row | undefined;
    return row ? this.workspaceFromRow(row) : null;
  }

  upsertWorkspace(ws: Omit<Workspace, 'gitBranch' | 'lastOpenedAt'> & { lastOpenedAt?: string }): Workspace {
    const now = nowIso();
    const last = ws.lastOpenedAt ?? now;
    this.db
      .prepare(
        `INSERT INTO workspaces(id,name,path,kind,has_git,created_at,last_opened_at) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(path) DO UPDATE SET name=excluded.name, kind=excluded.kind, has_git=excluded.has_git, last_opened_at=excluded.last_opened_at`,
      )
      .run(ws.id, ws.name, ws.path, ws.kind, ws.hasGit ? 1 : 0, ws.createdAt, last);
    const row = this.db.prepare('SELECT * FROM workspaces WHERE path = ?').get(ws.path) as Row;
    return this.workspaceFromRow(row);
  }

  removeWorkspace(id: string): void {
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
    this.setMeta('activeWorkspaceId', null);
  }

  // ---- tasks ------------------------------------------------------------
  private taskFromRow(r: Row): TaskSummary {
    const id = String(r.id);
    const open = this.db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE task_id = ? AND status = 'pending'").get(id) as Row;
    return {
      id,
      workspaceId: String(r.workspace_id),
      goal: String(r.goal),
      mode: String(r.mode) as TaskMode,
      state: String(r.state) as TaskState,
      model: String(r.model),
      provider: String(r.provider) as TaskSummary['provider'],
      projectRoot: String(r.project_root),
      baseRevision: (r.base_revision as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      verified: r.verified === null || r.verified === undefined ? null : Boolean(r.verified),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      filesChanged: Number(r.files_changed ?? 0),
      openApprovals: Number(open.c ?? 0),
      turnId: (r.turn_id as string | null) ?? null,
      turnStartIndex: r.turn_start_index === null || r.turn_start_index === undefined ? null : Number(r.turn_start_index),
      agentMode: String(r.agent_mode ?? 'act') === 'plan' ? 'plan' : 'act',
    };
  }

  createTask(input: {
    id: string;
    workspaceId: string;
    goal: string;
    mode: TaskMode;
    agentMode?: AgentMode;
    model: string;
    provider: string;
    projectRoot: string;
    baseRevision: string | null;
    attachments?: unknown[];
  }): TaskSummary {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO tasks(id,workspace_id,goal,mode,agent_mode,state,model,provider,project_root,base_revision,created_at,updated_at,attachments)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(input.id, input.workspaceId, input.goal, input.mode, input.agentMode === 'plan' ? 'plan' : 'act', 'ready', input.model, input.provider, input.projectRoot, input.baseRevision, now, now, JSON.stringify(input.attachments ?? []));
    return this.getTask(input.id)!;
  }

  getTask(id: string): TaskSummary | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return row ? this.taskFromRow(row) : null;
  }

  listTasks(workspaceId?: string): TaskSummary[] {
    const rows = workspaceId
      ? (this.db.prepare('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId) as Row[])
      : (this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all() as Row[]);
    return rows.map((r) => this.taskFromRow(r));
  }

  updateTask(id: string, patch: Partial<{ state: TaskState; error: string | null; verified: boolean | null; llmMessages: unknown[]; plan: string[]; baseRevision: string | null; model: string; provider: string; filesChanged: number; checksPassed: number | null; checksTotal: number | null; mode: TaskMode; agentMode: AgentMode; turnId: string | null; turnStartIndex: number | null; verification: VerificationRecord | null }>): void {
    const sets: string[] = ['updated_at = ?'];
    const vals: (string | number | null)[] = [nowIso()];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };
    if (patch.state !== undefined) add('state', patch.state);
    if (patch.error !== undefined) add('error', patch.error);
    if (patch.verified !== undefined) add('verified', patch.verified === null ? null : patch.verified ? 1 : 0);
    if (patch.llmMessages !== undefined) add('llm_messages', JSON.stringify(patch.llmMessages));
    if (patch.plan !== undefined) add('plan', JSON.stringify(patch.plan));
    if (patch.baseRevision !== undefined) add('base_revision', patch.baseRevision);
    if (patch.model !== undefined) add('model', patch.model);
    if (patch.provider !== undefined) add('provider', patch.provider);
    if (patch.filesChanged !== undefined) add('files_changed', patch.filesChanged);
    if (patch.checksPassed !== undefined) add('checks_passed', patch.checksPassed);
    if (patch.checksTotal !== undefined) add('checks_total', patch.checksTotal);
    if (patch.mode !== undefined) add('mode', patch.mode);
    if (patch.agentMode !== undefined) add('agent_mode', patch.agentMode === 'plan' ? 'plan' : 'act');
    if (patch.turnId !== undefined) add('turn_id', patch.turnId);
    if (patch.turnStartIndex !== undefined) add('turn_start_index', patch.turnStartIndex);
    if (patch.verification !== undefined) add('verification_json', patch.verification ? JSON.stringify(patch.verification) : null);
    vals.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  getLlmMessages(taskId: string): Record<string, unknown>[] {
    const row = this.db.prepare('SELECT llm_messages FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    return safeJsonParse<Record<string, unknown>[]>(String(row?.llm_messages ?? '[]'), []);
  }

  setLlmMessages(taskId: string, messages: unknown[]): void {
    this.db.prepare('UPDATE tasks SET llm_messages = ? WHERE id = ?').run(JSON.stringify(messages), taskId);
  }

  getTaskAttachments(taskId: string): Record<string, unknown>[] {
    const row = this.db.prepare('SELECT attachments FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    return safeJsonParse<Record<string, unknown>[]>(String(row?.attachments ?? '[]'), []);
  }

  getTaskPlan(taskId: string): string[] {
    const row = this.db.prepare('SELECT plan FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    return safeJsonParse<string[]>(String(row?.plan ?? '[]'), []);
  }

  getTaskVerification(taskId: string): VerificationRecord | null {
    const row = this.db.prepare('SELECT verification_json FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    const raw = row?.verification_json;
    if (typeof raw !== 'string' || !raw) return null;
    return safeJsonParse<VerificationRecord | null>(raw, null);
  }

  getTaskCounts(taskId: string): { checksPassed: number | null; checksTotal: number | null } {
    const row = this.db.prepare('SELECT checks_passed, checks_total FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    return {
      checksPassed: row?.checks_passed === null || row?.checks_passed === undefined ? null : Number(row.checks_passed),
      checksTotal: row?.checks_total === null || row?.checks_total === undefined ? null : Number(row.checks_total),
    };
  }

  private deleteRawOutputFiles(paths: (string | null)[]): void {
    for (const path of paths) {
      if (!path || !path.includes(`${sep}tool-output${sep}`)) continue;
      try {
        unlinkSync(path);
      } catch {
        /* already removed */
      }
    }
  }

  deleteTask(id: string): void {
    const rawPaths = (this.db.prepare('SELECT raw_output_path FROM receipts WHERE task_id = ? AND raw_output_path IS NOT NULL').all(id) as { raw_output_path: string | null }[]).map((r) => r.raw_output_path);
    this.transaction(() => {
      for (const table of ['messages', 'receipts', 'approvals', 'checkpoints', 'turn_checkpoints', 'subagent_runs', 'shadow_checkpoints', 'memory_proposals', 'patches', 'tasks']) {
        const col = table === 'tasks' ? 'id' : table === 'subagent_runs' || table === 'shadow_checkpoints' ? 'conversation_id' : 'task_id';
        this.db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id);
      }
      this.gcCheckpointBlobs();
    });
    this.deleteRawOutputFiles(rawPaths);
  }

  // ---- subagent runs ----------------------------------------------------
  private subagentRunFromRow(r: Row): SubagentRun {
    return {
      id: String(r.id),
      conversationId: String(r.conversation_id),
      turnId: String(r.turn_id),
      toolCallId: (r.tool_call_id as string | null) ?? null,
      role: String(r.role) === 'verifier' ? 'verifier' : 'scout',
      task: String(r.task),
      scope: safeJsonParse<string[]>(String(r.scope_json ?? '[]'), []),
      status: String(r.status) as SubagentRunStatus,
      startedAt: String(r.started_at),
      finishedAt: (r.finished_at as string | null) ?? null,
      durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
      stepCount: Number(r.step_count ?? 0),
      maxSteps: Number(r.max_steps ?? 6),
      trace: safeJsonParse<SubagentStep[]>(String(r.trace_json ?? '[]'), []),
      result: r.result_json ? safeJsonParse<SubagentStructuredResult | null>(String(r.result_json), null) : null,
      truncated: Boolean(r.truncated),
      rawTokensUsed: Number(r.raw_tokens_used ?? 0),
      error: (r.error as string | null) ?? null,
    };
  }

  createSubagentRun(run: SubagentRun): void {
    this.db
      .prepare(
        `INSERT INTO subagent_runs(id,conversation_id,turn_id,tool_call_id,role,task,scope_json,status,started_at,finished_at,duration_ms,step_count,max_steps,trace_json,result_json,truncated,raw_tokens_used,error)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        run.id, run.conversationId, run.turnId, run.toolCallId, run.role, run.task, JSON.stringify(run.scope), run.status,
        run.startedAt, run.finishedAt, run.durationMs, run.stepCount, run.maxSteps, JSON.stringify(run.trace),
        run.result ? JSON.stringify(run.result) : null, run.truncated ? 1 : 0, run.rawTokensUsed, run.error,
      );
  }

  updateSubagentRun(
    id: string,
    patch: Partial<Pick<SubagentRun, 'status' | 'finishedAt' | 'durationMs' | 'stepCount' | 'maxSteps' | 'trace' | 'result' | 'truncated' | 'rawTokensUsed' | 'error'>>,
  ): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.finishedAt !== undefined) add('finished_at', patch.finishedAt);
    if (patch.durationMs !== undefined) add('duration_ms', patch.durationMs);
    if (patch.stepCount !== undefined) add('step_count', patch.stepCount);
    if (patch.maxSteps !== undefined) add('max_steps', patch.maxSteps);
    if (patch.trace !== undefined) add('trace_json', JSON.stringify(patch.trace));
    if (patch.result !== undefined) add('result_json', patch.result ? JSON.stringify(patch.result) : null);
    if (patch.truncated !== undefined) add('truncated', patch.truncated ? 1 : 0);
    if (patch.rawTokensUsed !== undefined) add('raw_tokens_used', patch.rawTokensUsed);
    if (patch.error !== undefined) add('error', patch.error);
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE subagent_runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  getSubagentRun(id: string): SubagentRun | null {
    const row = this.db.prepare('SELECT * FROM subagent_runs WHERE id = ?').get(id) as Row | undefined;
    return row ? this.subagentRunFromRow(row) : null;
  }

  listSubagentRuns(conversationId: string): SubagentRun[] {
    return (this.db.prepare('SELECT * FROM subagent_runs WHERE conversation_id = ? ORDER BY seq').all(conversationId) as Row[]).map((r) => this.subagentRunFromRow(r));
  }

  deleteSubagentRunsFrom(conversationId: string, startedAt: string): void {
    this.db.prepare('DELETE FROM subagent_runs WHERE conversation_id = ? AND started_at >= ?').run(conversationId, startedAt);
  }

  // ---- messages ---------------------------------------------------------
  addMessage(m: ChatMessage): void {
    this.db
      .prepare('INSERT INTO messages(id,task_id,role,content,tool_call_id,tool_name,attachments,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(m.id, m.taskId, m.role, m.content, m.toolCallId ?? null, m.toolName ?? null, m.attachments ? JSON.stringify(m.attachments) : null, m.createdAt);
  }

  updateMessage(id: string, content: string): void {
    this.pendingMessageUpdates.delete(id);
    this.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, id);
  }

  /** Delete one message and every later message in the task (conversation rewind). */
  deleteMessagesFrom(taskId: string, messageId: string): number {
    const row = this.db.prepare('SELECT seq FROM messages WHERE task_id = ? AND id = ?').get(taskId, messageId) as Row | undefined;
    if (!row) return 0;
    const seq = Number(row.seq);
    const res = this.db.prepare('DELETE FROM messages WHERE task_id = ? AND seq >= ?').run(taskId, seq);
    for (const id of Array.from(this.pendingMessageUpdates.keys())) {
      const exists = this.db.prepare('SELECT 1 AS one FROM messages WHERE id = ?').get(id);
      if (!exists) this.pendingMessageUpdates.delete(id);
    }
    return Number(res.changes ?? 0);
  }

  listMessages(taskId: string): ChatMessage[] {
    return (this.db.prepare('SELECT * FROM messages WHERE task_id = ? ORDER BY seq').all(taskId) as Row[]).map((r) => {
      const msg: ChatMessage = {
        id: String(r.id),
        taskId: String(r.task_id),
        role: String(r.role) as ChatMessage['role'],
        content: String(r.content),
        createdAt: String(r.created_at),
      };
      if (r.tool_call_id) msg.toolCallId = String(r.tool_call_id);
      if (r.tool_name) msg.toolName = String(r.tool_name);
      if (r.attachments) msg.attachments = safeJsonParse(r.attachments as string, []);
      return msg;
    });
  }

  // ---- receipts ---------------------------------------------------------
  private receiptFromRow(r: Row): ToolReceipt {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      toolCallId: String(r.tool_call_id),
      toolName: String(r.tool_name),
      bridgeTool: (r.bridge_tool as string | null) ?? null,
      argsJson: String(r.args_json),
      argsHash: String(r.args_hash),
      resultJson: (r.result_json as string | null) ?? null,
      summary: String(r.summary ?? ''),
      status: String(r.status) as ToolReceipt['status'],
      risk: String(r.risk) as ToolReceipt['risk'],
      approvalId: (r.approval_id as string | null) ?? null,
      suspicious: Boolean(r.suspicious),
      startedAt: String(r.started_at),
      finishedAt: (r.finished_at as string | null) ?? null,
      durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
      exitCode: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
      stdout: (r.stdout as string | null) ?? null,
      stderr: (r.stderr as string | null) ?? null,
      rawOutputPath: (r.raw_output_path as string | null) ?? null,
    };
  }

  createReceipt(r: ToolReceipt): void {
    this.db
      .prepare(
        `INSERT INTO receipts(id,task_id,tool_call_id,tool_name,bridge_tool,args_json,args_hash,result_json,summary,status,risk,approval_id,suspicious,started_at,finished_at,duration_ms,exit_code,stdout,stderr,raw_output_path)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(r.id, r.taskId, r.toolCallId, r.toolName, r.bridgeTool, r.argsJson, r.argsHash, r.resultJson, r.summary, r.status, r.risk, r.approvalId, r.suspicious ? 1 : 0, r.startedAt, r.finishedAt, r.durationMs, r.exitCode, r.stdout, r.stderr, r.rawOutputPath ?? null);
  }

  updateReceipt(id: string, patch: Partial<ToolReceipt>): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };
    if (patch.bridgeTool !== undefined) add('bridge_tool', patch.bridgeTool);
    if (patch.resultJson !== undefined) add('result_json', patch.resultJson);
    if (patch.summary !== undefined) add('summary', patch.summary);
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.risk !== undefined) add('risk', patch.risk);
    if (patch.approvalId !== undefined) add('approval_id', patch.approvalId);
    if (patch.suspicious !== undefined) add('suspicious', patch.suspicious ? 1 : 0);
    if (patch.finishedAt !== undefined) add('finished_at', patch.finishedAt);
    if (patch.durationMs !== undefined) add('duration_ms', patch.durationMs);
    if (patch.exitCode !== undefined) add('exit_code', patch.exitCode);
    if (patch.stdout !== undefined) add('stdout', patch.stdout);
    if (patch.stderr !== undefined) add('stderr', patch.stderr);
    if (patch.rawOutputPath !== undefined) add('raw_output_path', patch.rawOutputPath);
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE receipts SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  listReceipts(taskId: string): ToolReceipt[] {
    return (this.db.prepare('SELECT * FROM receipts WHERE task_id = ? ORDER BY seq').all(taskId) as Row[]).map((r) => this.receiptFromRow(r));
  }

  /** Recovery reconciliation: keep the receipt but mark its outcome unknown; never auto-retry. */
  markRunningReceipts(taskId: string, state: 'unknown' | 'error', summary: string): void {
    this.db.prepare("UPDATE receipts SET status = ?, summary = ?, finished_at = ? WHERE task_id = ? AND status IN ('running','pending_approval')").run(state, summary, nowIso(), taskId);
  }

  pendingReceipts(taskId: string): ToolReceipt[] {
    return this.listReceipts(taskId).filter((r) => ['running', 'pending_approval'].includes(r.status));
  }

  // ---- approvals --------------------------------------------------------
  private approvalFromRow(r: Row): ApprovalRequest {
    const status = String(r.status) as ApprovalRequest['status'];
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      toolCallId: (r.tool_call_id as string | null) ?? null,
      kind: String(r.kind) as ApprovalRequest['kind'],
      toolName: String(r.tool_name),
      bridgeTool: (r.bridge_tool as string | null) ?? null,
      argumentsJson: String(r.arguments_json),
      argsHash: String(r.args_hash),
      workspaceId: String(r.workspace_id),
      workspacePath: String(r.workspace_path),
      summary: String(r.summary),
      risk: String(r.risk) as ApprovalRequest['risk'],
      files: safeJsonParse(r.files_json as string, []),
      command: (r.command as string | null) ?? null,
      createdAt: String(r.created_at),
      decidedAt: (r.decided_at as string | null) ?? null,
      status,
    };
  }

  createApproval(a: ApprovalRequest): void {
    this.db
      .prepare(
        `INSERT INTO approvals(id,task_id,tool_call_id,kind,tool_name,bridge_tool,arguments_json,args_hash,workspace_id,workspace_path,summary,risk,files_json,command,created_at,decided_at,status)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(a.id, a.taskId, a.toolCallId, a.kind, a.toolName, a.bridgeTool, a.argumentsJson, a.argsHash, a.workspaceId, a.workspacePath, a.summary, a.risk, JSON.stringify(a.files), a.command, a.createdAt, a.decidedAt, a.status);
  }

  getApproval(id: string): ApprovalRequest | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Row | undefined;
    return row ? this.approvalFromRow(row) : null;
  }

  listApprovals(taskId: string): ApprovalRequest[] {
    return (this.db.prepare('SELECT * FROM approvals WHERE task_id = ? ORDER BY seq').all(taskId) as Row[]).map((r) => this.approvalFromRow(r));
  }

  decideApproval(id: string, status: ApprovalRequest['status']): void {
    this.db.prepare('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?').run(status, nowIso(), id);
  }

  expirePendingApprovals(taskId: string): void {
    this.db.prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE task_id = ? AND status = 'pending'").run(nowIso(), taskId);
  }

  deleteApprovalsFrom(taskId: string, createdAt: string): void {
    this.db.prepare('DELETE FROM approvals WHERE task_id = ? AND created_at >= ?').run(taskId, createdAt);
  }

  deleteReceiptsFrom(taskId: string, startedAt: string): void {
    const rawPaths = (this.db.prepare('SELECT raw_output_path FROM receipts WHERE task_id = ? AND started_at >= ? AND raw_output_path IS NOT NULL').all(taskId, startedAt) as { raw_output_path: string | null }[]).map((r) => r.raw_output_path);
    this.db.prepare('DELETE FROM receipts WHERE task_id = ? AND started_at >= ?').run(taskId, startedAt);
    this.deleteRawOutputFiles(rawPaths);
  }

  countAppliedPatchFiles(taskId: string): number {
    const files = new Set<string>();
    for (const patch of this.listPatches(taskId)) {
      if (patch.status === 'applied') for (const f of patch.files) files.add(f.path);
    }
    return files.size;
  }

  // ---- checkpoints and patches -----------------------------------------
  createCheckpoint(c: Checkpoint): void {
    this.db.prepare('INSERT INTO checkpoints(id,task_id,workspace_id,patch_id,label,files_json,created_at) VALUES(?,?,?,?,?,?,?)').run(c.id, c.taskId, c.workspaceId, c.patchId, c.label, c.filesJson, c.createdAt);
  }

  listCheckpoints(taskId: string): Checkpoint[] {
    return this.db.prepare('SELECT * FROM checkpoints WHERE task_id = ? ORDER BY created_at').all(taskId) as unknown as Checkpoint[];
  }

  // ---- turn checkpoints (content-addressed workspace snapshots) ---------
  hasBlob(sha256: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS one FROM checkpoint_blobs WHERE sha256 = ?').get(sha256));
  }

  putBlob(sha256: string, content: Buffer): void {
    this.db.prepare('INSERT OR IGNORE INTO checkpoint_blobs(sha256,content,bytes) VALUES(?,?,?)').run(sha256, content, content.length);
  }

  getBlob(sha256: string): Buffer | null {
    const row = this.db.prepare('SELECT content FROM checkpoint_blobs WHERE sha256 = ?').get(sha256) as Row | undefined;
    if (!row) return null;
    return Buffer.from(row.content as Uint8Array);
  }

  /** Remove content-addressed blobs that no remaining turn checkpoint references. */
  gcCheckpointBlobs(): number {
    const referenced = new Set<string>();
    const checkpoints = this.db.prepare('SELECT files_json FROM turn_checkpoints').all() as Row[];
    for (const row of checkpoints) {
      const files = safeJsonParse<TurnCheckpointFile[]>(String(row.files_json ?? '[]'), []);
      for (const file of files) if (file && typeof file.sha256 === 'string' && file.sha256) referenced.add(file.sha256);
    }
    const blobs = this.db.prepare('SELECT sha256 FROM checkpoint_blobs').all() as Row[];
    let removed = 0;
    for (const row of blobs) {
      const sha = String(row.sha256);
      if (referenced.has(sha)) continue;
      this.db.prepare('DELETE FROM checkpoint_blobs WHERE sha256 = ?').run(sha);
      removed += 1;
    }
    return removed;
  }

  private turnCheckpointFromRow(r: Row): TurnCheckpoint {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      workspaceId: String(r.workspace_id),
      turnId: String(r.turn_id),
      label: String(r.label),
      llmIndex: Number(r.llm_index),
      files: safeJsonParse<TurnCheckpointFile[]>(String(r.files_json), []),
      ...(r.truncated ? { truncated: true } : {}),
      createdAt: String(r.created_at),
    };
  }

  createTurnCheckpoint(c: TurnCheckpoint): void {
    this.db
      .prepare('INSERT OR REPLACE INTO turn_checkpoints(id,task_id,workspace_id,turn_id,label,llm_index,files_json,truncated,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(c.id, c.taskId, c.workspaceId, c.turnId, c.label, c.llmIndex, JSON.stringify(c.files), c.truncated ? 1 : 0, c.createdAt);
  }

  getTurnCheckpointByTurn(taskId: string, turnId: string): TurnCheckpoint | null {
    const row = this.db.prepare('SELECT * FROM turn_checkpoints WHERE task_id = ? AND turn_id = ?').get(taskId, turnId) as Row | undefined;
    return row ? this.turnCheckpointFromRow(row) : null;
  }

  getTurnCheckpoint(id: string): TurnCheckpoint | null {
    const row = this.db.prepare('SELECT * FROM turn_checkpoints WHERE id = ?').get(id) as Row | undefined;
    return row ? this.turnCheckpointFromRow(row) : null;
  }

  listTurnCheckpoints(taskId: string): TurnCheckpoint[] {
    return (this.db.prepare('SELECT * FROM turn_checkpoints WHERE task_id = ? ORDER BY created_at').all(taskId) as Row[]).map((r) => this.turnCheckpointFromRow(r));
  }

  deleteTurnCheckpointsFrom(taskId: string, createdAt: string): void {
    this.db.prepare('DELETE FROM turn_checkpoints WHERE task_id = ? AND created_at >= ?').run(taskId, createdAt);
    this.db.prepare('DELETE FROM shadow_checkpoints WHERE conversation_id = ? AND created_at >= ?').run(taskId, createdAt);
  }

  // ---- shadow checkpoints ----------------------------------------------
  createShadowCheckpoint(c: ShadowCheckpoint): void {
    this.db
      .prepare('INSERT OR REPLACE INTO shadow_checkpoints(id,conversation_id,turn_id,workspace_id,commit_hash,created_at) VALUES(?,?,?,?,?,?)')
      .run(c.id, c.conversationId, c.turnId, c.workspaceId, c.commitHash, c.createdAt);
  }

  getShadowCheckpoint(conversationId: string, turnId: string): ShadowCheckpoint | null {
    const r = this.db.prepare('SELECT * FROM shadow_checkpoints WHERE conversation_id = ? AND turn_id = ?').get(conversationId, turnId) as Row | undefined;
    if (!r) return null;
    return {
      id: String(r.id), conversationId: String(r.conversation_id), turnId: String(r.turn_id),
      workspaceId: String(r.workspace_id), commitHash: String(r.commit_hash), createdAt: String(r.created_at),
    };
  }

  // ---- locked files ------------------------------------------------------
  listLockedFiles(workspaceId: string): string[] {
    return (this.db.prepare('SELECT path FROM locked_files WHERE workspace_id = ? ORDER BY path').all(workspaceId) as Row[]).map((r) => String(r.path));
  }

  setFileLocked(workspaceId: string, path: string, locked: boolean): string[] {
    if (locked) {
      this.db.prepare('INSERT OR IGNORE INTO locked_files(workspace_id,path,created_at) VALUES(?,?,?)').run(workspaceId, path, nowIso());
    } else {
      this.db.prepare('DELETE FROM locked_files WHERE workspace_id = ? AND path = ?').run(workspaceId, path);
    }
    return this.listLockedFiles(workspaceId);
  }

  markPatchesUndoneFrom(taskId: string, createdAt: string): void {
    this.db.prepare("UPDATE patches SET status = 'undone', undone_at = ?, stale = 0 WHERE task_id = ? AND status = 'applied' AND created_at >= ?").run(nowIso(), taskId, createdAt);
  }

  // ---- approval rules ---------------------------------------------------
  getApprovalRules(workspaceId: string): ApprovalRules | null {
    const row = this.db.prepare('SELECT rules_json FROM approval_rules WHERE workspace_id = ?').get(workspaceId) as Row | undefined;
    if (!row) return null;
    const parsed = safeJsonParse<Partial<ApprovalRules>>(String(row.rules_json), {});
    return {
      autoApproveReadOnlyShell: Boolean(parsed.autoApproveReadOnlyShell),
      autoApproveWriteDirs: Array.isArray(parsed.autoApproveWriteDirs) ? parsed.autoApproveWriteDirs.map(String) : [],
    };
  }

  setApprovalRules(workspaceId: string, rules: ApprovalRules): ApprovalRules {
    const clean: ApprovalRules = {
      autoApproveReadOnlyShell: Boolean(rules.autoApproveReadOnlyShell),
      autoApproveWriteDirs: DEFAULT_RULES.autoApproveWriteDirs,
    };
    clean.autoApproveWriteDirs = Array.from(new Set((rules.autoApproveWriteDirs ?? [])
      .map((d) => String(d).trim())
      .filter((d) => d && !d.includes('..') && !d.startsWith('/') && !d.startsWith('\\') && !/^[A-Za-z]:/.test(d))
      .map((d) => d.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)));
    this.db
      .prepare('INSERT INTO approval_rules(workspace_id,rules_json,updated_at) VALUES(?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET rules_json=excluded.rules_json, updated_at=excluded.updated_at')
      .run(workspaceId, JSON.stringify(clean), nowIso());
    return clean;
  }

  deleteApprovalRules(workspaceId: string): void {
    this.db.prepare('DELETE FROM approval_rules WHERE workspace_id = ?').run(workspaceId);
  }

  private patchFromRow(r: Row): PatchRecord {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      workspaceId: String(r.workspace_id),
      checkpointId: (r.checkpoint_id as string | null) ?? null,
      bridgePatchId: (r.bridge_patch_id as string | null) ?? null,
      title: String(r.title),
      files: safeJsonParse<PatchFile[]>(String(r.files_json), []),
      source: String(r.source) as PatchRecord['source'],
      status: String(r.status) as PatchRecord['status'],
      stale: Boolean(r.stale),
      createdAt: String(r.created_at),
      appliedAt: (r.applied_at as string | null) ?? null,
      undoneAt: (r.undone_at as string | null) ?? null,
    };
  }

  createPatch(p: PatchRecord): void {
    this.db
      .prepare('INSERT INTO patches(id,task_id,workspace_id,checkpoint_id,bridge_patch_id,title,files_json,source,status,stale,created_at,applied_at,undone_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(p.id, p.taskId, p.workspaceId, p.checkpointId, p.bridgePatchId, p.title, JSON.stringify(p.files), p.source, p.status, p.stale ? 1 : 0, p.createdAt, p.appliedAt, p.undoneAt);
  }

  getPatch(id: string): PatchRecord | null {
    const row = this.db.prepare('SELECT * FROM patches WHERE id = ?').get(id) as Row | undefined;
    return row ? this.patchFromRow(row) : null;
  }

  listPatches(taskId: string): PatchRecord[] {
    return (this.db.prepare('SELECT * FROM patches WHERE task_id = ? ORDER BY seq').all(taskId) as Row[]).map((r) => this.patchFromRow(r));
  }

  listWorkspacePatches(workspaceId: string): PatchRecord[] {
    return (this.db.prepare('SELECT * FROM patches WHERE workspace_id = ? ORDER BY seq DESC').all(workspaceId) as Row[]).map((r) => this.patchFromRow(r));
  }

  updatePatch(id: string, patch: Partial<Pick<PatchRecord, 'status' | 'stale' | 'bridgePatchId' | 'appliedAt' | 'undoneAt' | 'files'>>): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    const add = (col: string, val: string | number | null) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.stale !== undefined) add('stale', patch.stale ? 1 : 0);
    if (patch.bridgePatchId !== undefined) add('bridge_patch_id', patch.bridgePatchId);
    if (patch.appliedAt !== undefined) add('applied_at', patch.appliedAt);
    if (patch.undoneAt !== undefined) add('undone_at', patch.undoneAt);
    if (patch.files !== undefined) add('files_json', JSON.stringify(patch.files));
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE patches SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  // ---- memory -----------------------------------------------------------
  listMemory(workspaceId: string): MemoryEntry[] {
    return (this.db.prepare('SELECT * FROM memory WHERE workspace_id = ? ORDER BY updated_at DESC').all(workspaceId) as Row[]).map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      kind: String(r.kind) as MemoryEntry['kind'],
      title: String(r.title),
      content: String(r.content),
      provenance: String(r.provenance),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  addMemory(m: MemoryEntry): void {
    this.db.prepare('INSERT INTO memory(id,workspace_id,kind,title,content,provenance,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(m.id, m.workspaceId, m.kind, m.title, m.content, m.provenance, m.createdAt, m.updatedAt);
  }

  updateMemory(id: string, patch: Partial<Pick<MemoryEntry, 'title' | 'content' | 'kind'>>): void {
    const current = this.db.prepare('SELECT * FROM memory WHERE id = ?').get(id) as Row | undefined;
    if (!current) throw new Error('Memory entry not found.');
    this.db
      .prepare('UPDATE memory SET title = ?, content = ?, kind = ?, updated_at = ? WHERE id = ?')
      .run(patch.title ?? String(current.title), patch.content ?? String(current.content), patch.kind ?? String(current.kind), nowIso(), id);
  }

  removeMemory(id: string): void {
    this.db.prepare('DELETE FROM memory WHERE id = ?').run(id);
  }

  // ---- memory proposals ------------------------------------------------
  private proposalFromRow(r: Row): MemoryProposal {
    return {
      id: String(r.id), workspaceId: String(r.workspace_id), taskId: (r.task_id as string | null) ?? null,
      kind: String(r.kind) as MemoryProposal['kind'], title: String(r.title), content: String(r.content),
      provenance: String(r.provenance), status: String(r.status) as MemoryProposal['status'],
      createdAt: String(r.created_at), decidedAt: (r.decided_at as string | null) ?? null,
    };
  }

  listMemoryProposals(workspaceId: string, status: MemoryProposal['status'] | null = 'pending'): MemoryProposal[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM memory_proposals WHERE workspace_id = ? AND status = ? ORDER BY created_at DESC').all(workspaceId, status) as Row[]
      : this.db.prepare('SELECT * FROM memory_proposals WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId) as Row[];
    return rows.map((r) => this.proposalFromRow(r));
  }

  getMemoryProposal(id: string): MemoryProposal | null {
    const row = this.db.prepare('SELECT * FROM memory_proposals WHERE id = ?').get(id) as Row | undefined;
    return row ? this.proposalFromRow(row) : null;
  }

  upsertMemoryProposal(input: { id: string; workspaceId: string; taskId: string | null; kind: MemoryProposal['kind']; title: string; content: string; provenance: string }): MemoryProposal {
    const existing = this.db.prepare("SELECT * FROM memory_proposals WHERE workspace_id = ? AND provenance = ? AND status = 'pending'").get(input.workspaceId, input.provenance) as Row | undefined;
    if (existing) {
      this.db.prepare('UPDATE memory_proposals SET kind = ?, title = ?, content = ?, created_at = ? WHERE id = ?').run(input.kind, input.title, input.content, nowIso(), String(existing.id));
      return this.getMemoryProposal(String(existing.id))!;
    }
    this.db.prepare("INSERT INTO memory_proposals(id, workspace_id, task_id, kind, title, content, provenance, status, created_at, decided_at) VALUES(?,?,?,?,?,?,?,'pending',?,NULL)")
      .run(input.id, input.workspaceId, input.taskId, input.kind, input.title, input.content, input.provenance, nowIso());
    return this.getMemoryProposal(input.id)!;
  }

  decideMemoryProposal(id: string, status: 'accepted' | 'dismissed'): MemoryProposal {
    const proposal = this.getMemoryProposal(id);
    if (!proposal) throw new Error('Memory proposal not found.');
    if (proposal.status !== 'pending') return proposal;
    this.db.prepare('UPDATE memory_proposals SET status = ?, decided_at = ? WHERE id = ?').run(status, nowIso(), id);
    return this.getMemoryProposal(id)!;
  }

  // ---- task history search ---------------------------------------------
  private likePattern(query: string): string {
    return `%${query.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  }

  searchTasks(workspaceId: string, query: string, limit = 20): TaskSearchResult[] {
    const q = query.trim();
    if (q.length < 2) return [];
    const pattern = this.likePattern(q);
    const cap = Math.max(1, Math.min(50, Math.floor(limit) || 20));
    const rows = this.db.prepare(`
      SELECT * FROM tasks WHERE workspace_id = ? AND (
        lower(goal) LIKE ? ESCAPE '\\'
        OR id IN (SELECT task_id FROM messages WHERE lower(content) LIKE ? ESCAPE '\\')
        OR id IN (SELECT task_id FROM approvals WHERE lower(summary) LIKE ? ESCAPE '\\' OR lower(COALESCE(command, '')) LIKE ? ESCAPE '\\')
        OR id IN (SELECT task_id FROM receipts WHERE lower(summary) LIKE ? ESCAPE '\\' OR lower(COALESCE(result_json, '')) LIKE ? ESCAPE '\\')
      ) ORDER BY updated_at DESC LIMIT ?`).all(workspaceId, pattern, pattern, pattern, pattern, pattern, pattern, cap) as Row[];
    return rows.map((row) => {
      const taskId = String(row.id);
      const matches: TaskSearchMatch[] = [];
      const goal = String(row.goal ?? '');
      if (goal.toLowerCase().includes(q.toLowerCase())) matches.push({ type: 'goal', text: goal.slice(0, 240), at: String(row.created_at) });
      const msgRows = this.db.prepare("SELECT content, created_at FROM messages WHERE task_id = ? AND lower(content) LIKE ? ESCAPE '\\' ORDER BY seq LIMIT 2").all(taskId, pattern) as Row[];
      for (const m of msgRows) matches.push({ type: 'message', text: String(m.content ?? '').replace(/\s+/g, ' ').slice(0, 240), at: String(m.created_at) });
      const apprRows = this.db.prepare("SELECT summary, COALESCE(command, '') AS command, created_at FROM approvals WHERE task_id = ? AND (lower(summary) LIKE ? ESCAPE '\\' OR lower(COALESCE(command, '')) LIKE ? ESCAPE '\\') ORDER BY seq LIMIT 1").all(taskId, pattern, pattern) as Row[];
      for (const a of apprRows) matches.push({ type: 'approval', text: `${String(a.summary ?? '')}${a.command ? ` · ${String(a.command)}` : ''}`.slice(0, 240), at: String(a.created_at) });
      const rcptRows = this.db.prepare("SELECT summary, started_at FROM receipts WHERE task_id = ? AND (lower(summary) LIKE ? ESCAPE '\\' OR lower(COALESCE(result_json, '')) LIKE ? ESCAPE '\\') ORDER BY seq LIMIT 1").all(taskId, pattern, pattern) as Row[];
      for (const r of rcptRows) matches.push({ type: 'receipt', text: String(r.summary ?? '').slice(0, 240), at: String(r.started_at) });
      return { task: this.taskFromRow(row), matches: matches.slice(0, 5) };
    });
  }

  // ---- capabilities -----------------------------------------------------
  saveCapabilities(cap: ModelCapabilities): void {
    this.db
      .prepare('INSERT INTO model_capabilities(provider,model,payload,checked_at) VALUES(?,?,?,?) ON CONFLICT(provider,model) DO UPDATE SET payload=excluded.payload, checked_at=excluded.checked_at')
      .run(cap.provider, cap.model, JSON.stringify(cap), cap.verifiedAt ?? nowIso());
  }

  getCapabilities(provider: string, model: string): ModelCapabilities | null {
    const row = this.db.prepare('SELECT payload FROM model_capabilities WHERE provider = ? AND model = ?').get(provider, model) as Row | undefined;
    return row ? safeJsonParse<ModelCapabilities>(String(row.payload), null as unknown as ModelCapabilities) : null;
  }

  listCapabilities(): ModelCapabilities[] {
    return (this.db.prepare('SELECT payload FROM model_capabilities ORDER BY checked_at DESC').all() as Row[]).map((r) => safeJsonParse<ModelCapabilities>(String(r.payload), null as unknown as ModelCapabilities)).filter(Boolean);
  }

  clearCapabilities(provider: string): void {
    this.db.prepare('DELETE FROM model_capabilities WHERE provider = ?').run(provider);
  }

  // ---- recovery ---------------------------------------------------------
  /** Mark interrupted work without starting or retrying it. */
  recoverInterruptedTasks(): { taskId: string; state: TaskState; hadRunningReceipt: boolean }[] {
    const recovered: { taskId: string; state: TaskState; hadRunningReceipt: boolean }[] = [];
    const rows = this.db.prepare("SELECT id,state FROM tasks WHERE state IN ('inspecting','planning','executing','waiting_for_approval','running_checks','reconnecting')").all() as Row[];
    for (const row of rows) {
      const id = String(row.id);
      const pending = this.pendingReceipts(id);
      const hadRunningReceipt = pending.some((r) => r.status === 'running');
      const next = recoveryState(hadRunningReceipt, String(row.state) as TaskState);
      if (pending.length) this.markRunningReceipts(id, 'unknown', 'App restarted before the outcome was recorded. Review the workspace before continuing.');
      this.expirePendingApprovals(id);
      this.db.prepare('UPDATE tasks SET state = ?, error = ?, updated_at = ? WHERE id = ?').run(next, 'Interrupted by app restart. Review evidence before continuing.', nowIso(), id);
      recovered.push({ taskId: id, state: next, hadRunningReceipt });
    }
    this.db.prepare("UPDATE subagent_runs SET status = 'error', error = ?, finished_at = ? WHERE status = 'running'").run('Interrupted by app restart.', nowIso());
    return recovered;
  }

  getTaskDetail(taskId: string): TaskDetail | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    return {
      task,
      messages: this.listMessages(taskId),
      receipts: this.listReceipts(taskId),
      approvals: this.listApprovals(taskId),
      patches: this.listPatches(taskId),
      checkpoints: this.listCheckpoints(taskId),
      turnCheckpoints: this.listTurnCheckpoints(taskId),
      subagentRuns: this.listSubagentRuns(taskId),
      plan: this.getTaskPlan(taskId),
      verification: this.getTaskVerification(taskId),
    };
  }
}
