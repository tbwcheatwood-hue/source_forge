import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(join(fileURLToPath(import.meta.url), '..', '..'));
const srcMain = join(root, 'src', 'main');
const srcPreload = join(root, 'src', 'preload.ts');
const outMain = join(root, 'dist-electron', 'main.cjs');
const outPreload = join(root, 'dist-electron', 'preload.cjs');
const outDir = join(root, 'dist-electron');

mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(srcMain, 'index.ts')],
  format: 'cjs',
  bundle: true,
  outfile: outMain,
  platform: 'node',
  target: 'node20',
  external: ['electron'],
  define: { global: 'globalThis' },
  logLevel: 'info',
});

await build({
  entryPoints: [srcPreload],
  format: 'cjs',
  bundle: true,
  outfile: outPreload,
  platform: 'node',
  target: 'node20',
  external: ['electron'],
  define: { global: 'globalThis' },
  logLevel: 'info',
});

console.log('main bundle:', outMain);
console.log('preload bundle:', outPreload);
