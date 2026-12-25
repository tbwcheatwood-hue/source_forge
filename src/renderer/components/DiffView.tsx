import { useMemo } from 'react';
import { diffLines } from 'diff';

interface DiffLine {
  type: 'add' | 'del' | 'ctx' | 'meta';
  sign: string;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export function DiffView({ oldText, newText, emptyLabel = 'No textual content.' }: { oldText: string; newText: string; emptyLabel?: string }) {
  const lines = useMemo<DiffLine[]>(() => {
    const out: DiffLine[] = [];
    let oldNo = 1;
    let newNo = 1;
    for (const part of diffLines(oldText ?? '', newText ?? '')) {
      const raw = part.value.split('\n');
      if (raw.length && raw[raw.length - 1] === '') raw.pop();
      for (const text of raw) {
        if (part.added) out.push({ type: 'add', sign: '+', text, oldNo: null, newNo: newNo++ });
        else if (part.removed) out.push({ type: 'del', sign: '−', text, oldNo: oldNo++, newNo: null });
        else out.push({ type: 'ctx', sign: ' ', text, oldNo: oldNo++, newNo: newNo++ });
      }
    }
    return out;
  }, [oldText, newText]);

  if (!oldText && !newText) return <div className="diff-empty">{emptyLabel}</div>;
  const limit = 2600;
  const shown = lines.slice(0, limit);
  return (
    <div className="diff-view" role="table" aria-label="Text diff">
      {shown.map((line, i) => (
        <div key={i} className={`diff-line ${line.type}`} role="row">
          <span className="diff-ln old">{line.oldNo ?? ''}</span>
          <span className="diff-ln new">{line.newNo ?? ''}</span>
          <span className="diff-sign">{line.sign}</span>
          <span className="diff-text">{line.text || ' '}</span>
        </div>
      ))}
      {lines.length > limit && <div className="diff-more">Diff truncated for display: showing {limit} of {lines.length} lines.</div>}
    </div>
  );
}

export function UnifiedDiff({ text, emptyLabel = 'No diff available.' }: { text: string; emptyLabel?: string }) {
  if (!text.trim()) return <div className="diff-empty">{emptyLabel}</div>;
  const lines = text.split('\n');
  const limit = 2000;
  return (
    <div className="diff-view unified" role="region" aria-label="Unified diff">
      {lines.slice(0, limit).map((line, i) => {
        const type = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('@@') || line.startsWith('index ')
          ? 'meta'
          : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
        return <div key={i} className={`diff-line ${type}`}><span className="diff-text">{line || ' '}</span></div>;
      })}
      {lines.length > limit && <div className="diff-more">Diff truncated for display: showing {limit} of {lines.length} lines.</div>}
    </div>
  );
}
