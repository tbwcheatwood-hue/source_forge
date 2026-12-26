import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { applyDiskRefreshToTab, applySavedTab, isActiveWorkspaceEvent, isCurrentWorkspace, markDirtyTabRefreshed, type GuardedTab, type TabSnapshot } from '../src/renderer/state/guards';
import { createSerialQueue, safePathEnv } from '../src/main/util';

const tab = (patch: Partial<GuardedTab> = {}): GuardedTab => ({
  path: 'src/app.ts', content: 'old', savedContent: 'old', baseSha: 'sha-old', dirty: false, externalChange: false, ...patch,
});

describe('Renderer state guards', { concurrency: 1 }, () => {
  it('a completed save keeps text typed while the write was in flight', () => {
    const tabs = [tab({ content: 'newer typing', dirty: true })];
    const next = applySavedTab(tabs, 'src/app.ts', { content: 'saved text', sha256: 'sha-new' });
    assert.equal(next[0].content, 'newer typing');
    assert.equal(next[0].savedContent, 'saved text');
    assert.equal(next[0].baseSha, 'sha-new');
    assert.equal(next[0].dirty, true, 'newer typing stays dirty against the saved text');
  });

  it('a disk refresh does not overwrite edits typed or saved after the read started', () => {
    const snapshot: TabSnapshot = { path: 'src/app.ts', content: 'old', savedContent: 'old', baseSha: 'sha-old', dirty: false };
    const file = { content: 'disk change', sha256: 'sha-disk' };
    const clean = applyDiskRefreshToTab(tab(), snapshot, file);
    assert.equal(clean.content, 'disk change');
    assert.equal(clean.baseSha, 'sha-disk');

    const typed = tab({ content: 'typed while reading', dirty: true });
    assert.equal(applyDiskRefreshToTab(typed, snapshot, file).content, 'typed while reading');

    const savedMeanwhile = tab({ content: 'other', savedContent: 'other', baseSha: 'sha-other' });
    assert.equal(applyDiskRefreshToTab(savedMeanwhile, snapshot, file).content, 'other');

    const dirtyOnDisk = markDirtyTabRefreshed(typed);
    assert.equal(dirtyOnDisk.externalChange, true);
    assert.equal(dirtyOnDisk.content, 'typed while reading');
  });

  it('ignores events and async results from another workspace', () => {
    assert.equal(isActiveWorkspaceEvent('ws_a', 'ws_a'), true);
    assert.equal(isActiveWorkspaceEvent('ws_a', 'ws_b'), false);
    assert.equal(isActiveWorkspaceEvent(null, 'ws_a'), false);
    assert.equal(isActiveWorkspaceEvent('ws_a', undefined), false);
    assert.equal(isCurrentWorkspace('ws_a', 'ws_a'), true);
    assert.equal(isCurrentWorkspace('ws_b', 'ws_a'), false);
    assert.equal(isCurrentWorkspace(null, 'ws_a'), false);
  });
});

describe('Serial queue and cross-platform PATH', { concurrency: 1 }, () => {
  it('workspace operations run one at a time in call order', async () => {
    const queue = createSerialQueue();
    const order: string[] = [];
    const first = queue(async () => {
      order.push('first:start');
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push('first:end');
      return 1;
    });
    const second = queue(async () => {
      order.push('second:start');
      order.push('second:end');
      return 2;
    });
    assert.equal(await first, 1);
    assert.equal(await second, 2);
    assert.deepEqual(order, ['first:start', 'first:end', 'second:start', 'second:end']);

    const failed = queue(async () => { throw new Error('boom'); });
    const after = queue(async () => 'still runs');
    await assert.rejects(failed, /boom/);
    assert.equal(await after, 'still runs', 'a failed job does not block later jobs');
  });

  it('keeps the Windows PATH verbatim and adds user tool folders on POSIX', () => {
    const winPath = 'C:\\Program Files\\nodejs;C:\\Windows\\System32';
    assert.equal(safePathEnv('win32', winPath, 'C:\\Users\\tim'), winPath);
    const posix = safePathEnv('linux', '/custom/bin', '/home/tim');
    assert.ok(posix.startsWith('/home/tim/.local/bin:'), 'user-local bin comes first');
    assert.ok(posix.includes('/home/tim/.cargo/bin'));
    assert.ok(posix.endsWith(':/custom/bin'), 'inherited POSIX PATH is preserved');
  });
});
