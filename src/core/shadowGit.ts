import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Workspace } from '../shared/contracts';
import { dataDir, gitEnv, sha256 } from './util';

const EXCLUDE_CONTENT = [
  '.git/',
  'node_modules/',
  'dist/',
  'dist-electron/',
  'build/',
  'target/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.next/',
  '.cache/',
  '.pytest_cache/',
  '.mypy_cache/',
  'coverage/',
  'release/',
  '.data/',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  'id_rsa',
  'id_ed25519',
  '*.log',
].join('\n') + '\n';

const MAX_SHADOW_FILE_BYTES = 10 * 1024 * 1024;

let gitChecked: boolean | null = null;

export function isGitAvailable(): boolean {
  if (gitChecked !== null) return gitChecked;
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 3000 });
    gitChecked = true;
  } catch {
    gitChecked = false;
  }
  return gitChecked;
}

/** Reset the cached git availability probe (tests). */
export function resetGitAvailabilityCache(): void {
  gitChecked = null;
}

/** Isolated shadow repository keyed by workspace path hash. Never touches the user's .git. */
export function shadowGitDir(workspace: Pick<Workspace, 'path'>): string {
  return join(dataDir(), 'shadow-git', sha256(workspace.path).slice(0, 16));
}

function gitShadow(workspace: Workspace, args: string[], allowFailure = false): string {
  const dir = shadowGitDir(workspace);
  try {
    return execFileSync('git', [`--git-dir=${dir}`, `--work-tree=${workspace.path}`, ...args], {
      cwd: workspace.path,
      env: gitEnv(),
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFailure) return '';
    const stderr = (err as { stderr?: string }).stderr;
    throw new Error(`Shadow git failed: ${String(stderr ?? (err instanceof Error ? err.message : err)).trim().slice(0, 400)}`);
  }
}

export function ensureShadowRepo(workspace: Workspace): void {
  const dir = shadowGitDir(workspace);
  const exclude = join(dir, 'info', 'exclude');
  if (!existsSync(join(dir, 'HEAD'))) {
    mkdirSync(join(dir, 'info'), { recursive: true });
    gitShadow(workspace, ['init', '-q']);
    gitShadow(workspace, ['config', 'user.email', 'checkpoints@sourceforge.local']);
    gitShadow(workspace, ['config', 'user.name', 'Source Forge Checkpoints']);
    gitShadow(workspace, ['config', 'core.autocrlf', 'false']);
  }
  mkdirSync(join(dir, 'info'), { recursive: true });
  writeFileSync(exclude, EXCLUDE_CONTENT);
}

function stageWorkspace(workspace: Workspace): void {
  // Skip files over 10 MB so large binaries never enter the shadow object store.
  const big = new Set<string>();
  const status = gitShadow(workspace, ['status', '--porcelain=v1', '-uall', '--ignored=no'], true);
  for (const line of status.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rel = line.slice(3).trim().replace(/^.* -> /, '');
    try {
      const st = statSync(join(workspace.path, rel));
      if (st.isFile() && st.size > MAX_SHADOW_FILE_BYTES) big.add(rel);
    } catch {
      /* deleted or unreadable */
    }
  }
  gitShadow(workspace, ['add', '-A']);
  for (const rel of big) gitShadow(workspace, ['rm', '--cached', '--ignore-unmatch', '-q', '--', rel], true);
}

/**
 * Snapshot the current workspace into the isolated shadow git repository.
 * Returns the commit hash, or null when git is unavailable.
 */
export function captureShadowCheckpoint(workspace: Workspace, turnId: string): string | null {
  if (!isGitAvailable()) return null;
  try {
    ensureShadowRepo(workspace);
    stageWorkspace(workspace);
    gitShadow(workspace, ['commit', '-q', '--allow-empty', '-m', `checkpoint ${turnId}`]);
    return gitShadow(workspace, ['rev-parse', 'HEAD']).trim() || null;
  } catch {
    return null;
  }
}

export interface ShadowChange {
  path: string;
  action: 'added' | 'modified' | 'deleted';
}

/** Paths that differ between a shadow commit and the current workspace. */
export function shadowChangedPaths(workspace: Workspace, commit: string): ShadowChange[] {
  if (!isGitAvailable()) return [];
  ensureShadowRepo(workspace);
  stageWorkspace(workspace);
  const out = gitShadow(workspace, ['diff', '--cached', '--name-status', '--no-renames', commit, '--']);
  const changes: ShadowChange[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [rawStatus, ...rest] = line.split('\t');
    const path = rest.join('\t').trim();
    if (!path) continue;
    const status = rawStatus.trim()[0];
    if (status === 'A') changes.push({ path, action: 'added' });
    else if (status === 'D') changes.push({ path, action: 'deleted' });
    else changes.push({ path, action: 'modified' });
  }
  return changes;
}

/**
 * Restore the workspace to a shadow commit. Uses the shadow index only, so the user's
 * `.git` directory, HEAD and staging index are never touched.
 */
export function restoreShadowCheckpoint(workspace: Workspace, commit: string): { ok: boolean; files: { path: string; action: 'restored' | 'removed' }[] } {
  if (!isGitAvailable()) return { ok: false, files: [] };
  try {
    const changes = shadowChangedPaths(workspace, commit);
    for (const change of changes) {
      if (change.action === 'added') {
        gitShadow(workspace, ['rm', '--cached', '--ignore-unmatch', '-q', '--', change.path], true);
        try {
          unlinkSync(join(workspace.path, change.path));
        } catch {
          /* already gone */
        }
      } else {
        gitShadow(workspace, ['checkout', commit, '--', change.path]);
      }
    }
    return {
      ok: true,
      files: changes.map((c) => ({ path: c.path, action: c.action === 'added' ? 'removed' as const : 'restored' as const })),
    };
  } catch {
    return { ok: false, files: [] };
  }
}

