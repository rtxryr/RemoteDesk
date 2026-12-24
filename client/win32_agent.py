# -*- coding: utf-8 -*-
"""
RemoteDesk Win32 输入代理 + 多屏 GDI 屏幕捕获 + 隐私屏保 + 窗口管理
常驻进程：
  - stdin 接收 JSON 行指令，调用 user32.SendInput 注入键鼠事件
  - stdout 输出 JSON 行状态（ready / pong / window_list / error）
  - fd 3 输出二进制视频帧：[uint32 LE 长度][JPEG 字节]
不依赖 WGC，兼容被系统限制 Windows Graphics Capture 的会话。
"""
import ctypes
import io
import json
import os
import struct
import sys
import threading
import time
from ctypes import wintypes

user32 = ctypes.windll.user32
shcore = getattr(ctypes.windll, 'shcore', None)
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32

# DPI 感知：Per-Monitor v2，确保捕获像素与 SendInput 坐标一致
try:
    if shcore:
        shcore.SetProcessDpiAwareness(2)
    else:
        user32.SetProcessDPIAware()
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

try:
    from PIL import Image, ImageGrab, ImageDraw, ImageFont
    HAS_PIL = True
except Exception:
    HAS_PIL = False

ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_ulong
LRESULT = ctypes.c_ssize_t

class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ('dx', wintypes.LONG), ('dy', wintypes.LONG),
        ('mouseData', wintypes.DWORD), ('dwFlags', wintypes.DWORD),
        ('time', wintypes.DWORD), ('dwExtraInfo', ULONG_PTR),
    ]

class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ('wVk', wintypes.WORD), ('wScan', wintypes.WORD),
        ('dwFlags', wintypes.DWORD), ('time', wintypes.DWORD),
        ('dwExtraInfo', ULONG_PTR),
    ]

class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ('uMsg', wintypes.DWORD), ('wParamL', wintypes.WORD), ('wParamH', wintypes.WORD),
    ]

class INPUT_UNION(ctypes.Union):
    _fields_ = [('mi', MOUSEINPUT), ('ki', KEYBDINPUT), ('hi', HARDWAREINPUT)]

class INPUT(ctypes.Structure):
    _anonymous_ = ('u',)
    _fields_ = [('type', wintypes.DWORD), ('u', INPUT_UNION)]

class RECT(ctypes.Structure):
    _fields_ = [('left', wintypes.LONG), ('top', wintypes.LONG), ('right', wintypes.LONG), ('bottom', wintypes.LONG)]

class WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ('style', wintypes.UINT), ('lpfnWndProc', ctypes.c_void_p),
        ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int),
        ('hInstance', wintypes.HINSTANCE), ('hIcon', wintypes.HICON),
        ('hCursor', wintypes.HANDLE), ('hbrBackground', wintypes.HBRUSH),
        ('lpszMenuName', wintypes.LPCWSTR), ('lpszClassName', wintypes.LPCWSTR),
    ]

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_ABSOLUTE = 0x8000
KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
KEYEVENTF_SCANCODE = 0x0008
WHEEL_DELTA = 120
SW_RESTORE = 9
SW_HIDE = 0
SW_SHOW = 5
WS_POPUP = 0x80000000
WS_VISIBLE = 0x10000000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_LAYERED = 0x00080000
WDA_EXCLUDEFROMCAPTURE = 0x11

user32.SendInput.argtypes = (wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int)
user32.SendInput.restype = wintypes.UINT
user32.MapVirtualKeyW.argtypes = (wintypes.UINT, wintypes.UINT)
user32.MapVirtualKeyW.restype = wintypes.UINT
user32.VkKeyScanW.argtypes = (wintypes.WCHAR,)
user32.VkKeyScanW.restype = wintypes.SHORT
user32.DefWindowProcW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
user32.DefWindowProcW.restype = LRESULT
user32.CreateWindowExW.argtypes = (wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID)
user32.CreateWindowExW.restype = wintypes.HWND
user32.RegisterClassW.argtypes = (ctypes.POINTER(WNDCLASSW),)
user32.RegisterClassW.restype = wintypes.ATOM

def send(*inputs):
    arr = (INPUT * len(inputs))(*inputs)
    return user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))

def mk_mouse(flags, dx=0, dy=0, data=0):
    return INPUT(type=INPUT_MOUSE, mi=MOUSEINPUT(dx, dy, data, flags, 0, 0))

def mk_key(vk=0, scan=0, flags=0):
    return INPUT(type=INPUT_KEYBOARD, ki=KEYBDINPUT(vk, scan, flags, 0, 0))

VK_MAP = {
    'shift': 0x10, 'control': 0x11, 'ctrl': 0x11, 'alt': 0x12, 'meta': 0x5B, 'win': 0x5B, 'fn': 0x5B,
    'enter': 0x0D, 'return': 0x0D, 'escape': 0x1B, 'esc': 0x1B,
    'backspace': 0x08, 'tab': 0x09, 'space': 0x20, ' ': 0x20,
    'delete': 0x2E, 'del': 0x2E, 'insert': 0x2D, 'ins': 0x2D,
    'home': 0x24, 'end': 0x23, 'pageup': 0x21, 'pagedown': 0x22, 'pgup': 0x21, 'pgdn': 0x22,
    'arrowleft': 0x25, 'arrowright': 0x27, 'arrowup': 0x26, 'arrowdown': 0x28,
    'left': 0x25, 'right': 0x27, 'up': 0x26, 'down': 0x28,
    'capslock': 0x14, 'caps': 0x14, 'numlock': 0x90, 'scrolllock': 0x91, 'scrlk': 0x91,
    'printscreen': 0x2C, 'prtscr': 0x2C, 'pause': 0x13, 'contextmenu': 0x5D,
    'f1': 0x70, 'f2': 0x71, 'f3': 0x72, 'f4': 0x73,
    'f5': 0x74, 'f6': 0x75, 'f7': 0x76, 'f8': 0x77,
    'f9': 0x78, 'f10': 0x79, 'f11': 0x7A, 'f12': 0x7B,
    'f13': 0x7C, 'f14': 0x7D, 'f15': 0x7E, 'f16': 0x7F,
    'numpad0': 0x60, 'numpad1': 0x61, 'numpad2': 0x62, 'numpad3': 0x63,
    'numpad4': 0x64, 'numpad5': 0x65, 'numpad6': 0x66, 'numpad7': 0x67,
    'numpad8': 0x68, 'numpad9': 0x69, 'numpadadd': 0x6B, 'numpadsubtract': 0x6D,
    'numpadmultiply': 0x6A, 'numpaddivide': 0x6F, 'numpaddecimal': 0x6E,
    'numpadenter': 0x6C,
    'lshift': 0xA0, 'rshift': 0xA1, 'lcontrol': 0xA2, 'rcontrol': 0xA3,
    'lalt': 0xA4, 'ralt': 0xA5, 'lwin': 0x5B, 'rwin': 0x5C,
}
EXTENDED_VKS = {
    0x25, 0x26, 0x27, 0x28, 0x24, 0x23, 0x21, 0x22, 0x2D, 0x2E,
    0x5B, 0x5C, 0x5D, 0xA3, 0xA5, 0x90, 0x6C, 0x2C,
}

def resolve_vk(key):
    if not isinstance(key, str):
        return None
    k = key.lower()
    if k in VK_MAP:
        return VK_MAP[k]
    if len(k) == 1:
        v = ord(k)
        if 97 <= v <= 122:
            return v - 32
        if 48 <= v <= 57:
            return v
        scanned = user32.VkKeyScanW(k)
        if scanned != -1:
            return scanned & 0xFF
    return None

def mouse_abs(x, y):
    w = user32.GetSystemMetrics(0) or 1
    h = user32.GetSystemMetrics(1) or 1
    nx = max(0, min(65535, int(round(float(x) * 65535.0 / max(w - 1, 1)))))
    ny = max(0, min(65535, int(round(float(y) * 65535.0 / max(h - 1, 1)))))
    return send(mk_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, nx, ny))

def mouse_abs_virtual(x, y):
    # 多显示器虚拟桌面绝对坐标（SM_XVIRTUALSCREEN=76, SM_YVIRTUALSCREEN=77, CX=78, CY=79）
    vx = user32.GetSystemMetrics(76)
    vy = user32.GetSystemMetrics(77)
    vw = user32.GetSystemMetrics(78) or 1
    vh = user32.GetSystemMetrics(79) or 1
    nx = max(0, min(65535, int(round((float(x) - vx) * 65535.0 / max(vw - 1, 1)))))
    ny = max(0, min(65535, int(round((float(y) - vy) * 65535.0 / max(vh - 1, 1)))))
    return send(mk_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, nx, ny))

def key_event(key, up=False):
    vk = resolve_vk(key)
    if vk is None:
        return 0
    scan = user32.MapVirtualKeyW(vk, 0)
    flags = KEYEVENTF_SCANCODE
    if vk in EXTENDED_VKS:
        flags |= KEYEVENTF_EXTENDEDKEY
    if up:
        flags |= KEYEVENTF_KEYUP
    return send(mk_key(0, scan, flags))

def key_combo(keys):
    keys = [k for k in (keys or []) if isinstance(k, str)]
    if not keys:
        return 0
    total = 0
    for k in keys[:-1]:
        total += key_event(k, False)
    total += key_event(keys[-1], False)
    time.sleep(0.03)
    total += key_event(keys[-1], True)
    for k in reversed(keys[:-1]):
        total += key_event(k, True)
    return total

def type_text(text):
    events = []
    for ch in text:
        utf16 = ch.encode('utf-16-le')
        for i in range(0, len(utf16), 2):
            unit = int.from_bytes(utf16[i:i+2], 'little')
            events.append(mk_key(0, unit, KEYEVENTF_UNICODE))
            events.append(mk_key(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP))
    for i in range(0, len(events), 40):
        send(*events[i:i+40])
    return len(text)

def show_desktop():
    # Win + D 切换显示桌面
    return key_combo(['Win', 'd'])

def list_windows():
    results = []
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def cb(hwnd, _lp):
        if not user32.IsWindowVisible(hwnd):
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        if n <= 0:
            return True
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        title = buf.value.strip()
        if not title or title.startswith('RemoteDesk'):
            return True
        rect = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        results.append({
            'hwnd': int(hwnd),
            'title': title[:120],
            'rect': [rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top],
            'minimized': bool(user32.IsIconic(hwnd)),
        })
        return True
    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return results[:60]

def activate_window(hwnd):
    hwnd = int(hwnd)
    if not user32.IsWindow(hwnd):
        return False
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)
    user32.SetForegroundWindow(hwnd)
    return True

# ---------- 隐私屏保（Win32 顶层全屏遮罩，捕获时自动排除） ----------
PRIVACY = {'hwnd': None, 'thread': None, 'active': False, 'lock': threading.Lock()}

def _privacy_wndproc(hwnd, msg, wp, lp):
    if msg == 0x0005:  # WM_SIZE
        return 0
    return user32.DefWindowProcW(hwnd, msg, wp, lp)

WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

def _privacy_loop():
    cb = WNDPROC(_privacy_wndproc)
    cls = WNDCLASSW()
    cls.lpfnWndProc = ctypes.cast(cb, ctypes.c_void_p).value
    cls.hInstance = kernel32.GetModuleHandleW(None)
    cls.lpszClassName = 'RemoteDeskPrivacyScreen'
    user32.RegisterClassW(ctypes.byref(cls))
    vx, vy = user32.GetSystemMetrics(76), user32.GetSystemMetrics(77)
    vw, vh = user32.GetSystemMetrics(78), user32.GetSystemMetrics(79)
    hwnd = user32.CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
        'RemoteDeskPrivacyScreen', '隐私屏保',
        WS_POPUP | WS_VISIBLE, vx, vy, vw, vh, 0, 0, cls.hInstance, None,
    )
    # 让遮罩不被 GDI / WGC 屏幕捕获，远端仍可看到真实桌面
    user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
    user32.ShowWindow(hwnd, SW_SHOW)
    with PRIVACY['lock']:
        PRIVACY['hwnd'] = hwnd
    msg = wintypes.MSG()
    while user32.GetMessageW(ctypes.byref(msg), 0, 0, 0) > 0:
        user32.TranslateMessage(ctypes.byref(msg))
        user32.DispatchMessageW(ctypes.byref(msg))
    with PRIVACY['lock']:
        PRIVACY['hwnd'] = None

def _draw_privacy_surface():
    # 在真实桌面短暂绘制隐私提示（截屏排除，故不会被远端看到）
    try:
        vx, vy = user32.GetSystemMetrics(76), user32.GetSystemMetrics(77)
        vw, vh = user32.GetSystemMetrics(78), user32.GetSystemMetrics(79)
        hwnd = PRIVACY['hwnd']
        if not hwnd:
            return
        hdc = user32.GetDC(hwnd)
        if not hdc:
            return
        rect = RECT()
        user32.GetClientRect(hwnd, ctypes.byref(rect))
        brush = gdi32.CreateSolidBrush(0x141008)  # BGR 深色
        gdi32.FillRect(hdc, ctypes.byref(rect), brush)
        gdi32.DeleteObject(brush)
        user32.SetTextColor(hdc, 0xF2F2F2)
        user32.SetBkMode(hdc, 1)
        text = '隐私屏保已开启 · 当前电脑正在被远程控制中'
        user32.DrawTextW(hdc, text, len(text), ctypes.byref(rect), 0x0025)  # DT_CENTER|DT_VCENTER|DT_SINGLELINE
        user32.ReleaseDC(hwnd, hdc)
    except Exception:
        pass

def privacy_set(on):
    with PRIVACY['lock']:
        if on:
            if PRIVACY['active']:
                return {'type': 'privacy_state', 'on': True, 'reused': True}
            PRIVACY['active'] = True
            t = threading.Thread(target=_privacy_loop, daemon=True)
            PRIVACY['thread'] = t
            t.start()
        else:
            PRIVACY['active'] = False
            hwnd = PRIVACY['hwnd']
            PRIVACY['hwnd'] = None
            if hwnd:
                user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
                user32.DestroyWindow(hwnd)
    if on:
        for _ in range(20):
            time.sleep(0.02)
            if PRIVACY['hwnd']:
                _draw_privacy_surface()
                break
    return {'type': 'privacy_state', 'on': bool(on)}

# ---------- GDI 屏幕捕获 ----------
CAP = {
    'active': False,
    'fps': 24.0,
    'quality': 76,
    'max_width': 1920,
    'bbox': None,          # [x, y, w, h] 虚拟桌面绝对坐标
    'thread': None,
    'lock': threading.Lock(),
    'frames': 0,
}
FD3 = None

def open_frame_pipe():
    global FD3
    try:
        FD3 = os.fdopen(3, 'wb', buffering=0)
    except Exception:
        FD3 = None

def capture_loop():
    last_w = 0
    last_h = 0
    while CAP['active']:
        t0 = time.perf_counter()
        try:
            bbox = CAP['bbox']
            kwargs = {'all_screens': True} if bbox else {'all_screens': False}
            if bbox:
                x, y, w, h = [int(v) for v in bbox]
                kwargs['bbox'] = (x, y, x + w, y + h)
            img = ImageGrab.grab(**kwargs)
            last_w, last_h = img.size
            mw = int(CAP['max_width'] or 0)
            if mw > 0 and img.width > mw:
                nh = max(1, round(img.height * mw / img.width))
                img = img.resize((mw, nh), Image.Resampling.LANCZOS)
            q = int(CAP['quality'])
            # 质量 ≥72 时用 4:4:4 不做色度抽稀，文字与彩色边缘明显更锐利
            subsampling = 0 if q >= 72 else 2
            buf = io.BytesIO()
            img.save(buf, format='JPEG', quality=q, optimize=False, subsampling=subsampling)
            data = buf.getvalue()
            if FD3 and CAP['active']:
                FD3.write(struct.pack('<I', len(data)) + data)
                CAP['frames'] += 1
        except Exception as exc:
            print(json.dumps({'type': 'error', 'message': 'capture: ' + str(exc)}), flush=True)
            time.sleep(0.3)
            continue
        delay = 1.0 / max(1.0, float(CAP['fps'])) - (time.perf_counter() - t0)
        if delay > 0:
            time.sleep(delay)
    print(json.dumps({'type': 'capture_stopped', 'frames': CAP['frames'], 'size': [last_w, last_h]}), flush=True)

def capture_start(cmd):
    if not HAS_PIL:
        raise RuntimeError('缺少 Pillow，无法进行 GDI 屏幕捕获')
    with CAP['lock']:
        CAP['fps'] = max(1, min(60, float(cmd.get('fps', 24))))
        CAP['quality'] = max(30, min(98, int(cmd.get('quality', 76))))
        CAP['max_width'] = max(0, min(3840, int(cmd.get('maxWidth', 1920))))
        bbox = cmd.get('bbox')
        CAP['bbox'] = [int(v) for v in bbox] if isinstance(bbox, (list, tuple)) and len(bbox) == 4 else None
        CAP['frames'] = 0
        if CAP['active'] and CAP['thread'] and CAP['thread'].is_alive():
            return {'type': 'capture_started', 'reused': True, 'bbox': CAP['bbox']}
        CAP['active'] = True
        CAP['thread'] = threading.Thread(target=capture_loop, daemon=True)
        CAP['thread'].start()
    return {'type': 'capture_started', 'fps': CAP['fps'], 'quality': CAP['quality'], 'maxWidth': CAP['max_width'], 'bbox': CAP['bbox']}

def capture_config(cmd):
    with CAP['lock']:
        if 'fps' in cmd:
            CAP['fps'] = max(1, min(60, float(cmd['fps'])))
        if 'quality' in cmd:
            CAP['quality'] = max(30, min(98, int(cmd['quality'])))
        if 'maxWidth' in cmd:
            CAP['max_width'] = max(0, min(3840, int(cmd['maxWidth'])))
        if 'bbox' in cmd:
            bbox = cmd['bbox']
            CAP['bbox'] = [int(v) for v in bbox] if isinstance(bbox, (list, tuple)) and len(bbox) == 4 else None
    return {'type': 'capture_configured', 'fps': CAP['fps'], 'quality': CAP['quality'], 'maxWidth': CAP['max_width'], 'bbox': CAP['bbox']}

def capture_stop():
    with CAP['lock']:
        CAP['active'] = False
    return {'type': 'capture_stopped', 'frames': CAP['frames']}

def handle(cmd):
    t = cmd.get('type')
    if t == 'ping':
        return {'type': 'pong'}
    if t == 'capture_start':
        return capture_start(cmd)
    if t == 'capture_config':
        return capture_config(cmd)
    if t == 'capture_stop':
        return capture_stop()
    if t == 'privacy_on':
        return privacy_set(True)
    if t == 'privacy_off':
        return privacy_set(False)
    if t == 'show_desktop':
        show_desktop()
    elif t == 'window_list':
        return {'type': 'window_list', 'windows': list_windows()}
    elif t == 'window_activate':
        return {'type': 'window_activated', 'ok': activate_window(cmd.get('hwnd', 0))}
    elif t == 'mouse_move':
        mouse_abs(cmd.get('x', 0), cmd.get('y', 0))
    elif t == 'mouse_move_screen':
        mouse_abs_virtual(cmd.get('x', 0), cmd.get('y', 0))
    elif t == 'mouse_rel':
        send(mk_mouse(MOUSEEVENTF_MOVE, int(cmd.get('dx', 0)), int(cmd.get('dy', 0))))
    elif t in ('mouse_down', 'mouse_up'):
        btn = str(cmd.get('button', 'left')).lower()
        up = t == 'mouse_up'
        flag = {
            'left': MOUSEEVENTF_LEFTUP if up else MOUSEEVENTF_LEFTDOWN,
            'right': MOUSEEVENTF_RIGHTUP if up else MOUSEEVENTF_RIGHTDOWN,
            'middle': MOUSEEVENTF_MIDDLEUP if up else MOUSEEVENTF_MIDDLEDOWN,
        }.get(btn)
        if flag:
            send(mk_mouse(flag))
    elif t == 'click':
        btn = str(cmd.get('button', 'left')).lower()
        down = {'left': MOUSEEVENTF_LEFTDOWN, 'right': MOUSEEVENTF_RIGHTDOWN, 'middle': MOUSEEVENTF_MIDDLEDOWN}.get(btn)
        up = {'left': MOUSEEVENTF_LEFTUP, 'right': MOUSEEVENTF_RIGHTUP, 'middle': MOUSEEVENTF_MIDDLEUP}.get(btn)
        if down and up:
            send(mk_mouse(down), mk_mouse(up))
    elif t == 'wheel':
        clicks = int(round(float(cmd.get('delta', 0)) / 100.0))
        if clicks:
            send(mk_mouse(MOUSEEVENTF_WHEEL, data=clicks * WHEEL_DELTA))
    elif t == 'zoom':
        # 触控双指捏合缩放：Ctrl + 滚轮
        clicks = int(round(float(cmd.get('delta', 0)) / 100.0))
        if clicks:
            key_event('Control', False)
            send(mk_mouse(MOUSEEVENTF_WHEEL, data=clicks * WHEEL_DELTA))
            key_event('Control', True)
    elif t == 'key_down':
        key_event(cmd.get('key'), False)
    elif t == 'key_up':
        key_event(cmd.get('key'), True)
    elif t == 'key_combo':
        key_combo(cmd.get('keys'))
    elif t == 'type_text':
        type_text(str(cmd.get('text', '')))
    else:
        return {'type': 'error', 'message': 'unknown command: ' + str(t)}
    return {'type': 'ack'}

def main():
    open_frame_pipe()
    print(json.dumps({
        'type': 'ready',
        'screen': {'w': user32.GetSystemMetrics(0), 'h': user32.GetSystemMetrics(1)},
        'virtual': {'x': user32.GetSystemMetrics(76), 'y': user32.GetSystemMetrics(77),
                    'w': user32.GetSystemMetrics(78), 'h': user32.GetSystemMetrics(79)},
        'pillow': HAS_PIL,
    }), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
            res = handle(cmd)
        except Exception as exc:
            res = {'type': 'error', 'message': str(exc)}
        if res.get('type') != 'ack':
            print(json.dumps(res, ensure_ascii=False), flush=True)

if __name__ == '__main__':
    main()
