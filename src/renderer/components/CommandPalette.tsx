import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Command, FileCode2, History, ListChecks, Cpu, ShieldCheck, SquareTerminal, Wifi,
} from 'lucide-react';
import type { Controller } from '../state/useController';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void | Promise<void>;
}

function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t === q) return 1000;
  if (t.startsWith(q)) return 800 - t.length;
  const idx = t.indexOf(q);
  if (idx >= 0) return 500 - idx - t.length * 0.1;
  // subsequence match
  let qi = 0;
  let gaps = 0;
  let last = -1;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      if (last >= 0 && i - last > 2) gaps += 1;
      last = i;
      qi += 1;
    }
  }
  if (qi === q.length) return 200 - gaps * 10 - t.length * 0.1;
  return -1;
}

export function CommandPalette({ ctrl, onClose }: { ctrl: Controller; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const { settings, workspace, tree, detail, models, currentProvider, currentModel, approvalRules, runningTask } = ctrl;
  const { setTab, setSettingsOpen, setSettingsTab } = ctrl.setters;
  const { selectModel, setProvider, openFile, compactTask, rewindTask, retryBridge, refreshProvider, updateSettings, updateApprovalRules, toast } = ctrl.actions;

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];
    out.push({ id: 'provider:lmstudio', group: 'Provider', label: 'Switch provider to LM Studio', run: () => setProvider('lmstudio') });
    out.push({ id: 'provider:temuborg', group: 'Provider', label: 'Switch provider to Temu Borg', run: () => setProvider('temuborg') });
    for (const m of models[currentProvider] ?? []) {
      out.push({
        id: `model:${m.id}`, group: 'Model', label: `Switch model to ${m.id}`, hint: m.id === currentModel ? 'current' : m.state ?? undefined,
        keywords: `${m.id} ${m.state ?? ''}`, run: () => selectModel(currentProvider, m.id),
      });
    }
    if (workspace) {
      for (const f of tree.filter((t) => t.type === 'file').slice(0, 400)) {
        out.push({
          id: `file:${f.path}`, group: 'File', label: `Open file: ${f.path}`, hint: f.path,
          run: () => openFile(f.path, { switchTab: true }),
        });
      }
    }
    out.push({
      id: 'task:compact', group: 'Conversation', label: 'Compact conversation now',
      hint: runningTask ? 'stop the task first' : undefined,
      keywords: 'context summary trim',
      run: async () => {
        if (!detail) { toast('info', 'No active task to compact.'); return; }
        await compactTask();
      },
    });
    const checkpoints = detail?.turnCheckpoints ?? [];
    const lastCheckpoint = checkpoints.length ? checkpoints.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] : null;
    out.push({
      id: 'task:rewind', group: 'Conversation', label: 'Rewind to last checkpoint',
      hint: lastCheckpoint ? lastCheckpoint.label : 'no checkpoint yet',
      keywords: 'restore undo revert files turn',
      run: async () => {
        if (!lastCheckpoint) { toast('info', 'No pre-turn checkpoint exists yet.'); return; }
        await rewindTask(lastCheckpoint.turnId);
      },
    });
    out.push({ id: 'panel:preview', group: 'Panels', label: 'Toggle Preview panel', run: () => setTab('preview') });
    out.push({ id: 'panel:terminal', group: 'Panels', label: 'Toggle Terminal panel', run: () => setTab('terminal') });
    out.push({ id: 'panel:changes', group: 'Panels', label: 'Toggle Changes panel', run: () => setTab('changes') });
    out.push({ id: 'panel:code', group: 'Panels', label: 'Toggle Code panel', run: () => setTab('code') });
    out.push({ id: 'bridge:reconnect', group: 'Connections', label: 'Reconnect Tim\'s MCP Bridge', hint: workspace ? undefined : 'open a project first', keywords: 'mcp server', run: () => retryBridge() });
    out.push({ id: 'bridge:settings', group: 'Connections', label: 'Open MCP Bridge settings', run: () => { setSettingsTab('bridge'); setSettingsOpen(true); } });
    out.push({ id: 'provider:reconnect', group: 'Connections', label: 'Reconnect inference provider', keywords: 'health refresh status', run: () => refreshProvider(currentProvider, currentModel) });
    out.push({
      id: 'bridge:write', group: 'Connections', label: settings.bridge.writeEnabled ? 'Turn Bridge write access off' : 'Turn Bridge write access on',
      hint: settings.bridge.writeEnabled ? 'currently on' : 'currently off',
      run: async () => { await updateSettings({ bridge: { writeEnabled: !settings.bridge.writeEnabled } }); },
    });
    out.push({
      id: 'rules:shell', group: 'Approval presets', label: approvalRules?.autoApproveReadOnlyShell ? 'Turn off auto-approve read-only shell' : 'Turn on auto-approve read-only shell',
      hint: approvalRules?.autoApproveReadOnlyShell ? 'on' : 'off',
      run: async () => { await updateApprovalRules({ autoApproveReadOnlyShell: !(approvalRules?.autoApproveReadOnlyShell ?? false) }); },
    });
    const subagentSettings = settings.subagents ?? { enabled: false, maxConcurrent: 1, timeoutMs: 90000 };
    out.push({
      id: 'subagents:toggle', group: 'Subagents', label: subagentSettings.enabled ? 'Turn subagents off' : 'Turn subagents on',
      hint: subagentSettings.enabled ? 'on' : 'off', keywords: 'scout verifier read-only helper',
      run: async () => { await updateSettings({ subagents: { ...subagentSettings, enabled: !subagentSettings.enabled } }); },
    });
    out.push({
      id: 'subagents:concurrency', group: 'Subagents', label: `Cycle max concurrent subagents (current ${subagentSettings.maxConcurrent})`,
      hint: subagentSettings.maxConcurrent >= 3 ? 'max 3' : `next ${subagentSettings.maxConcurrent + 1}`,
      keywords: 'parallel limit serial queue kv cache',
      run: async () => {
        const next = subagentSettings.maxConcurrent >= 3 ? 1 : subagentSettings.maxConcurrent + 1;
        await updateSettings({ subagents: { ...subagentSettings, maxConcurrent: next } });
        toast('info', `Max concurrent subagents set to ${next}.`);
      },
    });
    for (const dir of ['src', 'tests', 'test', 'lib']) {
      const on = (approvalRules?.autoApproveWriteDirs ?? []).includes(dir);
      out.push({
        id: `rules:dir:${dir}`, group: 'Approval presets', label: on ? `Remove auto-approve writes in ${dir}/` : `Auto-approve writes in ${dir}/`,
        hint: on ? 'on' : 'off',
        run: async () => {
          const current = approvalRules?.autoApproveWriteDirs ?? [];
          const next = on ? current.filter((d) => d !== dir) : [...current, dir];
          await updateApprovalRules({ autoApproveWriteDirs: next });
        },
      });
    }
    return out;
  }, [settings.bridge.writeEnabled, settings.subagents, workspace, tree, detail, models, currentProvider, currentModel, approvalRules, runningTask, setProvider, selectModel, openFile, compactTask, rewindTask, retryBridge, refreshProvider, updateSettings, updateApprovalRules, setTab, setSettingsOpen, setSettingsTab, toast]);

  const filtered = useMemo(() => {
    const scored = items
      .map((item) => ({ item, score: Math.max(fuzzyScore(query, `${item.label} ${item.hint ?? ''}`), fuzzyScore(query, item.keywords ?? '')) }))
      .filter((s) => s.score >= 0);
    if (!query.trim()) return items;
    return scored.sort((a, b) => b.score - a.score).map((s) => s.item);
  }, [items, query]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const invoke = async (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    try {
      await item.run();
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => Math.min(filtered.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      void invoke(filtered[index]);
    }
  };

  const groupIcon = (group: string) => {
    if (group === 'Provider' || group === 'Model') return <Cpu size={14} />;
    if (group === 'File') return <FileCode2 size={14} />;
    if (group === 'Conversation') return group === 'Conversation' && query ? <History size={14} /> : <ListChecks size={14} />;
    if (group === 'Panels') return <SquareTerminal size={14} />;
    if (group === 'Connections') return <Wifi size={14} />;
    return <ShieldCheck size={14} />;
  };

  let lastGroup = '';
  return (
    <div className="palette-backdrop" role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" onKeyDown={onKeyDown}>
        <div className="palette-input-row">
          <Command size={16} className="palette-icon" />
          <input
            ref={inputRef}
            className="palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Type a command, model, file, or action…"
            spellCheck={false}
            aria-label="Command palette search"
          />
          <kbd className="palette-kbd">Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {filtered.length === 0 && <div className="palette-empty">No commands match “{query}”.</div>}
          {filtered.map((item, i) => {
            const showGroup = item.group !== lastGroup;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {showGroup && <div className="palette-group">{item.group}</div>}
                <button
                  type="button"
                  data-index={i}
                  role="option"
                  aria-selected={i === index}
                  className={`palette-item ${i === index ? 'active' : ''}`}
                  onMouseEnter={() => setIndex(i)}
                  onClick={() => void invoke(item)}
                >
                  <span className="palette-item-icon">{groupIcon(item.group)}</span>
                  <span className="palette-item-label">{item.label}</span>
                  {item.hint && <span className="palette-item-hint">{item.hint}</span>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
          <span><kbd>Enter</kbd> run</span>
          <span><kbd>Ctrl K</kbd> toggle</span>
        </div>
      </div>
    </div>
  );
}

