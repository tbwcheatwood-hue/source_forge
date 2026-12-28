import type { TaskDetail } from '../shared/contracts';
import { redactSecrets } from './util';

function fence(text: string, lang = ''): string {
  const safe = String(text ?? '').replace(/```/g, '``\\`');
  return `\`\`\`${lang}\n${safe}\n\`\`\``;
}

/** Build a readable, redacted Markdown record of one task. */
export function buildTaskExport(detail: TaskDetail): { filename: string; markdown: string } {
  const { task } = detail;
  const lines: string[] = [];
  lines.push(`# Source Forge task: ${task.goal.split('\n')[0].slice(0, 120)}`);
  lines.push('');
  lines.push(`- Task: \`${task.id}\``);
  lines.push(`- Project: \`${task.projectRoot}\``);
  lines.push(`- Mode: ${task.mode} · Agent mode: ${task.agentMode ?? 'act'}`);
  lines.push(`- Model: ${task.provider} / ${task.model}`);
  lines.push(`- State: ${task.state}`);
  lines.push(`- Verified: ${task.verified === null ? 'not verified' : task.verified ? 'yes' : 'no'}`);
  lines.push(`- Created: ${task.createdAt}`);
  lines.push(`- Updated: ${task.updatedAt}`);
  if (detail.verification) {
    lines.push(`- Verification gate: ${detail.verification.operation} (${detail.verification.status}, exit ${detail.verification.exitCode ?? '—'})${detail.verification.command ? ` — \`${detail.verification.command}\`` : ''} at ${detail.verification.checkedAt}`);
  }
  if (task.error) lines.push(`- Error: ${task.error.split('\n')[0]}`);
  lines.push('');

  if (detail.plan.length) {
    lines.push('## Plan');
    for (const step of detail.plan) lines.push(`- ${step}`);
    lines.push('');
  }

  if (detail.verification) {
    lines.push('## Verification output');
    lines.push(fence(detail.verification.output, 'text'));
    lines.push('');
  }

  lines.push('## Conversation');
  for (const m of detail.messages) {
    lines.push('');
    lines.push(`### ${m.role} · ${m.createdAt}`);
    lines.push('');
    lines.push(m.content);
  }
  lines.push('');

  if (detail.receipts.length) {
    lines.push('## Tool receipts');
    for (const r of detail.receipts) {
      lines.push('');
      lines.push(`### ${r.toolName} · ${r.status}${r.exitCode !== null ? ` · exit ${r.exitCode}` : ''} · ${r.startedAt}`);
      if (r.summary) lines.push(r.summary);
      if (r.argsJson) lines.push(fence(r.argsJson, 'json'));
      if (r.resultJson) lines.push(fence(r.resultJson.slice(0, 6000), 'json'));
      if (r.stdout) lines.push(fence(r.stdout.slice(-4000), 'text'));
      if (r.stderr && r.stderr !== r.stdout) lines.push(fence(r.stderr.slice(-4000), 'text'));
    }
    lines.push('');
  }

  if (detail.approvals.length) {
    lines.push('## Approvals and decisions');
    for (const a of detail.approvals) {
      lines.push(`- ${a.status} · ${a.kind} · ${a.toolName} · ${a.createdAt}${a.decidedAt ? ` → ${a.decidedAt}` : ''}`);
      lines.push(`  - ${a.summary}`);
      if (a.command) lines.push(`  - Command: \`${a.command}\``);
      for (const f of a.files) lines.push(`  - File: ${f.path} (${f.action})`);
    }
    lines.push('');
  }

  if (detail.patches.length) {
    lines.push('## Patches');
    for (const p of detail.patches) {
      lines.push(`- ${p.status}${p.stale ? ' (stale)' : ''} · ${p.title} · ${p.files.map((f) => f.path).join(', ')}`);
    }
    lines.push('');
  }

  if (detail.subagentRuns.length) {
    lines.push('## Subagent runs');
    for (const s of detail.subagentRuns) {
      lines.push(`- ${s.role} · ${s.status} · ${s.task.slice(0, 160)}${s.result?.summary ? ` — ${s.result.summary.slice(0, 240)}` : ''}`);
    }
    lines.push('');
  }

  const filename = `source-forge-task-${task.id.replace(/[^A-Za-z0-9._-]/g, '-')}.md`;
  return { filename, markdown: redactSecrets(lines.join('\n')) };
}
