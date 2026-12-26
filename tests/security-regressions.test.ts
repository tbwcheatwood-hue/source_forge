import { describe, test as it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLatestOnly } from '../src/renderer/lib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

describe('Security regression invariants', { concurrency: 1 }, () => {
  it('renderer CSP does not allow unsafe-eval', () => {
    const html = read('src/renderer/index.html');
    assert.match(html, /Content-Security-Policy/);
    assert.ok(!html.includes("'unsafe-eval'"), 'script-src must not include unsafe-eval');
    assert.match(html, /script-src 'self';/);
  });

  it('preview webviews do not enable popups', () => {
    assert.ok(!read('src/renderer/components/PreviewPanel.tsx').includes('allowpopups'));
    assert.ok(!read('src/renderer/components/CodePanel.tsx').includes('allowpopups'));
    const main = read('src/main/index.ts');
    assert.match(main, /delete params\.allowpopups/);
    assert.match(main, /did-attach-webview/);
    assert.match(main, /guest\.setWindowOpenHandler/);
  });

  it('main window navigation, redirects and load errors are guarded', () => {
    const main = read('src/main/index.ts');
    assert.match(main, /'will-redirect'/);
    assert.match(main, /target\.pathname === currentUrl\.pathname/);
    assert.match(main, /load\.catch\(\(\) => undefined\)/);
    assert.match(main, /win\.loadURL\(rawUrl\)\.catch/);
  });

  it('IPC handlers validate renderer input', () => {
    const main = read('src/main/index.ts');
    assert.match(main, /Unknown memory kind\./);
    assert.match(main, /isRecord\(patch\)/);
    assert.match(main, /clamp\(c, 2, 500\)/);
    assert.match(main, /clamp\(r, 1, 200\)/);
    assert.match(main, /Approval input is invalid\./);
  });

  it('packaged resources are unpacked from asar and resolved at the resources root', () => {
    const pkg = JSON.parse(read('package.json')) as { build: { files: string[]; extraResources: { from: string; to: string }[] } };
    assert.ok(!pkg.build.files.some((pattern) => pattern.startsWith('resources/')), 'resources must not be packed inside app.asar');
    assert.ok(pkg.build.extraResources.some((entry) => entry.from === 'resources/pty_bridge.py' && entry.to === 'pty_bridge.py'));
    assert.ok(pkg.build.extraResources.some((entry) => entry.from === 'resources/icon.png' && entry.to === 'icon.png'));
    const main = read('src/main/index.ts');
    assert.match(main, /join\(process\.resourcesPath, 'pty_bridge\.py'\)/);
    assert.match(main, /join\(process\.resourcesPath, 'icon\.png'\)/);
  });

  it('launch scripts fail fast', () => {
    for (const script of ['desktop-launch.sh', 'scripts/install-local.sh', 'packages/local-repo.sh']) {
      assert.match(read(script), /set -euo pipefail/, `${script} uses strict mode`);
    }
  });
});

describe('Latest-only async response guard', { concurrency: 1 }, () => {
  it('drops a stale response that resolves after a newer workspace request starts', async () => {
    const gate = createLatestOnly();
    const applied: string[] = [];
    let resolveFirst: (value: string) => void = () => undefined;
    const first = new Promise<string>((resolve) => { resolveFirst = resolve; });

    const firstToken = gate.begin();
    void first.then((value) => { if (gate.isCurrent(firstToken)) applied.push(value); });
    const secondToken = gate.begin();
    void Promise.resolve('second workspace').then((value) => { if (gate.isCurrent(secondToken)) applied.push(value); });
    resolveFirst('stale first workspace');
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(applied, ['second workspace']);
    assert.strictEqual(gate.isCurrent(firstToken), false);
    assert.strictEqual(gate.isCurrent(secondToken), true);
  });
});
