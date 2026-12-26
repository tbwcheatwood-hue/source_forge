import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { RewindResult, TurnCheckpoint, TurnCheckpointFile, Workspace } from '../../shared/contracts';
import type { Store } from '../db';
import { isInside, newId, nowIso, resolveExisting, sha256 } from '../util';
import { isProtectedRel, type WorkspaceService } from './files';

const MAX_SNAPSHOT_FILES = 6000;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;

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
  const checkpoint: TurnCheckpoint = {
    id: newId('tchk'),
    taskId: input.taskId,
    workspaceId: workspace.id,
    turnId: input.turnId,
    label: input.label,
    llmIndex: input.llmIndex,
    files: manifest,
    ...(truncated ? { truncated: true } : {}),
    createdAt: nowIso(),
  };
  store.transaction(() => {
    store.createTurnCheckpoint(checkpoint);
  });
  return checkpoint;
}

/** Restore the workspace tree to a turn checkpoint (create/modify/delete). */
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
  for (const entry of checkpoint.files) {
    if (!entry.existed || !entry.sha256) {
      const target = files.resolveInWorkspace(workspace, entry.path);
      if (existsSync(target.absolute)) {
        try {
          unlinkSync(target.absolute);
          results.push({ path: entry.path, action: 'removed' });
        } catch {
          results.push({ path: entry.path, action: 'failed' });
        }
      }
      continue;
    }
    const blob = store.getBlob(entry.sha256);
    if (!blob) {
      results.push({ path: entry.path, action: 'failed' });
      continue;
    }
    try {
      const target = files.resolveInWorkspace(workspace, entry.path);
      const current = existsSync(target.absolute) && statSync(target.absolute).isFile() ? readFileSync(target.absolute) : null;
      if (current && sha256(current) === entry.sha256) {
        results.push({ path: entry.path, action: 'unchanged' });
        continue;
      }
      mkdirSync(dirname(target.absolute), { recursive: true });
      const tmp = `${target.absolute}.${newId('rewind')}.tmp`;
      writeFileSync(tmp, blob);
      renameSync(tmp, target.absolute);
      results.push({ path: entry.path, action: 'restored' });
    } catch {
      results.push({ path: entry.path, action: 'failed' });
    }
  }
  // Remove files created during the turn (present now, absent from the pre-turn manifest).
  // A truncated snapshot cannot tell pre-existing files from new ones, so never delete in that case.
  if (checkpoint.truncated) {
    void basename;
    return results;
  }
  const currentEntries = files.walkFiles(workspace, MAX_SNAPSHOT_FILES, MAX_SNAPSHOT_BYTES);
  for (const entry of currentEntries) {
    if (manifestPaths.has(entry.rel)) continue;
    if (isProtectedRel(entry.rel)) continue;
    try {
      const real = resolveExisting(entry.abs) ?? entry.abs;
      if (!isInside(root, real)) continue;
      unlinkSync(real);
      results.push({ path: entry.rel, action: 'removed' });
    } catch {
      results.push({ path: entry.rel, action: 'failed' });
    }
  }
  void basename;
  return results;
}
