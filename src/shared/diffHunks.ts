import { diffLines } from 'diff';

export interface HunkDiffLine {
  type: 'add' | 'del' | 'ctx';
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export interface DiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: HunkDiffLine[];
  /** Index into the full diff line array for each hunk line. */
  lineIndices: number[];
}

export interface ComputedDiff {
  lines: HunkDiffLine[];
  hunks: DiffHunk[];
  /** For every full-diff line, the hunk index it belongs to or -1. */
  hunkOfLine: number[];
}

function splitLines(value: string): string[] {
  const raw = value.split('\n');
  if (raw.length && raw[raw.length - 1] === '') raw.pop();
  return raw;
}

/** Split text into lines while preserving a trailing newline flag. */
function lineArrays(text: string): { lines: string[]; trailingNewline: boolean } {
  const trailingNewline = text.endsWith('\n');
  return { lines: splitLines(text), trailingNewline };
}

export function computeDiff(oldText: string, newText: string, context = 3): ComputedDiff {
  const lines: HunkDiffLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  for (const part of diffLines(oldText ?? '', newText ?? '')) {
    const raw = splitLines(part.value);
    if (!raw.length && part.value === '') continue;
    for (const text of raw) {
      if (part.added) lines.push({ type: 'add', text, oldNo: null, newNo: newNo++ });
      else if (part.removed) lines.push({ type: 'del', text, oldNo: oldNo++, newNo: null });
      else lines.push({ type: 'ctx', text, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  // Locate contiguous change blocks and merge blocks separated by <= 2*context context lines.
  const changePositions: number[] = [];
  for (let i = 0; i < lines.length; i++) if (lines[i].type !== 'ctx') changePositions.push(i);
  const ranges: { start: number; end: number }[] = [];
  for (const pos of changePositions) {
    const start = Math.max(0, pos - context);
    const end = Math.min(lines.length - 1, pos + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  const hunks: DiffHunk[] = [];
  const hunkOfLine = new Array<number>(lines.length).fill(-1);
  ranges.forEach((range, index) => {
    const hunkLines: HunkDiffLine[] = [];
    const lineIndices: number[] = [];
    for (let i = range.start; i <= range.end; i++) {
      hunkLines.push(lines[i]);
      lineIndices.push(i);
      hunkOfLine[i] = index;
    }
    const oldLinesInHunk = hunkLines.filter((l) => l.oldNo !== null);
    const newLinesInHunk = hunkLines.filter((l) => l.newNo !== null);
    const oldStart = oldLinesInHunk.length ? oldLinesInHunk[0].oldNo! : (lines.slice(0, range.start).filter((l) => l.oldNo !== null).length + 1);
    const newStart = newLinesInHunk.length ? newLinesInHunk[0].newNo! : (lines.slice(0, range.start).filter((l) => l.newNo !== null).length + 1);
    const oldCount = oldLinesInHunk.length;
    const newCount = newLinesInHunk.length;
    hunks.push({
      index,
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: hunkLines,
      lineIndices,
    });
  });
  return { lines, hunks, hunkOfLine };
}

/**
 * Build merged content from old/new text using per-hunk decisions.
 * Accepting keeps the hunk's new lines; rejecting restores the hunk's old lines.
 */
export function applyHunkDecisions(oldText: string, newText: string, decisions: ('accept' | 'reject')[]): string {
  const { lines, hunkOfLine } = computeDiff(oldText, newText);
  const oldArr = lineArrays(oldText);
  const newArr = lineArrays(newText);
  let oldIdx = 0;
  let newIdx = 0;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.type === 'ctx') {
      out.push(oldArr.lines[oldIdx] ?? newArr.lines[newIdx] ?? '');
      oldIdx += 1;
      newIdx += 1;
      continue;
    }
    const hunkIndex = hunkOfLine[i];
    const decision = hunkIndex >= 0 ? (decisions[hunkIndex] ?? 'accept') : 'accept';
    if (line.type === 'del') {
      const oldLine = oldArr.lines[oldIdx] ?? line.text;
      oldIdx += 1;
      if (decision === 'reject') out.push(oldLine);
    } else {
      const newLine = newArr.lines[newIdx] ?? line.text;
      newIdx += 1;
      if (decision !== 'reject') out.push(newLine);
    }
  }
  const body = out.join('\n');
  return body + (body.length ? '\n' : '');
}
