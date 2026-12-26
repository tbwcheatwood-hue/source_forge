import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RewindResult, TurnCheckpoint, TurnCheckpointFile, Workspace } from '../shared/contracts';
import type { Store } from './db';
import { dataDir, isInside, newId, nowIso, resolveExisting, safeJsonParse, sha256 } from './util';
import { isProtectedRel, type WorkspaceService } from './files';
import { captureShadowCheckpoint } from './shadowGit';

const MAX_SNAPSHOT_FILES = 6000;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const JOURNAL_VERSION = 1;

interface RewindJournalEntry {
  path: string;
  action: 'write' | 'remove' | 'delete';
  sha256?: string;
  newFile?: string;
}

interface RewindJournal {
  version: number;
  id: string;
  workspacePath: string;
  taskId?: string;
  turnId?: string;
  entries: RewindJournalEntry[];
}

/** Folder that holds durable rewind journals until each restore finishes. */
export function rewindJournalRoot(): string {
  return join(dataDir(), 'rewind-journal');
}

function journalWorkspace(path: string): Workspace {
  return {
    id: 'ws_rewind_journal', name: basename(path), path, kind: 'folder', hasGit: false,
    gitBranch: null, createdAt: '', lastOpenedAt: '',
  };
}

/** Apply one journal entry. It is idempotent so recovery can rerun after a hard kill. */
function applyJournalEntry(
  files: WorkspaceService,
  journal: RewindJournal,
  journalDir: string,
  entry: RewindJournalEntry,
  index: number,
): void {
  const target = files.resolveInWorkspace(journalWorkspace(journal.workspacePath), entry.path);
  if (entry.action === 'write') {
    if (!entry.newFile || !entry.sha256) throw new Error(`Journal entry ${entry.path} is incomplete.`);
    const desired = readFileSync(join(journalDir, entry.newFile));
    if (sha256(desired) !== entry.sha256) throw new Error(`Journal content for ${entry.path} does not match its checksum.`);
    if (existsSync(target.absolute)) {
      const st = statSync(target.absolute);
      if (!st.isFile()) throw new Error(`Expected a file at ${entry.path}.`);
      if (sha256(readFileSync(target.absolute)) === entry.sha256) return;
    }
    mkdirSync(dirname(target.absolute), { recursive: true });
    // Use one temp name per journal entry so a rerun replaces a leftover temp file.
    const tmp = `${target.absolute}.${journal.id}.${index}.rewind.tmp`;
    writeFileSync(tmp, desired);
    renameSync(tmp, target.absolute);
    return;
  }
  if (!existsSync(target.absolute)) return;
  const st = statSync(target.absolute);
  if (!st.isFile()) throw new Error(`Expected a file at ${entry.path}.`);
  unlinkSync(target.absolute);
}

/** Validate a journal completely before recovery changes any file. */
function readJournal(files: WorkspaceService, dir: string, name: string): RewindJournal | null {
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  const journal = safeJsonParse<RewindJournal | null>(readFileSync(manifestPath, 'utf8'), null);
  if (!journal || journal.version !== JOURNAL_VERSION || journal.id !== name || typeof journal.workspacePath !== 'string' || !Array.isArray(journal.entries)) {
    throw new Error(`Rewind journal ${name} is malformed.`);
  }
  const ws = journalWorkspace(journal.workspacePath);
  for (const entry of journal.entries) {
    if (!entry || typeof entry.path !== 'string' || !['write', 'remove', 'delete'].includes(entry.action)) {
      throw new Error(`Rewind journal ${name} has an invalid entry.`);
    }
    files.resolveInWorkspace(ws, entry.path);
    if (entry.action === 'write') {
      if (!entry.newFile || !/^new-\d+$/.test(entry.newFile) || !entry.sha256) throw new Error(`Rewind journal ${name} is missing content for ${entry.path}.`);
      const content = readFileSync(join(dir, entry.newFile));
      if (sha256(content) !== entry.sha256) throw new Error(`Rewind journal ${name} content for ${entry.path} is corrupt.`);
    }
  }
  return journal;
}

/**
 * Finish any rewind whose process died between file renames.
 * Each pending journal is rolled forward to the checkpoint state, then removed.
 */
export function recoverTurnCheckpointJournals(files: WorkspaceService): { recovered: number; failed: { journal: string; error: string }[] } {
  const root = rewindJournalRoot();
  const result = { recovered: 0, failed: [] as { journal: string; error: string }[] };
  if (!existsSync(root)) return result;
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      const journal = readJournal(files, dir, name);
      if (!journal) {
        // A journal without a manifest crashed before any file change. Remove the partial folder.
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (!existsSync(journal.workspacePath)) throw new Error('The project folder is not available.');
      journal.entries.forEach((entry, index) => applyJournalEntry(files, journal, dir, entry, index));
      rmSync(dir, { recursive: true, force: true });
      result.recovered += 1;
    } catch (err) {
      result.failed.push({ journal: name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/**
 * Capture a lightweight content-addressed snapshot of the workspace before the first
 * mutating or shell tool in a turn. Binary and oversized files are left untouched.
 */
export function captureTurnCheckpoint(
  store: Store,
  files: WorkspaceService,
  workspace: Workspace,
  input: { taskId: string; turnId: string; llmIndex: number; label: string },
): TurnCheckpoint {
  const existing = store.getTurnCheckpointByTurn(input.taskId, input.turnId);
  if (existing) return existing;
  const walked = files.walkFiles(workspace, MAX_SNAPSHOT_FILES + 1, MAX_SNAPSHOT_BYTES);
  const truncated = walked.length > MAX_SNAPSHOT_FILES;
  const entries = walked.slice(0, MAX_SNAPSHOT_FILES);
  const manifest: TurnCheckpointFile[] = [];
  for (const entry of entries) {
    let buf: Buffer;
    try {
      const st = statSync(entry.abs);
      if (!st.isFile() || st.size > MAX_SNAPSHOT_BYTES) continue;
      buf = readFileSync(entry.abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // skip binary files; they are not edited by the agent tools
    const hash = sha256(buf);
    if (!store.hasBlob(hash)) store.putBlob(hash, buf);
    manifest.push({ path: entry.rel, existed: true, sha256: hash });
  }
  const shadowCommit = captureShadowCheckpoint(workspace, input.turnId);
  const createdAt = nowIso();
  const checkpoint: TurnCheckpoint = {
    id: newId('tchk'),
    taskId: input.taskId,
    workspaceId: workspace.id,
    turnId: input.turnId,
    label: input.label,
    llmIndex: input.llmIndex,
    files: manifest,
    ...(truncated ? { truncated: true } : {}),
    ...(shadowCommit ? { shadowCommit } : {}),
    createdAt,
  };
  store.transaction(() => {
    store.createTurnCheckpoint(checkpoint);
    if (shadowCommit) {
      store.createShadowCheckpoint({
        id: newId('schk'), conversationId: input.taskId, turnId: input.turnId,
        workspaceId: workspace.id, commitHash: shadowCommit, createdAt,
      });
    }
  });
  return checkpoint;
}

/** Restore the workspace tree to a turn checkpoint (create/modify/delete).
 * Preflights every entry before touching disk, writes a durable journal, then applies the
 * entries. A hard kill mid-restore is finished on the next startup by
 * recoverTurnCheckpointJournals. An in-process failure rolls back applied entries.
 */
export function restoreTurnCheckpoint(
  store: Store,
  files: WorkspaceService,
  workspace: Workspace,
  checkpoint: TurnCheckpoint,
): RewindResult['files'] {
  let root: string;
  try {
    root = resolveExisting(workspace.path) ?? workspace.path;
  } catch {
    root = workspace.path;
  }
  const results: RewindResult['files'] = [];
  const manifestPaths = new Set(checkpoint.files.map((f) => f.path));
  type RestoreOp = { path: string; absolute: string; blob: Buffer | null; current: Buffer | null };
  const restoreOps: RestoreOp[] = [];
  const preflightFailed: string[] = [];

  // Phase 1: resolve every target and load every blob before any mutation.
  for (const entry of checkpoint.files) {
    try {
      const target = files.resolveInWorkspace(workspace, entry.path);
      if (files.isPathLocked(workspace.id, target.rel, true)) throw new Error(`FILE_LOCKED: ${target.rel} is locked by the user`);
      if (!entry.existed || !entry.sha256) {
        if (!existsSync(target.absolute)) {
          results.push({ path: entry.path, action: 'unchanged' });
          continue;
        }
        restoreOps.push({ path: entry.path, absolute: target.absolute, blob: null, current: readFileSync(target.absolute) });
        continue;
      }
      const blob = store.getBlob(entry.sha256);
      if (!blob) throw new Error(`Missing checkpoint blob for ${entry.path}`);
      const current = existsSync(target.absolute) && statSync(target.absolute).isFile() ? readFileSync(target.absolute) : null;
      if (current && sha256(current) === entry.sha256) {
        results.push({ path: entry.path, action: 'unchanged' });
        continue;
      }
      restoreOps.push({ path: entry.path, absolute: target.absolute, blob, current });
    } catch {
      preflightFailed.push(entry.path);
      results.push({ path: entry.path, action: 'failed' });
    }
  }

  type DeleteOp = { path: string; absolute: string; current: Buffer };
  const deleteOps: DeleteOp[] = [];
  if (!checkpoint.truncated && !preflightFailed.length) {
    let currentEntries: { rel: string; abs: string }[] = [];
    try {
      currentEntries = files.walkFiles(workspace, MAX_SNAPSHOT_FILES, MAX_SNAPSHOT_BYTES);
    } catch {
      preflightFailed.push('(workspace scan)');
    }
    for (const entry of currentEntries) {
      if (manifestPaths.has(entry.rel)) continue;
      if (isProtectedRel(entry.rel)) continue;
      try {
        if (files.isPathLocked(workspace.id, entry.rel, true)) throw new Error(`FILE_LOCKED: ${entry.rel} is locked by the user`);
        const real = resolveExisting(entry.abs) ?? entry.abs;
        if (!isInside(root, real)) continue;
        deleteOps.push({ path: entry.rel, absolute: real, current: readFileSync(real) });
      } catch {
        preflightFailed.push(entry.rel);
        results.push({ path: entry.rel, action: 'failed' });
      }
    }
  }
  if (preflightFailed.length) {
    for (const op of restoreOps) {
      if (!results.some((r) => r.path === op.path)) results.push({ path: op.path, action: 'failed' });
    }
    return results;
  }
  if (!restoreOps.length && !deleteOps.length) return results;

  // Phase 2: write the durable journal (desired and original contents) before any mutation.
  const journalId = newId('rewind');
  const journalDir = join(rewindJournalRoot(), journalId);
  const entries: RewindJournalEntry[] = [];
  let journal: RewindJournal;
  try {
    mkdirSync(journalDir, { recursive: true });
    restoreOps.forEach((op, index) => {
      if (op.blob) {
        writeFileSync(join(journalDir, `new-${index}`), op.blob);
        entries.push({ path: op.path, action: 'write', sha256: sha256(op.blob), newFile: `new-${index}` });
      } else {
        entries.push({ path: op.path, action: 'remove' });
      }
    });
    for (const op of deleteOps) entries.push({ path: op.path, action: 'delete' });
    journal = {
      version: JOURNAL_VERSION, id: journalId, workspacePath: workspace.path,
      taskId: checkpoint.taskId, turnId: checkpoint.turnId, entries,
    };
    const manifestTmp = join(journalDir, 'manifest.tmp');
    writeFileSync(manifestTmp, JSON.stringify(journal));
    renameSync(manifestTmp, join(journalDir, 'manifest.json'));
  } catch {
    rmSync(journalDir, { recursive: true, force: true });
    for (const op of restoreOps) results.push({ path: op.path, action: 'failed' });
    for (const op of deleteOps) results.push({ path: op.path, action: 'failed' });
    return results;
  }

  // Phase 3: apply with in-process rollback if any write or delete fails.
  const applied: { op: RestoreOp }[] = [];
  const deleted: DeleteOp[] = [];
  const rollback = (): boolean => {
    let ok = true;
    for (const { op } of applied.reverse()) {
      try {
        if (op.current === null) {
          if (existsSync(op.absolute)) unlinkSync(op.absolute);
        } else {
          mkdirSync(dirname(op.absolute), { recursive: true });
          const tmp = `${op.absolute}.${journalId}.rollback.tmp`;
          writeFileSync(tmp, op.current);
          renameSync(tmp, op.absolute);
        }
      } catch {
        ok = false;
      }
    }
    for (const op of deleted.reverse()) {
      try {
        mkdirSync(dirname(op.absolute), { recursive: true });
        const tmp = `${op.absolute}.${journalId}.rollback.tmp`;
        writeFileSync(tmp, op.current);
        renameSync(tmp, op.absolute);
      } catch {
        ok = false;
      }
    }
    return ok;
  };
  try {
    entries.forEach((entry, index) => {
      applyJournalEntry(files, journal, journalDir, entry, index);
      if (index < restoreOps.length) applied.push({ op: restoreOps[index] });
      else deleted.push(deleteOps[index - restoreOps.length]);
    });
  } catch {
    const rolledBack = rollback();
    // Keep the journal if rollback failed; startup recovery then finishes the restore.
    if (rolledBack) rmSync(journalDir, { recursive: true, force: true });
    for (const op of restoreOps) results.push({ path: op.path, action: 'failed' });
    for (const op of deleteOps) results.push({ path: op.path, action: 'failed' });
    return results;
  }
  rmSync(journalDir, { recursive: true, force: true });
  for (const op of restoreOps) results.push({ path: op.path, action: op.blob ? 'restored' : 'removed' });
  for (const op of deleteOps) results.push({ path: op.path, action: 'removed' });
  return results;
}
