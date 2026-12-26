/* eslint-disable */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderService } from '../src/main/services/providers';
import { BridgeManager } from '../src/main/services/mcp';
import { Store } from '../src/main/db';
import { nowIso } from '../src/main/util';
import type { AppSettings } from '../src/shared/contracts';
import { AgentService } from '../src/main/services/agent';
import { readdirSync } from 'node:fs';

const LM_STUDIO_BASE = 'http://127.0.0.1:1234/v1';

describe('live LM Studio + Bridge acceptance', { concurrency: 1 }, () => {
  function fileTree(root: string): { path: string; type: string }[] {
    const out: { path: string; type: string }[] = [];
    const children = readdirSync(root, { withFileTypes: true });
    for (const e of children) {
      out.push({ path: e.name, type: e.isDirectory() ? 'directory' : 'file' });
    }
    return out;
  }

  it('connects to LM Studio and lists models', async () => {
    const providers = new ProviderService(() => defaultSettings(), () => {});
    const status = await providers.status('lmstudio');
    assert.ok(status, 'LM Studio status should return a result');
    const models = await providers.listModels('lmstudio');
    assert.ok(models.models.length > 0, 'LM Studio should expose at least one model');
  });

  it('probes the LM Studio model and reports chat or tool support', async () => {
    const providers = new ProviderService(() => defaultSettings(), () => {});
    const cap = await providers.probeModel('lmstudio', 'liquid/lfm2.5-1.2b');
    assert.ok(cap, 'model probe should return capabilities');
    assert.ok(cap.completionOk || cap.toolCallOk, 'model should be usable for chat or tools');
  });

  it('Bridge reconnect exposes tool count from the installed launcher', async () => {
    const launcher = join(process.env.HOME ?? '/root', '.local', 'bin', 'tim-mcp-bridge');
    const settings: AppSettings = {
      ...defaultSettings(),
      bridge: { command: launcher, writeEnabled: true, allowedOperations: ['test', 'build'] },
      agent: { maxIterations: 3, maxMinutes: 3, maxToolCalls: 4, maxOutputTokens: 1024 },
    };
    const tmp = join(tmpdir(), 'source-forge-e2e-' + createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 8));
    await mkdir(tmp, { recursive: true });
    try {
      const name = 'acceptance-bootstrap';
      const createdPath = join(tmp, 'projects', name);
      await mkdir(createdPath, { recursive: true });
      const created: { id: string; name: string; path: string; kind: string } = {
        id: `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        path: createdPath,
        kind: 'folder',
      };
      const bridge = new BridgeManager(() => settings, () => created as any);
      const status = await bridge.reconnect(created.id);
      assert.ok(status, 'Bridge reconnect should return a status');
      assert.ok(status.toolCount > 0, 'Bridge should expose tools');
      assert.ok(status.serverName, 'Bridge should report a server name');
      bridge.disconnect(created.id);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('sends a real Ask task and creates a task record', async () => {
    const tmp = join(tmpdir(), 'source-forge-e2e-' + createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 8));
    await mkdir(tmp, { recursive: true });
    try {
      const name = 'acceptance-ask';
      const createdPath = join(tmp, 'projects', name);
      await mkdir(createdPath, { recursive: true });
      const db = new Store(join(tmp, 'source-forge.db'));
      const workspaceId = `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const workspace: { id: string; name: string; path: string; kind: string; createdAt: string } = {
        id: workspaceId,
        name,
        path: createdPath,
        kind: 'folder',
        createdAt: nowIso(),
      };
      db.upsertWorkspace(workspace as any);
      const bridgeSettings: AppSettings = {
        ...defaultSettings(),
        bridge: { command: '', writeEnabled: true, allowedOperations: ['test', 'build'] },
        agent: { maxIterations: 3, maxMinutes: 3, maxToolCalls: 4, maxOutputTokens: 1024 },
      };
      const bridge = new BridgeManager(() => bridgeSettings, (id) => (id === workspaceId ? db.getWorkspace(workspaceId) ?? null : null));
      const providers = new ProviderService(() => defaultSettings(), () => {});

      const readStub = async (ws: any, rel: string) => {
        const abs = join(workspace.path, rel);
        const buf = await readFile(abs);
        return {
          path: rel,
          content: buf.toString('utf8'),
          sha256: createHash('sha256').update(buf).digest('hex'),
          bytes: buf.length,
          lines: buf.toString('utf8').split('\n').length,
          truncated: false,
          binary: false,
        };
      };

      const treeStub = (_ws: any, _maxDepth?: number) => {
        const raw = fileTree(workspace.path);
        const shim = raw.slice(0);
        (shim as any).slice = () => raw.slice(0);
        return shim as any;
      };

      const gitStub = {
        currentBranch() { return Promise.resolve(null); },
        headRevision() { return Promise.resolve(null); },
        status() { return Promise.resolve({ available: false, branch: null, ahead: 0, behind: 0, files: [] }); },
        diff() { return Promise.resolve(''); },
        log() { return Promise.resolve([]); },
        git() { return Promise.resolve(null); },
      };

      const fileApi = {
        resolveInWorkspace: (_ws: any, rel: string) => ({ absolute: join(workspace.path, rel), rel }),
        tree: treeStub,
        read: readStub,
        write: async () => ({ path: '', content: '', sha256: '', bytes: 0, lines: 0, truncated: false, binary: false }),
        create: async () => {},
        rename: async () => {},
        remove: async () => {},
        search: async () => [],
        symbols: async () => [],
        attach: async () => ({ id: '', name: '', kind: 'file', path: '', mime: 'text/plain', dataUrl: '', text: '', bytes: 0 }),
        protectedPaths: () => [],
        walkFiles: () => [],
      };

      const agents = new AgentService({
        store: db,
        providers,
        bridge,
        git: gitStub as any,
        files: fileApi as any,
        getSettings: () => bridgeSettings,
        getWorkspace: (id: string) => (id === workspaceId ? db.getWorkspace(workspaceId) ?? null : null),
        emit: () => {},
      });

      const result = await agents.sendTask({
        taskId: undefined,
        workspaceId: workspaceId,
        goal: 'Read README.md and report the first heading.',
        mode: 'ask',
        attachments: [],
      });

      assert.ok(result.task.id, 'sendTask should return a task');
      assert.ok(result.task.state, 'task should have a state');
      const detail = db.getTaskDetail(result.task.id);
      assert.ok(detail, 'getTaskDetail should return detail');
      assert.ok(detail.messages.length > 0, 'task should have messages');
      agents.stop(result.task.id);
      for (let waited = 0; waited < 40 && agents.isRunning(result.task.id); waited++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      bridge.disconnect(workspaceId);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function defaultSettings(): AppSettings {
  return {
    provider: 'lmstudio',
    providers: {
      lmstudio: { baseUrl: LM_STUDIO_BASE, apiKey: '', model: 'liquid/lfm2.5-1.2b', contextTokens: 8192, temperature: 0, supportsVision: false },
      temuborg: { baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '', model: 'auto', contextTokens: 8192, temperature: 0, supportsVision: false },
    },
    bridge: { command: '', writeEnabled: false, allowedOperations: [] },
    agent: { maxIterations: 5, maxMinutes: 5, maxToolCalls: 10, maxOutputTokens: 4096 },
    subagents: { enabled: true, maxConcurrent: 1, timeoutMs: 90000 },
    appearance: { theme: 'dark' },
    visionEnabled: false,
    onboardingComplete: true,
  };
}
