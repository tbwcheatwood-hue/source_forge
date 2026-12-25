import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(join(dirname(fileURLToPath(import.meta.url)), '..'));
const require = createRequire(import.meta.url);
const electronBin = require('electron');

if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
  console.error('Electron binary not found. Run npm install first.');
  process.exit(1);
}

const env = { ...process.env, MJS_DEV: '1' };
const electron = spawn(electronBin, [root], {
  cwd: root,
  env,
  stdio: 'inherit',
});

electron.on('error', (err) => {
  console.error('Failed to start Electron:', err.message);
  process.exit(1);
});

electron.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

process.on('SIGINT', () => { electron.kill(); process.exit(0); });
process.on('SIGTERM', () => { electron.kill(); process.exit(0); });
