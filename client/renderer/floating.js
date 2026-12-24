'use strict';

const $ = (id) => document.getElementById(id);
const badge = $('badge');
const peek = $('peek');
const notice = $('notice');

let pressTimer = null;
let dragging = false;
let moved = false;
let startX = 0;
let startY = 0;
let lastX = 0;
let lastY = 0;
let startAt = 0;
let collapsed = false;

function clearPress() {
  if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
}

badge.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  badge.setPointerCapture?.(e.pointerId);
  startX = lastX = e.clientX;
  startY = lastY = e.clientY;
  startAt = Date.now();
  moved = false;
  dragging = false;
  clearPress();
  // 长按 360ms 进入拖动模式
  pressTimer = setTimeout(() => {
    dragging = true;
    badge.classList.add('dragging');
    rd.floatDragStart();
  }, 360);
});

badge.addEventListener('pointermove', (e) => {
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  lastX = e.clientX;
  lastY = e.clientY;
  if (!dragging) {
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) {
      moved = true;
      clearPress();
    }
    return;
  }
  rd.floatDrag(dx, dy);
});

function endPress(e) {
  clearPress();
  if (dragging) {
    dragging = false;
    badge.classList.remove('dragging');
    rd.floatDragEnd();
    return;
  }
  if (!moved && Date.now() - startAt < 1200 && e?.type !== 'pointercancel') {
    rd.floatClick();
  }
}
badge.addEventListener('pointerup', endPress);
badge.addEventListener('pointercancel', endPress);

peek.addEventListener('pointerenter', () => {
  collapsed = false;
  rd.floatExpand();
});
peek.addEventListener('click', () => {
  collapsed = false;
  rd.floatExpand();
});

rd.onFloatState((st) => {
  const active = Boolean(st?.controlled);
  collapsed = Boolean(st?.collapsed);
  badge.hidden = collapsed;
  peek.hidden = !collapsed;
  notice.hidden = true; // 不再弹出超出 68px 窗口宽度的长条提示气泡
  $('noticeTitle').textContent = active ? '当前电脑正在被远程控制中' : 'RemoteDesk 已就绪';
  $('noticeSub').textContent = active ? '鼠标与键盘由主控端操作 · 贴边可隐藏图标' : '生成邀请码后即可开始远程控制';
  $('noticeDot').classList.toggle('idle', !active);
});
