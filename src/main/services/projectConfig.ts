import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ApprovalRules, ProjectConfigSummary, Workspace } from '../../shared/contracts';
import { clamp } from '../util';

export interface ProjectConfigFull {
  summary: ProjectConfigSummary;
  agentsMd: string | null;
  sourceforgeJson: Record<string, unknown> | null;
}

const EMPTY_RULES: ApprovalRules = { autoApproveReadOnlyShell: false, autoApproveWriteDirs: [] };
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_AGENTS_BYTES = 12 * 1024;

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((v) => Boolean(v) && !v.includes('..') && !v.startsWith('/') && !/^[A-Za-z]:/.test(v));
}

function cleanCommand(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null;
}

function readSmall(path: string, maxBytes: number): string | null {
  try {
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Auto-load repo-root AGENTS.md and .sourceforge.json for a workspace. */
export function loadProjectConfig(workspace: Pick<Workspace, 'path'>): ProjectConfigFull {
  const agentsRaw = readSmall(join(workspace.path, 'AGENTS.md'), MAX_AGENTS_BYTES);
  const agentsMd = agentsRaw ? agentsRaw.slice(0, MAX_AGENTS_BYTES) : null;
  const jsonRaw = readSmall(join(workspace.path, '.sourceforge.json'), MAX_CONFIG_BYTES);
  let parsed: Record<string, unknown> | null = null;
  if (jsonRaw) {
    try {
      const value = JSON.parse(jsonRaw) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  const commands = parsed && typeof parsed.commands === 'object' && parsed.commands !== null && !Array.isArray(parsed.commands)
    ? (parsed.commands as Record<string, unknown>)
    : {};
  const presets = parsed && typeof parsed.approvalPresets === 'object' && parsed.approvalPresets !== null && !Array.isArray(parsed.approvalPresets)
    ? (parsed.approvalPresets as Record<string, unknown>)
    : {};
  const ignoreSource = parsed?.ignorePaths ?? parsed?.ignoredPaths ?? parsed?.ignore ?? [];
  const approvalPresets: ApprovalRules = {
    autoApproveReadOnlyShell: Boolean(presets.autoApproveReadOnlyShell),
    autoApproveWriteDirs: cleanStringArray(presets.autoApproveWriteDirs),
  };
  const subRaw = parsed && typeof parsed.subagents === 'object' && parsed.subagents !== null && !Array.isArray(parsed.subagents)
    ? (parsed.subagents as Record<string, unknown>)
    : null;
  const subagents = subRaw
    ? {
        ...(typeof subRaw.enabled === 'boolean' ? { enabled: subRaw.enabled } : {}),
        ...(subRaw.maxConcurrent !== undefined ? { maxConcurrent: clamp(Number(subRaw.maxConcurrent), 1, 3) } : {}),
        ...(subRaw.timeoutMs !== undefined ? { timeoutMs: clamp(Number(subRaw.timeoutMs), 5000, 600000) } : {}),
      }
    : undefined;
  const summary: ProjectConfigSummary = {
    hasAgentsMd: agentsMd !== null,
    hasSourceforgeJson: parsed !== null,
    testCommand: cleanCommand(commands.test ?? parsed?.testCommand),
    buildCommand: cleanCommand(commands.build ?? parsed?.buildCommand),
    lintCommand: cleanCommand(commands.lint ?? parsed?.lintCommand),
    ignorePaths: cleanStringArray(ignoreSource),
    approvalPresets,
    ...(subagents ? { subagents } : {}),
  };
  return { summary, agentsMd, sourceforgeJson: parsed };
}

export function loadIgnorePaths(workspace: Pick<Workspace, 'path'>): string[] {
  const raw = readSmall(join(workspace.path, '.sourceforge.json'), MAX_CONFIG_BYTES);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return cleanStringArray(parsed.ignorePaths ?? parsed.ignoredPaths ?? parsed.ignore ?? []);
  } catch {
    return [];
  }
}

export function summarizeProjectConfig(workspace: Pick<Workspace, 'path'>): ProjectConfigSummary {
  return loadProjectConfig(workspace).summary;
}

export function defaultApprovalRules(workspace: Pick<Workspace, 'path'> | null | undefined): ApprovalRules {
  if (!workspace) return { ...EMPTY_RULES, autoApproveWriteDirs: [] };
  const presets = loadProjectConfig(workspace).summary.approvalPresets;
  return { autoApproveReadOnlyShell: presets.autoApproveReadOnlyShell, autoApproveWriteDirs: [...presets.autoApproveWriteDirs] };
}
