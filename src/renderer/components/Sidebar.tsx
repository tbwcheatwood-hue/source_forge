import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Circle, Clock3, FileCode2, FilePlus2, FileText, Folder, FolderGit2, FolderOpen, FolderPlus,
  GitBranch, GitCompareArrows, History, LoaderCircle, Lock, LockOpen, Pencil, Plus, Search, Settings, Terminal as TerminalIcon, Trash2, X, XCircle, FolderKanban,
} from 'lucide-react';
import type { SearchResult, SymbolResult, TaskSearchResult, TaskState, TreeEntry } from '../../shared/contracts';
import { basename, cleanError, dirname, evidenceChecklist, relativeTime, truncate } from '../lib';
import type { Controller } from '../state/useController';
import { useDialogFocus } from './useDialogFocus';

export function Rail({ ctrl, sidebarCollapsed, onToggleSidebar, onQuickSearch }: { ctrl: Controller; sidebarCollapsed: boolean; onToggleSidebar: () => void; onQuickSearch: () => void }) {
  const { tab, workspace } = ctrl;
  const { setTab, setSettingsOpen, setSettingsTab } = ctrl.setters;
  return (
    <nav className="rail" aria-label="Primary">
      <button type="button" className="rail-btn active" title="Workspace" onClick={() => { if (sidebarCollapsed) onToggleSidebar(); }}>
        <FolderKanban size={21} />
      </button>
      <button type="button" className="rail-btn" title="Search files and symbols" onClick={onQuickSearch} disabled={!workspace}>
        <Search size={20} />
      </button>
      <button type="button" className={`rail-btn ${tab === 'changes' ? 'current' : ''}`} title="Changes" onClick={() => setTab('changes')} disabled={!workspace}>
        <GitCompareArrows size={20} />
      </button>
      <button type="button" className={`rail-btn ${tab === 'terminal' ? 'current' : ''}`} title="Terminal" onClick={() => setTab('terminal')} disabled={!workspace}>
        <TerminalIcon size={20} />
      </button>
      <div className="rail-spacer" />
      <button type="button" className="rail-btn" title="Settings" onClick={() => { setSettingsTab('models'); setSettingsOpen(true); }}>
        <Settings size={20} />
      </button>
      <button type="button" className="rail-btn rail-collapse" title={sidebarCollapsed ? 'Show workspace panel' : 'Collapse workspace panel'} onClick={onToggleSidebar}>
        {sidebarCollapsed ? <ChevronRight size={20} /> : <ChevronLeft size={20} />}
      </button>
    </nav>
  );
}

interface FilePromptState {
  mode: 'newFile' | 'newFolder' | 'rename';
  value: string;
  title: string;
}

function stateDotClass(state: TaskState): string {
  if (state === 'completed') return 'ok';
  if (state === 'failed' || state === 'outcome_unknown') return 'err';
  if (state === 'paused' || state === 'cancelled') return 'warn';
  if (state === 'waiting_for_approval') return 'wait';
  if (state === 'ready') return 'idle';
  return 'run';
}

function fileIcon(path: string) {
  const name = basename(path).toLowerCase();
  const ext = name.split('.').pop() ?? '';
  if (['ts', 'tsx'].includes(ext)) return <FileCode2 size={14} className="ficon ts" />;
  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) return <FileCode2 size={14} className="ficon js" />;
  if (ext === 'json') return <FileText size={14} className="ficon json" />;
  if (['css', 'scss', 'html'].includes(ext)) return <FileText size={14} className="ficon css" />;
  if (['py'].includes(ext)) return <FileCode2 size={14} className="ficon py" />;
  if (['rs'].includes(ext)) return <FileCode2 size={14} className="ficon rs" />;
  if (['md', 'txt'].includes(ext)) return <FileText size={14} className="ficon md" />;
  return <FileText size={14} className="ficon" />;
}

export function WorkspaceSidebar({ ctrl, focusSignal }: { ctrl: Controller; focusSignal: number }) {
  const { workspace, workspaces, tree, gitStatus, detail, tasks, activeTaskId, activeFile, lockedFiles, proposals } = ctrl;
  const { setTab, setNewProjectOpen, setActiveFile } = ctrl.setters;
  const { openProject, openWorkspaceByPath, closeProject, openFile, selectTask, newTask, removeTask, createEntry, renameEntry, deleteEntry, refreshWorkspaceTree, toggleLock, acceptProposal, dismissProposal } = ctrl.actions;
  const [fileMenu, setFileMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const [projectMenu, setProjectMenu] = useState(false);
  const [query, setQuery] = useState('');
  const [searchMode, setSearchMode] = useState<'text' | 'symbols'>('text');
  const [textResults, setTextResults] = useState<SearchResult[]>([]);
  const [symbolResults, setSymbolResults] = useState<SymbolResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [taskQuery, setTaskQuery] = useState('');
  const [taskResults, setTaskResults] = useState<TaskSearchResult[]>([]);
  const [searchingTasks, setSearchingTasks] = useState(false);
  const [prompt, setPrompt] = useState<FilePromptState | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const promptInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const api = ctrl.api;
  const toast = ctrl.actions.toast;
  const promptDialogRef = useDialogFocus<HTMLDivElement>(() => setPrompt(null), prompt !== null);

  useEffect(() => {
    if (focusSignal > 0) {
      searchInput.current?.focus();
      searchInput.current?.select();
    }
  }, [focusSignal]);

  useEffect(() => {
    if (!projectMenu) return;
    const close = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) setProjectMenu(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [projectMenu]);

  useEffect(() => {
    setCollapsed(new Set());
    setQuery('');
    setTextResults([]);
    setSymbolResults([]);
    setTaskQuery('');
    setTaskResults([]);
    setFileMenu(null);
  }, [workspace?.id]);

  useEffect(() => {
    const q = taskQuery.trim();
    if (!workspace || q.length < 2) {
      setTaskResults([]);
      setSearchingTasks(false);
      return;
    }
    let cancelled = false;
    setSearchingTasks(true);
    const timer = window.setTimeout(async () => {
      try {
        const results = await api.tasks.search(workspace.id, q);
        if (!cancelled) setTaskResults(results);
      } catch (err) {
        if (!cancelled) toast('error', cleanError(err));
      } finally {
        if (!cancelled) setSearchingTasks(false);
      }
    }, 240);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [taskQuery, workspace, api, toast]);

  useEffect(() => {
    if (!fileMenu) return;
    const close = () => setFileMenu(null);
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('blur', close); };
  }, [fileMenu]);

  useEffect(() => {
    if (prompt) {
      setPromptError(null);
      window.setTimeout(() => { promptInput.current?.focus(); promptInput.current?.select(); }, 20);
    }
  }, [prompt]);

  useEffect(() => {
    const q = query.trim();
    if (!workspace || q.length < 2) {
      setTextResults([]);
      setSymbolResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        if (searchMode === 'text') {
          const results = await api.files.search(workspace.id, q);
          if (!cancelled) setTextResults(results);
        } else {
          const results = await api.files.symbols(workspace.id, q);
          if (!cancelled) setSymbolResults(results);
        }
      } catch (err) {
        if (!cancelled) toast('error', cleanError(err));
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 260);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [query, searchMode, workspace, api, toast]);

  const visibleTree = useMemo(() => {
    const hiddenPrefixes: string[] = [];
    const rows: TreeEntry[] = [];
    for (const entry of tree) {
      if (hiddenPrefixes.some((p) => entry.path.startsWith(`${p}/`))) continue;
      rows.push(entry);
      if (entry.type === 'directory' && collapsed.has(entry.path)) hiddenPrefixes.push(entry.path);
    }
    return rows;
  }, [tree, collapsed]);

  const checklist = useMemo(() => evidenceChecklist(detail), [detail]);
  const doneCount = checklist.filter((c) => c.state === 'done').length;
  const branchLabel = gitStatus?.available ? gitStatus.branch ?? 'detached' : null;
  const changedCount = gitStatus?.available ? gitStatus.files.length : 0;

  const toggleDir = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const submitPrompt = async () => {
    if (!prompt) return;
    const value = prompt.value.trim();
    if (!value) {
      setPromptError('Enter a path.');
      return;
    }
    try {
      if (prompt.mode === 'newFile') await createEntry(value, 'file');
      else if (prompt.mode === 'newFolder') await createEntry(value, 'directory');
      else if (prompt.mode === 'rename' && activeFile) await renameEntry(activeFile, value);
      setPrompt(null);
    } catch (err) {
      setPromptError(cleanError(err));
    }
  };

  const openPrompt = (mode: FilePromptState['mode']) => {
    if (mode === 'rename') {
      if (!activeFile) return;
      setPrompt({ mode, value: activeFile, title: 'Rename file' });
    } else if (mode === 'newFile') {
      const folder = activeFile ? dirname(activeFile) : '';
      setPrompt({ mode, value: folder ? `${folder}/` : '', title: 'New file' });
    } else {
      setPrompt({ mode, value: '', title: 'New folder' });
    }
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <div className="sidebar-title-row">
          <h2>Workspace</h2>
          <button type="button" className="icon-btn small" title="Refresh file tree and Git status" onClick={() => void refreshWorkspaceTree()} disabled={!workspace}>
            <LoaderCircle size={14} />
          </button>
        </div>
        <div className="project-switch" ref={projectMenuRef}>
          <button type="button" className="project-btn" onClick={() => setProjectMenu((v) => !v)} disabled={!workspace && workspaces.length === 0}>
            <span className="project-leaf"><FolderGit2 size={15} /></span>
            <span className="project-name">{workspace ? workspace.name : 'No project open'}</span>
            <ChevronDown size={15} />
          </button>
          {projectMenu && (
            <div className="dropdown project-menu">
              <div className="dropdown-label">Recent projects</div>
              {workspaces.length === 0 && <div className="menu-empty">No recent projects yet.</div>}
              {workspaces.map((w) => (
                <button key={w.id} type="button" className={`dropdown-item ${workspace?.id === w.id ? 'active' : ''}`} onClick={() => { setProjectMenu(false); if (workspace?.id !== w.id) void openWorkspaceByPath(w.path); }}>
                  <span className="dropdown-item-main"><span className="dropdown-item-title">{w.name}</span><span className="dropdown-item-sub">{w.path}</span></span>
                  {workspace?.id === w.id && <CheckCircle2 size={14} className="ok-text" />}
                </button>
              ))}
              <div className="dropdown-sep" />
              <button type="button" className="dropdown-item" onClick={() => { setProjectMenu(false); void openProject(); }}><FolderOpen size={15} /> Open project folder…</button>
              <button type="button" className="dropdown-item" onClick={() => { setProjectMenu(false); setNewProjectOpen(true); }}><Plus size={15} /> New project…</button>
              {workspace && <button type="button" className="dropdown-item" onClick={() => { setProjectMenu(false); void closeProject(); }}><X size={15} /> Close project</button>}
            </div>
          )}
        </div>
      </div>

      {workspace ? (
        <div className="sidebar-scroll">
          <div className="search-box">
            <Search size={14} className="search-icon" />
            <input
              ref={searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search files and symbols"
              aria-label="Search files and symbols"
              spellCheck={false}
            />
            {query && <button type="button" className="search-clear" onClick={() => setQuery('')} title="Clear search"><X size={13} /></button>}
          </div>
          <div className="search-modes">
            <button type="button" className={searchMode === 'text' ? 'active' : ''} onClick={() => setSearchMode('text')}>Text</button>
            <button type="button" className={searchMode === 'symbols' ? 'active' : ''} onClick={() => setSearchMode('symbols')}>Symbols</button>
          </div>

          {query.trim().length >= 2 ? (
            <div className="results-panel">
              <div className="section-label">
                {searching ? 'Searching…' : searchMode === 'text' ? `${textResults.length} matches` : `${symbolResults.length} symbols`}
              </div>
              {searchMode === 'text' && textResults.map((r, i) => (
                <button key={`${r.path}:${r.line}:${i}`} type="button" className="result-row" onClick={() => void openFile(r.path, { line: r.line })}>
                  <span className="result-head"><span className="result-file">{basename(r.path)}</span><span className="result-pos">{r.path}:{r.line}</span></span>
                  <span className="result-preview">{truncate(r.preview, 90)}</span>
                </button>
              ))}
              {searchMode === 'symbols' && symbolResults.map((r, i) => (
                <button key={`${r.path}:${r.line}:${i}`} type="button" className="result-row" onClick={() => void openFile(r.path, { line: r.line })}>
                  <span className="result-head"><span className="result-file">{r.name}</span><span className="result-pos">{r.kind} · {r.path}:{r.line}</span></span>
                </button>
              ))}
              {!searching && ((searchMode === 'text' && textResults.length === 0) || (searchMode === 'symbols' && symbolResults.length === 0)) && (
                <div className="menu-empty">No {searchMode === 'text' ? 'text matches' : 'symbols'} in project files.</div>
              )}
            </div>
          ) : (
            <>
              <div className="tree-toolbar">
                <span className="section-label">Files</span>
                <div className="tree-actions">
                  <button type="button" className="icon-btn small" title="New file" onClick={() => openPrompt('newFile')}><FilePlus2 size={15} /></button>
                  <button type="button" className="icon-btn small" title="New folder" onClick={() => openPrompt('newFolder')}><FolderPlus size={15} /></button>
                  <button type="button" className="icon-btn small" title={activeFile ? `Rename ${activeFile}` : 'Open a file to rename it'} onClick={() => openPrompt('rename')} disabled={!activeFile}><Pencil size={14} /></button>
                  <button type="button" className="icon-btn small" title={activeFile ? `Delete ${activeFile}` : 'Open a file to delete it'} onClick={() => activeFile && void deleteEntry(activeFile)} disabled={!activeFile}><Trash2 size={14} /></button>
                </div>
              </div>
              <div className="tree" role="tree" aria-label="Project files">
                {visibleTree.map((entry) => {
                  const isDir = entry.type === 'directory';
                  const isActive = !isDir && entry.path === activeFile;
                  const isCollapsed = collapsed.has(entry.path);
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      role="treeitem"
                      aria-expanded={isDir ? !isCollapsed : undefined}
                      className={`tree-row ${isActive ? 'active' : ''}`}
                      style={{ paddingLeft: 8 + entry.depth * 14 }}
                      onClick={() => { if (isDir) toggleDir(entry.path); else void openFile(entry.path); }}
                      onContextMenu={(e) => { if (isDir) return; e.preventDefault(); setFileMenu({ path: entry.path, x: e.clientX, y: e.clientY }); }}
                      title={entry.path}
                    >
                      {isDir ? (
                        <>
                          <span className="tree-twisty">{isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</span>
                          {isCollapsed ? <Folder size={14} className="ficon dir" /> : <FolderOpen size={14} className="ficon dir" />}
                        </>
                      ) : (
                        <>
                          <span className="tree-twisty" />
                          {fileIcon(entry.path)}
                        </>
                      )}
                      <span className="tree-name">{entry.name}</span>
                      {!isDir && lockedFiles.includes(entry.path) && <span className="tree-lock" title="Locked: agent edits are blocked"><Lock size={11} /></span>}
                      {isActive && ctrl.openTabs.find((t) => t.path === activeFile)?.dirty && <span className="dirty-dot" title="Unsaved changes" />}
                    </button>
                  );
                })}
                {tree.length === 0 && (
                  <div className="tree-empty">
                    <p>This project folder is empty.</p>
                    <button type="button" className="btn btn-small btn-secondary" onClick={() => openPrompt('newFile')}><FilePlus2 size={14} /> Create a file</button>
                  </div>
                )}
              </div>
            </>
          )}

          <div className="side-section git-section">
            {workspace.projectConfig && (workspace.projectConfig.hasAgentsMd || workspace.projectConfig.hasSourceforgeJson) && (
              <div className="project-config-line" title={[
                workspace.projectConfig.hasAgentsMd ? 'AGENTS.md is auto-loaded into the agent prompt' : '',
                workspace.projectConfig.hasSourceforgeJson ? '.sourceforge.json supplies commands, ignored paths and approval presets' : '',
                workspace.projectConfig.testCommand ? `Test: ${workspace.projectConfig.testCommand}` : '',
                workspace.projectConfig.buildCommand ? `Build: ${workspace.projectConfig.buildCommand}` : '',
              ].filter(Boolean).join(' · ')}>
                {workspace.projectConfig.hasAgentsMd && <span className="mini-tag good">AGENTS.md</span>}
                {workspace.projectConfig.hasSourceforgeJson && <span className="mini-tag">.sourceforge.json</span>}
                {workspace.projectConfig.approvalPresets.autoApproveWriteDirs.length > 0 && <span className="mini-tag">auto {workspace.projectConfig.approvalPresets.autoApproveWriteDirs.join(', ')}</span>}
              </div>
            )}
            {gitStatus?.available ? (
              <button type="button" className="git-line" onClick={() => setTab('changes')} title="Open Changes">
                <GitBranch size={14} />
                <span className="git-branch">{branchLabel}</span>
                <span className={`git-count ${changedCount ? 'has-changes' : ''}`}>{changedCount} change{changedCount === 1 ? '' : 's'}</span>
                {(gitStatus.ahead > 0 || gitStatus.behind > 0) && <span className="git-ahead">↑{gitStatus.ahead} ↓{gitStatus.behind}</span>}
              </button>
            ) : (
              <div className="git-line muted"><GitBranch size={14} /><span>No Git repository</span></div>
            )}
          </div>

          <div className="side-section">
            <div className="section-head-row">
              <span className="section-label">Task checklist</span>
              <span className="section-count">{checklist.length ? `${doneCount} of ${checklist.length}` : '—'}</span>
            </div>
            {checklist.length > 0 && <div className="progress-track"><div className="progress-fill" style={{ width: `${checklist.length ? Math.round((doneCount / checklist.length) * 100) : 0}%` }} /></div>}
            {detail ? (
              <div className="checklist">
                {checklist.map((item, i) => (
                  <div key={i} className={`check-item ${item.state}`}>
                    {item.state === 'done' ? <CheckCircle2 size={17} /> : item.state === 'failed' ? <XCircle size={17} /> : item.state === 'active' ? <LoaderCircle size={17} className="spin" /> : <Circle size={17} />}
                    <div><div className="check-label">{item.label}</div><div className="check-detail">{item.detail}</div></div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="side-hint">Send a task in the conversation. Checklist items appear only from recorded evidence.</div>
            )}
          </div>

          <div className="side-section tasks-history">
            <div className="section-head-row">
              <span className="section-label">Task history</span>
              <button type="button" className="text-btn" onClick={newTask}><Plus size={13} /> New task</button>
            </div>
            <div className="search-box compact">
              <Search size={12} className="search-icon" />
              <input
                value={taskQuery}
                onChange={(e) => setTaskQuery(e.target.value)}
                placeholder="Search tasks and decisions"
                aria-label="Search task history"
                spellCheck={false}
              />
              {taskQuery && <button type="button" className="search-clear" title="Clear task search" onClick={() => setTaskQuery('')}><X size={11} /></button>}
            </div>
            {taskQuery.trim().length >= 2 ? (
              searchingTasks ? <div className="side-hint">Searching…</div>
                : taskResults.length === 0 ? <div className="side-hint">No matching tasks, messages or approvals.</div>
                  : taskResults.slice(0, 8).map((r) => (
                    <div key={r.task.id} className={`task-row-wrap ${r.task.id === activeTaskId ? 'active' : ''}`}>
                      <button type="button" className="task-row" onClick={() => void selectTask(r.task.id)} title={r.task.goal}>
                        <span className={`task-dot ${stateDotClass(r.task.state)}`} />
                        <span className="task-row-main">
                          <span className="task-row-title">{truncate(r.task.goal, 44)}</span>
                          <span className="task-row-sub">{r.matches[0] ? `${r.matches[0].type}: ${truncate(r.matches[0].text, 62)}` : r.task.state.replace(/_/g, ' ')}</span>
                        </span>
                      </button>
                    </div>
                  ))
            ) : (
              <>
                {tasks.length === 0 && <div className="side-hint">No tasks yet for this project.</div>}
                {tasks.slice(0, 8).map((t) => (
                  <div key={t.id} className={`task-row-wrap ${t.id === activeTaskId ? 'active' : ''}`}>
                    <button type="button" className="task-row" onClick={() => void selectTask(t.id)} title={t.goal}>
                      <span className={`task-dot ${stateDotClass(t.state)}`} />
                      <span className="task-row-main">
                        <span className="task-row-title">{truncate(t.goal, 44)}</span>
                        <span className="task-row-sub">{t.state.replace(/_/g, ' ')} · {relativeTime(t.updatedAt)}</span>
                      </span>
                    </button>
                    {!['inspecting', 'planning', 'executing', 'waiting_for_approval', 'running_checks', 'reconnecting'].includes(t.state) && (
                      <button type="button" className="task-remove" title="Delete task record" onClick={() => void removeTask(t.id)}><X size={12} /></button>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
          {proposals.length > 0 && (
            <div className="side-section memory-proposals">
              <div className="section-head-row"><span className="section-label">Memory suggestions</span><span className="section-count">{proposals.length}</span></div>
              {proposals.slice(0, 3).map((p) => (
                <div key={p.id} className="memory-proposal-card">
                  <div className="memory-proposal-head"><span className="mini-tag">{p.kind}</span><span className="memory-proposal-title">{p.title}</span></div>
                  <div className="memory-proposal-text" title={p.content}>{truncate(p.content.replace(/\s+/g, ' '), 130)}</div>
                  <div className="memory-proposal-actions">
                    <button type="button" className="text-btn" onClick={() => void acceptProposal(p.id)} title="Save this suggestion to project memory"><Check size={12} /> Add to memory</button>
                    <button type="button" className="text-btn" onClick={() => void dismissProposal(p.id)} title="Dismiss this suggestion"><X size={12} /> Dismiss</button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {ctrl.memory.length > 0 && (
            <div className="side-section">
              <div className="section-head-row"><span className="section-label">Project memory</span><span className="section-count">{ctrl.memory.length}</span></div>
              {ctrl.memory.slice(0, 3).map((m) => (
                <div key={m.id} className="memory-mini" title={m.content}><span className="mini-tag">{m.kind}</span><span>{m.title}</span></div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="sidebar-empty">
          <div className="empty-orb"><FolderKanban size={26} /></div>
          <h3>No project open</h3>
          <p>Open an existing folder or create a new project. Source Forge keeps every file inside the project you choose.</p>
          <button type="button" className="btn btn-primary" onClick={() => void openProject()}><FolderOpen size={15} /> Open project</button>
          <button type="button" className="btn btn-secondary" onClick={() => setNewProjectOpen(true)}><Plus size={15} /> New project</button>
          {workspaces.length > 0 && (
            <div className="sidebar-recent">
              <div className="section-label">Recent projects</div>
              {workspaces.slice(0, 5).map((w) => (
                <button key={w.id} type="button" className="result-row" onClick={() => void openWorkspaceByPath(w.path)}>
                  <span className="result-head"><span className="result-file">{w.name}</span></span>
                  <span className="result-pos">{w.path}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {fileMenu && (
        <div className="file-context-menu" style={{ left: fileMenu.x, top: fileMenu.y }} onMouseDown={(e) => e.stopPropagation()} role="menu">
          <button
            type="button"
            role="menuitem"
            onClick={() => { void toggleLock(fileMenu.path); setFileMenu(null); }}
          >
            {lockedFiles.includes(fileMenu.path) ? <LockOpen size={12} /> : <Lock size={12} />}
            {lockedFiles.includes(fileMenu.path) ? 'Unlock file' : 'Lock file (block agent edits)'}
          </button>
        </div>
      )}

      {prompt && (
        <div className="modal-backdrop" ref={promptDialogRef} tabIndex={-1} onMouseDown={(e) => { if (e.target === e.currentTarget) setPrompt(null); }}>
          <div className="modal small-modal" role="dialog" aria-modal="true" aria-label={prompt.title}>
            <div className="modal-head"><h3>{prompt.title}</h3><button type="button" className="icon-btn small" onClick={() => setPrompt(null)}><X size={16} /></button></div>
            <div className="modal-body">
              <label className="field">
                <span>Project-relative path</span>
                <input
                  ref={promptInput}
                  className="input mono"
                  value={prompt.value}
                  onChange={(e) => setPrompt({ ...prompt, value: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Enter') void submitPrompt(); if (e.key === 'Escape') setPrompt(null); }}
                  placeholder={prompt.mode === 'newFolder' ? 'e.g. tests' : 'e.g. src/feature.ts'}
                  spellCheck={false}
                />
              </label>
              {promptError && <div className="form-error">{promptError}</div>}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-secondary" onClick={() => setPrompt(null)}>Cancel</button>
              <button type="button" className="btn btn-primary" onClick={() => void submitPrompt()}>{prompt.mode === 'rename' ? 'Rename' : 'Create'}</button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

