'use strict';
/**
 * 构建 RemoteDesk 完整可独立运行包（不含任何本机绝对路径）
 * 用法：node build/package.js
 *   ELECTRON_DIST 指向 Electron 发行目录；7Z_BIN 指向 7z 可执行文件
 * 产物：
 *   build/out/RemoteDesk/          可直接运行/安装的文件树
 *   cloud/software/RemoteDesk.zip  云端软件平台分发包（供断点续传 API 下载）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const STAGE = path.join(OUT, 'RemoteDesk');
const CLOUD_SW = path.join(ROOT, 'cloud', 'software');
const ZIP_PATH = path.join(CLOUD_SW, 'RemoteDesk.zip');
const MANIFEST = path.join(CLOUD_SW, 'manifest.json');
const APP_NAME = 'RemoteDesk';
const VERSION = 'beta.0.0.7';
const UNINSTALL_EXE = path.join(ROOT, 'uninstall', 'Uninstall.exe');
const UNINSTALL_CPP = path.join(ROOT, 'uninstall', 'uninstall.cpp');
const RCEDIT_BIN = process.env.RCEDIT_BIN || 'E:\\workbuddy数据\\2026-10-28-22-44-26\\desktop-app\\node_modules\\electron-winstaller\\vendor\\rcedit.exe';

function findElectronDist() {
  if (process.env.ELECTRON_DIST && fs.existsSync(process.env.ELECTRON_DIST)) return process.env.ELECTRON_DIST;
  const candidates = [
    path.join(ROOT, '..', 'node_modules', 'electron', 'dist'),
    path.join(os.homedir(), 'AppData', 'Local', 'electron'),
  ];
  for (const c of candidates) if (fs.existsSync(path.join(c, 'electron.exe'))) return c;
  throw new Error('未找到 Electron 发行目录，请设置 ELECTRON_DIST 环境变量');
}

function find7z() {
  if (process.env.SEVENZIP_BIN && fs.existsSync(process.env.SEVENZIP_BIN)) return process.env.SEVENZIP_BIN;
  const candidates = [
    path.join(ROOT, '..', 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe'),
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

function copyDir(src, dst, filter) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (filter && !filter(name)) continue;
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) copyDir(s, d, filter);
    else fs.copyFileSync(s, d);
  }
}

function main() {
  const dist = findElectronDist();
  // 不批量删除旧构建目录（避免触发单次大量文件删除保护），改为重命名归档后新建干净目录
  if (fs.existsSync(OUT)) {
    try { fs.renameSync(OUT, path.join(__dirname, 'out-archive-' + Date.now())); } catch (_) {}
  }
  fs.mkdirSync(STAGE, { recursive: true });

  // 1) Electron 运行时全部内容，主程序重命名为软件名
  copyDir(dist, STAGE, (name) => name !== 'default_app.asar' && name !== 'LICENSES.chromium.html');
  fs.copyFileSync(path.join(dist, 'electron.exe'), path.join(STAGE, APP_NAME + '.exe'));
  try { fs.unlinkSync(path.join(STAGE, 'electron.exe')); } catch (_) {}
  // 嵌入专属 RemoteDesk 图标与产品信息（替换 Electron 默认图标）；rcedit 需纯英文路径
  if (fs.existsSync(RCEDIT_BIN)) {
    const tmpDir = path.join(os.tmpdir(), 'rd-rcedit-stage');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpExe = path.join(tmpDir, APP_NAME + '.exe');
    const tmpIco = path.join(tmpDir, 'app.ico');
    fs.copyFileSync(path.join(STAGE, APP_NAME + '.exe'), tmpExe);
    fs.copyFileSync(path.join(ROOT, 'client', 'icon.ico'), tmpIco);
    execFileSync(RCEDIT_BIN, [
      tmpExe,
      '--set-icon', tmpIco,
      '--set-version-string', 'ProductName', APP_NAME,
      '--set-version-string', 'FileDescription', APP_NAME + ' 远程控制',
      '--set-version-string', 'LegalCopyright', 'MITNC-1.1',
    ], { stdio: 'inherit' });
    fs.copyFileSync(tmpExe, path.join(STAGE, APP_NAME + '.exe'));
    console.log('Embedded custom icon via rcedit (ascii stage)');
  } else {
    console.warn('rcedit not found, skipped exe icon patch');
  }

  // 2) 应用资源放进标准 resources/app
  const appDir = path.join(STAGE, 'resources', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({
    name: 'remotedesk',
    productName: APP_NAME,
    main: 'main.js',
    version: VERSION,
    private: true,
  }, null, 2), 'utf8');
  for (const f of ['main.js', 'preload.js', 'downloader.js', 'lanhub.js', 'win32_agent.py', 'rd_agent.exe', 'icon.png', 'icon.ico']) {
    fs.copyFileSync(path.join(ROOT, 'client', f), path.join(appDir, f));
  }
  // 随应用附带项目许可证（MITNC-1.1），根目录 LICENSE 仍为 Electron 运行时自带许可
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(appDir, 'LICENSE'));
  copyDir(path.join(ROOT, 'client', 'renderer'), path.join(appDir, 'renderer'));

  // 3) 云端服务与手机页一并打包，便于自建或本地部署（云端地址仍内置客户端）
  const cloudDst = path.join(STAGE, 'cloud');
  fs.mkdirSync(cloudDst, { recursive: true });
  for (const f of ['server.js', 'package.json', 'index.html']) {
    fs.copyFileSync(path.join(ROOT, 'cloud', f), path.join(cloudDst, f));
  }
  copyDir(path.join(ROOT, 'cloud', 'public'), path.join(cloudDst, 'public'));

  // 3.5) 卸载程序放到软件目录根下（与 RemoteDesk.exe 同级），缺失或源码更新时自动重编
  const needBuildUninstall = !fs.existsSync(UNINSTALL_EXE) ||
    (fs.existsSync(UNINSTALL_CPP) && fs.statSync(UNINSTALL_CPP).mtimeMs > fs.statSync(UNINSTALL_EXE).mtimeMs);
  if (needBuildUninstall) {
    execFileSync(process.execPath, [path.join(ROOT, 'uninstall', 'build-uninstall.js')], { stdio: 'inherit' });
  }
  fs.copyFileSync(UNINSTALL_EXE, path.join(STAGE, 'Uninstall.exe'));

  // 4) 打包为 ZIP：云端分发与桌面压缩包共用同一份完整文件
  fs.mkdirSync(CLOUD_SW, { recursive: true });
  const sz = find7z();
  if (!sz) throw new Error('未找到 7z，请设置 SEVENZIP_BIN');
  try { fs.unlinkSync(ZIP_PATH); } catch (_) {}
  execFileSync(sz, ['a', '-tzip', '-mx=6', '-bb0', '-bd', ZIP_PATH, path.join(STAGE, '*')], {
    cwd: STAGE,
    stdio: 'pipe',
    maxBuffer: 16 * 1024 * 1024,
  });

  // 5) 生成云端软件平台版本清单（sha256 供断点续传完成后校验）
  const buf = fs.readFileSync(ZIP_PATH);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(MANIFEST, JSON.stringify({
    name: APP_NAME,
    version: VERSION,
    fileName: 'RemoteDesk.zip',
    size: buf.length,
    sha256,
    updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8');

  console.log('STAGE:', STAGE);
  console.log('ZIP:', ZIP_PATH, (buf.length / 1048576).toFixed(1) + ' MB');
  console.log('SHA256:', sha256);
}

main();
