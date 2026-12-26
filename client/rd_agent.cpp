// rd_agent.cpp - Native Win32 capture & input agent (zero external deps)
// stdin: JSON lines; stdout: JSON lines; fd 3: [uint32 LE len][JPEG]
#define NOMINMAX
#include <windows.h>
#include <wincodec.h>
#include <shlwapi.h>
#include <objbase.h>
#include <io.h>
#include <fcntl.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

// ---------------- UTF-8 / UTF-16 helpers ----------------
static std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.c_str(), (int)s.size(), nullptr, 0);
    if (n <= 0) {
        n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    }
    if (n <= 0) return L"";
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &w[0], n);
    return w;
}

static std::string WideToUtf8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    if (n <= 0) return "";
    std::string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, nullptr, nullptr);
    return s;
}

static std::string JsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", (unsigned)c);
                    out += buf;
                } else {
                    out.push_back((char)c);
                }
        }
    }
    return out;
}

// ---------------- Minimal JSON value & parser ----------------
struct JVal {
    enum Type { NUL, BOOL, NUM, STR, ARR, OBJ } type = NUL;
    bool b = false;
    double num = 0.0;
    std::string str;
    std::vector<JVal> arr;
    std::map<std::string, JVal> obj;

    const JVal* find(const std::string& k) const {
        if (type != OBJ) return nullptr;
        auto it = obj.find(k);
        return it == obj.end() ? nullptr : &it->second;
    }
    double getNum(const std::string& k, double def) const {
        const JVal* v = find(k);
        return (v && v->type == NUM) ? v->num : def;
    }
    std::string getStr(const std::string& k, const std::string& def = "") const {
        const JVal* v = find(k);
        return (v && v->type == STR) ? v->str : def;
    }
};

struct JParser {
    const std::string& s;
    size_t p = 0;
    explicit JParser(const std::string& str) : s(str) {}
    void ws() { while (p < s.size() && (s[p] == ' ' || s[p] == '\t' || s[p] == '\r' || s[p] == '\n')) p++; }
    bool parse(JVal& out) {
        ws();
        if (!parseVal(out)) return false;
        ws();
        return p == s.size();
    }
    bool parseVal(JVal& out) {
        if (p >= s.size()) return false;
        char c = s[p];
        if (c == '{') {
            out.type = JVal::OBJ;
            p++;
            ws();
            if (p < s.size() && s[p] == '}') { p++; return true; }
            while (p < s.size()) {
                ws();
                std::string key;
                if (!parseStr(key)) return false;
                ws();
                if (p >= s.size() || s[p] != ':') return false;
                p++;
                JVal v;
                if (!parseVal(v)) return false;
                out.obj[key] = std::move(v);
                ws();
                if (p < s.size() && s[p] == ',') { p++; continue; }
                if (p < s.size() && s[p] == '}') { p++; return true; }
                return false;
            }
            return false;
        }
        if (c == '[') {
            out.type = JVal::ARR;
            p++;
            ws();
            if (p < s.size() && s[p] == ']') { p++; return true; }
            while (p < s.size()) {
                JVal v;
                if (!parseVal(v)) return false;
                out.arr.push_back(std::move(v));
                ws();
                if (p < s.size() && s[p] == ',') { p++; ws(); continue; }
                if (p < s.size() && s[p] == ']') { p++; return true; }
                return false;
            }
            return false;
        }
        if (c == '"') { out.type = JVal::STR; return parseStr(out.str); }
        if (s.compare(p, 4, "null") == 0) { p += 4; out.type = JVal::NUL; return true; }
        if (s.compare(p, 4, "true") == 0) { p += 4; out.type = JVal::BOOL; out.b = true; return true; }
        if (s.compare(p, 5, "false") == 0) { p += 5; out.type = JVal::BOOL; out.b = false; return true; }
        char* end = nullptr;
        double d = strtod(s.c_str() + p, &end);
        if (end == s.c_str() + p) return false;
        p = (size_t)(end - s.c_str());
        out.type = JVal::NUM;
        out.num = d;
        return true;
    }
    bool parseHex4(unsigned& u) {
        if (p + 4 > s.size()) return false;
        u = 0;
        for (int i = 0; i < 4; i++) {
            char c = s[p++];
            u <<= 4;
            if (c >= '0' && c <= '9') u |= (c - '0');
            else if (c >= 'a' && c <= 'f') u |= (c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') u |= (c - 'A' + 10);
            else return false;
        }
        return true;
    }
    static void appendUtf8(std::string& out, unsigned cp) {
        if (cp < 0x80) out.push_back((char)cp);
        else if (cp < 0x800) {
            out.push_back((char)(0xC0 | (cp >> 6)));
            out.push_back((char)(0x80 | (cp & 0x3F)));
        } else if (cp < 0x10000) {
            out.push_back((char)(0xE0 | (cp >> 12)));
            out.push_back((char)(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back((char)(0x80 | (cp & 0x3F)));
        } else {
            out.push_back((char)(0xF0 | (cp >> 18)));
            out.push_back((char)(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back((char)(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back((char)(0x80 | (cp & 0x3F)));
        }
    }
    bool parseStr(std::string& out) {
        if (p >= s.size() || s[p] != '"') return false;
        p++;
        out.clear();
        while (p < s.size()) {
            unsigned char c = (unsigned char)s[p++];
            if (c == '"') return true;
            if (c != '\\') { out.push_back((char)c); continue; }
            if (p >= s.size()) return false;
            char e = s[p++];
            switch (e) {
                case '"': out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/': out.push_back('/'); break;
                case 'b': out.push_back('\b'); break;
                case 'f': out.push_back('\f'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'u': {
                    unsigned u;
                    if (!parseHex4(u)) return false;
                    if (u >= 0xD800 && u <= 0xDBFF && p + 6 <= s.size() && s[p] == '\\' && s[p+1] == 'u') {
                        p += 2;
                        unsigned u2;
                        if (!parseHex4(u2)) return false;
                        if (u2 >= 0xDC00 && u2 <= 0xDFFF)
                            u = 0x10000 + ((u - 0xD800) << 10) + (u2 - 0xDC00);
                    }
                    appendUtf8(out, u);
                    break;
                }
                default: return false;
            }
        }
        return false;
    }
};

// ---------------- stdout / fd3 output ----------------
static std::mutex g_outMutex;
static HANDLE g_hStdout = INVALID_HANDLE_VALUE;
static HANDLE g_hFd3 = INVALID_HANDLE_VALUE;
static std::mutex g_fd3Mutex;

static void WriteAllHandle(HANDLE h, const void* data, size_t len) {
    if (h == INVALID_HANDLE_VALUE || h == NULL) return;
    const char* p = (const char*)data;
    size_t off = 0;
    while (off < len) {
        DWORD written = 0;
        DWORD chunk = (DWORD)std::min<size_t>(len - off, 1 << 20);
        if (!WriteFile(h, p + off, chunk, &written, nullptr)) break;
        if (written == 0) break;
        off += written;
    }
}

static void EmitJson(const std::string& line) {
    std::lock_guard<std::mutex> lk(g_outMutex);
    std::string s = line + "\n";
    WriteAllHandle(g_hStdout, s.data(), s.size());
}

static void EmitAck() {
    // main.js ignores 'ack' events; Python suppresses them too.
}

// ---------------- Input injection ----------------
static INPUT MkMouse(DWORD flags, LONG dx = 0, LONG dy = 0, DWORD data = 0) {
    INPUT in = {};
    in.type = INPUT_MOUSE;
    in.mi.dx = dx;
    in.mi.dy = dy;
    in.mi.mouseData = data;
    in.mi.dwFlags = flags;
    return in;
}
static INPUT MkKey(WORD vk, WORD scan, DWORD flags) {
    INPUT in = {};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = scan;
    in.ki.dwFlags = flags;
    return in;
}
static UINT SendArr(std::vector<INPUT>& v) {
    if (v.empty()) return 0;
    return SendInput((UINT)v.size(), v.data(), sizeof(INPUT));
}

static const std::map<std::string, int>& VkMap() {
    static const std::map<std::string, int> m = {
        {"shift",0x10},{"control",0x11},{"ctrl",0x11},{"alt",0x12},{"meta",0x5B},{"win",0x5B},{"fn",0x5B},
        {"enter",0x0D},{"return",0x0D},{"escape",0x1B},{"esc",0x1B},
        {"backspace",0x08},{"tab",0x09},{"space",0x20},{" ",0x20},
        {"delete",0x2E},{"del",0x2E},{"insert",0x2D},{"ins",0x2D},
        {"home",0x24},{"end",0x23},{"pageup",0x21},{"pagedown",0x22},{"pgup",0x21},{"pgdn",0x22},
        {"arrowleft",0x25},{"arrowright",0x27},{"arrowup",0x26},{"arrowdown",0x28},
        {"left",0x25},{"right",0x27},{"up",0x26},{"down",0x28},
        {"capslock",0x14},{"caps",0x14},{"numlock",0x90},{"scrolllock",0x91},{"scrlk",0x91},
        {"printscreen",0x2C},{"prtscr",0x2C},{"pause",0x13},{"contextmenu",0x5D},
        {"f1",0x70},{"f2",0x71},{"f3",0x72},{"f4",0x73},{"f5",0x74},{"f6",0x75},{"f7",0x76},{"f8",0x77},
        {"f9",0x78},{"f10",0x79},{"f11",0x7A},{"f12",0x7B},{"f13",0x7C},{"f14",0x7D},{"f15",0x7E},{"f16",0x7F},
        {"numpad0",0x60},{"numpad1",0x61},{"numpad2",0x62},{"numpad3",0x63},{"numpad4",0x64},
        {"numpad5",0x65},{"numpad6",0x66},{"numpad7",0x67},{"numpad8",0x68},{"numpad9",0x69},
        {"numpadadd",0x6B},{"numpadsubtract",0x6D},{"numpadmultiply",0x6A},{"numpaddivide",0x6F},
        {"numpaddecimal",0x6E},{"numpadenter",0x6C},
        {"lshift",0xA0},{"rshift",0xA1},{"lcontrol",0xA2},{"rcontrol",0xA3},
        {"lalt",0xA4},{"ralt",0xA5},{"lwin",0x5B},{"rwin",0x5C},
    };
    return m;
}

static bool IsExtendedVk(int vk) {
    switch (vk) {
        case 0x25: case 0x26: case 0x27: case 0x28: case 0x24: case 0x23: case 0x21: case 0x22:
        case 0x2D: case 0x2E: case 0x5B: case 0x5C: case 0x5D: case 0xA3: case 0xA5: case 0x90:
        case 0x6C: case 0x2C:
            return true;
        default: return false;
    }
}

static int ResolveVk(const std::string& key) {
    std::wstring wk = Utf8ToWide(key);
    std::string lower;
    for (wchar_t c : wk) {
        if (c >= L'A' && c <= L'Z') lower.push_back((char)(c + 32));
        else if (c < 128) lower.push_back((char)c);
        else { lower.clear(); break; }
    }
    const auto& m = VkMap();
    auto it = m.find(lower);
    if (it != m.end()) return it->second;
    if (wk.size() == 1) {
        wchar_t ch = wk[0];
        wchar_t lch = (wchar_t)towlower(ch);
        if (lch >= L'a' && lch <= L'z') return lch - 32;
        if (lch >= L'0' && lch <= L'9') return lch;
        SHORT sc = VkKeyScanW(lch);
        if (sc != -1) return sc & 0xFF;
    }
    return 0;
}

static UINT KeyEvent(const std::string& key, bool up) {
    int vk = ResolveVk(key);
    if (!vk) return 0;
    UINT scan = MapVirtualKeyW((UINT)vk, 0);
    DWORD flags = KEYEVENTF_SCANCODE;
    if (IsExtendedVk(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
    if (up) flags |= KEYEVENTF_KEYUP;
    INPUT in = MkKey(0, (WORD)scan, flags);
    return SendInput(1, &in, sizeof(INPUT));
}

static void KeyCombo(const std::vector<std::string>& keys) {
    if (keys.empty()) return;
    for (size_t i = 0; i + 1 < keys.size(); i++) KeyEvent(keys[i], false);
    KeyEvent(keys.back(), false);
    Sleep(30);
    KeyEvent(keys.back(), true);
    for (int i = (int)keys.size() - 2; i >= 0; i--) KeyEvent(keys[i], true);
}

static void TypeText(const std::string& text) {
    std::wstring w = Utf8ToWide(text);
    std::vector<INPUT> batch;
    batch.reserve(40);
    for (wchar_t unit : w) {
        batch.push_back(MkKey(0, (WORD)unit, KEYEVENTF_UNICODE));
        batch.push_back(MkKey(0, (WORD)unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        if (batch.size() >= 40) {
            SendArr(batch);
            batch.clear();
        }
    }
    if (!batch.empty()) SendArr(batch);
}

static void MouseAbs(double x, double y) {
    int w = GetSystemMetrics(SM_CXSCREEN);
    int h = GetSystemMetrics(SM_CYSCREEN);
    double nx = std::round(x * 65535.0 / std::max(w - 1, 1));
    double ny = std::round(y * 65535.0 / std::max(h - 1, 1));
    nx = std::max(0.0, std::min(65535.0, nx));
    ny = std::max(0.0, std::min(65535.0, ny));
    INPUT in = MkMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, (LONG)nx, (LONG)ny);
    SendInput(1, &in, sizeof(INPUT));
}

static void MouseAbsVirtual(double x, double y) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    double nx = std::round((x - vx) * 65535.0 / std::max(vw - 1, 1));
    double ny = std::round((y - vy) * 65535.0 / std::max(vh - 1, 1));
    nx = std::max(0.0, std::min(65535.0, nx));
    ny = std::max(0.0, std::min(65535.0, ny));
    INPUT in = MkMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | 0x4000 /*MOUSEEVENTF_VIRTUALDESK*/, (LONG)nx, (LONG)ny);
    SendInput(1, &in, sizeof(INPUT));
}

// ---------------- Window list / activate ----------------
struct WinItem {
    HWND hwnd;
    std::wstring title;
    RECT rect;
    bool minimized;
};
static BOOL CALLBACK EnumWinProc(HWND hwnd, LPARAM lp) {
    auto* vec = (std::vector<WinItem>*)lp;
    if (vec->size() >= 60) return FALSE;
    if (!IsWindowVisible(hwnd)) return TRUE;
    int n = GetWindowTextLengthW(hwnd);
    if (n <= 0) return TRUE;
    std::wstring buf(n + 2, L'\0');
    int got = GetWindowTextW(hwnd, &buf[0], n + 1);
    buf.resize(got > 0 ? got : 0);
    while (!buf.empty() && iswspace(buf.front())) buf.erase(buf.begin());
    while (!buf.empty() && iswspace(buf.back())) buf.pop_back();
    if (buf.empty()) return TRUE;
    if (buf.compare(0, 10, L"RemoteDesk") == 0) return TRUE;
    if (buf.size() > 120) buf.resize(120);
    WinItem it;
    it.hwnd = hwnd;
    it.title = buf;
    GetWindowRect(hwnd, &it.rect);
    it.minimized = IsIconic(hwnd) != 0;
    vec->push_back(it);
    return TRUE;
}

static std::string WindowListJson() {
    std::vector<WinItem> items;
    EnumWindows(EnumWinProc, (LPARAM)&items);
    std::string out = "{\"type\":\"window_list\",\"windows\":[";
    for (size_t i = 0; i < items.size(); i++) {
        if (i) out += ",";
        char hdr[96];
        snprintf(hdr, sizeof(hdr), "{\"hwnd\":%llu,\"title\":\"",
                 (unsigned long long)(uintptr_t)items[i].hwnd);
        out += hdr;
        out += JsonEscape(WideToUtf8(items[i].title));
        RECT& r = items[i].rect;
        char tail[128];
        snprintf(tail, sizeof(tail), "\",\"rect\":[%ld,%ld,%ld,%ld],\"minimized\":%s}",
                 r.left, r.top, r.right - r.left, r.bottom - r.top,
                 items[i].minimized ? "true" : "false");
        out += tail;
    }
    out += "]}";
    return out;
}

// ---------------- Privacy overlay ----------------
static std::mutex g_privMutex;
static HWND g_privHwnd = nullptr;
static HANDLE g_privReadyEvt = nullptr;

static LRESULT CALLBACK PrivacyWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_PAINT) {
        PAINTSTRUCT ps;
        HDC hdc = BeginPaint(hwnd, &ps);
        RECT rc;
        GetClientRect(hwnd, &rc);
        HBRUSH br = CreateSolidBrush(RGB(8, 16, 20));
        FillRect(hdc, &rc, br);
        DeleteObject(br);
        SetTextColor(hdc, RGB(242, 242, 242));
        SetBkMode(hdc, TRANSPARENT);
        HFONT font = CreateFontW(-28, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                                 DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                 CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE, L"Microsoft YaHei UI");
        HFONT old = (HFONT)SelectObject(hdc, font);
        const wchar_t* txt = L"隐私屏保已开启 · 当前电脑正在被远程控制中";
        DrawTextW(hdc, txt, -1, &rc, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        SelectObject(hdc, old);
        DeleteObject(font);
        EndPaint(hwnd, &ps);
        return 0;
    }
    if (msg == WM_CLOSE) {
        DestroyWindow(hwnd);
        return 0;
    }
    if (msg == WM_DESTROY) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static void PrivacyThreadMain() {
    WNDCLASSW wc = {};
    wc.lpfnWndProc = PrivacyWndProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"RemoteDeskNativePrivacy";
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
    RegisterClassW(&wc);

    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    HWND hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW, L"RemoteDeskNativePrivacy", L"隐私屏保",
        WS_POPUP, vx, vy, vw, vh, nullptr, nullptr, wc.hInstance, nullptr);
    if (!hwnd) {
        SetEvent(g_privReadyEvt);
        return;
    }
    SetWindowDisplayAffinity(hwnd, 0x11 /*WDA_EXCLUDEFROMCAPTURE*/);
    ShowWindow(hwnd, SW_SHOW);
    UpdateWindow(hwnd);
    {
        std::lock_guard<std::mutex> lk(g_privMutex);
        g_privHwnd = hwnd;
    }
    SetEvent(g_privReadyEvt);
    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    {
        std::lock_guard<std::mutex> lk(g_privMutex);
        g_privHwnd = nullptr;
    }
}

static void PrivacySet(bool on) {
    if (on) {
        bool already = false;
        {
            std::lock_guard<std::mutex> lk(g_privMutex);
            already = (g_privHwnd != nullptr && IsWindow(g_privHwnd));
        }
        if (!already) {
            HANDLE evt = CreateEventW(nullptr, TRUE, FALSE, nullptr);
            {
                std::lock_guard<std::mutex> lk(g_privMutex);
                g_privReadyEvt = evt;
            }
            std::thread(PrivacyThreadMain).detach();
            WaitForSingleObject(evt, 3000);
            CloseHandle(evt);
        }
    } else {
        HWND hwnd = nullptr;
        {
            std::lock_guard<std::mutex> lk(g_privMutex);
            hwnd = g_privHwnd;
        }
        if (hwnd) PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }
    EmitJson(std::string("{\"type\":\"privacy_state\",\"on\":") + (on ? "true" : "false") + "}");
}

// ---------------- Capture state & WIC encoding ----------------
struct CapConfig {
    double fps = 24.0;
    int quality = 76;
    int maxWidth = 1920;
    bool hasBbox = false;
    int bx = 0, by = 0, bw = 0, bh = 0;
};

static std::mutex g_capMutex;
static std::condition_variable g_capCv;
static bool g_capActive = false;
static CapConfig g_capCfg;
static long long g_capFrames = 0;
static std::thread g_capThread;
static std::mutex g_capStateMutex;

static std::string BboxJson(const CapConfig& c) {
    if (!c.hasBbox) return "null";
    char buf[64];
    snprintf(buf, sizeof(buf), "[%d,%d,%d,%d]", c.bx, c.by, c.bw, c.bh);
    return buf;
}

static std::string CapInfoJson(const char* type, const CapConfig& c, bool reused) {
    std::ostringstream oss;
    oss << "{\"type\":\"" << type << "\",\"fps\":" << c.fps
        << ",\"quality\":" << c.quality
        << ",\"maxWidth\":" << c.maxWidth
        << ",\"bbox\":" << BboxJson(c);
    if (reused) oss << ",\"reused\":true";
    oss << "}";
    return oss.str();
}

static bool EncodeJpegWic(IWICImagingFactory* factory, HBITMAP hBmp, int quality,
                          std::vector<BYTE>& outBytes) {
    outBytes.clear();
    IWICBitmap* wicBmp = nullptr;
    IStream* stream = nullptr;
    IWICBitmapEncoder* enc = nullptr;
    IWICBitmapFrameEncode* frame = nullptr;
    IPropertyBag2* bag = nullptr;
    bool ok = false;

    if (SUCCEEDED(factory->CreateBitmapFromHBITMAP(hBmp, nullptr, WICBitmapUseAlpha, &wicBmp))) {
        // Use SHCreateMemStream for a dynamically growing in-memory IStream.
        stream = SHCreateMemStream(nullptr, 0);
        if (stream &&
            SUCCEEDED(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &enc))) {
            if (SUCCEEDED(enc->Initialize(stream, WICBitmapEncoderNoCache)) &&
                SUCCEEDED(enc->CreateNewFrame(&frame, &bag))) {
                PROPBAG2 prop = {};
                prop.pstrName = L"ImageQuality";
                VARIANT val = {};
                val.vt = VT_R4;
                val.fltVal = quality / 100.0f;
                if (bag) bag->Write(1, &prop, &val);

                if (SUCCEEDED(frame->Initialize(bag))) {
                    UINT w = 0, h = 0;
                    wicBmp->GetSize(&w, &h);
                    frame->SetSize(w, h);
                    WICPixelFormatGUID fmt = GUID_WICPixelFormat24bppBGR;
                    frame->SetPixelFormat(&fmt);
                    if (SUCCEEDED(frame->WriteSource(wicBmp, nullptr)) &&
                        SUCCEEDED(frame->Commit()) &&
                        SUCCEEDED(enc->Commit())) {
                        STATSTG st = {};
                        if (SUCCEEDED(stream->Stat(&st, STATFLAG_NONAME)) && st.cbSize.QuadPart > 0) {
                            size_t sz = (size_t)st.cbSize.QuadPart;
                            outBytes.resize(sz);
                            LARGE_INTEGER zero = {};
                            ULARGE_INTEGER cur = {};
                            stream->Seek(zero, STREAM_SEEK_SET, &cur);
                            ULONG read = 0;
                            if (SUCCEEDED(stream->Read(outBytes.data(), (ULONG)sz, &read)) && read == sz) {
                                ok = true;
                            }
                        }
                    }
                }
            }
        }
    }
    if (bag) bag->Release();
    if (frame) frame->Release();
    if (enc) enc->Release();
    if (stream) stream->Release();
    if (wicBmp) wicBmp->Release();
    return ok;
}

static void CaptureLoop() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    IWICImagingFactory* factory = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                  IID_PPV_ARGS(&factory));
    HDC hScreen = CreateDCW(L"DISPLAY", nullptr, nullptr, nullptr);
    HDC hMem = CreateCompatibleDC(hScreen);
    HDC hDst = CreateCompatibleDC(hScreen);

    auto lastErrTime = std::chrono::steady_clock::now() - std::chrono::seconds(5);

    while (true) {
        CapConfig cfg;
        {
            std::lock_guard<std::mutex> lk(g_capMutex);
            if (!g_capActive) break;
            cfg = g_capCfg;
        }
        auto t0 = std::chrono::steady_clock::now();
        bool okFrame = false;
        if (hScreen && hMem && hDst && factory) {
            int srcX = cfg.hasBbox ? cfg.bx : 0;
            int srcY = cfg.hasBbox ? cfg.by : 0;
            int srcW = cfg.hasBbox ? cfg.bw : GetSystemMetrics(SM_CXSCREEN);
            int srcH = cfg.hasBbox ? cfg.bh : GetSystemMetrics(SM_CYSCREEN);
            if (srcW > 0 && srcH > 0) {
                HBITMAP hSrcBmp = CreateCompatibleBitmap(hScreen, srcW, srcH);
                HGDIOBJ oldSrc = SelectObject(hMem, hSrcBmp);
                // 不使用 CAPTUREBLT：它虽能抓到分层窗口，但在部分 Windows 版本/显卡驱动下会导致本机鼠标指针持续闪烁
                BOOL bltOk = BitBlt(hMem, 0, 0, srcW, srcH, hScreen, srcX, srcY, SRCCOPY);

                HBITMAP hUseBmp = hSrcBmp;
                HBITMAP hDstBmp = nullptr;
                int outW = srcW, outH = srcH;
                if (bltOk && cfg.maxWidth > 0 && srcW > cfg.maxWidth) {
                    outW = cfg.maxWidth;
                    outH = std::max(1, (int)std::round((double)srcH * outW / srcW));
                    hDstBmp = CreateCompatibleBitmap(hScreen, outW, outH);
                    HGDIOBJ oldDst = SelectObject(hDst, hDstBmp);
                    SetStretchBltMode(hDst, HALFTONE);
                    SetBrushOrgEx(hDst, 0, 0, nullptr);
                    if (StretchBlt(hDst, 0, 0, outW, outH, hMem, 0, 0, srcW, srcH, SRCCOPY)) {
                        hUseBmp = hDstBmp;
                    }
                    SelectObject(hDst, oldDst);
                }

                std::vector<BYTE> jpeg;
                if (bltOk && EncodeJpegWic(factory, hUseBmp, cfg.quality, jpeg) && !jpeg.empty()) {
                    uint8_t hdr[4] = {
                        (uint8_t)(jpeg.size() & 0xFF),
                        (uint8_t)((jpeg.size() >> 8) & 0xFF),
                        (uint8_t)((jpeg.size() >> 16) & 0xFF),
                        (uint8_t)((jpeg.size() >> 24) & 0xFF)
                    };
                    std::lock_guard<std::mutex> lk(g_fd3Mutex);
                    WriteAllHandle(g_hFd3, hdr, 4);
                    WriteAllHandle(g_hFd3, jpeg.data(), jpeg.size());
                    {
                        std::lock_guard<std::mutex> clk(g_capMutex);
                        g_capFrames++;
                    }
                    okFrame = true;
                }

                SelectObject(hMem, oldSrc);
                if (hDstBmp) DeleteObject(hDstBmp);
                if (hSrcBmp) DeleteObject(hSrcBmp);
            }
        }

        if (!okFrame) {
            auto now = std::chrono::steady_clock::now();
            if (now - lastErrTime >= std::chrono::seconds(1)) {
                lastErrTime = now;
                EmitJson("{\"type\":\"error\",\"message\":\"capture: GDI/WIC frame capture failed\"}");
            }
            std::unique_lock<std::mutex> lk(g_capMutex);
            g_capCv.wait_for(lk, std::chrono::milliseconds(300), [] { return !g_capActive; });
        }

        double period = 1.0 / std::max(1.0, cfg.fps);
        auto deadline = t0 + std::chrono::duration<double>(period);
        auto now = std::chrono::steady_clock::now();
        if (deadline > now) {
            std::unique_lock<std::mutex> lk(g_capMutex);
            g_capCv.wait_until(lk, deadline, [] { return !g_capActive; });
        }
    }

    if (hDst) DeleteDC(hDst);
    if (hMem) DeleteDC(hMem);
    if (hScreen) DeleteDC(hScreen);
    if (factory) factory->Release();
    CoUninitialize();
}

static void StopCaptureThreadLocked() {
    // Call with no locks held; stops and joins if joinable.
    {
        std::lock_guard<std::mutex> lk(g_capMutex);
        g_capActive = false;
    }
    g_capCv.notify_all();
    if (g_capThread.joinable()) g_capThread.join();
}

static void UpdateCapConfig(const JVal& cmd, bool isStart) {
    std::lock_guard<std::mutex> lk(g_capMutex);
    if (cmd.find("fps")) {
        double f = cmd.getNum("fps", 24.0);
        g_capCfg.fps = std::max(1.0, std::min(60.0, f));
    } else if (isStart) {
        g_capCfg.fps = 24.0;
    }
    if (cmd.find("quality")) {
        int q = (int)cmd.getNum("quality", 76);
        g_capCfg.quality = std::max(30, std::min(98, q));
    } else if (isStart) {
        g_capCfg.quality = 76;
    }
    if (cmd.find("maxWidth")) {
        int mw = (int)cmd.getNum("maxWidth", 1920);
        g_capCfg.maxWidth = std::max(0, std::min(3840, mw));
    } else if (isStart) {
        g_capCfg.maxWidth = 1920;
    }
    if (isStart || cmd.find("bbox")) {
        const JVal* b = cmd.find("bbox");
        if (b && b->type == JVal::ARR && b->arr.size() == 4) {
            g_capCfg.hasBbox = true;
            g_capCfg.bx = (int)b->arr[0].num;
            g_capCfg.by = (int)b->arr[1].num;
            g_capCfg.bw = (int)b->arr[2].num;
            g_capCfg.bh = (int)b->arr[3].num;
        } else {
            g_capCfg.hasBbox = false;
        }
    }
}

static void HandleCommand(const JVal& cmd) {
    std::string t = cmd.getStr("type");
    if (t == "ping") {
        EmitJson("{\"type\":\"pong\"}");
    } else if (t == "capture_start") {
        bool reused = false;
        {
            std::lock_guard<std::mutex> lk(g_capMutex);
            reused = g_capActive && g_capThread.joinable();
        }
        if (reused) {
            UpdateCapConfig(cmd, true);
        } else {
            StopCaptureThreadLocked();
            UpdateCapConfig(cmd, true);
            {
                std::lock_guard<std::mutex> lk(g_capMutex);
                g_capFrames = 0;
                g_capActive = true;
            }
            g_capThread = std::thread(CaptureLoop);
        }
        std::lock_guard<std::mutex> lk(g_capMutex);
        EmitJson(CapInfoJson("capture_started", g_capCfg, reused));
    } else if (t == "capture_config") {
        UpdateCapConfig(cmd, false);
        g_capCv.notify_all();
        std::lock_guard<std::mutex> lk(g_capMutex);
        EmitJson(CapInfoJson("capture_configured", g_capCfg, false));
    } else if (t == "capture_stop") {
        long long frames = 0;
        {
            std::lock_guard<std::mutex> lk(g_capMutex);
            frames = g_capFrames;
            g_capActive = false;
        }
        g_capCv.notify_all();
        char buf[96];
        snprintf(buf, sizeof(buf), "{\"type\":\"capture_stopped\",\"frames\":%lld}", frames);
        EmitJson(buf);
    } else if (t == "privacy_on") {
        PrivacySet(true);
    } else if (t == "privacy_off") {
        PrivacySet(false);
    } else if (t == "window_list") {
        EmitJson(WindowListJson());
    } else if (t == "window_activate") {
        HWND hwnd = (HWND)(uintptr_t)(long long)cmd.getNum("hwnd", 0);
        bool ok = false;
        if (hwnd && IsWindow(hwnd)) {
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            ok = true;
        }
        EmitJson(std::string("{\"type\":\"window_activated\",\"ok\":") + (ok ? "true" : "false") + "}");
    } else if (t == "show_desktop") {
        std::vector<std::string> keys = {"Win", "d"};
        KeyCombo(keys);
        EmitAck();
    } else if (t == "mouse_move") {
        MouseAbs(cmd.getNum("x", 0), cmd.getNum("y", 0));
        EmitAck();
    } else if (t == "mouse_move_screen") {
        MouseAbsVirtual(cmd.getNum("x", 0), cmd.getNum("y", 0));
        EmitAck();
    } else if (t == "mouse_rel") {
        INPUT in = MkMouse(MOUSEEVENTF_MOVE, (LONG)cmd.getNum("dx", 0), (LONG)cmd.getNum("dy", 0));
        SendInput(1, &in, sizeof(INPUT));
        EmitAck();
    } else if (t == "mouse_down" || t == "mouse_up" || t == "click") {
        std::string btn = cmd.getStr("button", "left");
        for (auto& c : btn) c = (char)tolower((unsigned char)c);
        bool up = (t == "mouse_up");
        DWORD downFlag = 0, upFlag = 0;
        if (btn == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
        else if (btn == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }
        else { downFlag = MOUSEEVENTF_LEFTDOWN; upFlag = MOUSEEVENTF_LEFTUP; }
        INPUT in[2];
        int n = 0;
        if (t == "mouse_down") { in[0] = MkMouse(downFlag); n = 1; }
        else if (t == "mouse_up") { in[0] = MkMouse(upFlag); n = 1; }
        else { in[0] = MkMouse(downFlag); in[1] = MkMouse(upFlag); n = 2; }
        SendInput(n, in, sizeof(INPUT));
        EmitAck();
    } else if (t == "wheel" || t == "zoom") {
        double delta = cmd.getNum("delta", 0);
        long clicks = (long)std::llround(delta / 100.0);
        if (clicks != 0) {
            DWORD md = (DWORD)(clicks * WHEEL_DELTA);
            if (t == "zoom") KeyEvent("Control", false);
            INPUT in = MkMouse(MOUSEEVENTF_WHEEL, 0, 0, md);
            SendInput(1, &in, sizeof(INPUT));
            if (t == "zoom") KeyEvent("Control", true);
        }
        EmitAck();
    } else if (t == "key_down") {
        KeyEvent(cmd.getStr("key", ""), false);
        EmitAck();
    } else if (t == "key_up") {
        KeyEvent(cmd.getStr("key", ""), true);
        EmitAck();
    } else if (t == "key_combo") {
        std::vector<std::string> keys;
        const JVal* k = cmd.find("keys");
        if (k && k->type == JVal::ARR) {
            for (const auto& v : k->arr) if (v.type == JVal::STR) keys.push_back(v.str);
        }
        KeyCombo(keys);
        EmitAck();
    } else if (t == "type_text") {
        TypeText(cmd.getStr("text", ""));
        EmitAck();
    } else {
        EmitJson("{\"type\":\"error\",\"message\":\"unknown command: " + JsonEscape(t) + "\"}");
    }
}

int main() {
    SetProcessDpiAwarenessContext((DPI_AWARENESS_CONTEXT)-4 /*PER_MONITOR_AWARE_V2*/);
    _setmode(_fileno(stdout), _O_BINARY);
    _setmode(_fileno(stdin), _O_BINARY);

    g_hStdout = GetStdHandle(STD_OUTPUT_HANDLE);
    intptr_t osfh = _get_osfhandle(3);
    if (osfh != -1 && osfh != 0) {
        g_hFd3 = (HANDLE)osfh;
    }

    std::ostringstream ready;
    ready << "{\"type\":\"ready\",\"screen\":{\"w\":" << GetSystemMetrics(SM_CXSCREEN)
          << ",\"h\":" << GetSystemMetrics(SM_CYSCREEN)
          << "},\"virtual\":{\"x\":" << GetSystemMetrics(76)
          << ",\"y\":" << GetSystemMetrics(77)
          << ",\"w\":" << GetSystemMetrics(78)
          << ",\"h\":" << GetSystemMetrics(79)
          << "},\"native\":true}";
    EmitJson(ready.str());

    std::string line;
    line.reserve(4096);
    // Read byte-wise for pipe-friendly blocking lines
    int c;
    while ((c = getchar()) != EOF) {
        if (c == '\n') {
            while (!line.empty() && (line.back() == '\r' || line.back() == ' ' || line.back() == '\t')) line.pop_back();
            size_t first = line.find_first_not_of(" \t");
            if (first != std::string::npos) {
                std::string trimmed = line.substr(first);
                JVal cmd;
                JParser parser(trimmed);
                if (parser.parse(cmd) && cmd.type == JVal::OBJ) {
                    HandleCommand(cmd);
                } else {
                    EmitJson("{\"type\":\"error\",\"message\":\"invalid JSON command\"}");
                }
            }
            line.clear();
        } else {
            line.push_back((char)c);
        }
    }

    StopCaptureThreadLocked();
    {
        std::lock_guard<std::mutex> lk(g_privMutex);
        if (g_privHwnd) PostMessageW(g_privHwnd, WM_CLOSE, 0, 0);
    }
    fflush(nullptr);
    _exit(0);
    return 0;
}
