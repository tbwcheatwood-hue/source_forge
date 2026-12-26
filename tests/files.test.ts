import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/db';
import { captureTurnCheckpoint, recoverTurnCheckpointJournals, restoreTurnCheckpoint, rewindJournalRoot } from '../src/main/services/checkpoints';
import { nowIso, sha256 } from '../src/main/util';
import { WorkspaceService } from '../src/main/services/files';
import { makeWorkspace } from './helpers';

function setup(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'sf-files-'));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const oldDataDir = process.env.SOURCE_FORGE_DATA_DIR;
  process.env.SOURCE_FORGE_DATA_DIR = join(root, 'data');
  t.after(() => {
    if (oldDataDir === undefined) delete process.env.SOURCE_FORGE_DATA_DIR;
    else process.env.SOURCE_FORGE_DATA_DIR = oldDataDir;
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = makeWorkspace(project);
  const files = new WorkspaceService();
  return { root, project, outside, ws, files };
}

describe('WorkspaceService path guards', { concurrency: 1 }, () => {
  it('blocks path traversal, absolute paths, protected files and symlink escapes', (t) => {
    const { project, outside, ws, files } = setup(t);
    writeFileSync(join(outside, 'secret.txt'), 'outside secret');
    symlinkSync(outside, join(project, 'escape-dir'));
    symlinkSync(join(outside, 'secret.txt'), join(project, 'escape-file.txt'));

    assert.throws(() => files.read(ws, '../outside/secret.txt'), /outside the selected project/i);
    assert.throws(() => files.write(ws, '../escape.txt', 'x', null), /outside the selected project/i);
    assert.ok(!existsSync(join(outside, 'escape.txt')));

    // Symlinked directory and symlinked file both resolve to the outside folder.
    assert.throws(() => files.read(ws, 'escape-dir/secret.txt'), /outside the selected project/i);
    assert.throws(() => files.read(ws, 'escape-file.txt'), /outside the selected project/i);
    assert.throws(() => files.write(ws, 'escape-dir/new.txt', 'nope', null), /outside the selected project/i);
    assert.ok(!existsSync(join(outside, 'new.txt')));

    // Protected files: secrets, dependency folders and VCS metadata.
    assert.throws(() => files.write(ws, '.env', 'SECRET=1', null), /protected/i);
    assert.throws(() => files.write(ws, 'node_modules/pkg/index.js', 'x', null), /protected/i);
    assert.throws(() => files.write(ws, '.git/config', 'x', null), /protected/i);
    assert.throws(() => files.read(ws, 'keys/server.pem'), /protected/i);

    // A safe new file resolves inside the workspace.
    const saved = files.write(ws, 'src/ok.ts', 'export const ok = true;\n', null);
    assert.strictEqual(saved.path, 'src/ok.ts');
    assert.strictEqual(readFileSync(join(project, 'src/ok.ts'), 'utf8'), 'export const ok = true;\n');
  });

  it('writes atomically with optimistic SHA guards and leaves no temp files', (t) => {
    const { project, ws, files } = setup(t);
    const first = files.write(ws, 'notes.txt', 'one', null);
    assert.strictEqual(first.content, 'one');
    // Re-creating an existing file with base=null is refused.
    assert.throws(() => files.write(ws, 'notes.txt', 'two', null), /already exists/i);
    // Stale SHA is refused and the disk content stays unchanged.
    assert.throws(() => files.write(ws, 'notes.txt', 'two', 'deadbeef'), /changed on disk/i);
    assert.strictEqual(readFileSync(join(project, 'notes.txt'), 'utf8'), 'one');
    // Correct SHA overwrites in place.
    const second = files.write(ws, 'notes.txt', 'two', first.sha256);
    assert.strictEqual(second.content, 'two');
    assert.strictEqual(readFileSync(join(project, 'notes.txt'), 'utf8'), 'two');
    // No temporary files remain beside the target.
    const leftovers = readdirSync(project).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  });

  it('walkFiles, search and symbols ignore symlinks that point outside the workspace', async (t) => {
    const { project, outside, ws, files } = setup(t);
    writeFileSync(join(outside, 'needle.ts'), 'export function NEEDLE_SYMBOL() {}\nfind needle here\n');
    writeFileSync(join(project, 'real.ts'), 'export function REAL_NEEDLE() {}\nfind needle here\n');
    symlinkSync(outside, join(project, 'linked-dir'));
    symlinkSync(join(outside, 'needle.ts'), join(project, 'needle-link.ts'));

    const walked = files.walkFiles(ws, 500);
    assert.deepEqual(walked.map((entry) => entry.rel), ['real.ts']);

    const search = await files.search(ws, 'needle');
    assert.ok(search.length > 0);
    assert.ok(search.every((result) => result.path === 'real.ts'), 'search must not follow symlinks');

    const symbols = await files.symbols(ws, 'NEEDLE');
    assert.ok(symbols.length > 0);
    assert.ok(symbols.every((symbol) => symbol.path === 'real.ts'), 'symbols must not follow symlinks');
  });

  it('search and symbols run in a worker thread without blocking the main event loop', async (t) => {
    const { project, ws, files } = setup(t);
    for (let i = 0; i < 120; i++) {
      writeFileSync(join(project, `file-${i}.ts`), `export const value${i} = ${i};\n`);
    }
    writeFileSync(join(project, 'target.ts'), 'export function targetSymbol() {\n  return "needle";\n}\n');

    let timerFired = false;
    const pending = files.search(ws, 'needle');
    setTimeout(() => { timerFired = true; }, 0);
    const results = await pending;
    assert.ok(timerFired, 'the main event loop runs while the scan is in progress');
    assert.ok(results.some((result) => result.path === 'target.ts'));

    const symbols = await files.symbols(ws, 'targetSymbol');
    assert.ok(symbols.some((symbol) => symbol.path === 'target.ts' && symbol.name === 'targetSymbol'));
  });
});

describe('Turn checkpoints and rewind', { concurrency: 1 }, () => {
  it('restores modified and deleted files and removes files created during a turn', (t) => {
    const { project, ws, files } = setup(t);
    mkdirSync(join(project, 'sub'), { recursive: true });
    writeFileSync(join(project, 'a.txt'), 'original-a');
    writeFileSync(join(project, 'c.txt'), 'original-c');
    writeFileSync(join(project, 'sub', 'b.txt'), 'keep-b');

    const store = new Store(':memory:');
    t.after(() => store.close());

    const checkpoint = captureTurnCheckpoint(store, files, ws, {
      taskId: 'task_1', turnId: 'turn_1', llmIndex: 2, label: 'Before write_file',
    });
    assert.strictEqual(checkpoint.files.length, 3);
    assert.ok(checkpoint.files.some((f) => f.path === 'a.txt' && f.sha256));

    // Simulate an agent turn: modify a file, delete one, and create new files.
    writeFileSync(join(project, 'a.txt'), 'changed-a');
    rmSync(join(project, 'c.txt'));
    writeFileSync(join(project, 'new.txt'), 'created-during-turn');
    mkdirSync(join(project, 'newdir'), { recursive: true });
    writeFileSync(join(project, 'newdir', 'created.txt'), 'also-created');

    const results = restoreTurnCheckpoint(store, files, ws, checkpoint);
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'original-a');
    assert.strictEqual(readFileSync(join(project, 'c.txt'), 'utf8'), 'original-c');
    assert.strictEqual(readFileSync(join(project, 'sub', 'b.txt'), 'utf8'), 'keep-b');
    assert.ok(!existsSync(join(project, 'new.txt')), 'file created during turn is removed');
    assert.ok(!existsSync(join(project, 'newdir', 'created.txt')), 'nested file created during turn is removed');
    assert.ok(results.some((r) => r.path === 'a.txt' && r.action === 'restored'));
    assert.ok(results.some((r) => r.path === 'c.txt' && r.action === 'restored'));
    assert.ok(results.some((r) => r.path === 'new.txt' && r.action === 'removed'));
    assert.ok(results.some((r) => r.path === 'sub/b.txt' && r.action === 'unchanged'));

    assert.deepEqual(readdirSync(rewindJournalRoot()), [], 'a finished rewind leaves no journal');

    // Restoring again is idempotent and reports no failures.
    const again = restoreTurnCheckpoint(store, files, ws, checkpoint);
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'original-a');
    assert.ok(!existsSync(join(project, 'new.txt')));
    assert.ok(!again.some((r) => r.action === 'failed'));
  });

  it('rolls back files and removes the journal when a write fails mid-restore', (t) => {
    const { project, ws, files } = setup(t);
    writeFileSync(join(project, 'a.txt'), 'original-a');
    writeFileSync(join(project, 'b.txt'), 'original-b');
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.putBlob(sha256('original-a'), Buffer.from('original-a'));
    store.putBlob(sha256('original-b'), Buffer.from('original-b'));
    store.createTurnCheckpoint({
      id: 'tchk_rb', taskId: 't_rb', workspaceId: ws.id, turnId: 'u_rb', label: 'Before write_file', llmIndex: 0,
      files: [
        { path: 'a.txt', existed: true, sha256: sha256('original-a') },
        { path: 'b.txt', existed: true, sha256: sha256('original-b') },
      ],
      createdAt: nowIso(),
    });
    const checkpoint = store.getTurnCheckpointByTurn('t_rb', 'u_rb')!;
    writeFileSync(join(project, 'a.txt'), 'changed-a');
    // Replace b.txt with a folder so the write after a.txt fails.
    rmSync(join(project, 'b.txt'));
    mkdirSync(join(project, 'b.txt'));
    const results = restoreTurnCheckpoint(store, files, ws, checkpoint);
    assert.ok(results.some((r) => r.action === 'failed'));
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'changed-a', 'applied restore is rolled back');
    assert.ok(!readdirSync(rewindJournalRoot()).length, 'failed rewrite is rolled back and the journal is removed');
  });

  it('finishes a rewind journal left by a hard kill between file renames', (t) => {
    const { project, files } = setup(t);
    writeFileSync(join(project, 'a.txt'), 'original-a'); // already restored before the crash
    writeFileSync(join(project, 'b.txt'), 'changed-b'); // pending rename
    writeFileSync(join(project, 'c.txt'), 'created-during-turn'); // pending remove
    writeFileSync(join(project, 'new.txt'), 'also-created'); // pending delete
    const journalDir = join(rewindJournalRoot(), 'rewind_crash');
    mkdirSync(journalDir, { recursive: true });
    writeFileSync(join(journalDir, 'new-0'), 'original-a');
    writeFileSync(join(journalDir, 'new-1'), 'original-b');
    writeFileSync(join(journalDir, 'manifest.json'), JSON.stringify({
      version: 1,
      id: 'rewind_crash',
      workspacePath: project,
      entries: [
        { path: 'a.txt', action: 'write', sha256: sha256('original-a'), newFile: 'new-0' },
        { path: 'b.txt', action: 'write', sha256: sha256('original-b'), newFile: 'new-1' },
        { path: 'c.txt', action: 'remove' },
        { path: 'new.txt', action: 'delete' },
      ],
    }));

    const first = recoverTurnCheckpointJournals(files);
    assert.deepEqual(first.failed, []);
    assert.strictEqual(first.recovered, 1);
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'original-a');
    assert.strictEqual(readFileSync(join(project, 'b.txt'), 'utf8'), 'original-b');
    assert.ok(!existsSync(join(project, 'c.txt')));
    assert.ok(!existsSync(join(project, 'new.txt')));
    assert.deepEqual(readdirSync(rewindJournalRoot()), []);
    assert.ok(!readdirSync(project).some((name) => name.includes('.rewind.tmp')), 'no temp files remain');
    assert.deepEqual(recoverTurnCheckpointJournals(files), { recovered: 0, failed: [] });
  });

  it('discards a partial journal folder that has no manifest', (t) => {
    const { project, files } = setup(t);
    writeFileSync(join(project, 'a.txt'), 'keep');
    const journalDir = join(rewindJournalRoot(), 'rewind_partial');
    mkdirSync(journalDir, { recursive: true });
    writeFileSync(join(journalDir, 'new-0'), 'content');
    assert.deepEqual(recoverTurnCheckpointJournals(files), { recovered: 0, failed: [] });
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'keep');
    assert.ok(!existsSync(journalDir));
  });

  it('keeps a corrupt or escaping rewind journal without changing files', (t) => {
    const { project, outside, files } = setup(t);
    writeFileSync(join(outside, 'keep.txt'), 'outside');
    const journalDir = join(rewindJournalRoot(), 'rewind_bad');
    mkdirSync(journalDir, { recursive: true });
    writeFileSync(join(journalDir, 'manifest.json'), JSON.stringify({
      version: 1, id: 'rewind_bad', workspacePath: project,
      entries: [{ path: '../outside/keep.txt', action: 'delete' }],
    }));
    const result = recoverTurnCheckpointJournals(files);
    assert.strictEqual(result.recovered, 0);
    assert.strictEqual(result.failed.length, 1);
    assert.strictEqual(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'outside');
    assert.ok(existsSync(journalDir), 'the failed journal is kept for inspection');
  });

  it('changes no files when any checkpoint blob is missing', (t) => {
    const { project, ws, files } = setup(t);
    writeFileSync(join(project, 'a.txt'), 'changed-a');
    writeFileSync(join(project, 'b.txt'), 'changed-b');
    writeFileSync(join(project, 'new.txt'), 'created-during-turn');
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.transaction(() => {
      store.createTurnCheckpoint({
        id: 'tchk_bad', taskId: 'task_bad', workspaceId: ws.id, turnId: 'turn_bad', label: 'bad', llmIndex: 0,
        files: [
          { path: 'a.txt', existed: true, sha256: sha256('original-a') },
          { path: 'b.txt', existed: true, sha256: '0'.repeat(64) },
        ],
        createdAt: nowIso(),
      });
    });
    const checkpoint = store.getTurnCheckpointByTurn('task_bad', 'turn_bad');
    assert.ok(checkpoint);
    const results = restoreTurnCheckpoint(store, files, ws, checkpoint!);
    assert.ok(results.some((r) => r.path === 'b.txt' && r.action === 'failed'));
    // Preflight fails before any mutation: the first file stays as it was and the new file is not deleted.
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'changed-a');
    assert.strictEqual(readFileSync(join(project, 'b.txt'), 'utf8'), 'changed-b');
    assert.ok(existsSync(join(project, 'new.txt')), 'preflight failure must not delete other files');
  });

  it('captures one checkpoint per turn and skips binary files', (t) => {
    const { project, ws, files } = setup(t);
    writeFileSync(join(project, 'text.txt'), 'hello');
    writeFileSync(join(project, 'binary.bin'), Buffer.from([0, 1, 2, 3, 0, 4]));
    const store = new Store(':memory:');
    t.after(() => store.close());
    const first = captureTurnCheckpoint(store, files, ws, { taskId: 't1', turnId: 'u1', llmIndex: 0, label: 'first' });
    const second = captureTurnCheckpoint(store, files, ws, { taskId: 't1', turnId: 'u1', llmIndex: 0, label: 'second' });
    assert.strictEqual(first.id, second.id);
    assert.ok(first.files.some((f) => f.path === 'text.txt'));
    assert.ok(!first.files.some((f) => f.path === 'binary.bin'));
  });

  it('does not delete files when the pre-turn snapshot was truncated', (t) => {
    const { project, ws, files } = setup(t);
    writeFileSync(join(project, 'a.txt'), 'original-a');
    writeFileSync(join(project, 'pre-existing.txt'), 'keep me');
    const store = new Store(':memory:');
    t.after(() => store.close());
    const originalHash = sha256(Buffer.from('original-a'));
    store.putBlob(originalHash, Buffer.from('original-a'));
    store.createTurnCheckpoint({
      id: 'tchk_trunc', taskId: 'task_trunc', workspaceId: ws.id, turnId: 'turn_trunc', label: 'Before write_file',
      llmIndex: 0, files: [{ path: 'a.txt', existed: true, sha256: originalHash }], truncated: true, createdAt: nowIso(),
    });
    const checkpoint = store.getTurnCheckpoint('tchk_trunc');
    assert.ok(checkpoint?.truncated, 'truncated flag round-trips through SQLite');
    writeFileSync(join(project, 'a.txt'), 'changed-a');
    writeFileSync(join(project, 'created-during-turn.txt'), 'new');

    restoreTurnCheckpoint(store, files, ws, checkpoint);
    assert.strictEqual(readFileSync(join(project, 'a.txt'), 'utf8'), 'original-a', 'known files are still restored');
    assert.strictEqual(readFileSync(join(project, 'pre-existing.txt'), 'utf8'), 'keep me', 'unknown pre-existing files are not deleted');
    assert.strictEqual(readFileSync(join(project, 'created-during-turn.txt'), 'utf8'), 'new', 'new files are not deleted when the snapshot is untrusted');
  });
});
