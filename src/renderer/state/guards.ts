export interface GuardedTab {
  path: string;
  content: string;
  savedContent: string;
  baseSha: string | null;
  dirty: boolean;
  externalChange: boolean;
}

export type TabSnapshot = Pick<GuardedTab, 'path' | 'content' | 'savedContent' | 'baseSha' | 'dirty'>;

/** Events from another workspace must not change the active workspace state. */
export function isActiveWorkspaceEvent(activeWorkspaceId: string | undefined | null, eventWorkspaceId: string | undefined | null): boolean {
  return Boolean(activeWorkspaceId) && eventWorkspaceId === activeWorkspaceId;
}

/** An async result may apply only while the workspace that started it is still active. */
export function isCurrentWorkspace(activeWorkspaceId: string | undefined | null, startedWorkspaceId: string): boolean {
  return activeWorkspaceId === startedWorkspaceId;
}

/** Apply a completed save without discarding text typed while the write was in flight. */
export function applySavedTab(tabs: GuardedTab[], path: string, saved: { content: string; sha256: string }): GuardedTab[] {
  return tabs.map((tab) => {
    if (tab.path !== path) return tab;
    return { ...tab, content: tab.content, savedContent: saved.content, baseSha: saved.sha256, dirty: tab.content !== saved.content, externalChange: false };
  });
}

/** Apply a disk refresh only when the tab still matches the snapshot that started the read. */
export function applyDiskRefreshToTab(tab: GuardedTab, snapshot: TabSnapshot, file: { content: string; sha256: string }): GuardedTab {
  if (tab.path !== snapshot.path) return tab;
  if (tab.dirty || tab.content !== snapshot.content || tab.baseSha !== snapshot.baseSha) return tab;
  if (tab.baseSha === file.sha256) return tab;
  return { path: tab.path, content: file.content, savedContent: file.content, baseSha: file.sha256, dirty: false, externalChange: false };
}

export function markDirtyTabRefreshed(tab: GuardedTab): GuardedTab {
  return tab.dirty ? { ...tab, externalChange: true } : tab;
}
