import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VerificationGate, Workspace } from '../shared/contracts';
import { SUPPORTED_OPERATIONS } from '../shared/defaults';
import { loadProjectConfig } from './projectConfig';

const SUPPORTED = new Set<string>(SUPPORTED_OPERATIONS);

/** True when a config command string looks like a project test command for a common runtime. */
function commandsForWorkspace(workspace: Pick<Workspace, 'path' | 'kind'>): { operation: string; command: string; source: 'config' | 'auto' }[] {
  const out: { operation: string; command: string; source: 'config' | 'auto' }[] = [];
  const cfg = loadProjectConfig(workspace).summary;
  if (cfg.testCommand) out.push({ operation: 'test', command: cfg.testCommand, source: 'config' });
  if (cfg.buildCommand) out.push({ operation: 'build', command: cfg.buildCommand, source: 'config' });
  if (cfg.lintCommand) out.push({ operation: 'lint', command: cfg.lintCommand, source: 'config' });

  const pkgPath = join(workspace.path, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      if (readFileSync(pkgPath, 'utf8').length <= 200_000) {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
        const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
        const has = (name: string) => typeof scripts[name] === 'string' && String(scripts[name]).trim().length > 0;
        if (has('test')) out.push({ operation: 'test', command: `npm test`, source: 'auto' });
        if (has('typecheck') || has('type-check')) out.push({ operation: 'type_check', command: `npm run ${has('typecheck') ? 'typecheck' : 'type-check'}`, source: 'auto' });
        if (has('build')) out.push({ operation: 'build', command: 'npm run build', source: 'auto' });
        if (has('lint')) out.push({ operation: 'lint', command: 'npm run lint', source: 'auto' });
      }
    } catch {
      /* broken package.json: fall through to kind defaults */
    }
  }
  const kind = workspace.kind;
  if (kind === 'python') out.push({ operation: 'test', command: 'python3 -m pytest', source: 'auto' });
  if (kind === 'rust') out.push({ operation: 'test', command: 'cargo test', source: 'auto' });
  if (kind === 'node' || kind === 'react' || kind === 'static-web' || kind === 'desktop') {
    out.push({ operation: 'test', command: 'npm test', source: 'auto' });
    out.push({ operation: 'build', command: 'npm run build', source: 'auto' });
  }
  return out;
}

/**
 * Pick the single verification operation for a project. The operator must allow the
 * operation in Settings > Bridge. Config commands win over package.json and kind defaults.
 */
export function detectVerificationGate(workspace: Pick<Workspace, 'path' | 'kind'>, allowedOperations: string[]): VerificationGate {
  const allowed = allowedOperations.filter((op) => SUPPORTED.has(op));
  if (!allowed.length) {
    return { operation: '', command: null, source: 'none', reason: 'No check operations are allowed in Settings > Bridge.' };
  }
  const candidates = commandsForWorkspace(workspace).filter((c) => SUPPORTED.has(c.operation) && allowed.includes(c.operation));
  if (candidates.length) {
    const chosen = candidates[0];
    return { operation: chosen.operation, command: chosen.command, source: chosen.source, reason: chosen.source === 'config' ? 'Chosen from project configuration.' : 'Detected from project files.' };
  }
  const fallback = allowed.find((op) => ['test', 'type_check', 'build', 'lint', 'format_check'].includes(op));
  if (fallback) {
    return { operation: fallback, command: null, source: 'auto', reason: 'No project test command was found; using an allowed operation.' };
  }
  return { operation: '', command: null, source: 'none', reason: 'No supported verification operation is allowed.' };
}
