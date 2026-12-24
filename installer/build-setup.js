'use strict';
// 构建 RemoteDesk SETUP.exe（WebView2 自绘安装器），输出到 installer/out 与桌面
// 编译在纯 ASCII 临时目录进行（MSVC 批处理对中文路径敏感），产物拷回本目录。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = __dirname;
const OUT = path.join(DIR, 'out');
const EXE = path.join(OUT, 'RemoteDesk SETUP.exe');
const VCVARS = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat';
const BUILD = path.join(os.tmpdir(), 'rd-setup-build');

function desktopDir() {
  if (process.env.RD_DESKTOP && fs.existsSync(process.env.RD_DESKTOP)) return process.env.RD_DESKTOP;
  // 本机真实桌面在 D:\Desktop（注册表 Shell Folders 指向），若存在优先使用
  if (fs.existsSync('D:\\Desktop')) return 'D:\\Desktop';
  return path.join(process.env.USERPROFILE || '', 'Desktop');
}
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const n of fs.readdirSync(src)) {
    const s = path.join(src, n), d = path.join(dst, n);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function main() {
  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(BUILD, { recursive: true });
  fs.copyFileSync(path.join(DIR, 'setup.cpp'), path.join(BUILD, 'setup.cpp'));
  fs.copyFileSync(path.join(DIR, 'setup_ui.h'), path.join(BUILD, 'setup_ui.h'));
  copyDir(path.join(DIR, '_sdk'), path.join(BUILD, '_sdk'));
  fs.mkdirSync(path.join(BUILD, 'out'), { recursive: true });

  // 内嵌应用清单：声明 PerMonitorV2 DPI 感知与长路径支持，避免高分屏下被系统位图拉伸发虚
  const manifestXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" processorArchitecture="amd64" name="RemoteDesk.Setup" type="win32"/>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>`;
  fs.writeFileSync(path.join(BUILD, 'app.manifest'), manifestXml, 'utf8');
  // 嵌入专属安装器图标（替换默认 exe 图标）
  fs.copyFileSync(path.join(DIR, 'icon.ico'), path.join(BUILD, 'app.ico'));
  fs.writeFileSync(path.join(BUILD, 'app.rc'), '1 ICON "app.ico"\r\n1 24 "app.manifest"\r\n', 'ascii');

  const bat = path.join(BUILD, '_compile.bat');
  const lines = [
    '@echo off',
    `call "${VCVARS}" >nul 2>&1`,
    'set "PATH=C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64;%PATH%"',
    'set "LIB=C:\\Program Files (x86)\\Windows Kits\\10\\Lib\\10.0.26100.0\\um\\x64;C:\\Program Files (x86)\\Windows Kits\\10\\Lib\\10.0.26100.0\\ucrt\\x64;%LIB%"',
    'set "INCLUDE=C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\um;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\shared;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\ucrt;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\winrt;%INCLUDE%"',
    'rc /nologo /fo app.res app.rc',
    'cl /nologo /O2 /EHsc /std:c++17 /DUNICODE /D_UNICODE /utf-8 /W3 /D_CRT_SECURE_NO_WARNINGS /I"_sdk\\extract\\build\\native\\include" /I"_sdk\\miniz" /Foout\\ setup.cpp _sdk\\miniz\\miniz.c _sdk\\miniz\\miniz_tdef.c _sdk\\miniz\\miniz_tinfl.c _sdk\\miniz\\miniz_zip.c app.res /link /LIBPATH:"_sdk\\extract\\build\\native\\x64" /MACHINE:X64 /SUBSYSTEM:WINDOWS /OUT:out\\RemoteDeskSETUP.exe WebView2LoaderStatic.lib ole32.lib shell32.lib shlwapi.lib winhttp.lib runtimeobject.lib comctl32.lib advapi32.lib dwmapi.lib',
  ];
  fs.writeFileSync(bat, lines.join('\r\n') + '\r\n', 'ascii');
  console.log('Compiling installer in', BUILD);
  execFileSync('cmd.exe', ['/c', bat], { cwd: BUILD, stdio: 'inherit', shell: false });

  fs.mkdirSync(OUT, { recursive: true });
  try { fs.unlinkSync(EXE); } catch (_) {}
  fs.copyFileSync(path.join(BUILD, 'out', 'RemoteDeskSETUP.exe'), EXE);
  const desk = desktopDir();
  if (fs.existsSync(desk) && process.argv.includes('--desktop')) {
    const dst = path.join(desk, 'RemoteDesk SETUP.exe');
    try { fs.unlinkSync(dst); } catch (_) {}
    fs.copyFileSync(EXE, dst);
    console.log('Copied to Desktop:', dst);
  }
  console.log('Built:', EXE, (fs.statSync(EXE).size / 1024).toFixed(0) + ' KB');
}

main();
