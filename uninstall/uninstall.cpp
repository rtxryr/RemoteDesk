// RemoteDesk Uninstaller - Uninstall.exe
// 放在软件安装目录根下（与 RemoteDesk.exe 同级），双击弹出确认弹窗，确认后卸载本目录软件并自删。
// 明确不删除安装器 RemoteDesk SETUP.exe（桌面或其他位置均不动）。
#define NOMINMAX
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include <objbase.h>
#include <string>
#include <vector>
#include <cstdio>
#include <cwchar>
#include <cstdarg>
#include <cwctype>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")

static std::wstring g_selfPath;   // 本 exe 完整路径
static std::wstring g_dir;        // 所在软件目录（无末尾反斜杠）
static std::wstring g_dirLower;   // 小写比较用
static std::wstring g_logPath;    // 临时日志路径（位于 %TEMP%，不在安装目录内）

static std::wstring Lower(std::wstring s) {
    for (auto& c : s) c = (wchar_t)towlower(c);
    return s;
}

static void Log(const wchar_t* fmt, ...) {
    if (g_logPath.empty()) return;
    wchar_t buf[2048];
    va_list ap;
    va_start(ap, fmt);
    _vsnwprintf_s(buf, _TRUNCATE, fmt, ap);
    va_end(ap);
    FILE* f = _wfopen(g_logPath.c_str(), L"a, ccs=UTF-8");
    if (f) { fwprintf(f, L"%ls\n", buf); fclose(f); }
}

static std::wstring KnownPath(REFKNOWNFOLDERID id) {
    PWSTR p = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, nullptr, &p)) && p) {
        std::wstring s = p;
        CoTaskMemFree(p);
        return s;
    }
    return L"";
}

static std::wstring StripLongPrefix(std::wstring s) {
    if (s.rfind(L"\\\\?\\", 0) == 0) s = s.substr(4);
    return s;
}

// 安全检查：绝不整目录卸载磁盘根目录、系统/用户主目录、桌面根目录、下载/文档目录或程序文件根目录
static bool IsUnsafeDirectory(const std::wstring& dir) {
    std::wstring dl = Lower(StripLongPrefix(dir));
    while (!dl.empty() && dl.back() == L'\\') dl.pop_back();
    if (dl.size() <= 2) return true; // 形如 c:
    std::vector<std::wstring> bad = {
        Lower(KnownPath(FOLDERID_Desktop)),
        Lower(KnownPath(FOLDERID_Downloads)),
        Lower(KnownPath(FOLDERID_Documents)),
        Lower(KnownPath(FOLDERID_Pictures)),
        Lower(KnownPath(FOLDERID_Profile)),
        Lower(KnownPath(FOLDERID_ProgramFiles)),
        Lower(KnownPath(FOLDERID_ProgramFilesX86)),
        Lower(KnownPath(FOLDERID_Windows)),
    };
    wchar_t sysDir[MAX_PATH]{};
    if (GetSystemDirectoryW(sysDir, MAX_PATH)) bad.push_back(Lower(sysDir));
    for (const auto& b0 : bad) {
        std::wstring b = b0;
        while (!b.empty() && b.back() == L'\\') b.pop_back();
        if (!b.empty() && dl == b) return true;
    }
    return false;
}

// 结束 exe 路径位于本安装目录内的进程（不误杀别处的同名程序），绝不结束自身
static int KillProcessesInInstallDir() {
    int killed = 0;
    for (int pass = 0; pass < 2; ++pass) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) break;
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        std::vector<HANDLE> handles;
        if (Process32FirstW(snap, &pe)) {
            do {
                DWORD pid = pe.th32ProcessID;
                if (pid == 0 || pid == 4 || pid == GetCurrentProcessId()) continue;
                HANDLE h = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
                if (!h) continue;
                wchar_t exePath[32768]{}; DWORD len = 32768;
                if (QueryFullProcessImageNameW(h, 0, exePath, &len)) {
                    std::wstring p = Lower(StripLongPrefix(std::wstring(exePath, len)));
                    if (p.rfind(g_dirLower + L"\\", 0) == 0 && p != Lower(g_selfPath)) {
                        if (TerminateProcess(h, 0)) {
                            ++killed;
                            handles.push_back(h);
                            continue; // 延迟关句柄统一 Wait
                        }
                    }
                }
                CloseHandle(h);
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        for (HANDLE h : handles) { WaitForSingleObject(h, 3000); CloseHandle(h); }
        if (pass == 0) Sleep(300);
    }
    Log(L"killed processes: %d", killed);
    return killed;
}

// 仅当 .lnk 快捷方式的目标确实指向本安装目录时才删除
static int RemoveShortcutIfTargetInside(const std::wstring& lnkPath) {
    DWORD attr = GetFileAttributesW(lnkPath.c_str());
    if (attr == INVALID_FILE_ATTRIBUTES || (attr & FILE_ATTRIBUTE_DIRECTORY)) return 0;

    bool targetInside = false;
    IShellLinkW* rawLink = nullptr;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, (void**)&rawLink)) || !rawLink) return 0;
    IPersistFile* pf = nullptr;
    if (SUCCEEDED(rawLink->QueryInterface(IID_IPersistFile, (void**)&pf)) && pf) {
        if (SUCCEEDED(pf->Load(lnkPath.c_str(), STGM_READ))) {
            wchar_t target[MAX_PATH]{};
            WIN32_FIND_DATAW fd{};
            if (SUCCEEDED(rawLink->GetPath(target, MAX_PATH, &fd, SLGP_UNCPRIORITY))) {
                std::wstring t = Lower(StripLongPrefix(target));
                if (t.rfind(g_dirLower + L"\\", 0) == 0) targetInside = true;
            }
        }
        pf->Release();
    }
    rawLink->Release();

    if (!targetInside) return 0;
    SetFileAttributesW(lnkPath.c_str(), FILE_ATTRIBUTE_NORMAL);
    if (DeleteFileW(lnkPath.c_str())) {
        SHChangeNotify(SHCNE_DELETE, SHCNF_PATHW, lnkPath.c_str(), nullptr);
        Log(L"removed shortcut: %ls", lnkPath.c_str());
        return 1;
    }
    return 0;
}

static int RemoveShortcuts() {
    int n = 0;
    std::vector<std::wstring> dirs;
    dirs.push_back(KnownPath(FOLDERID_Desktop));
    dirs.push_back(KnownPath(FOLDERID_PublicDesktop));
    dirs.push_back(KnownPath(FOLDERID_Programs));
    for (const auto& d : dirs) {
        if (!d.empty()) n += RemoveShortcutIfTargetInside(d + L"\\RemoteDesk.lnk");
    }
    wchar_t appdata[MAX_PATH]{};
    if (GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH)) {
        std::wstring pinLnk = std::wstring(appdata) + L"\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\\RemoteDesk.lnk";
        // 任务栏固定项的 target 有的指向 exe，删除其快捷方式文件即可解除固定
        if (GetFileAttributesW(pinLnk.c_str()) != INVALID_FILE_ATTRIBUTES) {
            SetFileAttributesW(pinLnk.c_str(), FILE_ATTRIBUTE_NORMAL);
            if (DeleteFileW(pinLnk.c_str())) { ++n; Log(L"removed taskbar pin lnk"); }
        }
    }
    SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, nullptr, nullptr);
    return n;
}

static void RemoveUninstallRegistry() {
    LONG rc = RegDeleteTreeW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDesk");
    Log(L"RegDeleteTree uninstall key rc=%ld", rc);
}

// 删除安装目录内除自身 exe 之外的所有文件与子目录（不跟随 junction/符号链接，防止误删外部目录）
static bool DeleteContentsRecursive(const std::wstring& dir, int depth) {
    if (depth > 16) return false;
    WIN32_FIND_DATAW fd{};
    HANDLE h = FindFirstFileW((dir + L"\\*").c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return true;
    bool allOk = true;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        std::wstring p = dir + L"\\" + fd.cFileName;
        if (Lower(p) == Lower(g_selfPath)) continue; // 运行中的自身留给收尾批处理删除
        bool isDir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        bool isLink = (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        if (isDir && !isLink) {
            DeleteContentsRecursive(p, depth + 1);
            SetFileAttributesW(p.c_str(), FILE_ATTRIBUTE_NORMAL);
            for (int i = 0; i < 3 && !RemoveDirectoryW(p.c_str()); ++i) Sleep(200);
            if (GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES) allOk = false;
        } else {
            SetFileAttributesW(p.c_str(), FILE_ATTRIBUTE_NORMAL);
            bool ok = DeleteFileW(p.c_str()) != 0;
            if (!ok) {
                if (isDir) ok = RemoveDirectoryW(p.c_str()) != 0;
            }
            if (!ok) {
                for (int i = 0; i < 3 && !ok; ++i) {
                    Sleep(250);
                    SetFileAttributesW(p.c_str(), FILE_ATTRIBUTE_NORMAL);
                    ok = isDir ? (RemoveDirectoryW(p.c_str()) != 0) : (DeleteFileW(p.c_str()) != 0);
                }
            }
            if (!ok) { allOk = false; Log(L"failed to delete: %ls gle=%lu", p.c_str(), GetLastError()); }
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return allOk;
}

static std::wstring ShortPath(const std::wstring& p) {
    wchar_t buf[32768]{};
    DWORD n = GetShortPathNameW(p.c_str(), buf, 32768);
    if (n > 0 && n < 32768) return std::wstring(buf, n);
    return p;
}

// 启动独立隐藏 cmd 收尾脚本：等本进程退出释放 exe 锁后，彻底删除目录、Uninstall.exe 与脚本自身
static bool LaunchSelfDeleteCleanup() {
    wchar_t tmp[MAX_PATH]{};
    if (!GetTempPathW(MAX_PATH, tmp)) return false;
    std::wstring batPath = std::wstring(tmp) + L"rd-uninstall-cleanup-" + std::to_wstring(GetCurrentProcessId()) + L".bat";
    std::wstring dirArg = L"\"" + g_dir + L"\"";
    std::wstring batContent =
        L"@echo off\r\n"
        L"ping 127.0.0.1 -n 3 >nul\r\n"
        L"rd /s /q " + dirArg + L"\r\n"
        L"ping 127.0.0.1 -n 2 >nul\r\n"
        L"rd /s /q " + dirArg + L"\r\n"
        L"del /f /q \"%~f0\" >nul 2>&1\r\n";
    // 批处理以系统 ANSI 代码页写入，兼容中文安装路径
    int ansiLen = WideCharToMultiByte(CP_ACP, 0, batContent.c_str(), -1, nullptr, 0, nullptr, nullptr);
    std::string ansi(ansiLen > 0 ? ansiLen : 1, 0);
    WideCharToMultiByte(CP_ACP, 0, batContent.c_str(), -1, ansi.data(), ansiLen, nullptr, nullptr);
    HANDLE hf = CreateFileW(batPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hf == INVALID_HANDLE_VALUE) { Log(L"cannot write cleanup bat gle=%lu", GetLastError()); return false; }
    DWORD written = 0;
    WriteFile(hf, ansi.data(), (DWORD)(ansiLen > 0 ? ansiLen - 1 : 0), &written, nullptr);
    CloseHandle(hf);

    wchar_t sysDir[MAX_PATH]{};
    GetSystemDirectoryW(sysDir, MAX_PATH);
    std::wstring cmdExe = std::wstring(sysDir) + L"\\cmd.exe";
    std::wstring batShort = ShortPath(batPath);
    std::wstring cmdLine = L"\"" + cmdExe + L"\" /d /c " + (batShort.find(L' ') == std::wstring::npos ? batShort : L"\"" + batShort + L"\"");

    STARTUPINFOW si{}; si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW; si.wShowWindow = SW_HIDE;
    PROCESS_INFORMATION pi{};
    std::vector<wchar_t> mutableCmd(cmdLine.begin(), cmdLine.end());
    mutableCmd.push_back(0);
    BOOL ok = CreateProcessW(cmdExe.c_str(), mutableCmd.data(), nullptr, nullptr, FALSE,
                             CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
    Log(L"cleanup launcher ok=%d bat=%ls dir=%ls", (int)ok, batPath.c_str(), g_dir.c_str());
    if (ok) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); return true; }
    DeleteFileW(batPath.c_str());
    return false;
}

int APIENTRY wWinMain(HINSTANCE, HINSTANCE, LPWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    wchar_t self[MAX_PATH]{};
    GetModuleFileNameW(nullptr, self, MAX_PATH);
    g_selfPath = StripLongPrefix(self);
    size_t slash = g_selfPath.find_last_of(L'\\');
    g_dir = slash == std::wstring::npos ? L"" : g_selfPath.substr(0, slash);
    g_dirLower = Lower(StripLongPrefix(g_dir));

    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    bool autoYes = false;
    for (int i = 1; i < argc; ++i) {
        std::wstring a = Lower(argv[i]);
        if (a == L"--yes" || a == L"/s" || a == L"-s" || a == L"/quiet" || a == L"/silent") autoYes = true;
    }
    if (argv) LocalFree(argv);

    wchar_t tmp[MAX_PATH]{};
    GetTempPathW(MAX_PATH, tmp);
    g_logPath = std::wstring(tmp) + L"rd-uninstall-last.log";
    DeleteFileW(g_logPath.c_str());
    Log(L"start dir=%ls autoYes=%d", g_dir.c_str(), (int)autoYes);

    std::wstring mainExe = g_dir + L"\\RemoteDesk.exe";
    if (g_dir.empty() || GetFileAttributesW(mainExe.c_str()) == INVALID_FILE_ATTRIBUTES) {
        MessageBoxW(nullptr, L"未在当前目录找到 RemoteDesk.exe。\n为避免误删其他文件，已取消卸载。", L"卸载 RemoteDesk", MB_OK | MB_ICONINFORMATION | MB_TOPMOST);
        CoUninitialize();
        return 1;
    }
    if (IsUnsafeDirectory(g_dir)) {
        MessageBoxW(nullptr, L"当前所在位置不适合作为独立软件目录直接卸载（如磁盘根目录、桌面或下载目录根层）。\n为避免误删无关文件，已取消卸载。\n请先将 RemoteDesk 放到独立的文件夹（如 D:\\RemoteDesk）中再运行。", L"卸载 RemoteDesk", MB_OK | MB_ICONWARNING | MB_TOPMOST);
        CoUninitialize();
        return 2;
    }

    if (!autoYes) {
        std::wstring msg = L"确定要卸载本机的 RemoteDesk 吗？\n\n安装目录：\n" + g_dir +
            L"\n\n将结束正在运行的 RemoteDesk 进程，并删除该目录内的软件文件、桌面/开始菜单/任务栏快捷方式和卸载信息。\n\n安装器（RemoteDesk SETUP.exe）不会被删除。";
        int r = MessageBoxW(nullptr, msg.c_str(), L"卸载 RemoteDesk",
                            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_TOPMOST | MB_SETFOREGROUND);
        if (r != IDYES) {
            Log(L"user cancelled uninstall (ret=%d)", r);
            CoUninitialize();
            return 0;
        }
    }

    KillProcessesInInstallDir();
    int lnkRemoved = RemoveShortcuts();
    Log(L"shortcuts removed: %d", lnkRemoved);
    RemoveUninstallRegistry();

    // 预留两次清理重试，处理进程刚退出时的文件句柄延迟释放
    DeleteContentsRecursive(g_dir, 0);
    Sleep(300);
    DeleteContentsRecursive(g_dir, 0);

    bool launched = LaunchSelfDeleteCleanup();
    if (!launched) {
        // 兜底：至少目录内文件已删，仅残留自身 exe
        MessageBoxW(nullptr, L"RemoteDesk 主程序与快捷方式已卸载。\n若目录中仍残留 Uninstall.exe，可手动删除该空目录。", L"卸载 RemoteDesk", MB_OK | MB_ICONINFORMATION);
    }
    CoUninitialize();
    // 不弹成功提示阻塞进程退出，立即退出把 exe 锁交给后台脚本完成自删
    return 0;
}
