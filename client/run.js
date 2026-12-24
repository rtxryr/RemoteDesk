'use strict';
// 开发启动器：通过 ELECTRON_PATH / ELECTRON_DIST 或本地 node_modules 定位运行时，不写死任何本机路径
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CANDIDATES = [
  process.env.ELECTRON_PATH,
  process.env.ELECTRON_DIST && path.join(process.env.ELECTRON_DIST, 'electron.exe'),
  path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
  path.join(ROOT, '..', 'node_modules', 'electron', 'dist', 'electron.exe'),
].filter(Boolean);

const exe = CANDIDATES.find((p) => fs.existsSync(p));
if (!exe) {
  console.error('未找到 Electron 运行时。请在 client 目录执行 npm install electron，或设置 ELECTRON_PATH。');
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(exe, [ROOT, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: false,
  env,
});
child.on('exit', (code) => process.exit(code || 0));
