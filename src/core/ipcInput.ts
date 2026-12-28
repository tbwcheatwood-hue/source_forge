import type { MemoryEntry } from '../shared/contracts';
import { isRecord } from './settings';

export function parseApprovalDecision(input: unknown): { approvalId: string; decision: 'approve' | 'deny'; rememberForSession?: boolean } | null {
  if (!isRecord(input)) return null;
  if (typeof input.approvalId !== 'string' || !input.approvalId.trim()) return null;
  if (input.decision !== 'approve' && input.decision !== 'deny') return null;
  return { approvalId: input.approvalId, decision: input.decision, ...(input.rememberForSession === true ? { rememberForSession: true } : {}) };
}

export function parseHunkDecisions(input: unknown): { patchId: string; path: string; decisions: ('accept' | 'reject')[] } | null {
  if (!isRecord(input)) return null;
  if (typeof input.patchId !== 'string' || !input.patchId.trim() || typeof input.path !== 'string' || !input.path.trim() || !Array.isArray(input.decisions)) return null;
  if (!input.decisions.every((d) => d === 'accept' || d === 'reject')) return null;
  return { patchId: input.patchId, path: input.path, decisions: input.decisions.slice() };
}

const MEMORY_KINDS: MemoryEntry['kind'][] = ['decision', 'pattern', 'command', 'fix', 'limitation', 'rule', 'note'];

export function parseMemoryKind(input: unknown): MemoryEntry['kind'] | null {
  return typeof input === 'string' && (MEMORY_KINDS as string[]).includes(input) ? input as MemoryEntry['kind'] : null;
}
