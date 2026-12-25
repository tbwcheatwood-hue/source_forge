import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(join(import.meta.url, '..', '..'));
const rendererRoot = join(root, 'src', 'renderer');
const outDir = join(root, 'dist-electron');
mkdirSync(outDir, { recursive: true });

const env = { ...process.env, MJS_DEV: '1' };
const electron = spawn('node', [join(root, 'node_modules', 'electron', 'dist', 'electron'), root], {
  cwd: root,
  env,
  stdio: 'inherit',
});

process.on('SIGINT', () => { electron.kill(); process.exit(0); });
process.on('SIGTERM', () => { electron.kill(); process.exit(0); });
