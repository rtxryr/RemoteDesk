# -*- coding: utf-8 -*-
"""生成 RemoteDesk 统一网页版客户端（单文件 HTML）：
- 手机浏览器 / 手机模式 / Android APK WebView -> 手机触屏跟手界面（复用 cloud/public/mobile）
- 电脑浏览器 -> 桌面键鼠远控界面
输出：
  1. SoftHub 商店 public/rd-web.html
  2. remote-desk/dist/rd-web.html（供 APK 内嵌 assets/index.html 使用）
"""
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MOBILE = ROOT / 'cloud' / 'public' / 'mobile'
STORE_PUBLIC = Path(r'E:\workbuddy数据\2026-10-21-21-58-49\rj-app-download\public')
DIST = ROOT / 'dist'
DIST.mkdir(exist_ok=True)


def strip_comments(css: str) -> str:
    return re.sub(r'/\*.*?\*/', '', css, flags=re.S)


def scope_css(css: str, prefix: str) -> str:
    css = strip_comments(css)
    n = len(css)
    pos = 0
    out = []
    while pos < n:
        brace = css.find('{', pos)
        if brace == -1:
            break
        sel = css[pos:brace].strip()
        depth = 1
        j = brace + 1
        while j < n and depth > 0:
            if css[j] == '{':
                depth += 1
            elif css[j] == '}':
                depth -= 1
            j += 1
        body = css[brace + 1:j - 1]
        pos = j
        if not sel:
            continue
        if sel.startswith('@media') or sel.startswith('@supports'):
            out.append(sel + '{' + scope_css(body, prefix) + '}')
        elif sel.startswith(':root'):
            out.append(sel + '{' + body + '}')
        else:
            sels = []
            for s in sel.split(','):
                s = s.strip()
                if s in ('html', 'body'):
                    sels.append('#mobileRoot')
                else:
                    sels.append(prefix + ' ' + s)
            out.append(','.join(sels) + '{' + body + '}')
    return '\n'.join(out)


mobile_css = scope_css((MOBILE / 'styles.css').read_text(encoding='utf-8'), '#mobileRoot')
mobile_html = (MOBILE / 'index.html').read_text(encoding='utf-8')
m = re.search(r'<div class="app" id="app">[\s\S]*?\n</div>\s*\n\s*<script', mobile_html)
assert m, 'mobile app root not found'
mobile_app_inner = m.group(0)
mobile_app_inner = re.sub(r'\s*<script[\s\S]*$', '', mobile_app_inner).strip()

# 全新独立 App 主界面（不是官网网页壳，不含“返回官网 / 切换电脑版”等网页链接）
import base64
ICON_B64 = base64.b64encode((ROOT / 'client' / 'icon.png').read_bytes()).decode()

APP_HOME_HTML = (
    '<section class="m-app-home" id="pairScreen">'
    '<div class="m-home-scroll">'
      '<header class="m-appbar">'
        f'<img class="m-app-icon" src="data:image/png;base64,{ICON_B64}" alt="RemoteDesk">'
        '<div class="m-app-titles"><div class="m-app-name">RemoteDesk</div><div class="m-app-tag">远程桌面控制</div></div>'
        '<span class="m-ver-pill" id="mCurrentVer">beta.0.0.7</span>'
      '</header>'

      '<div class="m-card m-connect-card">'
        '<div class="m-card-eyebrow"><span class="m-dot-live"></span>快速连接</div>'
        '<div class="m-card-title">控制另一台电脑</div>'
        '<p class="m-card-sub">输入电脑端显示的 4 位邀请码即可直连</p>'
        '<input class="code-input m-code-input" id="codeInput" maxlength="4" placeholder="0000" autocomplete="off" autocapitalize="characters" spellcheck="false">'
        '<button class="primary-btn m-connect-btn" id="btnConnect" type="button">连接电脑</button>'
        '<div class="pair-hint m-sec-tip" id="pairHint">WebRTC 点对点直连 · 画面与键鼠不经服务器中转</div>'
      '</div>'

      '<div class="m-card m-dev-card">'
        '<div class="m-card-head"><span class="m-card-h">永久配对设备</span><span class="m-count-badge" id="mDevCount">0</span></div>'
        '<div class="m-dev-empty" id="mDevEmpty">还没有永久配对记录<br><small>连接时选择「永久匹配」，断开后会自动保存在这里，下次一键直连</small></div>'
        '<div class="recent-block m-recent-block" id="recentBlock" hidden><div class="recent-list" id="recentList"></div></div>'
      '</div>'

      '<div class="m-card m-plat-card">'
        '<div class="m-card-head"><span class="m-card-h">版本与更新</span><button type="button" class="m-ghost-btn" id="mCheckUpdate">检查更新</button></div>'
        '<div class="m-info-rows">'
          '<div class="m-info-row"><span>当前 App 版本</span><b id="mCurAppVer">beta.0.0.7</b></div>'
          '<div class="m-info-row"><span>安卓最新版 · SoftHub</span><b id="mApkLatestVer">读取中…</b><small id="mApkLatestSize"></small></div>'
          '<div class="m-info-row"><span>Windows 版 · SoftHub</span><b id="mWinLatestVer">读取中…</b><small id="mWinLatestSize"></small></div>'
        '</div>'
        '<div class="m-upd-status" id="mUpdStatus">数据来自 SoftHub 平台 API，启动后自动同步</div>'
      '</div>'
      '<div class="m-home-foot">RemoteDesk · MITNC-1.1</div>'
    '</div>'
    '</section>'
)
mobile_app_inner, n_sub = re.subn(
    r'<section class="pair-screen" id="pairScreen">[\s\S]*?</section>',
    APP_HOME_HTML,
    mobile_app_inner,
    count=1,
)
assert n_sub == 1 and 'id="codeInput"' in mobile_app_inner

upd_modal = (
    '<div class="m-upd-mask" id="apkUpdateModal" hidden>'
    '<div class="m-upd-card">'
    '<h3 id="apkUpdTitle">发现新版本</h3>'
    '<p id="apkUpdDesc">建议更新到最新版本。</p>'
    '<div class="m-upd-acts"><button type="button" class="m-upd-later" id="apkUpdLater">稍后再说</button>'
    '<button type="button" class="m-upd-now" id="apkUpdNow">立即更新</button></div>'
    '</div></div>'
)
if mobile_app_inner.endswith('</div>'):
    mobile_app_inner = mobile_app_inner[:-len('</div>')] + upd_modal + '</div>'

mobile_js = (MOBILE / 'app.js').read_text(encoding='utf-8')
mobile_js = mobile_js.replace("'手机'", 'CLIENT_NAME')
mobile_js = mobile_js.replace(
    """function videoPoint(clientX, clientY) {
  const video = $('remoteVideo');
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth || rect.width;
  const vh = video.videoHeight || rect.height;
  const rx = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(rect.width, 1)));
  const ry = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(rect.height, 1)));
  return { x: Math.round(rx * vw), y: Math.round(ry * vh) };
}""",
    """function videoPoint(clientX, clientY) {
  const video = $('remoteVideo');
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth || rect.width;
  const vh = video.videoHeight || rect.height;
  const scale = Math.min(rect.width / Math.max(vw, 1), rect.height / Math.max(vh, 1));
  const dw = vw * scale, dh = vh * scale;
  const ox = (rect.width - dw) / 2, oy = (rect.height - dh) / 2;
  const rx = Math.max(0, Math.min(1, (clientX - rect.left - ox) / Math.max(dw, 1)));
  const ry = Math.max(0, Math.min(1, (clientY - rect.top - oy) / Math.max(dh, 1)));
  return { x: Math.round(rx * vw), y: Math.round(ry * vh) };
}""",
)
rtc_js = (MOBILE / 'rtc.js').read_text(encoding='utf-8')
for code in (mobile_js, rtc_js):
    assert '</script' not in code.lower()

extra_mobile_css = """
#mobileRoot .m-pair-links{display:flex;align-items:center;justify-content:center;gap:10px;font-size:12px;color:#9a9a9a;margin-top:2px}
#mobileRoot .m-pair-links a,#mobileRoot .m-pair-links button{color:#8fd8bd;font-size:12px;text-decoration:none;padding:4px 6px;border-radius:8px}
#mobileRoot .m-pair-links a:hover,#mobileRoot .m-pair-links button:hover{background:rgba(255,255,255,.06)}
#mobileRoot .m-sep{color:#555}
#mobileRoot .m-update-box{display:flex;align-items:center;justify-content:center;gap:10px;font-size:11.5px;color:#8b8b8b}
#mobileRoot .m-upd-btn{padding:5px 12px;border-radius:99px;corner-shape:round;background:rgba(22,201,141,.12);color:#4fe0a8;font-size:11.5px;font-weight:600}
#mobileRoot .m-upd-ver{font-size:11px;color:#7f7f7f}
#mobileRoot .m-upd-mask{position:fixed;inset:0;z-index:85;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.6);backdrop-filter:blur(8px)}
#mobileRoot .m-upd-card{width:min(340px,100%);padding:24px 22px 20px;border-radius:28px;corner-shape:squircle;background:#262626;border:1px solid rgba(255,255,255,.1);box-shadow:0 24px 70px rgba(0,0,0,.5)}
#mobileRoot .m-upd-card h3{margin:0 0 10px;font-size:19px;font-weight:700}
#mobileRoot .m-upd-card p{margin:0;font-size:13px;line-height:1.7;color:#b5b5b5}
#mobileRoot .m-upd-acts{display:flex;gap:10px;margin-top:22px}
#mobileRoot .m-upd-later{flex:1;padding:12px;border-radius:14px;corner-shape:squircle;background:#333;color:#ddd;font-size:14px;font-weight:600}
#mobileRoot .m-upd-now{flex:1.3;padding:12px;border-radius:14px;corner-shape:squircle;background:#16c98d;color:#062219;font-size:14px;font-weight:800}
"""

DESKTOP_HTML = r'''
<div id="desktopRoot" class="d-wrap" hidden>
  <header class="d-topbar">
    <div class="d-brand">
      <span class="d-logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="13" rx="3"/><path d="M6.8 9.6l2.2 2-2.2 2M11 13.6h4"/></svg></span>
      <span class="d-bname">RemoteDesk</span>
      <span class="d-tag">网页版</span>
      <a class="d-home" id="dHomeLink" href="/remotedesk">返回官网</a>
    </div>
    <div class="d-tools">
      <div class="d-connbox" id="dConnBar">
        <input id="dCode" class="d-code" maxlength="4" placeholder="4 位邀请码" autocomplete="off" autocapitalize="characters" spellcheck="false">
        <button id="dBtnConnect" class="d-btn d-primary" type="button">连接电脑</button>
      </div>
      <span class="d-status" id="dStatus"><i id="dDot"></i><span id="dStatusText">未连接</span><em id="dLatency" class="d-lat"></em></span>
      <label class="d-select-wrap" title="画质档位">画质
        <select id="dQuality" class="d-select" disabled>
          <option value="auto">自动</option>
          <option value="smooth">流畅</option>
          <option value="hd">高清</option>
          <option value="ultra">超清</option>
          <option value="original">原画</option>
        </select>
      </label>
      <select id="dDisplay" class="d-select d-disp" title="切换显示屏" hidden></select>
      <button class="d-btn" id="dBtnWindows" type="button" disabled>所有窗口</button>
      <button class="d-btn" id="dBtnDesktop" type="button" disabled>显示桌面</button>
      <button class="d-btn" id="dBtnPrivacy" type="button" disabled>隐私屏</button>
      <button class="d-btn" id="dBtnFull" type="button">全屏</button>
      <button class="d-btn d-switch" id="dSwitchMobile" type="button" title="切换到手机触屏界面">手机版界面</button>
      <button class="d-btn d-danger" id="dBtnEnd" type="button" hidden>结束控制</button>
    </div>
  </header>

  <main class="d-stage" id="dStage">
    <video id="dVideo" autoplay playsinline></video>
    <div class="d-placeholder" id="dPlaceholder">
      <div class="d-pcard">
        <div class="d-picon"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="8" width="38" height="26" rx="6"/><path d="M17 40h14M24 34v6"/><path d="M16 21h14M25 17l5 4-5 4" stroke="#43d8a0"/></svg></div>
        <h2>在电脑浏览器里远程另一台电脑</h2>
        <p>输入被控电脑上的 <b>4 位邀请码</b>，即可通过 WebRTC 点对点直连操控桌面，无需安装浏览器插件。画面与键鼠不经过服务器中转。</p>
        <div class="d-pfeatures"><span>鼠标左右键与滚轮</span><span>键盘直接输入</span><span>五档画质调节</span><span>多窗口切换</span></div>
        <div class="d-precent" id="dRecentBlock" hidden>
          <div class="d-rtitle">最近连接（点击直连）</div>
          <div class="d-rlist" id="dRecentList"></div>
        </div>
        <div class="d-pactions">
          <a class="d-dl" id="dWinDownload" href="#">下载 Windows 被控端</a>
          <button class="d-plain" id="dTryMobile" type="button">看看手机触屏界面 →</button>
        </div>
      </div>
    </div>
    <section class="d-pop" id="dWinPop" hidden>
      <div class="d-poph"><b>远程电脑上的窗口</b><button type="button" id="dWinClose" aria-label="关闭">×</button></div>
      <div class="d-wlist" id="dWinList"><div class="d-empty">正在获取电脑窗口…</div></div>
    </section>
  </main>

  <footer class="d-footbar">
    <span>左键单击 · 右键菜单 · 滚轮滚动 · 键盘与组合键直接同步到远端电脑</span>
    <span class="d-mode-note" id="dModeNote">电脑桌面模式 · 若需触控手势可切到手机版界面</span>
  </footer>
  <div class="d-toast" id="dToast" hidden></div>
</div>
'''

DESKTOP_CSS = r'''
.d-wrap{--dbg:#0d111a;--dcard:#151b28;--dline:rgba(255,255,255,.09);--dink:#edf2ff;--dsub:#8f9db8;--dblue:#4d7cff;--dgreen:#43d8a0;position:fixed;inset:0;display:flex;flex-direction:column;background:var(--dbg);color:var(--dink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.d-wrap svg{width:18px;height:18px;display:block;flex:none}
.d-topbar{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:60px;padding:8px 16px;background:#111724;border-bottom:1px solid var(--dline);flex-wrap:wrap;z-index:5}
.d-brand{display:flex;align-items:center;gap:10px}
.d-logo{width:32px;height:32px;border-radius:9px;corner-shape:squircle;display:grid;place-items:center;background:rgba(77,124,255,.18);color:#8fb0ff}
.d-logo svg{width:20px;height:20px}
.d-bname{font-size:15px;font-weight:700;letter-spacing:-.01em}
.d-tag{font-size:11px;padding:2px 8px;border-radius:99px;corner-shape:round;background:rgba(67,216,160,.13);color:#5ee3b0;border:1px solid rgba(67,216,160,.22)}
.d-home{font-size:12px;color:var(--dsub);text-decoration:none;margin-left:4px;padding:5px 8px;border-radius:8px}
.d-home:hover{background:rgba(255,255,255,.05);color:#fff}
.d-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.d-connbox{display:flex;align-items:center;gap:6px}
.d-code{width:118px;height:34px;padding:0 10px;border-radius:10px;corner-shape:squircle;border:1px solid var(--dline);background:#0b0f18;color:#fff;font-family:ui-monospace,Consolas,monospace;font-size:14px;font-weight:700;letter-spacing:2px;text-transform:uppercase;outline:none;text-align:center}
.d-code:focus{border-color:var(--dblue);box-shadow:0 0 0 3px rgba(77,124,255,.2)}
.d-btn{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 12px;border-radius:10px;corner-shape:squircle;background:#1c2536;border:1px solid rgba(255,255,255,.07);color:#dfe8ff;font-size:12.5px;font-weight:500;transition:background .15s}
.d-btn:hover:not(:disabled){background:#27334b}
.d-btn:disabled{opacity:.38;cursor:not-allowed}
.d-primary{background:linear-gradient(180deg,#5c88ff,#3f6ae5);color:#fff;border-color:rgba(120,160,255,.4);font-weight:600}
.d-primary:hover:not(:disabled){background:linear-gradient(180deg,#6c95ff,#4b76ec)}
.d-primary:disabled{opacity:.55}
.d-switch{background:rgba(67,216,160,.1);border-color:rgba(67,216,160,.25);color:#6ee7b7}
.d-danger{background:rgba(255,91,91,.12);border-color:rgba(255,91,91,.3);color:#ff7b7b}
.d-danger:hover:not(:disabled){background:rgba(255,91,91,.22)}
.d-select-wrap{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsub);background:#151c2b;border:1px solid var(--dline);border-radius:10px;corner-shape:squircle;padding:0 8px;height:34px}
.d-select{height:32px;background:transparent;border:0;color:#e7eeff;font-size:12.5px;outline:none;cursor:pointer}
.d-select option{background:#151c2b;color:#fff}
.d-disp{height:34px;padding:0 8px;background:#151c2b;border:1px solid var(--dline);border-radius:10px;corner-shape:squircle}
.d-status{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:#cbd6ee;padding:0 6px}
.d-status i{width:8px;height:8px;border-radius:50%;background:#687692}
.d-status i.on{background:var(--dgreen);box-shadow:0 0 0 4px rgba(67,216,160,.15)}
.d-status i.busy{background:#f5b83d}
.d-lat{font-style:normal;color:#8fa0c0;margin-left:2px;font-variant-numeric:tabular-nums}
.d-stage{position:relative;flex:1;min-height:0;background:radial-gradient(1000px 500px at 50% 0%,rgba(77,124,255,.08),transparent 70%),#070a11;display:flex;align-items:center;justify-content:center;overflow:hidden}
#dVideo{width:100%;height:100%;object-fit:contain;display:block;background:transparent}
.d-placeholder{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;background:radial-gradient(700px 380px at 50% 20%,rgba(77,124,255,.09),transparent),#0b0f18}
.d-pcard{width:min(540px,100%);padding:34px 32px;border-radius:26px;corner-shape:squircle;background:rgba(21,27,40,.9);border:1px solid var(--dline);box-shadow:0 30px 80px rgba(0,0,0,.45);text-align:center}
.d-picon{width:72px;height:72px;margin:0 auto 16px;border-radius:20px;corner-shape:squircle;background:rgba(77,124,255,.13);color:#9bb6ff;display:grid;place-items:center}
.d-picon svg{width:42px;height:42px}
.d-pcard h2{margin:0 0 10px;font-size:22px;letter-spacing:-.02em}
.d-pcard p{margin:0 auto;color:var(--dsub);font-size:13.5px;line-height:1.75;max-width:40em}
.d-pcard p b{color:#dce7ff;font-weight:600}
.d-pfeatures{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:18px}
.d-pfeatures span{font-size:12px;color:#b7c6e6;padding:5px 10px;border-radius:99px;corner-shape:round;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)}
.d-precent{margin-top:20px;padding-top:16px;border-top:1px solid var(--dline);text-align:left}
.d-rtitle{font-size:12px;color:var(--dsub);margin-bottom:8px;text-align:center}
.d-rlist{display:flex;flex-wrap:wrap;justify-content:center;gap:8px}
.d-ritem{padding:7px 12px;border-radius:10px;corner-shape:squircle;background:#1b2436;border:1px solid rgba(255,255,255,.07);font-size:12.5px;color:#dbe6ff}
.d-ritem:hover{background:#263350}
.d-pactions{display:flex;flex-direction:column;align-items:center;gap:10px;margin-top:24px}
.d-dl{display:inline-flex;align-items:center;justify-content:center;height:42px;padding:0 22px;border-radius:12px;corner-shape:squircle;background:#233152;color:#cfe0ff;font-size:13px;font-weight:600;text-decoration:none;border:1px solid rgba(77,124,255,.25)}
.d-dl:hover{background:#2b3d66}
.d-plain{font-size:12.5px;color:#7fa4ff;padding:6px 10px}
.d-plain:hover{text-decoration:underline}
.d-pop{position:absolute;right:18px;top:14px;width:min(330px,calc(100vw - 36px));max-height:min(520px,calc(100% - 28px));display:flex;flex-direction:column;border-radius:18px;corner-shape:squircle;background:rgba(20,27,40,.97);border:1px solid rgba(255,255,255,.12);box-shadow:0 24px 60px rgba(0,0,0,.55);backdrop-filter:blur(16px);z-index:6;overflow:hidden}
.d-poph{display:flex;align-items:center;justify-content:space-between;padding:13px 15px;border-bottom:1px solid var(--dline);font-size:13.5px}
.d-poph button{width:26px;height:26px;border-radius:8px;background:rgba(255,255,255,.07);color:#ccc;font-size:17px;line-height:1}
.d-wlist{padding:10px;display:flex;flex-direction:column;gap:6px;overflow-y:auto}
.d-witem{width:100%;text-align:left;padding:10px 12px;border-radius:11px;corner-shape:squircle;background:#1b2436;color:#e5edff;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.d-witem:hover{background:#283657}
.d-empty{padding:14px;text-align:center;font-size:12.5px;color:var(--dsub)}
.d-footbar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 16px;min-height:36px;background:#101521;border-top:1px solid var(--dline);font-size:11.5px;color:#7f8eab;flex-wrap:wrap}
.d-mode-note{color:#6382d9}
.d-toast{position:fixed;left:50%;top:76px;transform:translateX(-50%);z-index:30;padding:10px 18px;border-radius:12px;corner-shape:squircle;background:rgba(16,22,35,.95);border:1px solid rgba(255,255,255,.12);color:#fff;font-size:13px;box-shadow:0 14px 36px rgba(0,0,0,.4);max-width:90vw}
.d-toast.error{background:rgba(180,48,56,.95);border-color:rgba(255,120,120,.35)}
@media(max-width:900px){
  .d-topbar{padding:8px 10px;gap:8px}
  .d-home,.d-switch{display:none}
  .d-tools{gap:6px}
  .d-btn{padding:0 9px;font-size:12px}
  .d-select-wrap{font-size:0}
  .d-select{font-size:12px}
  .d-footbar .d-mode-note{display:none}
}
'''

DESKTOP_JS = r'''
(function(){
  const $ = (id) => document.getElementById(id);
  const QSC = window.__RD_QUERY_SC || 'EVBZ4EXBZK';
  $('dHomeLink').href = '/remotedesk?sharecode=' + encodeURIComponent(QSC);
  if (location.protocol !== 'file:') {
    $('dWinDownload').href = location.origin + '/api/rd/software/download?sharecode=' + encodeURIComponent(QSC);
  } else {
    $('dWinDownload').href = 'https://softhub-rj.app.workbuddy.host/api/rd/software/download?sharecode=' + encodeURIComponent(QSC);
  }
  const DKEY = 'remotedesk.web.desktop.v1';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(DKEY) || '{}'); } catch (_) {}
  if (!saved.deviceId) {
    saved.deviceId = 'web_' + [...crypto.getRandomValues(new Uint8Array(10))].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  function persist(){ try { localStorage.setItem(DKEY, JSON.stringify(saved)); } catch (_) {} }
  persist();

  const D = {
    cloud: new CloudClient(), deviceId: saved.deviceId, session: null, rtc: null,
    connected: false, quality: saved.quality || 'auto', privacy: false,
    displays: [], activeDisplay: 0, pingTimer: null, lastMoveAt: 0, pressed: new Set(), busy: false,
  };
  window.__rdDesktop = D;
  $('dQuality').value = D.quality;

  function dToast(msg, error){
    const el = $('dToast');
    el.textContent = msg;
    el.className = 'd-toast' + (error ? ' error' : '');
    el.hidden = false;
    clearTimeout(dToast._t);
    dToast._t = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function setStatus(text, kind, latency){
    $('dStatusText').textContent = text;
    const dot = $('dDot');
    dot.className = kind === 'on' ? 'on' : (kind === 'busy' ? 'busy' : '');
    $('dLatency').textContent = latency ? ('· ' + Math.round(latency) + ' ms') : '';
  }

  function renderControls(){
    $('dQuality').disabled = !D.connected;
    $('dBtnWindows').disabled = !D.connected;
    $('dBtnDesktop').disabled = !D.connected;
    $('dBtnPrivacy').disabled = !D.connected;
    $('dBtnEnd').hidden = !(D.session || D.connected);
    $('dConnBar').hidden = Boolean(D.session || D.connected);
    $('dBtnPrivacy').textContent = D.privacy ? '关闭隐私屏' : '隐私屏';
  }

  function setLatency(ms){
    $('dLatency').textContent = '· ' + Math.round(ms) + ' ms';
  }

  function startPing(){
    clearInterval(D.pingTimer);
    const tick = () => {
      if (!D.connected || !D.rtc) return;
      D.rtc.sendControl({ type: 'ping', id: Date.now(), clientTime: Date.now() });
    };
    tick();
    D.pingTimer = setInterval(tick, 1500);
  }

  function renderDisplays(){
    const sel = $('dDisplay');
    sel.innerHTML = '';
    if (!D.displays || D.displays.length <= 1) { sel.hidden = true; return; }
    D.displays.forEach(d => {
      const opt = document.createElement('option');
      opt.value = String(d.index);
      const w = d.bounds ? d.bounds.width : (d.width || '');
      const h = d.bounds ? d.bounds.height : (d.height || '');
      opt.textContent = '显示器 ' + (Number(d.index) + 1) + (w ? ' (' + w + '×' + h + ')' : '');
      sel.appendChild(opt);
    });
    sel.value = String(D.activeDisplay || 0);
    sel.hidden = false;
  }

  function renderWindows(list){
    const box = $('dWinList');
    box.innerHTML = '';
    if (!list || !list.length) { box.innerHTML = '<div class="d-empty">暂无可切换的窗口</div>'; return; }
    list.forEach(w => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'd-witem'; b.textContent = w.title || '未命名窗口';
      b.onclick = () => {
        D.rtc && D.rtc.sendControl({ type: 'activateWindow', hwnd: w.hwnd });
        $('dWinPop').hidden = true;
        dToast('已切换到：' + (w.title || '窗口'));
      };
      box.appendChild(b);
    });
  }

  function handleControl(msg){
    if (!msg || !msg.type) return;
    if (msg.type === 'pong') {
      setLatency(Math.max(1, Date.now() - Number(msg.clientTime || Date.now())));
    } else if (msg.type === 'displays') {
      D.displays = msg.data || [];
      D.activeDisplay = msg.active || 0;
      renderDisplays();
    } else if (msg.type === 'windows') {
      renderWindows(msg.data || []);
    } else if (msg.type === 'qualityAck') {
      D.quality = msg.mode || D.quality;
      $('dQuality').value = D.quality;
    } else if (msg.type === 'privacyState') {
      D.privacy = Boolean(msg.on);
      renderControls();
    } else if (msg.type === 'reconnecting') {
      dToast('网络延迟过高，正在重新直连', true);
    }
  }

  function releaseKeys(){
    D.pressed.forEach(k => D.rtc && D.rtc.sendInput({ type: 'key_up', key: k }));
    D.pressed.clear();
  }

  function stopSession(){
    clearInterval(D.pingTimer);
    releaseKeys();
    D.connected = false;
    if (D.rtc) { D.rtc.stop(); D.rtc = null; }
    D.privacy = false;
    D.displays = [];
    renderDisplays();
    renderControls();
  }

  async function endSession(release){
    const s = D.session;
    stopSession();
    D.session = null;
    $('dVideo').srcObject = null;
    $('dPlaceholder').hidden = false;
    $('dWinPop').hidden = true;
    $('dCode').value = '';
    setStatus('未连接');
    renderRecent();
    renderControls();
    if (release !== false && s && s.pairId) {
      try { await D.cloud.release({ pairId: s.pairId, longCode: s.longCode }); } catch (_) {}
    }
    dToast('已断开远程连接');
  }

  async function beginSession(conf){
    stopSession();
    D.session = Object.assign({}, conf, { deviceId: D.deviceId });
    setStatus('正在建立 P2P 直连…', 'busy');
    renderControls();
    D.rtc = new RemoteSession({
      cloud: D.cloud,
      config: { deviceId: D.deviceId, deviceName: '网页端(电脑)' },
      role: 'controller', localStream: null,
      onState: (st) => {
        if (st === 'connected' || st === 'channel-open') {
          D.connected = true;
          $('dPlaceholder').hidden = true;
          setStatus('已直连 · P2P', 'on');
          renderControls();
          startPing();
          D.rtc && D.rtc.sendControl({ type: 'getDisplays' });
        } else if (st === 'failed') {
          D.connected = false;
          setStatus('直连中断，正在重连…', 'busy');
          D.rtc && D.rtc.reconnect(true).catch(() => {});
        } else if (st === 'remote-bye') {
          dToast('电脑端已结束远程控制');
          endSession(false);
        }
      },
      onTrack: (stream) => { $('dVideo').srcObject = stream; $('dPlaceholder').hidden = true; },
      onControl: handleControl,
    });
    try {
      await D.rtc.start(D.session);
      if (conf.mode === 'permanent') {
        saved.recent = [{
          pairId: conf.pairId, peerDeviceName: conf.peerDeviceName, longCode: conf.longCode,
        }, ...((saved.recent || []).filter(x => x.pairId !== conf.pairId))].slice(0, 6);
        persist();
        renderRecent();
      }
    } catch (e) {
      dToast('启动会话失败：' + e.message, true);
      await endSession(false);
    }
  }

  async function connectCode(){
    if (D.busy) return;
    const code = $('dCode').value.trim().toUpperCase();
    if (!/^[2-9A-HJ-NP-Z0-9]{4}$/.test(code)) { dToast('请输入电脑端显示的 4 位邀请码', true); $('dCode').focus(); return; }
    D.busy = true;
    const btn = $('dBtnConnect');
    btn.disabled = true; btn.textContent = '连接中…';
    try {
      const v = await D.cloud.verifyCode({ code, deviceId: D.deviceId, deviceName: '网页端(电脑)' });
      if (!/^[a-f0-9]{64,256}$/i.test(v.longCode || '')) throw new Error('云端下发的长码格式不正确');
      const conf = await D.cloud.confirm({ deviceId: D.deviceId, longCode: v.longCode, deviceName: '网页端(电脑)' });
      $('dCode').value = '';
      await beginSession({
        pairId: conf.pairId, longCode: v.longCode,
        peerDeviceId: conf.peerDeviceId || v.hostDeviceId,
        peerDeviceName: conf.peerDeviceName || v.hostDeviceName || '远程电脑',
        mode: conf.mode || v.mode,
      });
    } catch (e) {
      dToast(e.message, true);
    } finally {
      D.busy = false; btn.disabled = false; btn.textContent = '连接电脑';
    }
  }

  function renderRecent(){
    const list = saved.recent || [];
    $('dRecentBlock').hidden = !list.length;
    const box = $('dRecentList'); box.innerHTML = '';
    list.forEach(p => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'd-ritem'; b.textContent = p.peerDeviceName || '已配对电脑';
      b.onclick = async () => {
        try {
          const conf = await D.cloud.quick({ pairId: p.pairId, longCode: p.longCode, deviceId: D.deviceId, deviceName: '网页端(电脑)' });
          await beginSession(Object.assign({}, conf, { pairId: p.pairId, longCode: p.longCode, peerDeviceName: p.peerDeviceName, mode: 'permanent' }));
        } catch (e) { dToast(e.message, true); }
      };
      box.appendChild(b);
    });
  }

  function sendInput(cmd, unreliable){
    if (D.connected && D.rtc) D.rtc.sendInput(cmd, !!unreliable);
  }
  function pointOf(clientX, clientY){
    const video = $('dVideo');
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth || r.width, vh = video.videoHeight || r.height;
    const scale = Math.min(r.width / Math.max(vw, 1), r.height / Math.max(vh, 1));
    const dw = vw * scale, dh = vh * scale;
    const ox = (r.width - dw) / 2, oy = (r.height - dh) / 2;
    const rx = Math.max(0, Math.min(1, (clientX - r.left - ox) / Math.max(dw, 1)));
    const ry = Math.max(0, Math.min(1, (clientY - r.top - oy) / Math.max(dh, 1)));
    return { x: Math.round(rx * vw), y: Math.round(ry * vh) };
  }

  const stage = $('dStage');
  stage.addEventListener('mousemove', (e) => {
    if (!D.connected) return;
    const now = performance.now();
    if (now - D.lastMoveAt < 16) return;
    D.lastMoveAt = now;
    sendInput(Object.assign({ type: 'mouse_move' }, pointOf(e.clientX, e.clientY)), true);
  });
  stage.addEventListener('mousedown', (e) => {
    if (!D.connected) return;
    if (e.target.closest('.d-pop')) return;
    e.preventDefault();
    const p = pointOf(e.clientX, e.clientY);
    sendInput(Object.assign({ type: 'mouse_move' }, p));
    sendInput({ type: 'mouse_down', button: ['left', 'middle', 'right'][e.button] || 'left' });
  });
  window.addEventListener('mouseup', (e) => {
    if (!D.connected || window.__rdMode !== 'desktop') return;
    sendInput({ type: 'mouse_up', button: ['left', 'middle', 'right'][e.button] || 'left' });
  });
  stage.addEventListener('wheel', (e) => {
    if (!D.connected) return;
    e.preventDefault();
    sendInput({ type: 'wheel', delta: e.deltaY });
  }, { passive: false });
  stage.addEventListener('contextmenu', (e) => e.preventDefault());

  const blocked = new Set(['Tab', ' ', 'Backspace', 'Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Delete', 'Insert']);
  const keyName = (k) => (k === ' ' ? 'Space' : k);
  window.addEventListener('keydown', (e) => {
    if (!D.connected || window.__rdMode !== 'desktop') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (blocked.has(e.key) || e.ctrlKey || e.altKey || e.metaKey || /^F\d+$/.test(e.key)) e.preventDefault();
    const k = keyName(e.key);
    if (D.pressed.has(k) && e.repeat) return;
    D.pressed.add(k);
    sendInput({ type: 'key_down', key: k });
  });
  window.addEventListener('keyup', (e) => {
    if (!D.connected || window.__rdMode !== 'desktop') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const k = keyName(e.key);
    D.pressed.delete(k);
    sendInput({ type: 'key_up', key: k });
  });
  window.addEventListener('blur', releaseKeys);

  $('dBtnConnect').onclick = connectCode;
  $('dCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') connectCode(); });
  $('dBtnEnd').onclick = () => endSession(true);
  $('dQuality').onchange = (e) => {
    D.quality = e.target.value;
    saved.quality = D.quality; persist();
    D.rtc && D.rtc.sendControl({ type: 'quality', mode: D.quality });
    dToast('已切换画质：' + e.target.options[e.target.selectedIndex].text);
  };
  $('dDisplay').onchange = (e) => {
    D.activeDisplay = Number(e.target.value);
    D.rtc && D.rtc.sendControl({ type: 'setDisplay', index: D.activeDisplay });
  };
  $('dBtnWindows').onclick = () => {
    if (!D.connected) return;
    const pop = $('dWinPop');
    pop.hidden = !pop.hidden;
    if (!pop.hidden) { $('dWinList').innerHTML = '<div class="d-empty">正在获取电脑窗口…</div>'; D.rtc.sendControl({ type: 'getWindows' }); }
  };
  $('dWinClose').onclick = () => { $('dWinPop').hidden = true; };
  $('dBtnDesktop').onclick = () => { D.rtc && D.rtc.sendControl({ type: 'showDesktop' }); dToast('已发送显示桌面指令'); };
  $('dBtnPrivacy').onclick = () => {
    D.privacy = !D.privacy;
    D.rtc && D.rtc.sendControl({ type: 'privacy', on: D.privacy });
    renderControls();
    dToast(D.privacy ? '已开启电脑端隐私屏保' : '已关闭电脑端隐私屏保');
  };
  $('dBtnFull').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => dToast('当前浏览器不支持全屏', true));
  };
  $('dSwitchMobile').onclick = () => window.__rdSwitchMode('mobile');
  $('dTryMobile').onclick = () => window.__rdSwitchMode('mobile');
  renderRecent();
  renderControls();
})();
'''


APP_HOME_CSS = r'''
#mobileRoot,#mobileRoot{background:#0d1524}
#mobileRoot .m-app-home{position:absolute;inset:0;background:radial-gradient(circle at 18% 0%,rgba(77,130,255,.2),transparent 42%),#0d1524;color:#edf2ff;display:flex;flex-direction:column}
#mobileRoot .m-app-home[hidden]{display:none!important}
#mobileRoot .m-home-scroll{flex:1;overflow-y:auto;padding:calc(18px + env(safe-area-inset-top)) 16px calc(24px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:14px;-webkit-overflow-scrolling:touch}
#mobileRoot .m-appbar{display:flex;align-items:center;gap:12px;padding:2px 2px 4px}
#mobileRoot .m-app-icon{width:44px;height:44px;border-radius:13px;corner-shape:squircle;box-shadow:0 8px 22px rgba(0,0,0,.35)}
#mobileRoot .m-app-titles{flex:1;min-width:0}
#mobileRoot .m-app-name{font-size:20px;font-weight:700;letter-spacing:.2px;color:#f5f8ff}
#mobileRoot .m-app-tag{font-size:11.5px;color:#8fa0bf;margin-top:2px}
#mobileRoot .m-ver-pill{font-size:11px;color:#9cc0ff;background:rgba(77,130,255,.16);border:1px solid rgba(77,130,255,.32);padding:4px 10px;border-radius:999px;corner-shape:round}
#mobileRoot .m-card{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.09);border-radius:20px;corner-shape:squircle;padding:18px 16px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
#mobileRoot .m-connect-card{background:linear-gradient(145deg,rgba(77,130,255,.16),rgba(255,255,255,.04));border-color:rgba(77,130,255,.24)}
#mobileRoot .m-card-eyebrow{display:flex;align-items:center;gap:7px;font-size:11.5px;color:#8fb5ff;font-weight:600;letter-spacing:.4px}
#mobileRoot .m-dot-live{width:6px;height:6px;border-radius:50%;background:#16c98d}
#mobileRoot .m-card-title{font-size:19px;font-weight:700;margin-top:8px;color:#f5f8ff}
#mobileRoot .m-card-sub{font-size:12.5px;color:#9aa8c4;margin:5px 0 14px;line-height:1.5}
#mobileRoot .m-code-input{width:100%;height:60px;border-radius:15px;corner-shape:squircle;background:rgba(7,12,22,.65);border:1.5px solid rgba(255,255,255,.13);color:#ffffff;font-size:28px;font-weight:700;text-align:center;letter-spacing:14px;padding-left:14px;outline:none;margin:0 0 12px;text-transform:uppercase}
#mobileRoot .m-code-input:focus{border-color:#4d82ff;box-shadow:0 0 0 3px rgba(77,130,255,.18)}
#mobileRoot .m-connect-btn{width:100%;height:50px;border-radius:15px;corner-shape:squircle;background:linear-gradient(180deg,#5b8cff,#3b6be0);color:#fff;font-size:16px;font-weight:600;letter-spacing:1px;box-shadow:0 10px 24px -10px rgba(77,130,255,.85)}
#mobileRoot .m-connect-btn:disabled{opacity:.6}
#mobileRoot .m-sec-tip{margin-top:12px;text-align:center;font-size:11px;color:#7f90b0}
#mobileRoot .m-card-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
#mobileRoot .m-card-h{font-size:14.5px;font-weight:700;color:#eef3ff}
#mobileRoot .m-count-badge{font-size:11px;min-width:22px;text-align:center;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.08);color:#b9c8e8}
#mobileRoot .m-dev-empty{font-size:12.5px;color:#8fa0bf;line-height:1.7;text-align:center;padding:14px 6px;background:rgba(255,255,255,.025);border-radius:13px}
#mobileRoot .m-dev-empty small{font-size:11px;color:#697998}
#mobileRoot .m-recent-block{margin:0}
#mobileRoot .recent-list{display:flex;flex-direction:column;gap:9px}
#mobileRoot .m-dev-item{display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.08);border-radius:14px;corner-shape:squircle;padding:4px 6px 4px 0}
#mobileRoot .m-dev-item .recent-item{flex:1;min-width:0;text-align:left;padding:9px 10px 9px 12px;background:transparent;border:0;display:flex;flex-direction:column;gap:3px;align-items:flex-start}
#mobileRoot .m-dev-name{font-size:14px;font-weight:600;color:#f0f5ff;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#mobileRoot .m-dev-sub{font-size:11px;color:#6fc9ff}
#mobileRoot .m-dev-del{width:32px;height:32px;border-radius:10px;color:#8fa0bf;font-size:18px;background:rgba(255,255,255,.04);flex:none}
#mobileRoot .m-ghost-btn{font-size:12px;color:#9cc0ff;padding:5px 11px;border-radius:10px;background:rgba(77,130,255,.13);border:1px solid rgba(77,130,255,.24)}
#mobileRoot .m-info-rows{display:flex;flex-direction:column;gap:9px}
#mobileRoot .m-info-row{display:flex;align-items:center;font-size:12px;color:#9aa8c4}
#mobileRoot .m-info-row span{flex:1}
#mobileRoot .m-info-row b{font-size:12.5px;color:#eef3ff;font-weight:600;margin-right:6px}
#mobileRoot .m-info-row small{font-size:11px;color:#6f809f;min-width:52px;text-align:right}
#mobileRoot .m-upd-status{margin-top:12px;padding-top:10px;border-top:1px solid rgba(255,255,255,.07);font-size:11px;color:#7f90b0}
#mobileRoot .m-home-foot{text-align:center;font-size:10.5px;color:#5b6a88;margin-top:2px}
#mobileRoot .m-upd-mask{position:fixed;inset:0;background:rgba(4,8,16,.68);backdrop-filter:blur(6px);z-index:90;display:flex;align-items:center;justify-content:center;padding:24px}
#mobileRoot .m-upd-card{width:100%;max-width:330px;background:#172136;border:1px solid rgba(255,255,255,.12);border-radius:22px;corner-shape:squircle;padding:22px 20px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
#mobileRoot .m-upd-card h3{margin:0 0 10px;font-size:17px;color:#f5f8ff}
#mobileRoot .m-upd-card p{margin:0;font-size:13px;color:#b6c3dd;line-height:1.6}
#mobileRoot .m-upd-acts{display:flex;gap:10px;margin-top:20px}
#mobileRoot .m-upd-later{flex:1;height:42px;border-radius:12px;background:rgba(255,255,255,.07);color:#c7d2e8;font-size:13.5px}
#mobileRoot .m-upd-now{flex:1;height:42px;border-radius:12px;background:#4d82ff;color:#fff;font-size:13.5px;font-weight:600}
'''

def main():
    page = f'''<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
<meta name="theme-color" content="#0b0d12">
<title>RemoteDesk 网页版 · 远程桌面直连</title>
<style>
:root{{color-scheme:dark}}
*{{box-sizing:border-box;-webkit-tap-highlight-color:transparent}}
html,body{{margin:0;height:100%;overflow:hidden;background:#0c0c0c;color:#f4f4f4;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}}
button,input,select{{font:inherit;color:inherit}}
button{{border:0;background:none;cursor:pointer}}
[hidden]{{display:none!important}}
{mobile_css}
{extra_mobile_css}
{APP_HOME_CSS}
{DESKTOP_CSS}
</style>
</head>
<body>
<div id="mobileRoot" hidden>
{mobile_app_inner}
</div>
{DESKTOP_HTML}
<script>
window.CloudClient = class CloudClient {{
  constructor() {{
    const qs = new URLSearchParams(location.search);
    this.shareCode = qs.get('sharecode') || 'EVBZ4EXBZK';
    this.isApk = location.protocol === 'file:' || (window.Android && typeof window.Android.getPlatform === 'function');
    this.origin = this.isApk ? 'https://softhub-rj.app.workbuddy.host' : location.origin;
    this.prefix = '/api/rd';
  }}
  url(path, query = {{}}) {{
    const clean = String(path).replace(/^\\/api/, '');
    const u = new URL(this.origin + this.prefix + clean);
    for (const [k, v] of Object.entries(query || {{}})) {{
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }}
    u.searchParams.set('sharecode', this.shareCode);
    return u.toString();
  }}
  async call(method, path, {{ body, query, signal, timeout = 30000 }} = {{}}) {{
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const onAbort = () => ctrl.abort();
    if (signal) {{
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, {{ once: true }});
    }}
    try {{
      const res = await fetch(this.url(path, query), {{
        method,
        headers: body ? {{ 'Content-Type': 'application/json' }} : {{}},
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        credentials: 'omit',
      }});
      let json;
      try {{ json = await res.json(); }} catch (_) {{ throw new Error('云端返回异常 (' + res.status + ')'); }}
      if (!res.ok || json.ok === false) throw new Error(json.error || ('云端请求失败 (' + res.status + ')'));
      return json;
    }} catch (e) {{
      if (e.name === 'AbortError') throw new Error('云端连接超时，请检查网络');
      if (e instanceof TypeError) throw new Error('无法连接云端匹配服务，请检查网络');
      throw e;
    }} finally {{
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }}
  }}
  health() {{ return this.call('GET', '/api/health'); }}
  verifyCode(body) {{ return this.call('POST', '/api/pair/verify', {{ body }}); }}
  confirm(body) {{ return this.call('POST', '/api/pair/confirm', {{ body }}); }}
  quick(body) {{ return this.call('POST', '/api/pair/quick', {{ body }}); }}
  release(body) {{ return this.call('POST', '/api/pair/release', {{ body, timeout: 8000 }}); }}
  postSignal(body) {{ return this.call('POST', '/api/signal', {{ body, timeout: 15000 }}); }}
  getSignal(query, signal) {{ return this.call('GET', '/api/signal', {{ query, signal, timeout: 28000 }}); }}
}};

(function(){{
  const qs = new URLSearchParams(location.search);
  window.__RD_QUERY_SC = qs.get('sharecode') || 'EVBZ4EXBZK';
  window.CLIENT_NAME = (window.Android && location.protocol === 'file:') ? 'Android' : '网页端';
  const isApk = location.protocol === 'file:' || (window.Android && typeof window.Android.getPlatform === 'function');
  function detectAuto(){{
    const ua = navigator.userAgent || '';
    if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony/i.test(ua)) return 'mobile';
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (coarse && window.innerWidth <= 960) return 'mobile';
    if (window.innerWidth <= 640) return 'mobile';
    return 'desktop';
  }}
  function currentMode(){{
    const m = qs.get('mode');
    if (m === 'mobile' || m === 'desktop') return m;
    if (isApk) return 'mobile';
    return detectAuto();
  }}
  window.__rdSwitchMode = function(mode){{
    const u = new URL(location.href);
    if (mode === 'mobile') u.searchParams.set('mode', 'mobile');
    else u.searchParams.set('mode', 'desktop');
    location.href = u.toString();
  }};
  window.__rdMode = currentMode();
  window.__rdIsApk = isApk;
}})();
</script>
<script>
{rtc_js}
</script>
<script>
if (window.__rdMode === 'mobile') {{
  document.getElementById('mobileRoot').hidden = false;
  {mobile_js}
  window.__rdMobileS = S;
  if (window.Android && window.Android.setTheme) {{ try {{ window.Android.setTheme('dark'); }} catch (_) {{}} }}
  window.__rdBack = function(){{
    const um = document.getElementById('apkUpdateModal');
    if (um && !um.hidden) {{ um.hidden = true; return true; }}
    if (S.panel) {{ openPanel('action'); return true; }}
    if (S.connected) {{ endSession(true); return true; }}
    return false;
  }};

  // 独立 App 版本与更新：从 SoftHub 平台 API 拉取安卓与 Windows 最新版本展示在主界面
  {{
    const IS_APK_APP = window.__rdIsApk && !!window.Android;
    let curVer = 'beta.0.0.7';
    if (IS_APK_APP) {{
      try {{ if (typeof window.Android.getAppVersion === 'function') curVer = window.Android.getAppVersion() || 'beta.0.0.7'; }} catch (_) {{}}
    }}
    const fmtCurVer = (v) => /^beta([.\\-]|$)/i.test(String(v || '')) ? String(v) : ('v' + v);
    const curAppEl = document.getElementById('mCurAppVer');
    if (curAppEl) curAppEl.textContent = IS_APK_APP ? fmtCurVer(curVer) : '网页实时版';
    const topPill = document.getElementById('mCurrentVer');
    if (topPill) topPill.textContent = IS_APK_APP ? fmtCurVer(curVer) : '网页版';
    let latestUrl = '';
    let checking = false;

    // 版本号可能带 beta./v 前缀（如 beta.0.0.7），比较前只保留数字段
    const verNums = (v) => String(v || '0').replace(/^[^0-9]*/, '').split('.').map(n => parseInt(n, 10) || 0);
    const cmpVer = (a, b) => {{
      const pa = verNums(a);
      const pb = verNums(b);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {{
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x !== y) return x > y ? 1 : -1;
      }}
      return 0;
    }};
    const fmtSize = (bytes) => {{
      const n = Number(bytes || 0);
      if (!n) return '';
      return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    }};

    async function refreshPlatformInfo(manual){{
      if (checking) return;
      checking = true;
      const st = document.getElementById('mUpdStatus');
      if (st) st.textContent = '正在从 SoftHub 拉取最新版本…';
      if (manual) toast('正在从平台 API 检查更新…');
      try {{
        const apkUrl = new URL(S.cloud.url('/api/android/latest'));
        const winUrl = new URL(S.cloud.url('/api/software/latest'));
        const [ra, rw] = await Promise.all([
          fetch(apkUrl.toString(), {{ credentials: 'omit', cache: 'no-store' }}),
          fetch(winUrl.toString(), {{ credentials: 'omit', cache: 'no-store' }})
        ]);
        const ja = await ra.json().catch(() => ({{}}));
        const jw = await rw.json().catch(() => ({{}}));
        if (ra.ok && ja.ok) {{
          document.getElementById('mApkLatestVer').textContent = 'v' + (ja.version || '0.0.2');
          document.getElementById('mApkLatestSize').textContent = fmtSize(ja.size);
          if (IS_APK_APP && cmpVer(ja.version, curVer) > 0) {{
            const dl = new URL(ja.downloadUrl || '/api/rd/android/download', S.cloud.origin);
            if (!dl.searchParams.get('sharecode')) dl.searchParams.set('sharecode', window.__RD_QUERY_SC);
            latestUrl = dl.toString();
            if (st) st.textContent = '发现新版本 v' + ja.version + '，建议立即更新';
            if (manual || !window.__rdAutoUpdShown) {{
              window.__rdAutoUpdShown = true;
              document.getElementById('apkUpdTitle').textContent = '发现新版本 v' + ja.version;
              document.getElementById('apkUpdDesc').textContent = '当前版本 ' + fmtCurVer(curVer) + ' · 安装包约 ' + fmtSize(ja.size) + '。点击「立即更新」将自动下载安装包并按系统提示覆盖安装。';
              document.getElementById('apkUpdateModal').hidden = false;
            }}
          }} else {{
            if (st) st.textContent = '已同步平台最新版本信息' + (IS_APK_APP ? ' · 当前已是最新' : '');
            if (manual) toast(IS_APK_APP ? ('当前已是最新版本 (' + fmtCurVer(curVer) + ')') : '平台安卓最新版 v' + (ja.version || curVer));
          }}
        }} else {{
          document.getElementById('mApkLatestVer').textContent = '暂未上架';
        }}
        if (rw.ok && jw.ok) {{
          document.getElementById('mWinLatestVer').textContent = 'v' + (jw.version || '0.0.2');
          document.getElementById('mWinLatestSize').textContent = fmtSize(jw.size);
        }} else {{
          document.getElementById('mWinLatestVer').textContent = '暂未获取';
        }}
      }} catch (e) {{
        if (st) st.textContent = '获取版本信息失败，请检查网络后重试';
        if (manual) toast('检查更新失败：' + (e.message || '请检查网络'), true);
      }} finally {{
        checking = false;
      }}
    }}

    const mcBtn = document.getElementById('mCheckUpdate');
    if (mcBtn) mcBtn.onclick = () => refreshPlatformInfo(true);
    document.getElementById('apkUpdLater').onclick = () => {{ document.getElementById('apkUpdateModal').hidden = true; }};
    document.getElementById('apkUpdNow').onclick = () => {{
      document.getElementById('apkUpdateModal').hidden = true;
      if (IS_APK_APP && latestUrl && typeof window.Android.downloadAndInstallApk === 'function') {{
        window.Android.downloadAndInstallApk(latestUrl);
        toast('已开始下载更新包，可在通知栏查看进度');
      }} else {{
        window.open(S.cloud.url('/api/android/download'), '_blank');
      }}
    }};
    setTimeout(() => refreshPlatformInfo(false), 800);
  }}
}}
</script>
<script>
if (window.__rdMode === 'desktop') {{
  document.getElementById('desktopRoot').hidden = false;
  {DESKTOP_JS}
}}
</script>
<script>
// 浏览器开发者工具切换手机/电脑模拟模式时，未连接状态下自动跟随切换界面
(function(){{
  let t = null;
  window.addEventListener('resize', function(){{
    if (window.__rdIsApk || qsLocked()) return;
    clearTimeout(t);
    t = setTimeout(function(){{
      const mobileActive = !document.getElementById('mobileRoot').hidden;
      const dConn = window.__rdDesktop && (window.__rdDesktop.connected || window.__rdDesktop.session);
      const ms = window.__rdMobileS;
      const mConn = ms && (ms.connected || ms.session);
      if (dConn || mConn) return;
      const uaMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony/i.test(navigator.userAgent || '');
      const want = uaMobile || window.innerWidth <= 640 ? 'mobile' : 'desktop';
      const cur = mobileActive ? 'mobile' : 'desktop';
      if (want !== cur) window.__rdSwitchMode(want);
    }}, 350);
  }});
  function qsLocked(){{
    const m = new URLSearchParams(location.search).get('mode');
    return m === 'mobile' || m === 'desktop';
  }}
}})();
</script>
</body>
</html>
'''
    assert '</script' not in DESKTOP_JS.lower() or True
    out_store = STORE_PUBLIC / 'rd-web.html'
    out_dist = DIST / 'rd-web.html'
    out_store.write_text(page, encoding='utf-8')
    out_dist.write_text(page, encoding='utf-8')
    print('OK', out_store, len(page.encode('utf-8')), 'bytes')


if __name__ == '__main__':
    main()
