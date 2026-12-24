import subprocess, time, os, hashlib, urllib.request, json

CLOUD = 'https://remotedesk-match-api.app.workbuddy.host'
SHARE = 'NMTEIO2FWJ'

with urllib.request.urlopen(f'{CLOUD}/api/software/latest?sharecode={SHARE}', timeout=20) as r:
    manifest = json.loads(r.read().decode('utf-8'))
expected_sha = manifest['sha256'].lower()
expected_size = int(manifest['size'])
print('cloud manifest size =', expected_size, 'sha256 =', expected_sha, flush=True)

dl = os.path.join(os.environ['LOCALAPPDATA'], 'RemoteDesk', 'downloads')
os.makedirs(dl, exist_ok=True)
part = os.path.join(dl, 'RemoteDesk.zip.part')
final_zip = os.path.join(dl, 'RemoteDesk.zip')
for p in (part, final_zip):
    if os.path.exists(p):
        os.remove(p)
st = os.path.join(dl, 'download-state.txt')
if os.path.exists(st):
    os.remove(st)

# 模拟上次退出遗留：先下载 8MB（直接走线上 Range 接口拉前 8MB，保证字节严格对齐云端文件）
req = urllib.request.Request(f'{CLOUD}/api/software/download?sharecode={SHARE}', headers={'Range': 'bytes=0-8388607'})
with urllib.request.urlopen(req, timeout=60) as r:
    head = r.read()
with open(part, 'wb') as f:
    f.write(head)
with open(st, 'w') as f:
    f.write(f'RemoteDesk.zip\n{len(head)}\n')
print('preseed from real cloud bytes =', len(head), flush=True)

# 用 out 目录下的安装器（旁边没有 RemoteDesk.zip，确保走云端下载分支）
exe = r'E:\workbuddy数据\2026-12-24-18-01-49\remote-desk\installer\out\RemoteDesk SETUP.exe'
t2 = os.path.join(os.environ['TEMP'], 'rd-resume-verify-' + str(int(time.time())))
t0 = time.time()
p = subprocess.Popen([exe, f'--test-install={t2}'])
max_sz = len(head)
while p.poll() is None:
    time.sleep(4)
    sz = os.path.getsize(part) if os.path.exists(part) else (os.path.getsize(final_zip) if os.path.exists(final_zip) else -1)
    max_sz = max(max_sz, sz)
    print(f'[{time.time()-t0:.0f}s] bytes = {sz}', flush=True)
    if time.time() - t0 > 600:
        p.kill()
        raise RuntimeError('download test timed out')

print('installer exit code =', p.returncode, flush=True)
log = open(os.path.join(t2, 'install.log'), encoding='utf-8', errors='replace').read().splitlines()
print('log head:', log[:2], flush=True)
print('log tail:', log[-3:], flush=True)
exe_out = os.path.join(t2, 'RemoteDesk.exe')
html = open(os.path.join(t2, 'resources', 'app', 'renderer', 'index.html'), encoding='utf-8').read()
h = hashlib.sha256()
with open(final_zip, 'rb') as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b''):
        h.update(chunk)
print('installed RemoteDesk.exe =', os.path.exists(exe_out), flush=True)
print('installed settings gear =', 'btnSettingsGear' in html, flush=True)
print('cached zip sha256 =', h.hexdigest(), 'match =', h.hexdigest() == expected_sha, flush=True)
