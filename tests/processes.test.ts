import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findLocalUrl, isNonLoopbackLocalBind, ProcessRunner, TerminalManager } from '../src/main/services/processes';
import type { PreviewCommand, PreviewSession } from '../src/shared/contracts';
import { makeWorkspace } from './helpers';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-proc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Dev-server URL detection', { concurrency: 1 }, () => {
  it('parses loopback URLs and strips trailing punctuation', () => {
    assert.strictEqual(findLocalUrl('Local:   http://localhost:5173/'), 'http://localhost:5173/');
    assert.strictEqual(findLocalUrl('  ➜  Local:   http://127.0.0.1:3000/'), 'http://127.0.0.1:3000/');
    assert.strictEqual(findLocalUrl('Server running at http://[::1]:8080/app.'), 'http://[::1]:8080/app'.replace(/^/, ''));
    assert.strictEqual(findLocalUrl('Listening on http://localhost:4173, ready'), 'http://localhost:4173');
    assert.strictEqual(findLocalUrl('proxy ready on http://0.0.0.0:5173'), null);
    assert.strictEqual(findLocalUrl('remote https://example.com:8443/app'), null);
    assert.strictEqual(findLocalUrl('no url here'), null);
  });

  it('flags non-loopback 0.0.0.0 binds', () => {
    assert.strictEqual(isNonLoopbackLocalBind('listening on 0.0.0.0:3000'), true);
    assert.strictEqual(isNonLoopbackLocalBind('  > Network: http://0.0.0.0:5173/'), true);
    assert.strictEqual(isNonLoopbackLocalBind('http://127.0.0.1:3000'), false);
    assert.strictEqual(isNonLoopbackLocalBind('http://10.0.0.0:3000'), false);
  });
});

describe('ProcessRunner URL wiring and process-tree reaping', { concurrency: 1 }, () => {
  it('attaches a loopback URL printed by a dev server', async (t) => {
    const dir = tempDir(t);
    const script = join(dir, 'server.cjs');
    writeFileSync(script, `
      const http = require('http');
      const port = Number(process.env.PORT);
      const server = http.createServer((req, res) => { res.end('ok'); });
      server.listen(port, '127.0.0.1', () => {
        process.stdout.write('Local: http://127.0.0.1:' + port + '\\n');
      });
    `);
    const ws = makeWorkspace(dir, 'ws_server');
    const sessions: PreviewSession[] = [];
    const runner = new ProcessRunner((session) => sessions.push({ ...session }));
    t.after(() => runner.stopAll());
    const commands: PreviewCommand[] = [{
      label: 'fake web server', command: process.execPath, args: [script], kind: 'web',
      url: 'http://127.0.0.1:{port}', detectedFrom: 'test fixture',
    }];
    const started = await runner.start(ws, commands, 0);
    assert.ok(started.port && started.port > 0);
    await waitFor(() => sessions.some((s) => s.status === 'running' && s.url === `http://127.0.0.1:${started.port}`));
    const current = runner.status(ws.id);
    assert.strictEqual(current?.status, 'running');
    assert.strictEqual(current?.url, `http://127.0.0.1:${started.port}`);
    assert.match(current?.logTail ?? '', /http:\/\/127\.0\.0\.1:/);
    const pid = current?.pid ?? 0;
    assert.ok(pid > 0);
    await runner.stop(ws.id);
    await waitFor(() => !isAlive(pid), 2500);
  });

  it('reaps the whole process group including grandchildren', async (t) => {
    const dir = tempDir(t);
    const pidFile = join(dir, 'grandchild.pid');
    const script = join(dir, 'tree.cjs');
    writeFileSync(script, `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      process.stdout.write('ready at http://127.0.0.1:4567/\\n');
      setInterval(() => {}, 1000);
    `);
    const ws = makeWorkspace(dir, 'ws_tree');
    const sessions: PreviewSession[] = [];
    const runner = new ProcessRunner((session) => sessions.push({ ...session }));
    t.after(() => runner.stopAll());
    const commands: PreviewCommand[] = [{
      label: 'fake tree process', command: process.execPath, args: [script], kind: 'native', detectedFrom: 'test fixture',
    }];
    const started = await runner.start(ws, commands, 0);
    assert.ok(started.pid && started.pid > 0);
    await waitFor(() => existsSync(pidFile));
    await waitFor(() => runner.status(ws.id)?.status === 'running');
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchildPid > 0);
    assert.strictEqual(runner.status(ws.id)?.url, 'http://127.0.0.1:4567/');
    assert.strictEqual(isAlive(started.pid!), true);
    assert.strictEqual(isAlive(grandchildPid), true);

    await runner.stop(ws.id);
    await waitFor(() => !isAlive(started.pid!) && !isAlive(grandchildPid), 2500);
    assert.strictEqual(isAlive(started.pid!), false, 'parent process is gone');
    assert.strictEqual(isAlive(grandchildPid), false, 'grandchild process is reaped by the process-group kill');
  });

  it('kills a grandchild that ignores SIGTERM after the launcher exits', async (t) => {
    const dir = tempDir(t);
    const pidFile = join(dir, 'stubborn.pid');
    const script = join(dir, 'stubborn-tree.cjs');
    writeFileSync(script, `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      process.on('SIGTERM', () => process.exit(0));
      process.stdout.write('ready on http://127.0.0.1:4568/\\n');
      setInterval(() => {}, 1000);
    `);
    const ws = makeWorkspace(dir, 'ws_stubborn');
    const sessions: PreviewSession[] = [];
    const runner = new ProcessRunner((session) => sessions.push({ ...session }));
    t.after(() => runner.forceKillAll());
    const commands: PreviewCommand[] = [{
      label: 'stubborn tree', command: process.execPath, args: [script], kind: 'native', detectedFrom: 'test fixture',
    }];
    const started = await runner.start(ws, commands, 0);
    assert.ok(started.pid && started.pid > 0);
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0);
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.strictEqual(isAlive(grandchildPid), true);
    await runner.stop(ws.id);
    // The launcher exits immediately on SIGTERM; the stubborn grandchild must still be SIGKILLed by group.
    await waitFor(() => !isAlive(grandchildPid), 5000);
    assert.strictEqual(isAlive(started.pid!), false);
    assert.strictEqual(isAlive(grandchildPid), false, 'grandchild ignoring SIGTERM is still reaped');
  });

  it('decodes split multi-byte UTF-8 output without replacement characters', async (t) => {
    const dir = tempDir(t);
    const script = join(dir, 'utf8.cjs');
    writeFileSync(script, `
      process.stdout.write(Buffer.from([0xc3]));
      setTimeout(() => {
        process.stdout.write(Buffer.from([0xa9]));
        process.stdout.write('\\n');
      }, 40);
      setInterval(() => {}, 1000);
    `);
    const ws = makeWorkspace(dir, 'ws_utf8');
    const sessions: PreviewSession[] = [];
    const runner = new ProcessRunner((session) => sessions.push({ ...session }));
    t.after(() => runner.stopAll());
    const commands: PreviewCommand[] = [{
      label: 'utf8 process', command: process.execPath, args: [script], kind: 'native', detectedFrom: 'test fixture',
    }];
    await runner.start(ws, commands, 0);
    await waitFor(() => (runner.status(ws.id)?.logTail ?? '').includes('é'), 2500);
    const log = runner.status(ws.id)?.logTail ?? '';
    assert.ok(log.includes('é'), 'split UTF-8 sequence is decoded across chunks');
    assert.ok(!log.includes('\uFFFD'), 'no replacement character is inserted');
    const pid = runner.status(ws.id)?.pid ?? 0;
    runner.forceKillAll();
    await waitFor(() => !isAlive(pid), 2500);
  });
});

describe('TerminalManager shutdown', { concurrency: 1 }, () => {
  it('kills the shell and foreground job when the parent stdin pipe closes (crash/exit)', async (t) => {
    const dir = tempDir(t);
    const helper = join(process.cwd(), 'resources', 'pty_bridge.py');
    if (!existsSync(helper)) return;
    const pidFile = join(dir, 'job.pid');
    const child = spawn('/usr/bin/python3', [helper, dir], {
      cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...process.env, SHELL: '/bin/bash', SF_ROWS: '28', SF_COLS: '110', TERM: 'xterm-256color' },
    });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
    child.stdin.write(`trap '' HUP; sleep 300 & echo $! > ${JSON.stringify(pidFile)}\nwait\n`);
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0, 5000);
    const jobPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(jobPid > 0);
    assert.strictEqual(isAlive(jobPid), true);
    child.stdin.end();
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5000);
    await waitFor(() => !isAlive(jobPid), 5000);
    assert.strictEqual(isAlive(jobPid), false, 'stdin EOF must terminate the PTY job tree');
  });

  it('marks a terminal dead and drops its record when the helper cannot start', async (t) => {
    const dir = tempDir(t);
    const exits: { sessionId: string; exitCode: number | null }[] = [];
    const manager = new TerminalManager(join(dir, 'missing-helper.py'), () => dir, () => undefined, (e) => exits.push(e));
    t.after(() => manager.closeAll());
    const info = manager.create({ workspaceId: 'ws_missing_helper' });
    await waitFor(() => exits.some((e) => e.sessionId === info.id), 4000);
    assert.strictEqual(info.alive, false);
    assert.strictEqual(manager.list().length, 0, 'dead terminal records are removed');
  });

  it('forceKillAll removes every terminal record and kills helper process groups', async (t) => {
    const dir = tempDir(t);
    const helper = join(process.cwd(), 'resources', 'pty_bridge.py');
    if (!existsSync(helper)) return;
    const manager = new TerminalManager(helper, () => dir, () => undefined, () => undefined);
    t.after(() => manager.closeAll());
    const info = manager.create({ workspaceId: 'ws_term' });
    assert.ok(info.pid && info.pid > 0);
    await waitFor(() => isAlive(info.pid!), 2500);
    manager.forceKillAll();
    assert.strictEqual(manager.list().length, 0);
    await waitFor(() => !isAlive(info.pid!), 2500);
  });
});
