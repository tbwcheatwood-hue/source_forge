import { useMemo } from 'react';
import { Check, X } from 'lucide-react';
import { computeDiff, type DiffHunk, type HunkDiffLine } from '../../shared/diffHunks';
import { languageForPath } from '../lib';

const KEYWORDS: Record<string, Set<string>> = {
  typescript: new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'interface', 'type', 'enum', 'import', 'from', 'export', 'default', 'async', 'await', 'new', 'throw', 'try', 'catch', 'finally', 'extends', 'implements', 'public', 'private', 'protected', 'static', 'readonly', 'true', 'false', 'null', 'undefined', 'as', 'in', 'of', 'switch', 'case', 'break', 'continue']),
  javascript: new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'import', 'from', 'export', 'default', 'async', 'await', 'new', 'throw', 'try', 'catch', 'finally', 'extends', 'true', 'false', 'null', 'undefined', 'as', 'in', 'of', 'switch', 'case', 'break', 'continue']),
  python: new Set(['def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'import', 'from', 'as', 'try', 'except', 'finally', 'with', 'lambda', 'yield', 'async', 'await', 'True', 'False', 'None', 'pass', 'raise', 'and', 'or', 'not', 'in', 'is']),
  rust: new Set(['fn', 'let', 'mut', 'pub', 'struct', 'enum', 'impl', 'trait', 'use', 'mod', 'match', 'if', 'else', 'for', 'while', 'loop', 'return', 'async', 'await', 'move', 'const', 'static', 'true', 'false', 'self', 'Self', 'Some', 'None', 'Ok', 'Err']),
  go: new Set(['func', 'package', 'import', 'var', 'const', 'type', 'struct', 'interface', 'if', 'else', 'for', 'range', 'return', 'go', 'defer', 'chan', 'select', 'switch', 'case', 'true', 'false', 'nil']),
  json: new Set(['true', 'false', 'null']),
  css: new Set(['@import', '@media', '@keyframes', 'important']),
};
KEYWORDS.typescript = KEYWORDS.typescript ?? KEYWORDS.javascript;

interface Token {
  text: string;
  cls: string;
}

function tokenizeLine(text: string, language: string): Token[] {
  const tokens: Token[] = [];
  const keywords = KEYWORDS[language];
  const hashComment = ['python', 'shell', 'yaml', 'ini', 'toml'].includes(language);
  const trimmed = text.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || (hashComment && trimmed.startsWith('#'))) {
    return [{ text, cls: 'tok-comment' }];
  }
  const pattern = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > last) tokens.push({ text: text.slice(last, match.index), cls: '' });
    const value = match[0];
    let cls = '';
    if (value.startsWith('"') || value.startsWith("'") || value.startsWith('`')) cls = 'tok-string';
    else if (/^\d/.test(value)) cls = 'tok-number';
    else if (keywords?.has(value)) cls = 'tok-keyword';
    else if (/^[A-Z]/.test(value)) cls = 'tok-type';
    tokens.push({ text: value, cls });
    last = match.index + value.length;
  }
  if (last < text.length) tokens.push({ text: text.slice(last), cls: '' });
  return tokens;
}

function Highlighted({ text, language }: { text: string; language: string }) {
  const tokens = useMemo(() => tokenizeLine(text, language), [text, language]);
  return (
    <>
      {tokens.map((t, i) => (t.cls ? <span key={i} className={t.cls}>{t.text}</span> : <span key={i}>{t.text}</span>))}
    </>
  );
}

function HunkLineRow({ line, language }: { line: HunkDiffLine; language: string }) {
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
  return (
    <div className={`diff-line ${line.type}`} role="row">
      <span className="diff-ln old">{line.oldNo ?? ''}</span>
      <span className="diff-ln new">{line.newNo ?? ''}</span>
      <span className="diff-sign">{sign}</span>
      <span className="diff-text"><Highlighted text={line.text || ' '} language={language} /></span>
    </div>
  );
}

const MAX_HUNK_LINES = 1200;

export interface HunkActions {
  decisions: Record<number, 'accept' | 'reject' | undefined>;
  onDecision: (hunkIndex: number, decision: 'accept' | 'reject') => void;
  busy?: boolean;
}

export function DiffView({
  oldText,
  newText,
  emptyLabel = 'No textual content.',
  path,
  hunkActions,
}: {
  oldText: string;
  newText: string;
  emptyLabel?: string;
  path?: string;
  hunkActions?: HunkActions;
}) {
  const computed = useMemo(() => computeDiff(oldText ?? '', newText ?? ''), [oldText, newText]);
  const language = path ? languageForPath(path) : 'typescript';
  if (!oldText && !newText) return <div className="diff-empty">{emptyLabel}</div>;
  if (!computed.hunks.length) return <div className="diff-empty">No textual changes.</div>;
  return (
    <div className="diff-view hunked" role="table" aria-label="Text diff">
      {computed.hunks.map((hunk: DiffHunk) => {
        const decision = hunkActions?.decisions[hunk.index];
        return (
          <div key={hunk.index} className={`diff-hunk ${decision === 'reject' ? 'rejected' : decision === 'accept' ? 'accepted' : ''}`}>
            <div className="diff-hunk-head">
              <span className="diff-hunk-header mono">{hunk.header}</span>
              {hunkActions && (
                <span className="diff-hunk-actions">
                  <button
                    type="button"
                    className={`hunk-btn accept ${decision === 'accept' ? 'active' : ''}`}
                    disabled={hunkActions.busy}
                    title="Keep this hunk's new lines"
                    onClick={() => hunkActions.onDecision(hunk.index, 'accept')}
                  ><Check size={12} /> Accept</button>
                  <button
                    type="button"
                    className={`hunk-btn reject ${decision === 'reject' ? 'active' : ''}`}
                    disabled={hunkActions.busy}
                    title="Restore the old lines for this hunk"
                    onClick={() => hunkActions.onDecision(hunk.index, 'reject')}
                  ><X size={12} /> Reject</button>
                </span>
              )}
            </div>
            {hunk.lines.slice(0, MAX_HUNK_LINES).map((line, i) => <HunkLineRow key={i} line={line} language={language} />)}
            {hunk.lines.length > MAX_HUNK_LINES && (
              <div className="diff-more">Hunk truncated for display: showing {MAX_HUNK_LINES} of {hunk.lines.length} lines.</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function UnifiedDiff({ text, emptyLabel = 'No diff available.', path }: { text: string; emptyLabel?: string; path?: string }) {
  const language = path ? languageForPath(path) : 'typescript';
  if (!text.trim()) return <div className="diff-empty">{emptyLabel}</div>;
  const lines = text.split('\n');
  const limit = 2000;
  const shown = lines.slice(0, limit);
  return (
    <div className="diff-view unified" role="region" aria-label="Unified diff">
      {shown.map((line, i) => {
        const isMeta = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('@@') || line.startsWith('index ');
        const type = isMeta ? 'meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
        const body = type === 'add' || type === 'del' || type === 'ctx' ? line.slice(type === 'ctx' ? 0 : 1) : line;
        return (
          <div key={i} className={`diff-line ${type}`}>
            {type === 'meta'
              ? <span className="diff-text">{line || ' '}</span>
              : (
                <>
                  <span className="diff-sign">{type === 'add' ? '+' : type === 'del' ? '−' : ' '}</span>
                  <span className="diff-text"><Highlighted text={body || ' '} language={language} /></span>
                </>
              )}
          </div>
        );
      })}
      {lines.length > limit && <div className="diff-more">Diff truncated for display: showing {limit} of {lines.length} lines.</div>}
    </div>
  );
}
