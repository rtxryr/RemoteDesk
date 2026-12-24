'use strict';
// 编译卸载程序 Uninstall.exe（纯 Win32，/MT 静态 CRT，嵌入专属图标与 DPI 清单）
// 用法：node uninstall/build-uninstall.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = __dirname;
const ROOT = path.resolve(DIR, '..');
const OUT_EXE = path.join(DIR, 'Uninstall.exe');
const VCVARS = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat';
const BUILD = path.join(os.tmpdir(), 'rd-uninstall-build');

function main() {
  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(BUILD, { recursive: true });
  fs.copyFileSync(path.join(DIR, 'uninstall.cpp'), path.join(BUILD, 'uninstall.cpp'));
  fs.copyFileSync(path.join(ROOT, 'client', 'icon.ico'), path.join(BUILD, 'app.ico'));

  const manifestXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.4" processorArchitecture="amd64" name="RemoteDesk.Uninstall" type="win32"/>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>`;
  fs.writeFileSync(path.join(BUILD, 'app.manifest'), manifestXml, 'utf8');
  fs.writeFileSync(path.join(BUILD, 'app.rc'), '1 ICON "app.ico"\r\n1 24 "app.manifest"\r\n', 'ascii');

  const bat = path.join(BUILD, '_compile.bat');
  const lines = [
    '@echo off',
    `call "${VCVARS}" >nul 2>&1`,
    'set "PATH=C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64;%PATH%"',
    'set "LIB=C:\\Program Files (x86)\\Windows Kits\\10\\Lib\\10.0.26100.0\\um\\x64;C:\\Program Files (x86)\\Windows Kits\\10\\Lib\\10.0.26100.0\\ucrt\\x64;%LIB%"',
    'set "INCLUDE=C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\um;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\shared;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\ucrt;C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\winrt;%INCLUDE%"',
    'rc /nologo /fo app.res app.rc',
    'cl /nologo /O2 /MT /EHsc /std:c++17 /DUNICODE /D_UNICODE /utf-8 /W3 /D_CRT_SECURE_NO_WARNINGS uninstall.cpp app.res /link /MACHINE:X64 /SUBSYSTEM:WINDOWS /OUT:Uninstall.exe',
  ];
  fs.writeFileSync(bat, lines.join('\r\n') + '\r\n', 'ascii');
  console.log('Compiling Uninstall.exe in', BUILD);
  execFileSync('cmd.exe', ['/c', bat], { cwd: BUILD, stdio: 'inherit', shell: false });

  fs.copyFileSync(path.join(BUILD, 'Uninstall.exe'), OUT_EXE);
  console.log('Built:', OUT_EXE, fs.statSync(OUT_EXE).size + ' bytes');
}

main();
