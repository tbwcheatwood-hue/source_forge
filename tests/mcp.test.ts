import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeManager } from '../src/main/services/mcp';
import { makeSettings, makeWorkspace } from './helpers';

const FAKE_BRIDGE = `#!/usr/bin/env node
const fs = require('fs');
const log = process.env.FAKE_BRIDGE_LOG;
if (log) fs.appendFileSync(log, Date.now() + '\\n');
if (process.env.FAKE_BRIDGE_MODE === 'fail') process.exit(3);
const tools = [
  { name: 'hang', description: 'never replies', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'crash', description: 'crashes the bridge', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
  { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
];
let buffer = '';
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'fake-bridge', version: '0.0.1' }, capabilities: {} } });
    } else if (msg.method === 'notifications/initialized') {
      // notification, no reply
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
    } else if (msg.method === 'tools/call') {
      const name = msg.params && msg.params.name;
      if (name === 'bridge_capabilities') {
        const body = { ok: true, read_only_mode: false, coding_mode: true, kill_switch: false, read_only_tools: ['hang', 'echo'], write_tools: ['crash'] };
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(body) }] } });
      } else if (name === 'hang') {
        // Intentionally never reply, to exercise the per-call timeout.
      } else if (name === 'crash') {
        process.exit(2);
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, name }) }] } });
      }
    }
  }
});
setInterval(() => {}, 1000);
`;

function setupFakeBridge(t: { after: (fn: () => void) => void }, mode: 'normal' | 'fail' = 'normal') {
  const dir = mkdtempSync(join(tmpdir(), 'sf-mcp-'));
  const oldDataDir = process.env.SOURCE_FORGE_DATA_DIR;
  const oldMode = process.env.FAKE_BRIDGE_MODE;
  const oldLog = process.env.FAKE_BRIDGE_LOG;
  process.env.SOURCE_FORGE_DATA_DIR = join(dir, 'data');
  process.env.FAKE_BRIDGE_MODE = mode;
  const script = join(dir, 'fake-bridge.js');
  const logFile = join(dir, 'starts.log');
  writeFileSync(script, FAKE_BRIDGE, { mode: 0o755 });
  chmodSync(script, 0o755);
  process.env.FAKE_BRIDGE_LOG = logFile;
  const wsDir = join(dir, 'project');
  writeFileSync(join(dir, 'placeholder.txt'), 'x');
  const ws = makeWorkspace(dir, 'ws_mcp');
  const settings = makeSettings({ bridge: { command: script, writeEnabled: false, allowedOperations: [] } });
  t.after(() => {
    if (oldDataDir === undefined) delete process.env.SOURCE_FORGE_DATA_DIR; else process.env.SOURCE_FORGE_DATA_DIR = oldDataDir;
    if (oldMode === undefined) delete process.env.FAKE_BRIDGE_MODE; else process.env.FAKE_BRIDGE_MODE = oldMode;
    if (oldLog === undefined) delete process.env.FAKE_BRIDGE_LOG; else process.env.FAKE_BRIDGE_LOG = oldLog;
    rmSync(dir, { recursive: true, force: true });
  });
  void wsDir;
  const starts = (): number[] => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(Number) : []);
  return { ws, settings, starts };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('BridgeManager reliability', { concurrency: 1 }, () => {
  it('enforces a per-call timeout on a hung Bridge tool', async (t) => {
    const { ws, settings } = setupFakeBridge(t);
    const manager = new BridgeManager(() => settings, (id) => (id === ws.id ? ws : null), { reconnectBaseMs: 5000, reconnectMaxAttempts: 1 });
    t.after(() => manager.disconnect());
    const status = await manager.reconnect(ws.id);
    assert.strictEqual(status.state, 'connected');
    assert.strictEqual(status.serverName, 'fake-bridge');
    assert.ok(manager.tools(ws.id).some((tool) => tool.name === 'hang'));

    const started = Date.now();
    await assert.rejects(
      manager.callTool(ws.id, 'hang', {}, 120),
      (err: unknown) => (err as { code?: string }).code === 'BRIDGE_TIMEOUT' && /timed out/i.test((err as Error).message),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `timeout returned promptly (${elapsed} ms)`);

    // The connection stays usable after a timed-out call.
    const echoed = await manager.callTool(ws.id, 'echo', {}, 1000);
    assert.deepEqual(echoed, { ok: true, name: 'echo' });
  });

  it('rejects an in-flight Bridge tool call promptly when its AbortSignal fires', async (t) => {
    const { ws, settings } = setupFakeBridge(t);
    const manager = new BridgeManager(() => settings, (id) => (id === ws.id ? ws : null), { reconnectBaseMs: 5000, reconnectMaxAttempts: 1 });
    t.after(() => manager.disconnect());
    const status = await manager.reconnect(ws.id);
    assert.strictEqual(status.state, 'connected');

    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      manager.callTool(ws.id, 'hang', {}, 5000, controller.signal),
      (err: unknown) => (err as { code?: string }).code === 'BRIDGE_CANCELLED',
    );
    assert.ok(Date.now() - started < 1000, 'abort returns promptly instead of waiting for the call timeout');

    // The connection stays usable after an aborted call.
    const echoed = await manager.callTool(ws.id, 'echo', {}, 1000);
    assert.deepEqual(echoed, { ok: true, name: 'echo' });
  });

  it('detects a Bridge crash and auto-restarts it with backoff', async (t) => {
    const { ws, settings, starts } = setupFakeBridge(t);
    const manager = new BridgeManager(() => settings, (id) => (id === ws.id ? ws : null), {
      reconnectBaseMs: 40, reconnectMaxMs: 200, reconnectMaxAttempts: 3,
    });
    t.after(() => manager.disconnect());
    const first = await manager.reconnect(ws.id);
    assert.strictEqual(first.state, 'connected');
    assert.strictEqual(starts().length, 1);

    await assert.rejects(
      manager.callTool(ws.id, 'crash', {}, 1500),
      (err: unknown) => (err as { code?: string }).code === 'BRIDGE_DISCONNECTED',
    );
    assert.strictEqual(manager.isConnected(ws.id), false);
    assert.strictEqual(manager.getStatus(ws.id).state, 'error');

    await waitFor(() => manager.isConnected(ws.id) && starts().length >= 2, 3000);
    assert.ok(starts().length >= 2, 'Bridge was restarted after the crash');
    const echoed = await manager.callTool(ws.id, 'echo', {}, 1000);
    assert.deepEqual(echoed, { ok: true, name: 'echo' });
  });

  it('backs off exponentially when the Bridge keeps failing to start', async (t) => {
    const { ws, settings } = setupFakeBridge(t, 'fail');
    const manager = new BridgeManager(() => settings, (id) => (id === ws.id ? ws : null), {
      reconnectBaseMs: 30, reconnectMaxMs: 120, reconnectMaxAttempts: 3,
    });
    t.after(() => manager.disconnect());
    const status = await manager.reconnect(ws.id);
    assert.strictEqual(status.state, 'error');
    assert.match(status.error ?? '', /failed|exited|start/i);

    // Initial attempt + 3 backoff retries (30ms, 60ms, 120ms), then it stops.
    await waitFor(() => startsCount(setupLogger(settings)) >= 4, 2500);
    await new Promise((resolve) => setTimeout(resolve, 180));
    const times = startsCount(setupLogger(settings)) >= 4 ? readStarts(settings) : [];
    assert.strictEqual(times.length, 4, 'retries stop after max attempts');
    const gaps = times.slice(1).map((value, index) => value - times[index]);
    assert.ok(gaps[0] >= 15, `first retry waits ~30ms (got ${gaps[0]}ms)`);
    assert.ok(gaps[1] >= 35, `second retry waits ~60ms (got ${gaps[1]}ms)`);
    assert.ok(gaps[2] >= 70, `third retry waits ~120ms (got ${gaps[2]}ms)`);
  });
});

function setupLogger(settings: ReturnType<typeof makeSettings>): string {
  void settings;
  return process.env.FAKE_BRIDGE_LOG ?? '';
}

function readStarts(settings: ReturnType<typeof makeSettings>): number[] {
  void settings;
  const log = process.env.FAKE_BRIDGE_LOG;
  if (!log || !existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(Number);
}

function startsCount(logFile: string): number {
  if (!existsSync(logFile)) return 0;
  return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length;
}
