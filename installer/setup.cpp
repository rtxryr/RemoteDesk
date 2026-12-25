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
#include <mutex>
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
static bool g_uiTestAuto = false;
static std::wstring g_uiTestDir;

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
static std::mutex g_logMtx;
static FILE* g_runLog = nullptr;
static void RunLog(const char* fmt, ...) {
    std::lock_guard<std::mutex> lk(g_logMtx);
    if (!g_runLog) {
        wchar_t dir[MAX_PATH]{};
        DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", dir, MAX_PATH);
        if (n == 0 || n >= MAX_PATH) return;
        std::wstring base = std::wstring(dir) + L"\\RemoteDesk";
        std::wstring folder = base + L"\\logs";
        CreateDirectoryW(base.c_str(), nullptr);
        CreateDirectoryW(folder.c_str(), nullptr);
        g_runLog = _wfopen((folder + L"\\setup.log").c_str(), L"a");
        if (!g_runLog) return;
    }
    SYSTEMTIME st{};
    GetLocalTime(&st);
    fprintf(g_runLog, "%02d:%02d:%02d.%03d ", st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
    va_list ap; va_start(ap, fmt);
    vfprintf(g_runLog, fmt, ap);
    va_end(ap);
    fprintf(g_runLog, "\n");
    fflush(g_runLog);
}

static void PostJson(const std::string& json) {
    if (!g_webview) return;
    std::wstring w = Utf8ToWide(json);
    HRESULT hr = g_webview->PostWebMessageAsString(w.c_str());
    (void)hr;
}
// 合并式进度投递：队列里最多只有 1 个 WM_APP_WORKER，避免下载每 64KB 一条消息把 WebView2 淹没
static std::mutex g_repMtx;
static WorkerMsg g_latestProgress;
static bool g_progressQueued = false;
static std::atomic<bool> g_finished{false};
static std::atomic<int> g_progressMsgsSent{0};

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
    if (g_finished.load()) return;
    TestLog("PROGRESS %.1f %s %s", pct, WideToUtf8(stage).c_str(), WideToUtf8(file).c_str());
    // 磁盘日志节流：阶段变化或整数百分比变化时记录（最多每 300ms 一条），便于排查卡点
    static std::wstring s_lastStage;
    static int s_lastIntPct = -1;
    static ULONGLONG s_lastLogTick = 0;
    int ip = (int)pct;
    ULONGLONG now = GetTickCount64();
    if (stage != s_lastStage || ip != s_lastIntPct || now - s_lastLogTick >= 3000) {
        RunLog("PROGRESS %.2f%% stage=%s", pct, WideToUtf8(stage).c_str());
        s_lastStage = stage; s_lastIntPct = ip; s_lastLogTick = now;
    }
    if (!g_hwnd) return;
    {
        std::lock_guard<std::mutex> lk(g_repMtx);
        g_latestProgress.percent = pct;
        g_latestProgress.stage = stage;
        g_latestProgress.file = file;
        if (g_progressQueued) return; // 已有待处理消息，UI 取消息时会拿到最新值
        g_progressQueued = true;
    }
    PostWorker(nullptr); // nullptr 表示“读取最新进度槽位”
}
static void ReportError(const std::wstring& msg) {
    TestLog("ERROR %s", WideToUtf8(msg).c_str());
    RunLog("ERROR %s", WideToUtf8(msg).c_str());
    g_finished.store(true);
    if (!g_hwnd) return;
    auto* m = new WorkerMsg();
    m->done = true; m->error = msg;
    PostWorker(m);
}
static void ReportDone() {
    TestLog("DONE");
    RunLog("DONE");
    g_finished.store(true);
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
    ULONGLONG t0 = GetTickCount64();
    // 用 NO_PROXY 直连，避开 WinHTTP 默认代理自动检测(WPAD)在某些网络下卡几十秒甚至几分钟的问题
    HINTERNET sess = WinHttpOpen(L"RemoteDesk-Setup/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!sess) {
        sess = WinHttpOpen(L"RemoteDesk-Setup/1.0", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                           WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    }
    if (!sess) { if (err) *err = "无法初始化网络组件"; RunLog("WinHttpOpen failed gle=%lu", GetLastError()); return false; }
    // 接收超时从 120 秒收紧到 20 秒：一旦连接静默挂死，20 秒内触发断点续传重试而不是让界面干等
    WinHttpSetTimeouts(sess, 8000, 8000, 15000, 20000);
    HINTERNET conn = WinHttpConnect(sess, Utf8ToWide(CLOUD_HOST).c_str(), INTERNET_DEFAULT_HTTPS_PORT, 0);
    if (!conn) {
        DWORD e = GetLastError();
        WinHttpCloseHandle(sess);
        RunLog("WinHttpConnect failed gle=%lu ms=%llu", e, (unsigned long long)(GetTickCount64() - t0));
        if (err) *err = "无法连接云端软件平台";
        return false;
    }
    const wchar_t* accept[] = { L"*/*", nullptr };
    HINTERNET req = WinHttpOpenRequest(conn, L"GET", Utf8ToWide(pathQuery).c_str(), nullptr,
                                      WINHTTP_NO_REFERER, accept, WINHTTP_FLAG_SECURE);
    if (!req) { WinHttpCloseHandle(conn); WinHttpCloseHandle(sess); return false; }
    // 禁用自动解压，确保 zip 原始字节与 Content-Length / SHA-256 一致
    DWORD decomp = 0;
    WinHttpSetOption(req, WINHTTP_OPTION_DECOMPRESSION, &decomp, sizeof(decomp));
    BOOL ok = WinHttpSendRequest(req, (L"Accept: */*\r\n" + Utf8ToWide(extraHeaders)).c_str(),
                                 (DWORD)(L"Accept: */*\r\n" + Utf8ToWide(extraHeaders)).size(),
                                 WINHTTP_NO_REQUEST_DATA, 0, 0, 0);
    if (ok) ok = WinHttpReceiveResponse(req, nullptr);
    if (!ok) {
        DWORD e = GetLastError();
        WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(sess);
        RunLog("HTTP headers failed gle=%lu ms=%llu", e, (unsigned long long)(GetTickCount64() - t0));
        if (err) { wchar_t b[128]{}; swprintf_s(b, L"网络中断 (%lu)，将自动续传", e); *err = WideToUtf8(b); }
        return false;
    }
    DWORD status = 0, sz = sizeof(status);
    WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                        WINHTTP_HEADER_NAME_BY_INDEX, &status, &sz, WINHTTP_NO_HEADER_INDEX);
    if (statusOut) *statusOut = (int)status;
    RunLog("HTTP headers ok status=%lu ms=%llu", status, (unsigned long long)(GetTickCount64() - t0));
    std::vector<char> buf(262144); // 256KB 读缓冲，减少系统调用与回调次数
    bool readOk = true;
    while (true) {
        DWORD got = 0;
        BOOL rok = WinHttpReadData(req, buf.data(), (DWORD)buf.size(), &got);
        if (!rok) {
            DWORD e = GetLastError();
            RunLog("WinHttpReadData error gle=%lu ms=%llu", e, (unsigned long long)(GetTickCount64() - t0));
            if (err) { wchar_t b[128]{}; swprintf_s(b, L"下载流中断 (%lu)，继续断点续传", e); *err = WideToUtf8(b); }
            readOk = false;
            break;
        }
        if (got == 0) break; // 正常 EOF
        if (onChunk && !onChunk(buf.data(), got)) break;
        if (bodyOut) bodyOut->append(buf.data(), got);
    }
    WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(sess);
    return readOk;
}

// 校验 zip 可正常打开且根目录含主程序 RemoteDesk.exe，杜绝半截 zip 被当成“本地完整包”
static bool IsZipStructurallyValid(const std::wstring& path) {
    mz_zip_archive zip{};
    std::string u8 = WideToUtf8(path);
    if (!mz_zip_reader_init_file(&zip, u8.c_str(), 0)) return false;
    mz_uint n = mz_zip_reader_get_num_files(&zip);
    bool found = false;
    for (mz_uint i = 0; i < n; ++i) {
        char nameBuf[1024]{};
        mz_zip_reader_get_filename(&zip, i, nameBuf, sizeof(nameBuf));
        std::string fn(nameBuf);
        size_t slash = fn.find_last_of("/\\");
        std::string base = slash == std::string::npos ? fn : fn.substr(slash + 1);
        std::transform(base.begin(), base.end(), base.begin(), ::tolower);
        if (base == "remotedesk.exe") { found = true; break; }
    }
    mz_zip_reader_end(&zip);
    return found;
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

struct LatestInfo {
    std::string fileName, downloadUrl, sha256;
    long long size = 0;
};

static bool FetchLatestInfo(LatestInfo& info) {
    const std::string latestPath = std::string("/api/rd/software/latest?sharecode=") + std::string(CLOUD_SHARECODE);
    for (int i = 0; i < 4; ++i) {
        std::string latestBody, err;
        int st = 0;
        bool ok = HttpGetWithStatus(latestPath, "", nullptr, &st, &latestBody, &err);
        RunLog("fetch latest attempt=%d ok=%d status=%d bodyLen=%zu", i + 1, (int)ok, st, latestBody.size());
        if (ok && st == 200) {
            info.fileName = JsonField(latestBody, "fileName");
            std::string sizeStr = JsonField(latestBody, "size");
            info.downloadUrl = JsonField(latestBody, "downloadUrl");
            info.sha256 = JsonField(latestBody, "sha256");
            std::transform(info.sha256.begin(), info.sha256.end(), info.sha256.begin(), ::tolower);
            if (!info.fileName.empty() && !sizeStr.empty()) {
                info.size = std::stoll(sizeStr);
                if (info.downloadUrl.empty()) info.downloadUrl = "/api/rd/software/download";
                if (info.downloadUrl.find('?') == std::string::npos) info.downloadUrl += std::string("?sharecode=") + CLOUD_SHARECODE;
                else info.downloadUrl += std::string("&sharecode=") + CLOUD_SHARECODE;
                return true;
            }
        }
        Sleep(1000 * (i + 1));
    }
    return false;
}

static std::wstring FormatMbLine(long long offset, long long total) {
    wchar_t buf[128]{};
    double doneMb = offset / 1048576.0, totalMb = total / 1048576.0;
    swprintf_s(buf, L"%s  (已下载 %.1f / %.1f MB)", L"RemoteDesk.zip", doneMb, totalMb);
    return std::wstring(buf);
}

static std::wstring DownloadLatestZip(const LatestInfo& info) {
    std::wstring wName = Utf8ToWide(info.fileName);
    for (wchar_t c : wName) if (c == L'\\' || c == L'/' || c == L':') { wName = L"RemoteDesk.zip"; break; }
    std::wstring dir = DownloadsDir();
    std::wstring part = dir + L"\\" + wName + L".part";
    std::wstring finalZip = dir + L"\\" + wName;
    std::wstring stateFile = dir + L"\\download-state.txt";
    const long long totalSize = info.size;
    const std::string expectedSha = info.sha256;

    long long offset = 0;
    if (GetFileAttributesW(part.c_str()) != INVALID_FILE_ATTRIBUTES) {
        struct _stat64 stPart{};
        _wstat64(part.c_str(), &stPart);
        offset = std::max(0LL, (long long)stPart.st_size);
    }
    if (offset > totalSize) { DeleteFileW(part.c_str()); offset = 0; }

    bool shaRetried = false;
restart_download:
    const int MAX_RETRY = 30;
    bool completed = false;
    for (int attempt = 0; attempt < MAX_RETRY; ++attempt) {
        std::string range = offset > 0 ? ("Range: bytes=" + std::to_string(offset) + "-\r\n") : "";
        RunLog("download round attempt=%d startOffset=%lld/%lld", attempt + 1, offset, totalSize);
        FILE* fp = nullptr;
        bool aborted = false, opened = false;
        long long writtenThisRound = 0;
        ULONGLONG roundStart = GetTickCount64();
        int code = 0;
        std::string e;
        bool ok = HttpGetWithStatus(info.downloadUrl, range, [&](const char* data, DWORD len) {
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
            Report(pct, L"正在下载最新版", FormatMbLine(offset, totalSize));
            return true;
        }, &code, nullptr, &e);
        if (fp) fclose(fp);
        double secs = (GetTickCount64() - roundStart) / 1000.0;
        RunLog("download round end attempt=%d ok=%d code=%d written=%lld totalOffset=%lld secs=%.2f err=%s",
               attempt + 1, (int)ok, code, writtenThisRound, offset, secs, e.c_str());
        if (aborted) throw std::runtime_error("无法写入下载缓存，请检查磁盘空间或杀毒软件拦截");
        if (code == 416) { DeleteFileW(part.c_str()); offset = 0; continue; }
        if (code == 206 || code == 200) {
            if (offset >= totalSize && totalSize > 0) { completed = true; break; }
            // 连接提前断开或 20 秒空闲超时：记录进度后自动续传
            std::ofstream sf(stateFile, std::ios::binary | std::ios::trunc);
            sf << info.fileName << "\n" << offset << "\n";
        } else {
            std::ofstream sf(stateFile, std::ios::binary | std::ios::trunc);
            sf << info.fileName << "\n" << offset << "\n";
            if (!e.empty()) {
                wchar_t eb[128]{};
                swprintf_s(eb, L"%s", Utf8ToWide(e).c_str());
                Report(70.0 * offset / std::max(1LL, totalSize), L"网络波动，正在自动续传", FormatMbLine(offset, totalSize));
            }
        }
        Sleep(1000 + std::min(attempt, 6) * 500);
    }
    if (!completed) {
        RunLog("download incomplete after retries offset=%lld", offset);
        throw std::runtime_error("下载多次中断，请检查网络后重试（已保留断点进度）");
    }
    // 校验 sha256：若云端给了哈希且不匹配（例如旧 .part 来自不同版本），清掉重下一次
    if (!expectedSha.empty()) {
        Report(70, L"正在校验安装包完整性", wName);
        std::string actual = Sha256FileHex(part);
        if (actual != expectedSha) {
            RunLog("sha256 mismatch actual=%s expected=%s", actual.c_str(), expectedSha.c_str());
            DeleteFileW(part.c_str());
            offset = 0;
            if (!shaRetried) { shaRetried = true; goto restart_download; }
            throw std::runtime_error("安装包校验未通过，请重试（将重新下载）");
        }
    }
    DeleteFileW(stateFile.c_str());
    // 先删旧的同名缓存 zip 再原子替换，避免 Windows 下 rename 目标已存在而静默保留旧坏包
    DeleteFileW(finalZip.c_str());
    if (!MoveFileExW(part.c_str(), finalZip.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        throw std::runtime_error("无法保存下载文件");
    }
    return finalZip;
}

static std::wstring FindLocalZip(const LatestInfo& info, bool manifestOk) {
    // 桌面/同目录用户自备包 + 下载缓存目录包：都必须能作为 zip 打开且包含 RemoteDesk.exe
    std::wstring candidates[2] = { ExeDir() + L"\\RemoteDesk.zip", DownloadsDir() + L"\\RemoteDesk.zip" };
    for (int i = 0; i < 2; ++i) {
        std::wstring p = candidates[i];
        if (GetFileAttributesW(p.c_str()) == INVALID_FILE_ATTRIBUTES) continue;
        RunLog("checking local zip %s", WideToUtf8(p).c_str());
        Report(2, L"正在检查本地安装包完整性", L"RemoteDesk.zip");
        if (!IsZipStructurallyValid(p)) {
            RunLog("local zip invalid structure: %s", WideToUtf8(p).c_str());
            continue;
        }
        if (manifestOk && !info.sha256.empty()) {
            std::string sha = Sha256FileHex(p);
            if (sha != info.sha256) {
                RunLog("local zip sha mismatch (%s), redownload", sha.c_str());
                if (i == 1) DeleteFileW(p.c_str()); // 只清自己的下载缓存，不动用户自备文件
                continue;
            }
        }
        return p;
    }
    return {};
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

// 将卸载入口写入 Windows「设置 - 应用」列表，卸载字符串指向软件目录内的 Uninstall.exe
static void RegisterUninstallEntry(const std::wstring& dir) {
    std::wstring unExe = dir + L"\\Uninstall.exe";
    if (GetFileAttributesW(unExe.c_str()) == INVALID_FILE_ATTRIBUTES) {
        RunLog("Uninstall.exe not found in targetDir, skip uninstall registry");
        return;
    }
    HKEY hKey = nullptr;
    LONG rc = RegCreateKeyExW(HKEY_CURRENT_USER,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RemoteDesk",
        0, nullptr, REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, nullptr, &hKey, nullptr);
    if (rc != ERROR_SUCCESS || !hKey) { RunLog("RegCreateKey uninstall failed rc=%ld", rc); return; }
    auto setSz = [&](const wchar_t* name, const std::wstring& val) {
        RegSetValueExW(hKey, name, 0, REG_SZ, (const BYTE*)val.c_str(), (DWORD)((val.size() + 1) * sizeof(wchar_t)));
    };
    setSz(L"DisplayName", L"RemoteDesk");
    setSz(L"DisplayVersion", L"0.0.6");
    setSz(L"Publisher", L"RemoteDesk");
    setSz(L"DisplayIcon", dir + L"\\RemoteDesk.exe");
    setSz(L"InstallLocation", dir);
    setSz(L"UninstallString", L"\"" + unExe + L"\"");
    DWORD one = 1, estSize = 260000;
    RegSetValueExW(hKey, L"NoModify", 0, REG_DWORD, (const BYTE*)&one, sizeof(one));
    RegSetValueExW(hKey, L"NoRepair", 0, REG_DWORD, (const BYTE*)&one, sizeof(one));
    RegSetValueExW(hKey, L"EstimatedSize", 0, REG_DWORD, (const BYTE*)&estSize, sizeof(estSize));
    RegCloseKey(hKey);
    RunLog("registered uninstall entry dir=%s", WideToUtf8(dir).c_str());
}

static void InstallWorker(const std::wstring& targetDir) {
    g_finished.store(false);
    RunLog("=== InstallWorker start dir=%s ===", WideToUtf8(targetDir).c_str());
    try {
        Report(1, L"正在准备安装包", L"正在检查云端最新版本…");
        LatestInfo info;
        bool manifestOk = FetchLatestInfo(info);
        std::wstring zip = FindLocalZip(info, manifestOk);
        if (zip.empty()) {
            if (!manifestOk) throw std::runtime_error("无法获取云端最新版信息，请检查网络后重试");
            zip = DownloadLatestZip(info);
        } else {
            RunLog("using verified local zip: %s", WideToUtf8(zip).c_str());
            Report(70, L"本地安装包已校验完整", L"RemoteDesk.zip");
        }
        Report(72, L"正在释放文件", L"RemoteDesk");
        if (!EnsureDir(targetDir)) throw std::runtime_error("无法创建安装目录，请检查权限或换一个位置");
        if (!ExtractZip(zip, targetDir)) throw std::runtime_error("安装包解压失败，文件可能不完整");
        RunLog("extract finished to %s", WideToUtf8(targetDir).c_str());
        RegisterUninstallEntry(targetDir);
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
    RunLog("ApplyFinishOptions start desktop=%d taskbar=%d run=%d", (int)desktop, (int)taskbar, (int)run);
    if (desktop) { bool s = CreateShortcut(desktopLnk, exe, g_installDir, L"RemoteDesk 远程控制"); RunLog("CreateShortcut ok=%d", (int)s); }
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
        RunLog("launching RemoteDesk.exe...");
        STARTUPINFOW si{}; PROCESS_INFORMATION pi{};
        si.cb = sizeof(si);
        BOOL cp = CreateProcessW(exe.c_str(), nullptr, nullptr, nullptr, FALSE, 0, nullptr,
                           g_installDir.c_str(), &si, &pi);
        RunLog("CreateProcess returned ok=%d gle=%lu", (int)cp, GetLastError());
        if (cp) {
            CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        }
    }
    PostMessage(g_hwnd, WM_CLOSE, 0, 0);
}

/* ---------- WebView2 消息与窗口 ---------- */
static void HandleWebMessage(const std::string& json) {
    std::string type = JsonField(json, "type");
    if (type == "uiAck") {
        RunLog("UI DOM ack: pct=%s stage=%s screen=%s",
               JsonField(json, "pct").c_str(), JsonField(json, "stage").c_str(), JsonField(json, "screen").c_str());
    } else if (type == "win") {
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
        RunLog("finish clicked desktop=%d taskbar=%d run=%d", (int)desktop, (int)taskbar, (int)run);
        // 放到工作线程执行，避免 CreateProcess 触发 SmartScreen/Defender 扫描 250MB 主程序时卡住界面
        std::thread([desktop, taskbar, run]() {
            CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
            ApplyFinishOptions(desktop, taskbar, run);
            CoUninitialize();
        }).detach();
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
                            if (ph != std::string::npos) html.replace(ph, 16, JsonEscape(g_uiTestDir.empty() ? def : g_uiTestDir));
                            const wchar_t* cl = GetCommandLineW();
                            if (g_uiTestAuto) {
                                html += "<script>setTimeout(() => { document.getElementById('btnInstall').click(); }, 900);</script>";
                            } else if (wcsstr(cl, L"--preview-progress")) {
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
        if (lp == 0) {
            WorkerMsg latest;
            {
                std::lock_guard<std::mutex> lk(g_repMtx);
                latest = g_latestProgress;
                g_progressQueued = false;
            }
            if (!g_finished.load()) {
                std::string j = "{\"type\":\"progress\",\"percent\":" + std::to_string(latest.percent)
                    + ",\"stage\":\"" + JsonEscape(latest.stage)
                    + "\",\"file\":\"" + JsonEscape(latest.file) + "\"}";
                int n = ++g_progressMsgsSent;
                if (n <= 5 || n % 20 == 0) RunLog("UI progress msg #%d pct=%.2f hr-post", n, latest.percent);
                PostJson(j);
            }
            return 0;
        }
        std::unique_ptr<WorkerMsg> m((WorkerMsg*)lp);
        if (m) {
            if (m->done) {
                RunLog("UI received %s %s", m->error.empty() ? "DONE" : "ERROR", WideToUtf8(m->error).c_str());
                std::string j = m->error.empty() ? "{\"type\":\"done\"}"
                    : "{\"type\":\"error\",\"message\":\"" + JsonEscape(m->error) + "\"}";
                PostJson(j);
                if (g_uiTestAuto) {
                    SetTimer(hwnd, 1, 1200, nullptr);
                }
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
    case WM_TIMER:
        if (wp == 1) { KillTimer(hwnd, 1); PostMessage(hwnd, WM_CLOSE, 0, 0); }
        return 0;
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
    const wchar_t* uiTestFlag = wcsstr(clw, L"--ui-test-install=");
    if (uiTestFlag) {
        g_uiTestAuto = true;
        const wchar_t* p = uiTestFlag + 18;
        wchar_t dir[MAX_PATH]{};
        int i = 0;
        while (*p && *p != L' ' && *p != L'"' && i < MAX_PATH - 1) dir[i++] = *p++;
        g_uiTestDir = dir;
    }
    bool isPreview = wcsstr(clw, L"--preview-progress") != nullptr || wcsstr(clw, L"--preview-done") != nullptr;
    // 正常双击安装：需要管理员权限时自动以管理员身份重新启动（预览/指定目录自检不强制提权）
    if (!IsUserAnAdmin() && !isTestInstall && !isPreview && !g_uiTestAuto) {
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
