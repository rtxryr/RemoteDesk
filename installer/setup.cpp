// RemoteDesk WebView2 自绘安装器（纯 Win32 + WebView2 + WinHTTP + miniz，零第三方运行时）
// 内置云端软件平台地址，不写死任何本机绝对路径。
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <dwmapi.h>
#include <winhttp.h>
#include <wrl/client.h>
#include <wrl/event.h>
#include <wrl/wrappers/corewrappers.h>
#include <WebView2.h>
#include <string>
#include <vector>
#include <thread>
#include <atomic>
#include <cstdio>
#include <cstdarg>
#include <cstdint>
#include <algorithm>
#include <fstream>
#include <sstream>
#include <functional>
#include <memory>
#include <sys/stat.h>
#include <bcrypt.h>
#include "miniz.h"
#include "setup_ui.h"

using Microsoft::WRL::ComPtr;

#pragma comment(lib, "WebView2LoaderStatic.lib")
#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "runtimeobject.lib")
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "dwmapi.lib")

static const wchar_t* APP_NAME = L"RemoteDesk";
static const char* CLOUD_HOST = "softhub-rj.app.workbuddy.host";
static const char* CLOUD_SHARECODE = "EVBZ4EXBZK";
static const UINT WM_APP_WORKER = WM_APP + 17;
static const UINT WM_APP_PATH = WM_APP + 18;

struct WorkerMsg {
    double percent = 0;
    std::wstring stage;
    std::wstring file;
    bool done = false;
    std::wstring error;
};

static HWND g_hwnd = nullptr;
static FILE* g_testLog = nullptr;
static void TestLog(const char* fmt, ...) {
    if (!g_testLog) return;
    va_list ap; va_start(ap, fmt);
    vfprintf(g_testLog, fmt, ap);
    fprintf(g_testLog, "\n");
    fflush(g_testLog);
    va_end(ap);
}
static ComPtr<ICoreWebView2Controller> g_controller;
static ComPtr<ICoreWebView2> g_webview;
static std::wstring g_installDir;

static std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring out(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &out[0], n);
    return out;
}
static std::string WideToUtf8(const std::wstring& s) {
    if (s.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0, nullptr, nullptr);
    std::string out(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.c_str(), (int)s.size(), &out[0], n, nullptr, nullptr);
    return out;
}
static std::string JsonEscape(const std::wstring& s) {
    std::string u = WideToUtf8(s), out;
    for (char c : u) {
        if (c == '"' || c == '\\') { out += '\\'; out += c; }
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else out += c;
    }
    return out;
}
static void PostJson(const std::string& json) {
    if (!g_webview) return;
    std::wstring w = Utf8ToWide(json);
    g_webview->PostWebMessageAsString(w.c_str());
}
static void PostWorker(WorkerMsg* m) {
    PostMessage(g_hwnd, WM_APP_WORKER, 0, (LPARAM)m);
}
static std::wstring KnownFolder(REFKNOWNFOLDERID id) {
    PWSTR p = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(id, 0, nullptr, &p))) {
        std::wstring s(p);
        CoTaskMemFree(p);
        return s;
    }
    return {};
}
static std::wstring ExeDir() {
    wchar_t buf[MAX_PATH]{};
    GetModuleFileNameW(nullptr, buf, MAX_PATH);
    std::wstring s(buf);
    size_t pos = s.find_last_of(L"\\/");
    return pos == std::wstring::npos ? s : s.substr(0, pos);
}
static std::wstring DownloadsDir() {
    std::wstring d = KnownFolder(FOLDERID_LocalAppData) + L"\\RemoteDesk\\downloads";
    CreateDirectoryW(d.c_str(), nullptr);
    return d;
}
static bool EnsureDir(const std::wstring& path) {
    if (path.empty()) return false;
    std::wstring cur = path;
    for (size_t i = 3; i < cur.size(); ++i) {
        if (cur[i] == L'\\' || cur[i] == L'/') {
            std::wstring sub = cur.substr(0, i);
            if (!sub.empty()) CreateDirectoryW(sub.c_str(), nullptr);
        }
    }
    CreateDirectoryW(cur.c_str(), nullptr);
    return GetFileAttributesW(cur.c_str()) != INVALID_FILE_ATTRIBUTES;
}
static void Report(double pct, const std::wstring& stage, const std::wstring& file) {
    TestLog("PROGRESS %.1f %s %s", pct, WideToUtf8(stage).c_str(), WideToUtf8(file).c_str());
    if (!g_hwnd) return;
    auto* m = new WorkerMsg();
    m->percent = pct; m->stage = stage; m->file = file;
    PostWorker(m);
}
static void ReportError(const std::wstring& msg) {
    TestLog("ERROR %s", WideToUtf8(msg).c_str());
    if (!g_hwnd) return;
    auto* m = new WorkerMsg();
    m->done = true; m->error = msg;
    PostWorker(m);
}
static void ReportDone() {
    TestLog("DONE");
    if (!g_hwnd) return;
    auto* m = new WorkerMsg();
    m->done = true;
    PostWorker(m);
}

/* ---------- 最小 JSON 字符串/数字提取（仅用于软件平台清单） ---------- */
static std::string JsonField(const std::string& j, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t p = j.find(pat);
    if (p == std::string::npos) return {};
    p = j.find(':', p + pat.size());
    if (p == std::string::npos) return {};
    size_t a = j.find_first_not_of(" \t\r\n", p + 1);
    if (a == std::string::npos) return {};
    if (j[a] == '"') {
        size_t b = a + 1, out_start = b;
        std::string res;
        while (b < j.size() && j[b] != '"') {
            if (j[b] == '\\' && b + 1 < j.size()) { res += j[b + 1]; b += 2; }
            else { res += j[b]; b++; }
        }
        return res;
    }
    size_t b = a;
    while (b < j.size() && (isdigit((unsigned char)j[b]) || j[b] == '.' || j[b] == '-')) b++;
    return j.substr(a, b - a);
}

/* ---------- WinHTTP 请求：支持 Range 断点续传 ---------- */
static bool HttpGetWithStatus(const std::string& pathQuery, const std::string& extraHeaders,
                              std::function<bool(const char*, DWORD)> onChunk,
                              int* statusOut, std::string* bodyOut, std::string* err) {
    HINTERNET sess = WinHttpOpen(L"RemoteDesk-Setup/1.0", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                                WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!sess) { if (err) *err = "无法初始化网络组件"; return false; }
    WinHttpSetTimeouts(sess, 15000, 15000, 30000, 120000);
    HINTERNET conn = WinHttpConnect(sess, Utf8ToWide(CLOUD_HOST).c_str(), INTERNET_DEFAULT_HTTPS_PORT, 0);
    if (!conn) { WinHttpCloseHandle(sess); if (err) *err = "无法连接云端软件平台"; return false; }
    const wchar_t* accept[] = { L"*/*", nullptr };
    HINTERNET req = WinHttpOpenRequest(conn, L"GET", Utf8ToWide(pathQuery).c_str(), nullptr,
                                      WINHTTP_NO_REFERER, accept, WINHTTP_FLAG_SECURE);
    if (!req) { WinHttpCloseHandle(conn); WinHttpCloseHandle(sess); return false; }
    std::wstring headers = L"Accept: */*\r\n" + Utf8ToWide(extraHeaders);
    BOOL ok = WinHttpSendRequest(req, headers.c_str(), (DWORD)headers.size(),
                                 WINHTTP_NO_REQUEST_DATA, 0, 0, 0);
    if (ok) ok = WinHttpReceiveResponse(req, nullptr);
    if (!ok) {
        DWORD e = GetLastError();
        WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(sess);
        if (err) { wchar_t b[128]{}; swprintf_s(b, L"网络中断 (%lu)，将自动续传", e); *err = WideToUtf8(b); }
        return false;
    }
    DWORD status = 0, sz = sizeof(status);
    WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                        WINHTTP_HEADER_NAME_BY_INDEX, &status, &sz, WINHTTP_NO_HEADER_INDEX);
    if (statusOut) *statusOut = (int)status;
    std::vector<char> buf(65536);
    while (true) {
        DWORD got = 0;
        if (!WinHttpReadData(req, buf.data(), (DWORD)buf.size(), &got) || got == 0) break;
        if (onChunk && !onChunk(buf.data(), got)) break;
        if (bodyOut) bodyOut->append(buf.data(), got);
    }
    WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(sess);
    return true;
}

static std::wstring FindLocalZip() {
    std::wstring a = ExeDir() + L"\\RemoteDesk.zip";
    if (GetFileAttributesW(a.c_str()) != INVALID_FILE_ATTRIBUTES) return a;
    std::wstring b = DownloadsDir() + L"\\RemoteDesk.zip";
    if (GetFileAttributesW(b.c_str()) != INVALID_FILE_ATTRIBUTES) return b;
    return {};
}

/* ---------- SHA-256（Windows CNG，用于校验续传后的完整安装包） ---------- */
static std::string Sha256FileHex(const std::wstring& path) {
    BCRYPT_ALG_HANDLE hAlg = nullptr;
    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) return {};
    BCRYPT_HASH_HANDLE hHash = nullptr;
    DWORD hashLen = 32;
    if (BCryptCreateHash(hAlg, &hHash, nullptr, 0, nullptr, 0, 0) != 0) {
        BCryptCloseAlgorithmProvider(hAlg, 0);
        return {};
    }
    FILE* fp = _wfopen(path.c_str(), L"rb");
    if (!fp) {
        BCryptDestroyHash(hHash);
        BCryptCloseAlgorithmProvider(hAlg, 0);
        return {};
    }
    std::vector<char> buf(65536);
    size_t n;
    while ((n = fread(buf.data(), 1, buf.size(), fp)) > 0) {
        BCryptHashData(hHash, (PUCHAR)buf.data(), (ULONG)n, 0);
    }
    fclose(fp);
    unsigned char digest[32]{};
    BCryptFinishHash(hHash, digest, hashLen, 0);
    BCryptDestroyHash(hHash);
    BCryptCloseAlgorithmProvider(hAlg, 0);
    char hex[65]{};
    for (int i = 0; i < 32; ++i) sprintf_s(hex + i * 2, 3, "%02x", digest[i]);
    return std::string(hex, 64);
}

static std::wstring DownloadLatestZip() {
    std::string latestBody, expectedSha, err;
    long long totalSize = 0;
    std::string dlUrl, fileName;
    const std::string latestPath = std::string("/api/rd/software/latest?sharecode=") + std::string(CLOUD_SHARECODE);
    int st = 0;
    if (!HttpGetWithStatus(latestPath, "", nullptr, &st, &latestBody, &err) || st != 200) {
        throw std::runtime_error("无法获取云端最新版信息，请检查网络后重试");
    }
    fileName = JsonField(latestBody, "fileName");
    std::string sizeStr = JsonField(latestBody, "size");
    dlUrl = JsonField(latestBody, "downloadUrl");
    expectedSha = JsonField(latestBody, "sha256");
    std::transform(expectedSha.begin(), expectedSha.end(), expectedSha.begin(), ::tolower);
    if (fileName.empty() || sizeStr.empty()) throw std::runtime_error("云端版本清单不完整");
    totalSize = std::stoll(sizeStr);
    if (dlUrl.empty()) dlUrl = "/api/software/download";
    if (dlUrl.find('?') == std::string::npos) dlUrl += std::string("?sharecode=") + CLOUD_SHARECODE;
    else dlUrl += std::string("&sharecode=") + CLOUD_SHARECODE;

    std::wstring wName = Utf8ToWide(fileName);
    // 防止路径穿越
    for (wchar_t c : wName) if (c == L'\\' || c == L'/' || c == L':') { wName = L"RemoteDesk.zip"; break; }
    std::wstring dir = DownloadsDir();
    std::wstring part = dir + L"\\" + wName + L".part";
    std::wstring finalZip = dir + L"\\" + wName;
    std::wstring stateFile = dir + L"\\download-state.txt";

    long long offset = 0;
    // 读取上次保存的下载进度，并以磁盘实际 .part 大小为准
    {
        std::ifstream sf(stateFile);
        std::string fn, off;
        if (std::getline(sf, fn) && std::getline(sf, off)) {
            if (Utf8ToWide(fn) == wName) offset = std::stoll(off);
        }
    }
    if (GetFileAttributesW(part.c_str()) != INVALID_FILE_ATTRIBUTES) {
        struct _stat64 stPart{};
        _wstat64(part.c_str(), &stPart);
        // 磁盘上的 .part 实际大小为准（状态文件可能在异常退出时滞后）
        offset = std::max(0LL, (long long)stPart.st_size);
    } else offset = 0;
    if (offset > totalSize) { DeleteFileW(part.c_str()); offset = 0; }

    bool shaRetried = false;
restart_download:
    const int MAX_RETRY = 60;
    for (int attempt = 0; attempt < MAX_RETRY; ++attempt) {
        std::string range = offset > 0 ? ("Range: bytes=" + std::to_string(offset) + "-\r\n") : "";
        FILE* fp = nullptr;
        bool aborted = false, opened = false;
        long long writtenThisRound = 0;
        int code = 0;
        std::string e;
        bool ok = HttpGetWithStatus(dlUrl, range, [&](const char* data, DWORD len) {
            if (!opened) {
                // 只有服务器真正返回 206 时才从断点追加；返回 200（不支持本次 Range）则从头覆盖
                bool resumeAppend = (code == 206 && offset > 0);
                if (!resumeAppend) offset = 0;
                fp = _wfopen(part.c_str(), resumeAppend ? L"ab" : L"wb");
                opened = true;
                if (!fp) { aborted = true; return false; }
            }
            if (fwrite(data, 1, len, fp) != len) { aborted = true; return false; }
            offset += len;
            writtenThisRound += len;
            double pct = totalSize > 0 ? (70.0 * offset / totalSize) : 0;
            Report(pct, L"正在下载最新版", wName);
            return true;
        }, &code, nullptr, &e);
        if (fp) fclose(fp);
        if (aborted) throw std::runtime_error("无法写入下载缓存");
        if (code == 416) { DeleteFileW(part.c_str()); offset = 0; continue; }
        if (code == 206 || code == 200) {
            if (offset >= totalSize && totalSize > 0) break;
            // 连接提前断开：记录进度后自动续传
            {
                std::ofstream sf(stateFile, std::ios::binary | std::ios::trunc);
                sf << fileName << "\n" << offset << "\n";
            }
            Sleep(1200 + std::min(attempt, 8) * 700);
            continue;
        }
        if (!ok && e.empty()) e = "网络中断，等待自动续传";
        {
            std::ofstream sf(stateFile, std::ios::binary | std::ios::trunc);
            sf << fileName << "\n" << offset << "\n";
        }
        Report(70.0 * offset / std::max(1LL, totalSize), L"网络中断，正在自动续传", wName);
        Sleep(1200 + std::min(attempt, 8) * 700);
        if (attempt == MAX_RETRY - 1) throw std::runtime_error(e.empty() ? "下载多次中断，请检查网络后重试" : e);
    }
    // 校验 sha256：若云端给了哈希且不匹配（例如旧 .part 来自不同版本），清掉重下一次
    if (!expectedSha.empty()) {
        Report(70, L"正在校验安装包完整性", wName);
        std::string actual = Sha256FileHex(part);
        if (actual != expectedSha) {
            DeleteFileW(part.c_str());
            offset = 0;
            if (!shaRetried) { shaRetried = true; goto restart_download; }
            throw std::runtime_error("安装包校验未通过，请重试（将重新下载）");
        }
    }
    DeleteFileW(stateFile.c_str());
    if (_wrename(part.c_str(), finalZip.c_str()) != 0) {
        if (GetFileAttributesW(finalZip.c_str()) == INVALID_FILE_ATTRIBUTES)
            throw std::runtime_error("无法保存下载文件");
    }
    return finalZip;
}

static bool ExtractZip(const std::wstring& zipPath, const std::wstring& targetDir) {
    mz_zip_archive zip{};
    if (!mz_zip_reader_init_file(&zip, WideToUtf8(zipPath).c_str(), 0)) return false;
    mz_uint n = mz_zip_reader_get_num_files(&zip);
    unsigned long long total = 0, done = 0;
    for (mz_uint i = 0; i < n; ++i) {
        mz_zip_archive_file_stat fs{};
        if (mz_zip_reader_file_stat(&zip, i, &fs)) total += fs.m_uncomp_size;
    }
    total = std::max(1ULL, total);
    bool ok = true;
    for (mz_uint i = 0; i < n; ++i) {
        char nameBuf[1024]{};
        mz_uint len = mz_zip_reader_get_filename(&zip, i, nameBuf, sizeof(nameBuf));
        std::string name(nameBuf, len);
        std::wstring rel = Utf8ToWide(name);
        if (rel.empty() || rel.find(L"..") != std::wstring::npos || rel[0] == L'/' || rel[0] == L'\\') continue;
        std::replace(rel.begin(), rel.end(), L'/', L'\\');
        std::wstring dest = targetDir + L"\\" + rel;
        size_t slash = dest.find_last_of(L'\\');
        if (slash != std::wstring::npos) EnsureDir(dest.substr(0, slash));
        mz_zip_archive_file_stat fs{};
        if (mz_zip_reader_file_stat(&zip, i, &fs)) {
            if (fs.m_is_directory) { EnsureDir(dest); done += fs.m_uncomp_size; continue; }
            if (!mz_zip_reader_extract_to_file(&zip, i, WideToUtf8(dest).c_str(), 0)) { ok = false; break; }
            done += fs.m_uncomp_size;
            double pct = 70.0 + 30.0 * (double)done / (double)total;
            Report(pct, L"正在释放文件", Utf8ToWide(name));
        }
    }
    mz_zip_reader_end(&zip);
    return ok;
}

static void InstallWorker(const std::wstring& targetDir) {
    try {
        Report(1, L"正在准备安装包", L"RemoteDesk.zip");
        std::wstring zip = FindLocalZip();
        if (zip.empty()) zip = DownloadLatestZip();
        else Report(70, L"检测到本地完整安装包", L"RemoteDesk.zip");
        Report(72, L"正在释放文件", L"RemoteDesk");
        if (!EnsureDir(targetDir)) throw std::runtime_error("无法创建安装目录，请检查权限或换一个位置");
        if (!ExtractZip(zip, targetDir)) throw std::runtime_error("安装包解压失败，文件可能不完整");
        Report(100, L"安装完成", APP_NAME);
        Sleep(260);
        ReportDone();
    } catch (const std::exception& e) {
        ReportError(Utf8ToWide(e.what()));
    } catch (...) {
        ReportError(L"安装过程中出现未知错误");
    }
}

/* ---------- 安装后选项 ---------- */
static bool CreateShortcut(const std::wstring& lnkPath, const std::wstring& target,
                           const std::wstring& workDir, const std::wstring& desc) {
    ComPtr<IShellLinkW> link;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&link)))) return false;
    link->SetPath(target.c_str());
    link->SetWorkingDirectory(workDir.c_str());
    link->SetDescription(desc.c_str());
    ComPtr<IPersistFile> pf;
    if (FAILED(link.As(&pf))) return false;
    return SUCCEEDED(pf->Save(lnkPath.c_str(), TRUE));
}

static void ApplyFinishOptions(bool desktop, bool taskbar, bool run) {
    std::wstring exe = g_installDir + L"\\" + APP_NAME + L".exe";
    std::wstring desktopLnk = KnownFolder(FOLDERID_Desktop) + L"\\" + APP_NAME + L".lnk";
    if (desktop) CreateShortcut(desktopLnk, exe, g_installDir, L"RemoteDesk 远程控制");
    if (taskbar) {
        SHELLEXECUTEINFOW sei{};
        sei.cbSize = sizeof(sei);
        sei.lpVerb = L"taskbarpin";
        sei.lpFile = exe.c_str();
        sei.nShow = SW_SHOWNORMAL;
        sei.fMask = SEE_MASK_NO_CONSOLE;
        if (!ShellExecuteExW(&sei)) {
            // 固定失败时至少保证开始菜单入口，方便用户手动固定
            std::wstring startLnk = KnownFolder(FOLDERID_Programs) + L"\\" + APP_NAME + L".lnk";
            CreateShortcut(startLnk, exe, g_installDir, L"RemoteDesk 远程控制");
        }
    }
    if (run && GetFileAttributesW(exe.c_str()) != INVALID_FILE_ATTRIBUTES) {
        STARTUPINFOW si{}; PROCESS_INFORMATION pi{};
        si.cb = sizeof(si);
        if (CreateProcessW(exe.c_str(), nullptr, nullptr, nullptr, FALSE, 0, nullptr,
                           g_installDir.c_str(), &si, &pi)) {
            CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        }
    }
    PostMessage(g_hwnd, WM_CLOSE, 0, 0);
}

/* ---------- WebView2 消息与窗口 ---------- */
static void HandleWebMessage(const std::string& json) {
    std::string type = JsonField(json, "type");
    if (type == "win") {
        std::string action = JsonField(json, "action");
        if (action == "minimize") ShowWindow(g_hwnd, SW_MINIMIZE);
        else if (action == "close") PostMessage(g_hwnd, WM_CLOSE, 0, 0);
    } else if (type == "browse") {
        ComPtr<IFileDialog> dlg;
        if (SUCCEEDED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dlg)))) {
            FILEOPENDIALOGOPTIONS opt{};
            dlg->GetOptions(&opt);
            dlg->SetOptions(opt | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
            if (SUCCEEDED(dlg->Show(g_hwnd))) {
                ComPtr<IShellItem> item;
                if (SUCCEEDED(dlg->GetResult(&item))) {
                    PWSTR p = nullptr;
                    if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &p))) {
                        auto* s = new std::wstring(p);
                        CoTaskMemFree(p);
                        PostMessage(g_hwnd, WM_APP_PATH, 0, (LPARAM)s);
                    }
                }
            }
        }
    } else if (type == "install") {
        std::wstring dir = Utf8ToWide(JsonField(json, "dir"));
        if (dir.empty()) return;
        g_installDir = dir;
        std::thread(InstallWorker, dir).detach();
    } else if (type == "finish") {
        bool desktop = JsonField(json, "desktop") == "true";
        bool taskbar = JsonField(json, "taskbar") == "true";
        bool run = JsonField(json, "run") == "true";
        ApplyFinishOptions(desktop, taskbar, run);
    }
}

static void InitWebView(HWND hwnd) {
    std::wstring dataDir = KnownFolder(FOLDERID_LocalAppData) + L"\\RemoteDesk\\WebView2";
    CreateDirectoryW(dataDir.c_str(), nullptr);
    CreateCoreWebView2EnvironmentWithOptions(nullptr, dataDir.c_str(), nullptr,
        Microsoft::WRL::Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
            [hwnd](HRESULT hr, ICoreWebView2Environment* env) -> HRESULT {
                if (FAILED(hr) || !env) {
                    MessageBoxW(hwnd, L"未能初始化 WebView2 运行时，请先安装 Microsoft Edge WebView2 Runtime。",
                                L"RemoteDesk 安装程序", MB_ICONERROR);
                    PostMessage(hwnd, WM_CLOSE, 0, 0);
                    return S_OK;
                }
                env->CreateCoreWebView2Controller(hwnd,
                    Microsoft::WRL::Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [](HRESULT hr2, ICoreWebView2Controller* controller) -> HRESULT {
                            if (FAILED(hr2) || !controller) return S_OK;
                            g_controller = controller;
                            ComPtr<ICoreWebView2Controller2> ctrl2;
                            if (SUCCEEDED(controller->QueryInterface(IID_PPV_ARGS(&ctrl2))) && ctrl2) {
                                COREWEBVIEW2_COLOR whiteBg{255, 255, 255, 255};
                                ctrl2->put_DefaultBackgroundColor(whiteBg); // 纯白背景，避免首帧黑/灰闪
                            }
                            g_controller->put_IsVisible(TRUE);
                            ComPtr<ICoreWebView2> wv;
                            g_controller->get_CoreWebView2(&wv);
                            g_webview = wv;
                            wv->add_WebMessageReceived(
                                Microsoft::WRL::Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                                    [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                                        PWSTR msg = nullptr;
                                        if (SUCCEEDED(args->TryGetWebMessageAsString(&msg))) {
                                            std::string s = WideToUtf8(msg);
                                            CoTaskMemFree(msg);
                                            HandleWebMessage(s);
                                        }
                                        return S_OK;
                                    }).Get(), nullptr);
                            RECT rc{};
                            GetClientRect(g_hwnd, &rc);
                            g_controller->put_Bounds(rc);
                            std::wstring def = KnownFolder(FOLDERID_LocalAppData) + L"\\Programs\\" + APP_NAME;
                            std::string html = RD_SETUP_HTML;
                            size_t ph = html.find("__DEFAULT_PATH__");
                            if (ph != std::string::npos) html.replace(ph, 16, JsonEscape(def));
                            const wchar_t* cl = GetCommandLineW();
                            if (wcsstr(cl, L"--preview-progress")) {
                                html += "<script>show('screenProgress');drawProgress(42,'正在下载最新版','RemoteDesk.zip');</script>";
                            } else if (wcsstr(cl, L"--preview-done")) {
                                html += "<script>show('screenDone');</script>";
                            }
                            wv->NavigateToString(Utf8ToWide(html).c_str());
                            return S_OK;
                        }).Get());
                return S_OK;
            }).Get());
}

static UINT GetWindowScaleDpi(HWND hwnd) {
    UINT dpi = 96;
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        if (hwnd) {
            using Fn = UINT(WINAPI*)(HWND);
            auto f = reinterpret_cast<Fn>(GetProcAddress(u32, "GetDpiForWindow"));
            if (f) dpi = f(hwnd);
        } else {
            using Fn = UINT(WINAPI*)();
            auto f = reinterpret_cast<Fn>(GetProcAddress(u32, "GetDpiForSystem"));
            if (f) dpi = f();
        }
    }
    return dpi ? dpi : 96;
}

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_APP_WORKER) {
        std::unique_ptr<WorkerMsg> m((WorkerMsg*)lp);
        if (m) {
            if (m->done) {
                std::string j = m->error.empty() ? "{\"type\":\"done\"}"
                    : "{\"type\":\"error\",\"message\":\"" + JsonEscape(m->error) + "\"}";
                PostJson(j);
            } else {
                std::string j = "{\"type\":\"progress\",\"percent\":" + std::to_string(m->percent)
                    + ",\"stage\":\"" + JsonEscape(m->stage)
                    + "\",\"file\":\"" + JsonEscape(m->file) + "\"}";
                PostJson(j);
            }
        }
        return 0;
    }
    if (msg == WM_APP_PATH) {
        std::unique_ptr<std::wstring> p((std::wstring*)lp);
        if (p) PostJson("{\"type\":\"path\",\"path\":\"" + JsonEscape(*p) + "\"}");
        return 0;
    }
    switch (msg) {
    case WM_SIZE: {
        RECT rc{}; GetClientRect(hwnd, &rc);
        if (g_controller) g_controller->put_Bounds(rc);
        return 0;
    }
    case WM_DPICHANGED: {
        const RECT* r = reinterpret_cast<const RECT*>(lp);
        SetWindowPos(hwnd, nullptr, r->left, r->top, r->right - r->left, r->bottom - r->top,
                     SWP_NOZORDER | SWP_NOACTIVATE);
        return 0;
    }
    case WM_LBUTTONDOWN:
        if (GET_Y_LPARAM(lp) < MulDiv(48, GetWindowScaleDpi(hwnd), 96)) {
            SendMessage(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0); return 0;
        }
        break;
    case WM_ERASEBKGND: {
        HDC hdc = (HDC)wp;
        RECT r{};
        GetClientRect(hwnd, &r);
        FillRect(hdc, &r, (HBRUSH)GetStockObject(WHITE_BRUSH));
        return 1;
    }
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, PWSTR, int nCmdShow) {
    // 进程启动即开启 PerMonitorV2 DPI 感知（与内嵌 manifest 双保险），杜绝高分屏位图拉伸模糊
    if (HMODULE u32 = GetModuleHandleW(L"user32.dll")) {
        using SetDpiCtxFn = BOOL(WINAPI*)(HANDLE);
        auto pSet = reinterpret_cast<SetDpiCtxFn>(GetProcAddress(u32, "SetProcessDpiAwarenessContext"));
        if (pSet) pSet(reinterpret_cast<HANDLE>(-4)); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        else SetProcessDPIAware();
    }
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    const wchar_t* clw = GetCommandLineW();
    bool isTestInstall = wcsstr(clw, L"--test-install=") != nullptr;
    bool isPreview = wcsstr(clw, L"--preview-progress") != nullptr || wcsstr(clw, L"--preview-done") != nullptr;
    // 正常双击安装：需要管理员权限时自动以管理员身份重新启动（预览/指定目录自检不强制提权）
    if (!IsUserAnAdmin() && !isTestInstall && !isPreview) {
        wchar_t exe[MAX_PATH]{};
        GetModuleFileNameW(nullptr, exe, MAX_PATH);
        SHELLEXECUTEINFOW sei{};
        sei.cbSize = sizeof(sei);
        sei.lpVerb = L"runas";
        sei.lpFile = exe;
        const wchar_t* cl = GetCommandLineW();
        std::wstring args;
        if (*cl == L'"') {
            const wchar_t* q = wcschr(cl + 1, L'"');
            if (q) args = q + 1;
        } else {
            const wchar_t* sp = wcschr(cl, L' ');
            if (sp) args = sp + 1;
        }
        while (!args.empty() && args[0] == L' ') args.erase(0, 1);
        sei.lpParameters = args.empty() ? nullptr : args.c_str();
        sei.nShow = SW_SHOWNORMAL;
        if (ShellExecuteExW(&sei)) return 0;
        MessageBoxW(nullptr, L"安装 RemoteDesk 需要管理员权限，已取消提升。", L"RemoteDesk 安装程序", MB_ICONWARNING);
        return 1;
    }
    // 命令行自检模式：--test-install=<目录>，用于验证下载/解压全链路（不启动界面）
    const wchar_t* testFlag = wcsstr(clw, L"--test-install=");
    if (testFlag) {
        wchar_t dir[MAX_PATH]{};
        const wchar_t* p = testFlag + 15;
        int i = 0;
        while (*p && *p != L' ' && *p != L'"' && i < MAX_PATH - 1) dir[i++] = *p++;
        if (i > 0) {
            EnsureDir(dir);
            g_installDir = dir;
            std::wstring log = g_installDir + L"\\install.log";
            g_testLog = _wfopen(log.c_str(), L"w");
            InstallWorker(g_installDir);
            if (g_testLog) { fclose(g_testLog); g_testLog = nullptr; }
        }
        CoUninitialize();
        return 0;
    }
    WNDCLASSW wc{};
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)GetStockObject(WHITE_BRUSH);
    wc.lpszClassName = L"RemoteDeskSetupClass";
    RegisterClassW(&wc);

    const UINT dpi = GetWindowScaleDpi(nullptr);
    int w = MulDiv(960, dpi, 96), h = MulDiv(600, dpi, 96);
    int sw = GetSystemMetrics(SM_CXSCREEN), sh = GetSystemMetrics(SM_CYSCREEN);
    w = std::min(w, sw - 40); h = std::min(h, sh - 40);
    int x = (sw - w) / 2, y = (sh - h) / 2;
    g_hwnd = CreateWindowW(L"RemoteDeskSetupClass", L"RemoteDesk 安装程序",
                           WS_POPUP | WS_VISIBLE, x, y, w, h, nullptr, nullptr, hInst, nullptr);
    if (!g_hwnd) return 1;
    // Windows 11 原生四角圆角
    BOOL roundCorner = 2; // DWMWCP_ROUND
    DwmSetWindowAttribute(g_hwnd, 33 /*DWMWA_WINDOW_CORNER_PREFERENCE*/, &roundCorner, sizeof(roundCorner));
    InitWebView(g_hwnd);
    ShowWindow(g_hwnd, nCmdShow);
    MSG m{};
    while (GetMessageW(&m, nullptr, 0, 0)) {
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }
    CoUninitialize();
    return 0;
}
