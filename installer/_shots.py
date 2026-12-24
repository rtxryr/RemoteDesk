import subprocess, time, ctypes, ctypes.wintypes as w, os
from PIL import ImageGrab

user32 = ctypes.windll.user32
try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
except Exception:
    user32.SetProcessDPIAware()

exe = r'D:\Desktop\RemoteDesk SETUP.exe'
out_dir = r'E:\workbuddy数据\2026-12-24-18-01-49\.workbuddy\shots'
os.makedirs(out_dir, exist_ok=True)

for tag, extra in [('welcome', []), ('progress', ['--preview-progress']), ('done', ['--preview-done'])]:
    p = subprocess.Popen([exe] + extra)
    hwnd = 0
    for _ in range(40):
        time.sleep(0.25)
        hwnd = user32.FindWindowW('RemoteDeskSetupClass', None)
        if hwnd and user32.GetWindow(hwnd, 5):
            break
    time.sleep(3.5)
    hwnd = user32.FindWindowW('RemoteDeskSetupClass', None)
    if hwnd:
        user32.ShowWindow(hwnd, 9)
        # HWND_TOPMOST 置顶，避免被其他窗口遮挡（64 位句柄需显式 c_void_p）
        user32.SetWindowPos(ctypes.c_void_p(hwnd), ctypes.c_void_p(-1), 0, 0, 0, 0, 0x0040 | 0x0001 | 0x0002)
        user32.SetForegroundWindow(hwnd)
        time.sleep(1.5)
        rc = w.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rc))
        im = ImageGrab.grab(bbox=(rc.left, rc.top, rc.right, rc.bottom), all_screens=True)
        path = os.path.join(out_dir, f'setup-hd-{tag}.png')
        im.save(path)
        print(tag, 'saved physical size =', im.size, flush=True)
    else:
        print(tag, 'window not found', flush=True)
    if hwnd:
        user32.PostMessageW(hwnd, 0x0010, 0, 0)
    try:
        p.wait(timeout=5)
    except Exception:
        p.kill()
    time.sleep(0.8)
