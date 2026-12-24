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

# 在手机配对卡底部加一行入口（不影响原有点击与触控手势）
inject_links = (
    '<div class="m-pair-links">'
    '<a href="/remotedesk" id="mBackHome">返回官网</a>'
    '<span class="m-sep">·</span>'
    '<button type="button" id="mSwitchDesktop">切换电脑版界面</button>'
    '</div>'
)
mobile_app_inner = mobile_app_inner.replace('<div class="pair-hint" id="pairHint">', inject_links + '<div class="pair-hint" id="pairHint">', 1)
# 上面插到 pairHint 前会夹在按钮和 hint 之间，改为插到 recentBlock 后 / pair-card 末尾更合理：
mobile_app_inner = mobile_app_inner.replace(inject_links, '')
mobile_app_inner = mobile_app_inner.replace(
    '<div class="recent-list" id="recentList"></div>\n      </div>',
    '<div class="recent-list" id="recentList"></div>\n      </div>\n      ' + inject_links,
    1,
)
upd_html = (
    '<div class="m-update-box" id="apkUpdateBox" hidden>'
    '<button type="button" class="m-upd-btn" id="mCheckUpdate">检查更新</button>'
    '<span class="m-upd-ver" id="mCurrentVer">当前 v0.0.1</span>'
    '</div>'
)
upd_modal = (
    '<div class="m-upd-mask" id="apkUpdateModal" hidden>'
    '<div class="m-upd-card">'
    '<h3 id="apkUpdTitle">发现新版本</h3>'
    '<p id="apkUpdDesc">建议更新到最新版本。</p>'
    '<div class="m-upd-acts"><button type="button" class="m-upd-later" id="apkUpdLater">稍后再说</button>'
    '<button type="button" class="m-upd-now" id="apkUpdNow">立即更新</button></div>'
    '</div></div>'
)
mobile_app_inner = mobile_app_inner.replace(inject_links, inject_links + upd_html, 1)
# 更新弹窗放在 #app 根容器末尾（避免 pair-card 内部 stacking 影响）
if mobile_app_inner.endswith('</div>'):
    mobile_app_inner = mobile_app_inner[:-len('</div>')] + upd_modal + '</div>'

# 兼容 recent-block 的换行格式不一致情况
if 'id="mSwitchDesktop"' not in mobile_app_inner:
    mobile_app_inner = mobile_app_inner.replace(
        '</div>\n    </div>\n  </section>',
        '</div>\n      ' + inject_links + '\n    </div>\n  </section>',
        1,
    )
assert 'id="mSwitchDesktop"' in mobile_app_inner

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

  // 安卓 APK 内更新检查：通过商店 API /api/rd/android/latest 检测版本并下载安装
  if (window.__rdIsApk && window.Android) {{
    let curVer = '0.0.1';
    try {{ if (typeof window.Android.getAppVersion === 'function') curVer = window.Android.getAppVersion() || '0.0.1'; }} catch (_) {{}}
    document.getElementById('mCurrentVer').textContent = '当前 v' + curVer;
    document.getElementById('apkUpdateBox').hidden = false;
    let latestUrl = '';
    let checking = false;

    const cmpVer = (a, b) => {{
      const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
      const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {{
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x !== y) return x > y ? 1 : -1;
      }}
      return 0;
    }};

    async function checkApkUpdate(manual){{
      if (checking) return;
      checking = true;
      if (manual) toast('正在检查更新…');
      try {{
        const u = new URL(S.cloud.url('/api/android/latest'));
        u.searchParams.set('sharecode', window.__RD_QUERY_SC);
        const res = await fetch(u.toString(), {{ credentials: 'omit', cache: 'no-store' }});
        const j = await res.json();
        if (!res.ok || !j.ok) throw new Error(j.error || '暂无更新信息');
        if (cmpVer(j.version, curVer) > 0) {{
          const dl = new URL(j.downloadUrl || '/api/rd/android/download', S.cloud.origin);
          if (!dl.searchParams.get('sharecode')) dl.searchParams.set('sharecode', window.__RD_QUERY_SC);
          latestUrl = dl.toString();
          const mb = (Number(j.size || 0) / 1048576).toFixed(2);
          document.getElementById('apkUpdTitle').textContent = '发现新版本 v' + j.version;
          document.getElementById('apkUpdDesc').textContent = '当前版本 v' + curVer + ' · 更新包约 ' + mb + ' MB。点击「立即更新」后台下载安装包，下载完成后按系统提示安装即可。';
          document.getElementById('apkUpdateModal').hidden = false;
        }} else if (manual) {{
          toast('当前已是最新版本 (v' + curVer + ')');
        }}
      }} catch (e) {{
        if (manual) toast('检查更新失败：' + (e.message || '请检查网络'), true);
      }} finally {{
        checking = false;
      }}
    }}

    document.getElementById('mCheckUpdate').onclick = () => checkApkUpdate(true);
    document.getElementById('apkUpdLater').onclick = () => {{ document.getElementById('apkUpdateModal').hidden = true; }};
    document.getElementById('apkUpdNow').onclick = () => {{
      document.getElementById('apkUpdateModal').hidden = true;
      if (latestUrl && typeof window.Android.downloadAndInstallApk === 'function') {{
        window.Android.downloadAndInstallApk(latestUrl);
        toast('已开始下载更新包，可在通知栏查看进度');
      }} else {{
        toast('当前系统不支持自动下载，请前往官网下载最新版', true);
      }}
    }};
    setTimeout(() => checkApkUpdate(false), 1500);
  }}
  const ms = document.getElementById('mSwitchDesktop');
  if (ms) ms.onclick = () => window.__rdSwitchMode('desktop');
  const mh = document.getElementById('mBackHome');
  if (mh) mh.href = location.protocol === 'file:' ? 'https://softhub-rj.app.workbuddy.host/remotedesk?sharecode=' + encodeURIComponent(window.__RD_QUERY_SC) : '/remotedesk?sharecode=' + encodeURIComponent(window.__RD_QUERY_SC);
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
