#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-native-'));
const linkPath = path.join(tempRoot, 'repo');

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}`);
  }
}

try {
  fs.symlinkSync(repoRoot, linkPath, 'dir');
  const rebuildBin = path.join(linkPath, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-rebuild.cmd' : 'electron-rebuild');

  if (!fs.existsSync(rebuildBin)) {
    throw new Error('electron-rebuild not found. Run npm install first.');
  }

  console.log('Rebuilding better-sqlite3 for Electron from no-space path...');
  run(rebuildBin, ['-f', '-w', 'better-sqlite3'], linkPath);
  console.log('Native rebuild complete.');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
