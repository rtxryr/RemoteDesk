#pragma once
// 安装器 WebView2 界面（纯白纯色背景 + 四角圆角 + 普通黑字 + 底部红线；现代简洁风格）
static const char* RD_SETUP_HTML =
R"RDUI(<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>RemoteDesk 安装程序</title>
<style>
:root{
  --bg:#ffffff;--soft:#f6f6f8;--line:#e8e8ee;--line-strong:#d5d5de;
  --ink:#141416;--ink-2:#3f3f46;--sub:#5c5c66;--muted:#8a8a96;
  --red:#e03131;--font:"Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif
}
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg);color:var(--ink);font-family:var(--font);font-size:13px;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;overflow:hidden;user-select:none}
[hidden]{display:none!important}
button,input{font:inherit}
button{cursor:pointer}
.app{height:100%;display:flex;flex-direction:column;background:#ffffff;border-radius:12px;overflow:hidden}
.titlebar{height:48px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 14px 0 22px;-webkit-app-region:drag;background:#ffffff}
.tb-left{display:flex;align-items:center;gap:9px;font-size:12px;font-weight:600;letter-spacing:.1px;color:var(--ink)}
.tb-logo{width:20px;height:20px;border-radius:6px;corner-shape:squircle;background:#141416;display:grid;place-items:center;flex:none}
.tb-logo svg{width:12px;height:12px}
.tb-sep{width:1px;height:11px;background:var(--line-strong);margin:0 2px}
.tb-sub{font-weight:400;color:var(--sub);font-size:12px}
.tb-actions{display:flex;gap:4px;-webkit-app-region:no-drag}
.tb-btn{width:32px;height:32px;border:0;background:transparent;color:var(--ink-2);border-radius:9px;corner-shape:squircle;display:grid;place-items:center;padding:0;transition:background .14s}
.tb-btn:hover{background:var(--soft)}
.tb-btn svg{width:13px;height:13px}
.content{flex:1;display:flex;flex-direction:column;min-height:0;background:#ffffff}
.screen{flex:1;display:flex;flex-direction:column;padding:20px 48px 26px;background:#ffffff;animation:fadeUp .24s cubic-bezier(.2,.8,.2,1)}
@keyframes fadeUp{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.steps{display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:22px;flex:none}
.step{display:flex;align-items:center;gap:7px;font-size:11.5px;font-weight:600;color:var(--muted)}
.step-num{width:20px;height:20px;border-radius:50%;corner-shape:round;background:var(--soft);color:var(--sub);display:grid;place-items:center;font-size:10.5px;font-weight:700;transition:all .2s}
.step.active{color:var(--ink)}
.step.active .step-num{background:#141416;color:#ffffff}
.step.done .step-num{background:#141416;color:#ffffff}
.step-line{width:34px;height:1px;background:var(--line)}
.hero{display:flex;align-items:center;gap:18px;margin-bottom:24px}
.logo{width:62px;height:62px;flex:none;border-radius:18px;corner-shape:squircle;background:#141416;display:grid;place-items:center;box-shadow:0 10px 24px rgba(20,20,22,.12)}
.logo svg{width:34px;height:34px}
h1{margin:0 0 6px;font-size:25px;font-weight:700;color:#141416;letter-spacing:-.5px;line-height:1.25}
.sub{margin:0;color:var(--sub);font-size:12.5px;line-height:1.6;font-weight:400}
.card{margin-top:0;background:var(--soft);border:1px solid var(--line);border-radius:18px;corner-shape:squircle;padding:20px 22px 18px}
.field-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
.field-label{font-size:12.5px;font-weight:700;color:var(--ink)}
.field-size{font-size:11px;color:var(--muted)}
.path-row{display:flex;gap:10px}
.path-box{flex:1;height:44px;display:flex;align-items:center;gap:10px;padding:0 14px;background:#ffffff;border:1px solid var(--line-strong);border-radius:12px;corner-shape:squircle;transition:border-color .15s,box-shadow .15s}
.path-box:focus-within{border-color:#141416;box-shadow:0 0 0 3px rgba(20,20,22,.07)}
.path-box svg{width:16px;height:16px;flex:none;color:var(--sub)}
.path-input{flex:1;height:100%;border:0;background:transparent;color:#141416;font-size:12.5px;outline:none;user-select:text;min-width:0}
.browse{height:44px;padding:0 20px;border-radius:12px;corner-shape:squircle;background:#ffffff;border:1px solid var(--line-strong);color:var(--ink);font-size:12.5px;font-weight:600;transition:background .15s,border-color .15s}
.browse:hover{background:#f0f0f4;border-color:#c6c6d0}
.meta-list{display:flex;gap:16px;margin-top:14px;flex-wrap:wrap}
.meta-item{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--sub)}
.meta-item svg{width:12px;height:12px;color:#141416}
.spacer{flex:1}
.footer{display:flex;align-items:center;justify-content:space-between;margin-top:20px}
.footer-note{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--sub)}
.footer-note svg{width:14px;height:14px}
.primary{height:44px;min-width:148px;padding:0 28px;border:0;border-radius:13px;corner-shape:squircle;background:#141416;color:#ffffff;font-size:13.5px;font-weight:600;letter-spacing:.2px;transition:transform .12s,background .15s,box-shadow .15s;box-shadow:0 6px 16px rgba(20,20,22,.12)}
.primary:hover{background:#2a2a30;transform:translateY(-1px);box-shadow:0 8px 20px rgba(20,20,22,.16)}
.primary:active{transform:translateY(0)}
.primary:disabled{opacity:.5;cursor:default;transform:none}
.progress-screen{padding:0;justify-content:space-between;position:relative}
.pct-area{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:0;padding-top:6px}
.pct{font-family:"Segoe UI Variable Display","Segoe UI",sans-serif;font-size:82px;font-weight:600;letter-spacing:-3.5px;line-height:1;font-variant-numeric:tabular-nums;color:#141416}
.pct-sub{font-size:12.5px;color:var(--sub);letter-spacing:.2px}
.mini-wrap{display:flex;justify-content:center;padding:0 56px 18px}
.mini-card{width:300px;height:70px;border-radius:15px;corner-shape:squircle;background:#ffffff;border:1px solid var(--line);box-shadow:0 10px 28px rgba(20,20,22,.06);padding:12px 15px;display:flex;align-items:center;gap:12px}
.mini-icon{width:38px;height:38px;border-radius:10px;corner-shape:squircle;background:var(--soft);display:grid;place-items:center;flex:none}
.mini-icon svg{width:20px;height:20px}
.mini-text{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.mini-top{font-size:11px;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mini-file{font-size:12.5px;font-weight:600;color:#141416;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar-wrap{padding:0 56px 20px}
.bar{height:4px;background:var(--soft);border-radius:999px;corner-shape:round;overflow:hidden}
.bar-fill{height:100%;width:0%;background:#141416;border-radius:999px;corner-shape:round}
.bottom-red{height:4px;flex:none;background:#f2f2f5;position:relative}
.bottom-red-fill{height:100%;width:0%;background:var(--red)}
.done-title{font-size:25px;font-weight:700;margin:0 0 6px;letter-spacing:-.5px;color:#141416}
.opt-list{margin-top:20px;display:flex;flex-direction:column;gap:10px}
.opt{display:flex;align-items:center;justify-content:space-between;padding:13px 16px;border-radius:14px;corner-shape:squircle;background:var(--soft);border:1px solid var(--line);cursor:pointer;transition:background .14s,border-color .14s}
.opt:hover{background:#f0f0f5;border-color:var(--line-strong)}
.opt-left{display:flex;align-items:center;gap:12px;font-size:13px;font-weight:600;color:var(--ink)}
.opt-ico{width:30px;height:30px;border-radius:9px;corner-shape:squircle;background:#ffffff;border:1px solid var(--line);display:grid;place-items:center;color:var(--ink-2)}
.opt-ico svg{width:15px;height:15px}
.opt input{appearance:none;width:36px;height:21px;flex:none;border-radius:999px;corner-shape:round;background:#dcdce4;position:relative;cursor:pointer;transition:background .18s;margin:0;outline:none}
.opt input:checked{background:#141416}
.opt input::after{content:"";position:absolute;left:3px;top:3px;width:15px;height:15px;border-radius:50%;corner-shape:round;background:#ffffff;transition:transform .18s cubic-bezier(.2,.8,.2,1);box-shadow:0 1px 3px rgba(0,0,0,.2)}
.opt input:checked::after{transform:translateX(15px)}
.error-box{margin-top:12px;padding:11px 14px;border-radius:12px;corner-shape:squircle;background:#fff5f5;border:1px solid #fecaca;color:#dc2626;font-size:12px;line-height:1.6;user-select:text}
</style>
</head>
<body>
<div class="app">
  <div class="titlebar">
    <div class="tb-left">
      <span class="tb-logo"><svg viewBox="0 0 24 24" fill="none"><path d="M5 12h13M13 7l5 5-5 5" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <span>RemoteDesk</span><span class="tb-sep"></span><span class="tb-sub">安装程序</span>
    </div>
    <div class="tb-actions">
      <button class="tb-btn" id="btnMin" type="button" title="最小化"><svg viewBox="0 0 16 16" fill="none"><path d="M3.5 8h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>)RDUI"
R"RDUI(      <button class="tb-btn" id="btnClose" type="button" title="关闭"><svg viewBox="0 0 16 16" fill="none"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
    </div>
  </div>
  <div class="content">
    <section class="screen" id="screenWelcome">
      <div class="steps">
        <div class="step active"><span class="step-num">1</span><span>安装位置</span></div><div class="step-line"></div>
        <div class="step"><span class="step-num">2</span><span>正在安装</span></div><div class="step-line"></div>
        <div class="step"><span class="step-num">3</span><span>完成</span></div>
      </div>
      <div class="hero">
        <div class="logo"><svg viewBox="0 0 48 48" fill="none"><rect x="7" y="10" width="34" height="23" rx="5.5" stroke="#ffffff" stroke-width="2.4"/><path d="M19 38h10M24 33v5" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round"/><path d="M16 21.5h15M26.5 17l4.5 4.5-4.5 4.5" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
        <div>
          <h1>安装 RemoteDesk</h1>
          <p class="sub">现代远程桌面控制 · P2P 直连 · 邀请码一键配对</p>
        </div>
      </div>
      <div class="card">
        <div class="field-head">
          <label class="field-label" for="installPath">选择安装位置</label>
          <span class="field-size">可任意修改路径</span>
        </div>
        <div class="path-row">
          <div class="path-box">
            <svg viewBox="0 0 24 24" fill="none"><path d="M3.5 7.5c0-1.1.9-2 2-2h4l2 2h7c1.1 0 2 .9 2 2v8c0 1.1-.9 2-2 2h-13c-1.1 0-2-.9-2-2v-10z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>
            <input class="path-input" id="installPath" value="__DEFAULT_PATH__" spellcheck="false" autocomplete="off">
          </div>
          <button class="browse" id="btnBrowse" type="button">浏览…</button>
        </div>
        <div class="meta-list">
          <span class="meta-item"><svg viewBox="0 0 16 16" fill="none"><path d="M8 1.8l5 2v4.2c0 3-2.1 5.2-5 6.2-2.9-1-5-3.2-5-6.2V3.8l5-2z" stroke="currentColor" stroke-width="1.4"/></svg>管理员权限安装</span>
          <span class="meta-item"><svg viewBox="0 0 16 16" fill="none"><path d="M8 2v9M4.5 7.5L8 11l3.5-3.5M3 13.5h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>云端拉取最新版 · 支持断点续传</span>
          <span class="meta-item"><svg viewBox="0 0 16 16" fill="none"><path d="M3 8.5l3.2 3L13 4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>本地已有完整包直接安装</span>
        </div>
        <div class="error-box" id="setupError" hidden></div>
      </div>
      <div class="spacer"></div>
      <div class="footer">
        <span class="footer-note">RemoteDesk · 纯净安装，无附加插件</span>
        <button class="primary" id="btnInstall" type="button">立即安装</button>
      </div>
    </section>

    <section class="screen progress-screen" id="screenProgress" hidden>
      <div class="pct-area">
        <div class="pct" id="pct">0%</div>
        <div class="pct-sub" id="pctSub">正在准备安装…</div>
      </div>
      <div class="mini-wrap">
        <div class="mini-card">
          <div class="mini-icon"><svg viewBox="0 0 24 24" fill="none"><path d="M12 3v12M7 10l5 5 5-5M5 20h14" stroke="#141416" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
          <div class="mini-text"><div class="mini-top" id="miniStage">正在下载最新版</div><div class="mini-file" id="miniFile">RemoteDesk.zip</div></div>
        </div>
      </div>
      <div class="bar-wrap"><div class="bar"><div class="bar-fill" id="barFill"></div></div></div>
      <div class="bottom-red"><div class="bottom-red-fill" id="bottomFill"></div></div>
    </section>

    <section class="screen" id="screenDone" hidden>
      <div class="steps">
        <div class="step done"><span class="step-num">1</span><span>安装位置</span></div><div class="step-line"></div>
        <div class="step done"><span class="step-num">2</span><span>正在安装</span></div><div class="step-line"></div>
        <div class="step active"><span class="step-num">3</span><span>完成</span></div>
      </div>
      <div class="hero" style="margin-bottom:6px">
        <div class="logo"><svg viewBox="0 0 48 48" fill="none"><path d="M14 24.5l7 7L34.5 18" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
        <div>
          <h1 class="done-title">RemoteDesk 安装完成</h1>
          <p class="sub">软件名称：RemoteDesk · 已就绪，选择下方偏好即可</p>
        </div>
      </div>
      <div class="opt-list">
        <label class="opt">
          <span class="opt-left"><span class="opt-ico"><svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="4.5" width="17" height="12" rx="2.5" stroke="currentColor" stroke-width="1.7"/><path d="M9 20h6M12 16.5V20" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></span>在桌面新建快捷方式</span>
          <input type="checkbox" id="optDesktop" checked>
        </label>
        <label class="opt">
          <span class="opt-left"><span class="opt-ico"><svg viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="1.7"/><path d="M7 15.5h2M11 15.5h2M15 15.5h2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>创建任务栏图标</span>
          <input type="checkbox" id="optTaskbar" checked>
        </label>
        <label class="opt">
          <span class="opt-left"><span class="opt-ico"><svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5l11 6.5-11 6.5V5.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg></span>立即运行 RemoteDesk</span>
          <input type="checkbox" id="optRun" checked>
        </label>
      </div>
      <div class="spacer"></div>
      <div class="footer">
        <span class="footer-note">感谢使用 RemoteDesk</span>
        <button class="primary" id="btnFinish" type="button">完成</button>
      </div>
    </section>
  </div>
</div>
<script>
const send = (o) => window.chrome.webview.postMessage(JSON.stringify(o));
const $ = (id) => document.getElementById(id);
let lastPct = -1, lastDraw = 0, pending = null, timerId = 0;
function show(id){ for(const s of ['screenWelcome','screenProgress','screenDone']) $(s).hidden = s !== id; }
function drawProgress(p, stage, file){
  const now = performance.now();
  const ip = Math.round(Math.max(0, Math.min(100, p)) * 10) / 10;
  // 限频重绘：百分比变化 >=0.5% 或间隔 >=200ms 才更新 DOM，避免高频重绘闪烁
  if (Math.abs(ip - lastPct) < 0.5 && now - lastDraw < 200) {
    pending = [p, stage, file];
    if (!timerId) timerId = setTimeout(() => { timerId = 0; if (pending) { const a = pending; pending = null; drawProgress(...a); } }, 120);
    return;
  }
  lastPct = ip; lastDraw = now; pending = null;
  const w = ip + '%';
  $('pct').textContent = Math.floor(ip + 0.0001) + '%';
  $('barFill').style.width = w;
  $('bottomFill').style.width = w;
  if (stage !== undefined) { $('miniStage').textContent = stage; $('pctSub').textContent = stage; }
  if (file !== undefined) $('miniFile').textContent = file;
}
function handleHostMessage(e) {
  let m; try { m = JSON.parse(e.data); } catch(_) { return; }
  if (m.type === 'defaultPath' || m.type === 'path') $('installPath').value = m.path;
  else if (m.type === 'progress') drawProgress(m.percent, m.stage, m.file);
  else if (m.type === 'done') { drawProgress(100, '安装完成', 'RemoteDesk'); show('screenDone'); }
  else if (m.type === 'error') {
    show('screenWelcome');
    $('setupError').textContent = m.message || '安装失败，请重试';
    $('setupError').hidden = false;
    $('btnInstall').disabled = false;
    $('btnInstall').textContent = '重试安装';
  }
  // 自检回执：把界面真实显示的进度和当前可见页面回传 C++ 记录到日志
  if (m.type === 'progress' || m.type === 'done' || m.type === 'error') {
    const vis = ['screenWelcome','screenProgress','screenDone'].find(id => !$(id).hidden) || 'none';
    send({type:'uiAck', pct: $('pct').textContent, stage: $('pctSub').textContent, screen: vis});
  }
}
// WebView2 的 PostWebMessageAsString 派发到 window.chrome.webview；同时保留 window 监听作兼容
window.addEventListener('message', handleHostMessage);
if (window.chrome && window.chrome.webview) window.chrome.webview.addEventListener('message', handleHostMessage);
$('btnMin').onclick = () => send({type:'win', action:'minimize'});
$('btnClose').onclick = () => send({type:'win', action:'close'});
$('btnBrowse').onclick = () => send({type:'browse', current: $('installPath').value});
$('btnInstall').onclick = () => {
  const dir = $('installPath').value.trim();
  if (!dir) { $('setupError').textContent = '请选择安装位置'; $('setupError').hidden = false; return; }
  $('setupError').hidden = true;
  $('btnInstall').disabled = true; $('btnInstall').textContent = '安装中…';
  show('screenProgress');
  lastPct = -1; lastDraw = 0;
  drawProgress(0, '正在准备安装包', 'RemoteDesk.zip');
  send({type:'install', dir});
};
$('btnFinish').onclick = () => send({type:'finish', desktop: $('optDesktop').checked, taskbar: $('optTaskbar').checked, run: $('optRun').checked});
</script>
</body>
</html>)RDUI";
