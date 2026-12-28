import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronRight, CircleDot, FileDiff, GitBranch, GitCommitHorizontal, History, LoaderCircle, Plus, RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal, Undo2, XCircle,
} from 'lucide-react';
import { computeDiff } from '../../shared/diffHunks';
import type { ApprovalRequest, GitCommit, GitStatus, PatchRecord } from '../../shared/contracts';
import { cleanError, createLatestOnly, patchSummary, relativeTime } from '../lib';
import type { Controller } from '../state/useController';
import { DiffView, UnifiedDiff } from './DiffView';

interface ListItem {
  key: string;
  kind: 'proposal' | 'patch' | 'git';
  title: string;
  subtitle: string;
  badge: string;
  badgeClass: string;
  added: number;
  removed: number;
}

export function ChangesPanel({ ctrl, active }: { ctrl: Controller; active: boolean }) {
  const { changes, gitStatus, detail, workspace, rollingBack, rollbackNotice, approvalRules } = ctrl;
  const { rollbackPatch, refreshWorkspaceTree, applyHunks, updateApprovalRules, toast, gitStageFiles, gitCommitChanges, gitDiscardFile, createGitBranch, checkoutGitBranch } = ctrl.actions;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [fileIndex, setFileIndex] = useState(0);
  const [confirmUndo, setConfirmUndo] = useState<string | null>(null);
  const [gitDiff, setGitDiff] = useState<string>('');
  const [gitDiffLoading, setGitDiffLoading] = useState(false);
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [commitsError, setCommitsError] = useState<string | null>(null);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [newDir, setNewDir] = useState('');
  const [hunkBusy, setHunkBusy] = useState(false);
  const [hunkDecisions, setHunkDecisions] = useState<Record<string, Record<number, 'accept' | 'reject'>>>({});
  const [branches, setBranches] = useState<string[]>([]);
  const [branchInput, setBranchInput] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [gitBusy, setGitBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);
  const commitsGate = useRef(createLatestOnly()).current;
  const api = ctrl.api;

  const proposals = useMemo<ApprovalRequest[]>(() => (detail?.approvals ?? []).filter((a) => a.status === 'pending'), [detail?.approvals]);

  const items = useMemo<ListItem[]>(() => {
    const out: ListItem[] = [];
    for (const p of proposals) {
      const added = p.files.reduce((s, f) => s + (f.added ?? 0), 0);
      const removed = p.files.reduce((s, f) => s + (f.removed ?? 0), 0);
      out.push({
        key: `proposal:${p.id}`, kind: 'proposal', title: p.files[0]?.path ? `${p.files[0].path}${p.files.length > 1 ? ` +${p.files.length - 1} more` : ''}` : p.summary,
        subtitle: p.kind === 'bridge_execute' ? 'Command awaiting approval' : 'File change awaiting approval',
        badge: 'Proposed', badgeClass: 'blue', added, removed,
      });
    }
    for (const patch of changes) {
      const stats = patchSummary(patch);
      const staleApplied = patch.status === 'applied' && patch.stale;
      out.push({
        key: `patch:${patch.id}`, kind: 'patch', title: patch.title,
        subtitle: `${patch.files.length} file${patch.files.length === 1 ? '' : 's'} · ${relativeTime(patch.appliedAt ?? patch.createdAt)}`,
        badge: staleApplied ? 'Stale' : patch.status === 'applied' ? 'Applied' : patch.status === 'undone' ? 'Undone' : patch.status === 'failed' ? 'Failed' : 'Proposed',
        badgeClass: staleApplied ? 'amber' : patch.status === 'applied' ? 'green' : patch.status === 'undone' ? 'gray' : patch.status === 'failed' ? 'red' : 'blue',
        added: stats.added, removed: stats.removed,
      });
    }
    if (gitStatus?.available) {
      for (const f of gitStatus.files) {
        out.push({
          key: `git:${f.path}`, kind: 'git', title: f.path,
          subtitle: f.staged ? 'Staged working-tree change' : 'Unstaged working-tree change',
          badge: f.status === '??' ? 'Untracked' : f.staged ? 'Staged' : 'Modified', badgeClass: 'gray', added: 0, removed: 0,
        });
      }
    }
    return out;
  }, [proposals, changes, gitStatus]);

  useEffect(() => {
    if (!items.length) {
      setSelectedKey(null);
      return;
    }
    if (!selectedKey || !items.some((i) => i.key === selectedKey)) {
      setSelectedKey(items[0].key);
      setFileIndex(0);
    }
  }, [items, selectedKey]);

  useEffect(() => {
    setFileIndex(0);
    setConfirmUndo(null);
    setConfirmDiscard(null);
  }, [selectedKey]);

  const selected = items.find((i) => i.key === selectedKey) ?? null;
  const selectedPatch: PatchRecord | null = selected?.kind === 'patch' ? changes.find((p) => `patch:${p.id}` === selected.key) ?? null : null;
  const selectedProposal: ApprovalRequest | null = selected?.kind === 'proposal' ? proposals.find((p) => `proposal:${p.id}` === selected.key) ?? null : null;
  const selectedGitPath = selected?.kind === 'git' ? selected.title : null;
  const selectedGitEntry = selectedGitPath ? gitStatus?.files.find((f) => f.path === selectedGitPath) ?? null : null;
  const stagedCount = gitStatus?.available ? gitStatus.files.filter((f) => f.staged).length : 0;

  useEffect(() => {
    if (!selectedGitPath || !workspace) {
      setGitDiff('');
      return;
    }
    let cancelled = false;
    setGitDiffLoading(true);
    api.workspace.gitDiff(workspace.id, selectedGitPath)
      .then((text) => { if (!cancelled) setGitDiff(text); })
      .catch((err) => { if (!cancelled) { setGitDiff(''); toast('error', cleanError(err)); } })
      .finally(() => { if (!cancelled) setGitDiffLoading(false); });
    return () => { cancelled = true; };
  }, [selectedGitPath, workspace, api, toast, changes.length]);

  const loadCommits = () => {
    const request = commitsGate.begin();
    if (!workspace || !gitStatus?.available) {
      setCommits([]);
      setCommitsError(null);
      setCommitsLoading(false);
      return;
    }
    setCommitsLoading(true);
    setCommitsError(null);
    api.workspace.gitLog(workspace.id)
      .then((list) => { if (commitsGate.isCurrent(request)) { setCommits(list); setCommitsError(null); } })
      .catch((err) => { if (commitsGate.isCurrent(request)) { setCommits([]); setCommitsError(cleanError(err)); } })
      .finally(() => { if (commitsGate.isCurrent(request)) setCommitsLoading(false); });
  };

  const loadBranches = () => {
    if (!workspace || !gitStatus?.available) {
      setBranches([]);
      return;
    }
    api.workspace.gitBranches(workspace.id)
      .then((list) => { if (list.available) setBranches(list.branches); })
      .catch(() => undefined);
  };

  useEffect(() => {
    if (active) {
      loadCommits();
      loadBranches();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, workspace?.id, gitStatus?.available]);

  const refresh = async () => {
    await refreshWorkspaceTree();
    loadCommits();
    loadBranches();
  };

  const runGitAction = async (fn: () => Promise<unknown>) => {
    setGitBusy(true);
    try {
      await fn();
      loadCommits();
      loadBranches();
    } finally {
      setGitBusy(false);
    }
  };

  const doCreateBranch = async () => {
    const name = branchInput.trim();
    if (!name) { toast('warning', 'Enter a branch name.'); return; }
    await runGitAction(async () => {
      const result = await createGitBranch(name);
      if (result?.ok) setBranchInput('');
    });
  };

  const doCheckoutBranch = async (name: string) => {
    if (!name || name === gitStatus?.branch) return;
    await runGitAction(async () => { await checkoutGitBranch(name); });
  };

  const doCommit = async () => {
    const message = commitMessage.trim();
    if (!message) { toast('warning', 'Enter a commit message.'); return; }
    await runGitAction(async () => {
      const result = await gitCommitChanges(message);
      if (result?.ok) setCommitMessage('');
    });
  };

  const stagePath = async (path: string, stage: boolean) => {
    await runGitAction(async () => { await gitStageFiles([path], stage); });
  };

  const discardPath = async (path: string) => {
    if (confirmDiscard !== path) {
      setConfirmDiscard(path);
      return;
    }
    setConfirmDiscard(null);
    await runGitAction(async () => { await gitDiscardFile(path); });
  };

  const doRollback = async (patchId: string) => {
    if (confirmUndo !== patchId) {
      setConfirmUndo(patchId);
      return;
    }
    setConfirmUndo(null);
    await rollbackPatch(patchId);
    loadCommits();
  };

  const decideHunk = async (patch: PatchRecord, path: string, oldContent: string, newContent: string, hunkIndex: number, decision: 'accept' | 'reject') => {
    const key = `${patch.id}:${path}`;
    const totalHunks = computeDiff(oldContent, newContent).hunks.length;
    const current = hunkDecisions[key] ?? {};
    const nextDecisions = { ...current, [hunkIndex]: decision };
    const all: ('accept' | 'reject')[] = [];
    for (let i = 0; i < totalHunks; i++) all.push(nextDecisions[i] ?? 'accept');
    setHunkDecisions((prev) => ({ ...prev, [key]: nextDecisions }));
    setHunkBusy(true);
    const updated = await applyHunks(patch.id, path, all);
    setHunkBusy(false);
    if (updated) setHunkDecisions((prev) => { const n = { ...prev }; delete n[key]; return n; });
    loadCommits();
  };

  const toggleWriteDir = async (dir: string) => {
    const current = approvalRules?.autoApproveWriteDirs ?? [];
    const on = current.includes(dir);
    await updateApprovalRules({ autoApproveWriteDirs: on ? current.filter((d) => d !== dir) : [...current, dir] });
  };

  const addWriteDir = async () => {
    const dir = newDir.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!dir || dir.includes('..') || dir.startsWith('/')) { toast('warning', 'Enter a project-relative folder such as src or tests.'); return; }
    const current = approvalRules?.autoApproveWriteDirs ?? [];
    if (!current.includes(dir)) await updateApprovalRules({ autoApproveWriteDirs: [...current, dir] });
    setNewDir('');
  };

  if (!workspace) {
    return (
      <div className="changes-empty">
        <div className="empty-illustration"><FileDiff size={30} /></div>
        <h2>No project open</h2>
        <p>Open a project to review file changes and roll back agent patches.</p>
      </div>
    );
  }

  const hasAny = items.length > 0;
  const changedCount = gitStatus?.files.length ?? 0;

  return (
    <div className="changes-wrap">
      <div className="changes-list">
        <div className="changes-list-head">
          <div><h3>Changes</h3><span className="muted small">Attributed by evidence, never guessed</span></div>
          <div className="changes-head-actions">
            <button type="button" className={`icon-btn small ${rulesOpen ? 'active' : ''}`} onClick={() => setRulesOpen((v) => !v)} title="Scoped approval rules for this project"><SlidersHorizontal size={14} /></button>
            <button type="button" className="icon-btn small" onClick={() => void refresh()} title="Refresh changes and Git status"><RefreshCw size={14} /></button>
          </div>
        </div>
        {rulesOpen && (
          <div className="rules-popover" role="region" aria-label="Scoped approval rules">
            <div className="rules-popover-head">
              <strong>Scoped rules</strong>
              <button type="button" className="text-btn" onClick={() => setRulesOpen(false)}>Close</button>
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(approvalRules?.autoApproveReadOnlyShell)}
                onChange={(e) => void updateApprovalRules({ autoApproveReadOnlyShell: e.target.checked })}
              />
              <span>Auto-approve strictly read-only shell checks (no chaining, redirection or substitution).</span>
            </label>
            <div className="field-label">Auto-approve file edits in these folders</div>
            <div className="rules-dir-list">
              {Array.from(new Set([...(approvalRules?.autoApproveWriteDirs ?? []), 'src', 'tests', 'test', 'lib'])).map((dir) => {
                const on = (approvalRules?.autoApproveWriteDirs ?? []).includes(dir);
                return (
                  <button key={dir} type="button" className={`dir-chip ${on ? 'on' : ''}`} onClick={() => void toggleWriteDir(dir)} title={on ? 'Remove rule' : 'Add rule'}>
                    {dir}/ {on ? '✓' : '+'}
                  </button>
                );
              })}
            </div>
            <div className="rules-dir-add">
              <input value={newDir} onChange={(e) => setNewDir(e.target.value)} placeholder="folder" spellCheck={false} onKeyDown={(e) => { if (e.key === 'Enter') void addWriteDir(); }} />
              <button type="button" className="btn btn-small btn-secondary" onClick={() => void addWriteDir()}>Add</button>
            </div>
            <div className="settings-note">Rules are saved for this project. Writes still go through the Bridge diff preview.</div>
          </div>
        )}
        {gitStatus?.available && (
          <div className="git-actions-card">
            <div className="git-action-row">
              <GitBranch size={13} />
              <select
                className="input mono branch-select"
                value={gitStatus.branch ?? ''}
                disabled={gitBusy || branches.length === 0}
                title="Switch branch"
                aria-label="Switch Git branch"
                onChange={(e) => void doCheckoutBranch(e.target.value)}
              >
                {!gitStatus.branch?.match(/\S/) && <option value="">detached</option>}
                {gitStatus.branch && !branches.includes(gitStatus.branch) && <option value={gitStatus.branch}>{gitStatus.branch}</option>}
                {branches.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </div>
            <div className="git-action-row">
              <input
                className="input mono"
                value={branchInput}
                onChange={(e) => setBranchInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void doCreateBranch(); }}
                placeholder="New branch name"
                aria-label="New branch name"
                spellCheck={false}
              />
              <button type="button" className="btn btn-small btn-secondary" disabled={gitBusy || !branchInput.trim()} onClick={() => void doCreateBranch()}>
                <Plus size={13} /> Branch
              </button>
            </div>
            <div className="git-action-row commit-row">
              <input
                className="input"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void doCommit(); }}
                placeholder={stagedCount ? `Commit message (${stagedCount} staged)` : 'Stage files, then write a commit message'}
                aria-label="Commit message"
              />
              <button type="button" className="btn btn-small btn-primary" disabled={gitBusy || !commitMessage.trim() || stagedCount === 0} onClick={() => void doCommit()} title={stagedCount ? 'Commit staged changes' : 'Stage at least one file first'}>
                {gitBusy ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />} Commit
              </button>
            </div>
          </div>
        )}
        <div className="changes-list-scroll">
          {!hasAny && (
            <div className="changes-list-empty">
              <p>No changes yet.</p>
              <span>Approved agent edits appear here as patches with a checkpoint. Your own uncommitted Git changes appear under Working tree.</span>
            </div>
          )}
          {proposals.length > 0 && <div className="section-label">Proposed · awaiting your approval</div>}
          {items.filter((i) => i.kind === 'proposal').map((item) => (
            <button key={item.key} type="button" className={`patch-card ${selectedKey === item.key ? 'active' : ''}`} onClick={() => setSelectedKey(item.key)}>
              <div className="patch-card-top"><span className={`badge ${item.badgeClass}`}>{item.badge}</span><span className="patch-time">needs review</span></div>
              <div className="patch-title">{item.title}</div>
              <div className="patch-meta"><span>{item.subtitle}</span>{(item.added > 0 || item.removed > 0) && <span className="diff-stat"><b className="add">+{item.added}</b> <b className="del">−{item.removed}</b></span>}</div>
            </button>
          ))}
          {changes.length > 0 && <div className="section-label">Agent patches</div>}
          {items.filter((i) => i.kind === 'patch').map((item) => (
            <button key={item.key} type="button" className={`patch-card ${selectedKey === item.key ? 'active' : ''}`} onClick={() => setSelectedKey(item.key)}>
              <div className="patch-card-top"><span className={`badge ${item.badgeClass}`}>{item.badge}</span><span className="patch-time">{item.subtitle.split(' · ').pop()}</span></div>
              <div className="patch-title">{item.title}</div>
              <div className="patch-meta"><span>{item.subtitle.split(' · ')[0]}</span><span className="diff-stat"><b className="add">+{item.added}</b> <b className="del">−{item.removed}</b></span></div>
            </button>
          ))}
          <div className="section-label git-label"><GitBranch size={12} /> Working tree {changedCount > 0 && <span className="count-pill">{changedCount}</span>}</div>
          {!gitStatus?.available && <div className="changes-list-note">Not a Git repository. Agent patches above are still tracked by Source Forge.</div>}
          {gitStatus?.available && changedCount === 0 && <div className="changes-list-note">Working tree is clean.</div>}
          {items.filter((i) => i.kind === 'git').map((item) => (
            <button key={item.key} type="button" className={`patch-card git-card ${selectedKey === item.key ? 'active' : ''}`} onClick={() => setSelectedKey(item.key)}>
              <div className="patch-card-top"><span className={`badge ${item.badgeClass}`}>{item.badge}</span><span className="patch-code-status mono">{item.badge === 'Staged' ? 'staged' : ''}</span></div>
              <div className="patch-title mono small-title">{item.title}</div>
              <div className="patch-meta"><span>{item.subtitle}</span></div>
            </button>
          ))}
          {gitStatus?.available && (
            <>
              <div className="section-label git-label"><History size={12} /> Recent commits</div>
              {commitsLoading && <div className="changes-list-note"><LoaderCircle size={12} className="spin" /> Loading history…</div>}
              {!commitsLoading && commitsError && (
                <div className="changes-list-note"><AlertTriangle size={12} /> Git history could not load: {commitsError} <button type="button" className="text-btn" onClick={loadCommits}>Retry</button></div>
              )}
              {!commitsLoading && !commitsError && commits.length === 0 && <div className="changes-list-note">No commits yet.</div>}
              {commits.slice(0, 8).map((c) => (
                <div key={c.hash} className="commit-row" title={`${c.hash}\n${c.author}\n${c.date}`}>
                  <GitCommitHorizontal size={13} />
                  <div><div className="commit-subject">{c.subject}</div><div className="commit-meta mono">{c.hash.slice(0, 7)} · {c.author} · {relativeTime(c.date)}</div></div>
                </div>
              ))}
            </>
          )}
        </div>
      </div>

      <div className="change-detail">
        {!selected && (
          <div className="changes-empty-detail">
            <div className="empty-illustration"><FileDiff size={30} /></div>
            <h2>Nothing to review yet</h2>
            <p>Ask the agent for a change in Build mode. You will review the exact diff before anything is written, and see it here afterwards with a safe rollback.</p>
          </div>
        )}

        {selectedProposal && (
          <>
            <div className="change-header">
              <div>
                <div className="change-title-row"><h2>{selectedProposal.summary}</h2><span className="badge blue">Proposed</span></div>
                <div className="change-sub"><ShieldAlert size={13} /> Waiting for your decision in the approval dialog. Nothing has been written or executed.</div>
              </div>
            </div>
            {selectedProposal.command && (
              <div className="approval-command-card"><div className="section-label">Command</div><code>{selectedProposal.command}</code></div>
            )}
            {selectedProposal.files.length > 0 && (
              <>
                <div className="file-tabs">
                  {selectedProposal.files.map((f, i) => (
                    <button key={f.path} type="button" className={i === fileIndex ? 'active' : ''} onClick={() => setFileIndex(i)}>{f.path}<span className={`badge ${f.action === 'create' ? 'green' : 'blue'}`}>{f.action}</span></button>
                  ))}
                </div>
                <div className="diff-meta-line"><span>+{selectedProposal.files[Math.min(fileIndex, selectedProposal.files.length - 1)]?.added ?? 0} added</span><span>−{selectedProposal.files[Math.min(fileIndex, selectedProposal.files.length - 1)]?.removed ?? 0} removed</span></div>
                <UnifiedDiff text={selectedProposal.files[Math.min(fileIndex, selectedProposal.files.length - 1)]?.diff ?? ''} path={selectedProposal.files[Math.min(fileIndex, selectedProposal.files.length - 1)]?.path} emptyLabel="No diff was included for this file." />
              </>
            )}
          </>
        )}

        {selectedPatch && (
          <>
            <div className="change-header">
              <div>
                <div className="change-title-row">
                  <h2>{selectedPatch.title}</h2>
                  <span className={`badge ${selectedPatch.status === 'applied' && selectedPatch.stale ? 'amber' : selectedPatch.status === 'applied' ? 'green' : selectedPatch.status === 'failed' ? 'red' : 'gray'}`}>
                    {selectedPatch.status === 'applied' && selectedPatch.stale ? 'Stale' : selectedPatch.status}
                  </span>
                </div>
                <div className="change-sub">
                  {selectedPatch.source === 'agent' ? 'Agent patch' : 'User patch'} · applied {relativeTime(selectedPatch.appliedAt)} through the Bridge · checkpoint {selectedPatch.checkpointId ? 'saved' : 'missing'}
                </div>
              </div>
              {selectedPatch.status === 'applied' && (
                <button
                  type="button"
                  className={`btn btn-small ${confirmUndo === selectedPatch.id ? 'btn-danger' : 'btn-secondary'}`}
                  disabled={rollingBack || selectedPatch.stale}
                  title={selectedPatch.stale ? 'A file changed after this patch; rollback would conflict. Source Forge will not overwrite newer edits.' : 'Restore the files changed by this patch only. Newer unrelated edits are detected and preserved.'}
                  onClick={() => void doRollback(selectedPatch.id)}
                >
                  {rollingBack ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} />}
                  {confirmUndo === selectedPatch.id ? 'Confirm safe rollback' : 'Undo patch'}
                </button>
              )}
            </div>
            {selectedPatch.status === 'applied' && selectedPatch.stale && (
              <div className="banner amber"><AlertTriangle size={15} /><div><strong>Stale patch</strong><span>A file changed after this patch was applied. Undo is disabled so your newer work is not overwritten.</span></div></div>
            )}
            {selectedPatch.status === 'undone' && (
              <div className="banner gray"><CheckCircle2 size={15} /><div><strong>Patch undone</strong><span>Original content (or file removal for created files) was restored by the Bridge at {relativeTime(selectedPatch.undoneAt)}.</span></div></div>
            )}
            {selectedPatch.status === 'failed' && (
              <div className="banner red"><XCircle size={15} /><div><strong>Patch was not applied</strong><span>The Bridge refused or failed the write. No partial change was kept.</span></div></div>
            )}
            {rollbackNotice && selectedPatch.status === 'applied' && !rollbackNotice.ok && (
              <div className="banner red"><AlertTriangle size={15} /><div><strong>{rollbackNotice.status === 'conflict' ? 'Rollback conflict' : 'Rollback failed'}</strong><span>{rollbackNotice.message}</span></div></div>
            )}
            <div className="file-tabs">
              {selectedPatch.files.map((f, i) => (
                <button key={f.path} type="button" className={i === fileIndex ? 'active' : ''} onClick={() => setFileIndex(i)}>
                  {f.path}<span className={`badge ${f.action === 'create' ? 'green' : 'blue'}`}>{f.action}</span>
                </button>
              ))}
            </div>
            {selectedPatch.files[Math.min(fileIndex, selectedPatch.files.length - 1)] && (() => {
              const f = selectedPatch.files[Math.min(fileIndex, selectedPatch.files.length - 1)];
              return (
                <>
                  <div className="diff-meta-line">
                    <span><b className="add">+{f.added}</b> added</span><span><b className="del">−{f.removed}</b> removed</span>
                    <span className="mono">before {f.baseSha256 ? f.baseSha256.slice(0, 10) : 'missing'} → after {f.newSha256 ? f.newSha256.slice(0, 10) : '—'}</span>
                  </div>
                  <div className="hunk-hint">Accept keeps a hunk&apos;s new lines; Reject restores the old lines for that hunk only.</div>
                  <DiffView
                    oldText={f.oldContent}
                    newText={f.newContent}
                    path={f.path}
                    hunkActions={selectedPatch.stale ? undefined : {
                      decisions: hunkDecisions[`${selectedPatch.id}:${f.path}`] ?? {},
                      busy: hunkBusy || rollingBack,
                      onDecision: (hunkIndex, decision) => void decideHunk(selectedPatch, f.path, f.oldContent, f.newContent, hunkIndex, decision),
                    }}
                  />
                </>
              );
            })()}
            <div className="rollback-note">
              <CircleDot size={13} /> Rollback only touches this patch&apos;s files and only if they still match the patch&apos;s after-hashes. Checkpoints keep the original content separately from Git.
            </div>
          </>
        )}

        {selectedGitPath && (
          <>
            <div className="change-header">
              <div>
                <div className="change-title-row"><h2 className="mono">{selectedGitPath}</h2><span className="badge gray">{selected?.badge}</span></div>
                <div className="change-sub"><GitBranch size={13} /> Working-tree change on {gitStatus?.branch ?? 'detached HEAD'}. Stage, commit, switch branches or revert this file here. Source Forge never pushes or discards changes without your click.</div>
              </div>
              {selectedGitEntry && (
                <div className="git-file-actions">
                  <button type="button" className="btn btn-small btn-secondary" disabled={gitBusy} onClick={() => void stagePath(selectedGitEntry.path, !selectedGitEntry.staged)}>
                    {selectedGitEntry.staged ? <Undo2 size={13} /> : <Check size={13} />}
                    {selectedGitEntry.staged ? 'Unstage' : 'Stage'}
                  </button>
                  <button type="button" className={`btn btn-small ${confirmDiscard === selectedGitEntry.path ? 'btn-danger' : 'btn-secondary'}`} disabled={gitBusy} onClick={() => void discardPath(selectedGitEntry.path)} title="Restore this file to the last commit (untracked files are removed)">
                    <RotateCcw size={13} /> {confirmDiscard === selectedGitEntry.path ? 'Confirm revert' : 'Revert file'}
                  </button>
                </div>
              )}
            </div>
            <div className="rollback-note"><CircleDot size={13} /> Working-tree changes can include your own edits and applied agent patches. Use the Agent patches list above to attribute and undo a specific agent change. Locked files cannot be reverted here.</div>
            {gitDiffLoading ? <div className="diff-loading"><LoaderCircle size={16} className="spin" /> Reading git diff…</div> : <UnifiedDiff text={gitDiff} emptyLabel="Git returned no diff for this file (it may be binary or untracked. Stage an untracked file to see its diff)." />}
          </>
        )}
      </div>
    </div>
  );
}
