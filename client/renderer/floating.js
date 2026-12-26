'use strict';

const $ = (id) => document.getElementById(id);
const root = $('root');
const badge = $('badge');
const panel = $('panel');
const panelList = $('panelList');
const panelEmpty = $('panelEmpty');
const panelClose = $('panelClose');

const FLOAT_ICON_SIZE = 68;
const FLOAT_PAD = 5;
const FLOAT_PANEL_W = 304;
const FLOAT_GAP = 12;

let cur = { controlled: false, panelOpen: false, side: 'left', devices: [], iconX: 0, iconY: 0 };
let down = false;
let dragging = false;
let moved = false;
let startX = 0;
let startY = 0;
let lastX = 0;
let lastY = 0;

function render() {
  const st = cur;
  const expanded = Boolean(st.panelOpen);
  root.classList.toggle('expanded', expanded);
  root.classList.toggle('side-left', st.side !== 'right');
  root.classList.toggle('side-right', st.side === 'right');
  badge.style.left = (Number(st.iconX) || 0) + FLOAT_PAD + 'px';
  badge.style.top = (Number(st.iconY) || 0) + FLOAT_PAD + 'px';
  panel.hidden = !expanded;
  if (expanded) {
    panel.style.left = (st.side === 'right' ? FLOAT_ICON_SIZE + FLOAT_GAP : 0) + 'px';
    panel.style.top = '0px';
    panel.style.width = FLOAT_PANEL_W + 'px';
  }
  renderDevices(Array.isArray(st.devices) ? st.devices : []);
}

// 关闭按钮 / 点击面板以外的空白区域 → 收起面板
panelClose.addEventListener('click', (e) => {
  e.stopPropagation();
  rd.floatPanel(false);
});
root.addEventListener('pointerdown', (e) => {
  if (!cur.panelOpen) return;
  if (e.target.closest('#panel') || e.target.closest('#badge')) return;
  rd.floatPanel(false);
});

function renderDevices(devices) {
  panelEmpty.hidden = devices.length > 0;
  panelList.innerHTML = '';
  devices.forEach((d) => {
    const row = document.createElement('div');
    row.className = 'dev-row';
    const dot = document.createElement('span');
    dot.className = 'dev-dot';
    const meta = document.createElement('div');
    meta.className = 'dev-meta';
    const name = document.createElement('div');
    name.className = 'dev-name';
    name.textContent = (d && d.name) || '未知设备';
    name.title = name.textContent;
    const sub = document.createElement('div');
    sub.className = 'dev-sub';
    sub.textContent = '正在远程控制本机';
    meta.appendChild(name);
    meta.appendChild(sub);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dev-kick';
    btn.textContent = '断开连接';
    btn.title = '断开与该设备的连接';
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '断开中…';
      try {
        const ok = await rd.floatDisconnect();
        if (!ok) {
          btn.disabled = false;
          btn.textContent = '断开连接';
        }
      } catch (_) {
        btn.disabled = false;
        btn.textContent = '断开连接';
      }
    });
    row.appendChild(dot);
    row.appendChild(meta);
    row.appendChild(btn);
    panelList.appendChild(row);
  });
}

badge.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  try { badge.setPointerCapture(e.pointerId); } catch (_) {}
  down = true;
  dragging = false;
  moved = false;
  startX = lastX = e.screenX;
  startY = lastY = e.screenY;
});

badge.addEventListener('pointermove', (e) => {
  if (!down) return;
  if (!dragging) {
    if (Math.hypot(e.screenX - startX, e.screenY - startY) <= 6) return;
    dragging = true;
    moved = true;
    badge.classList.add('dragging');
    rd.floatDragStart();
  }
  const dx = e.screenX - lastX;
  const dy = e.screenY - lastY;
  lastX = e.screenX;
  lastY = e.screenY;
  if (dx || dy) rd.floatDrag(dx, dy);
});

function endPointer(e) {
  if (!down) return;
  down = false;
  if (dragging) {
    dragging = false;
    badge.classList.remove('dragging');
    rd.floatDragEnd();
    return;
  }
  if (!moved && e && e.type !== 'pointercancel') rd.floatClick();
}
badge.addEventListener('pointerup', endPointer);
badge.addEventListener('pointercancel', endPointer);

// 兜底：窗口失焦（点击了屏幕其他位置）时收起面板
window.addEventListener('blur', () => {
  if (cur.panelOpen) rd.floatPanel(false);
});

rd.onFloatState((st) => {
  cur = {
    controlled: Boolean(st && st.controlled),
    panelOpen: Boolean(st && st.panelOpen),
    side: (st && st.side) || 'left',
    devices: Array.isArray(st && st.devices) ? st.devices : [],
    iconX: Number(st && st.iconX) || 0,
    iconY: Number(st && st.iconY) || 0,
  };
  render();
});

render();
