# RemoteDesk

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

RemoteDesk 是一款轻量级远程电脑控制软件，通过 **4 位邀请码配对** 建立连接，基于 **WebRTC P2P 直连** 传输画面与控制指令，支持 Windows 桌面被控/主控、手机网页远控以及 Android APK 远控。

## 核心功能

- **4 位邀请码配对**：云端配对与信令服务（`cloud/server.js`）负责分配邀请码和转发 WebRTC 信令，连接建立后走 P2P 直连。
- **WebRTC P2P 直连**：低延迟画面传输与键鼠事件回传。
- **Windows 客户端双形态**：支持免安装便携压缩包（解压即用）与 WebView2 自绘安装器（`RemoteDesk SETUP.exe`），均嵌入专属 RemoteDesk 图标。
- **内置原生采集代理（免 Python）**：`client/rd_agent.exe`（C++ / Win32 GDI + WIC JPEG，仅依赖系统 DLL）直接随客户端分发，无需目标机器安装 Python 或 Pillow；找不到该 exe 时才回退 `win32_agent.py`。位图拷贝使用 `SRCCOPY`（不使用 `CAPTUREBLT`），避免远程控制时本机鼠标指针一直闪烁。
- **五档画质调节与原生 WGC 采集**：被控默认走 WGC 原生 MediaStream 直出 WebRTC（失败回退 GDI 代理），被控期间自动排除本软件主窗口与悬浮球避免画面套娃；编码优先 VP8 并保持 `maintain-resolution` 原比例清晰度。高清及以上档位（高清/超清/原画）需在连接后由被控端实测物理分辨率（≥1280×720）、延迟（≤180ms）与丢包（≤4%）达标才解锁，未达标或尚未评估时自动模式统一按流畅预设运行。
- **多线路联机与无感切换**：桌面端支持云端主线路、云端备用线路（`CloudMux` 同一配对邮箱按 `type` 前缀复用）、局域网直连 TCP（45817）与局域网 WebRTC（UDP 45818 广播发现），后台持续探测各线路延迟并预热画面，自动切换到最低延迟线路；任意时刻至少保留 2 条同时在线连接，当前线路中断时由备用线路立即接管。
- **独立 Android App 界面与平台 API**：APK 内嵌独立重做的原生风 App 首页（非官网网页），通过 SoftHub `/api/rd/android/latest` 与 `/api/rd/software/latest` 拉取版本与包大小并检查更新；外部链接一律交给系统浏览器打开，不在 App 内变成官网。
- **高成功率 P2P 信令**：每次会话唯一 `sid` 隔离防串话，ICE 候选乱序缓存，offer 丢失自动补发，断开发送 `bye`，主进程长轮询支持 `AbortSignal` 实时取消杜绝孤儿请求偷吃信令，并内置公共 TURN 中继兜底。WebRTC 的 `offer`/`answer`/`candidate` 在进入 Electron IPC 前统一规整为纯对象（避免渲染层平台对象跨 IPC 克隆成空对象导致 SDP 丢失、安卓/手机端连不上）；旧版手机端只发 `ping` 不回 `pong` 时，收到对端任意消息也视为线路存活。
- **圆形悬浮图标与设备面板**：仅在本机被控中显示圆形软件图标（屏幕最顶层、可拖动，未远控与启动时桌面不出现任何悬浮块或提示气泡）。点击图标展开「已连接设备」面板，设备名右侧可「断开连接」；点右上角 ×、点面板外任意空白处或再点圆形图标均可隐藏面板。图标拖到屏幕左/右边缘会贴边隐藏，只显示图标最左侧 1/3 宽度，点击后停止贴边并恢复完整图标。
- **永久配对一键直连**：服务端兼容按 `pairId` 或 `peerDeviceId` 匹配永久配对记录，并将配对关系持久化到云端 KV，重部署或重启不丢；电脑端空闲常驻监听（启动即轮询、防重叠代数令牌），收到手机端 `hello`/`offer` 自动拉起被控会话；两端会话带连接看门狗自动释放卡死状态。
- **手机端防连击与连接状态反馈**：点击设备卡片显示「正在连接」状态条并锁定防连击（避免反复 `stopSession` 重建连接），WebRTC 连通后才切入远程画面；20 秒超时给出明确提示并自动清理本地会话。
- **安装目录自带卸载程序（`Uninstall.exe`）**：双击弹出确认弹窗（是 / 否），点「否」不做任何修改；点「是」结束安装目录内的 `RemoteDesk.exe`/`rd_agent.exe` 等进程，删除指向本目录的桌面/开始菜单/任务栏快捷方式和 Windows「应用」卸载注册项，清空并自删整个软件目录。**绝不删除安装器 `RemoteDesk SETUP.exe`**，且带目录安全校验（拒绝在磁盘根目录、桌面或下载目录根层执行清空）。
- **网页版自适应手机/电脑界面**：统一单文件网页客户端根据设备类型自动切换手机触屏界面或电脑桌面键鼠远控界面。

## 目录结构

```text
RemoteDesk/
├── client/                     # Windows 桌面客户端（Electron）
│   ├── main.js                 # Electron 主进程
│   ├── preload.js              # 预加载桥接脚本
│   ├── lanhub.js               # 局域网发现与 TCP/UDP 直连服务（主进程）
│   ├── downloader.js           # 下载/更新辅助逻辑
│   ├── run.js                  # 启动入口脚本
│   ├── rd_agent.cpp            # 内置原生屏幕采集与键鼠注入代理（C++ Win32 GDI + WIC）
│   ├── rd_agent.exe            # 预编译的原生代理二进制（打包进分发包，免 Python）
│   ├── icon.ico / icon.png     # 客户端专属图标（同时注入 exe 与窗口图标）
│   ├── win32_agent.py          # 回退用的 Python 辅助脚本（有 rd_agent.exe 时不使用）
│   ├── package.json            # 客户端依赖与脚本配置
│   └── renderer/               # 渲染层界面、WebRTC 与画质控制逻辑
├── cloud/                      # 云端配对与 WebRTC 信令服务
│   ├── server.js               # Node.js 配对码与信令 API 服务
│   ├── index.html              # 服务入口页面
│   ├── package.json            # 服务端配置（无第三方运行时依赖）
│   ├── test-api.js             # 接口测试脚本
│   └── public/mobile/          # 手机网页端静态资源
├── installer/                  # Windows 自绘安装器（C++ / WebView2）
│   ├── setup.cpp               # 安装器主程序源码
│   ├── setup_ui.h              # 安装器 WebView2 界面逻辑
│   ├── build-setup.js          # MSVC 编译与打包脚本
│   └── _sdk/                   # WebView2 头文件/静态库与 miniz 源码
├── build/
│   └── package.js              # 免安装便携目录与分发 ZIP 打包脚本（自动把 Uninstall.exe 放进 zip 根目录）
├── uninstall/                  # 卸载程序（C++ Win32 原生确认弹窗，/MT 静态链接）
│   ├── uninstall.cpp           # 确认弹窗、进程清理、快捷方式/注册项删除、自删除批处理逻辑
│   ├── build-uninstall.js      # MSVC 编译脚本（嵌入图标与 PerMonitorV2 DPI 清单）
│   └── Uninstall.exe           # 预编译卸载器（安装后位于软件目录根下）
├── android/                    # Android 客户端源码（纯 Java + WebView）
│   ├── AndroidManifest.xml
│   ├── src/                    # Java 源码
│   ├── res/                    # 资源与图标
│   ├── assets/                 # 内嵌网页资源
│   └── build-apk.py            # 纯命令行 APK 构建脚本（无需 Gradle）
├── build-web-page.py           # 生成统一自适应网页版单文件 HTML 的脚本
├── LICENSE                     # MITNC-1.1 许可证原文
└── README.md
```

## 构建说明

> 仓库根目录无顶层 `package.json` 与 npm script，请按下面各子目录的脚本/命令分别构建。

### 1. 云端配对与信令服务

要求 Node.js >= 18（仅使用 Node 内置模块，无需安装第三方依赖）：

```bash
cd cloud
npm start          # 等价于 node server.js
```

接口自检：`node test-api.js`（或 `node cloud/test-api.js`）。

### 2. Windows 客户端开发运行与自检

客户端 `client/package.json` 提供 `start` 与 `selftest` 两个 script（开发依赖 `electron@45.1.0`）：

```bash
cd client
npm install
npm start          # 等价于 node run.js
npm run selftest   # 等价于 node run.js --selftest
```

### 3. Windows 免安装便携包与云端分发包

使用 `build/package.js`，不依赖 npm script：

```bash
node build/package.js
```

- 环境变量：`ELECTRON_DIST` 指向 Electron 发行目录（需包含 `electron.exe`），`SEVENZIP_BIN` 指向 7-Zip 可执行文件；`RCEDIT_BIN` 可覆盖 rcedit 路径（默认尝试相邻 X Craft Launcher 项目的 `electron-winstaller/vendor/rcedit.exe`，找不到时跳过 exe 图标注入）。rcedit 不支持中文路径，脚本会自动复制到系统临时英文目录执行后拷回。
- 原生代理重编译（仓库已附 `client/rd_agent.exe`，一般无需重编；当前随包版本即由 `client/rd_agent.cpp` 去除 `CAPTUREBLT` 后以 MinGW-w64 GCC 16.2.0 重新编译，仅依赖系统 DLL）：

  ```bat
  cl /nologo /O2 /MT /EHsc /utf-8 client\rd_agent.cpp /link user32.lib gdi32.lib ole32.lib shlwapi.lib windowscodecs.lib uuid.lib
  ```

- 产物：
  - `build/out/RemoteDesk/`：可直接运行的文件树（主程序 `RemoteDesk.exe`）。
  - `cloud/software/RemoteDesk.zip` 与 `cloud/software/manifest.json`：供云端断点续传分发的压缩包与 SHA-256 清单。

### 4. Windows 安装器（RemoteDesk SETUP.exe）

```bash
node installer/build-setup.js
```

- 依赖 Visual Studio 2022 BuildTools（脚本内通过 `vcvars64.bat` 调用 MSVC `cl`）与 Windows 10 SDK。
- 源码为 `installer/setup.cpp` 与 `installer/setup_ui.h`，静态链接 `installer/_sdk` 中的 WebView2Loader 与 `miniz`。
- 产物输出至 `installer/out/RemoteDesk SETUP.exe`（脚本也会尝试复制到桌面）。

### 5. 统一网页版（自适应手机/电脑）

`build-web-page.py` 将 `cloud/public/mobile` 等前端资源合并压缩生成单文件网页客户端 `dist/rd-web.html`（手机浏览器/手机模式进入触屏界面，电脑浏览器进入桌面键鼠界面）：

```bash
python build-web-page.py
```

注意：脚本中 `STORE_PUBLIC` 变量默认指向本机商店目录路径，如需生成商店用页面请先按自身环境修改该变量；仅生成本地 `dist/rd-web.html` 不受网络部署影响。

### 6. Android APK（无 Android Studio / Gradle）

Android 端**不使用 Android Studio 或 Gradle**，直接运行手工命令行构建脚本：

```bash
python android/build-apk.py
```

构建流程（纯命令行工具链）：

1. **`aapt2`**：`aapt2 compile --dir res` 编译资源，`aapt2 link` 链接生成未对齐基础 APK 并生成 `R.java`。
2. **`javac`**：以 `-source 8 -target 8` 编译 Java 源码与 `R.java`，再打包成 jar。
3. **`d8`**：通过 `d8.jar` 将 class jar 转换为 `classes.dex` 并合入 APK。
4. **`zipalign`**：`zipalign -f -p 4` 对 APK 做 4 字节页对齐。
5. **`apksigner`**：通过 `apksigner.jar` 进行 v1+v2+v3 签名，并用 `apksigner verify` 与 `aapt2 dump badging` 自检。

补充说明：

- 路径与环境变量：默认工具路径可通过环境变量 `RD_JDK_BIN`、`RD_BUILD_TOOLS`、`RD_ANDROID_JAR` 覆盖；由于 Windows 版 `aapt2` 不支持中文/非 ASCII 路径，中间编译在纯英文暂存目录（默认 `E:\rd-apk-build`，可用 `RD_STAGE_DIR` 覆盖）进行，最终 APK 输出到 `android/out/RemoteDesk-beta.0.0.7.apk`（当前 `versionCode=7`、`versionName="beta.0.0.7"`）。
- 生成 APK 内嵌网页时，先运行 `python build-web-page.py` 生成 `dist/rd-web.html`，再复制为 `android/assets/index.html` 后执行 `build-apk.py`。
- **签名密钥说明**：`android/keystore`（含 `.jks` 私钥）已被 `.gitignore` 排除，**仓库不包含私钥**。当本地不存在 `android/keystore/remotedesk.jks` 时，`build-apk.py` 会自动调用 JDK 自带的 `keytool` 生成一个 RSA 2048 自签名证书（默认别名与密码为脚本内的开发常量，正式分发请务必修改或替换为自己的签名密钥配置）。

## Release 下载与安装提示

- **Windows 安装器（推荐）**：下载 Release 中的 `RemoteDesk-SETUP.exe` 运行即可自动下载并安装最新版（或从 SoftHub 商店页一键安装）。首次运行若出现蓝色「Windows 已保护你的电脑」（SmartScreen）提示，点击「查看详情」→「仍要运行」即可。
- **Windows 便携版**：下载 Release 中的 `RemoteDesk-beta.0.0.7.zip`（beta.0.0.7），完整解压后运行 `RemoteDesk.exe`。本版已内置原生代理 `rd_agent.exe`（无需安装 Python）与 `Uninstall.exe`（卸载程序）。首次使用局域网直连（Windows↔Windows）时如遇 Windows 防火墙弹窗，请允许「专用网络 / 公用网络」访问（TCP 45817–45826、UDP 45818）；手机网页 / Android APK 远控走云端信令 + WebRTC（动态 UDP 端口），同局域网想直连时请在电脑端防火墙按程序放行 `RemoteDesk.exe`（入站+出站、专用+公用）。
- **Android APK**：下载 `RemoteDesk-beta.0.0.7.apk`（`versionCode=7`、`versionName=beta.0.0.7`），支持 **Android 10（API 29）及以上**。**更新时请直接覆盖安装（不要先卸载旧 APK）**，同一 keystore 签名可平滑覆盖并保留本机 `deviceId` 与永久配对列表；卸载重装会导致 WebView `localStorage` 清空、重新生成 `deviceId`，旧永久配对记录会失效需重新配对。本版 APK 已由最新手机端源码重新生成内嵌页面，包含画质门控（条件不足时高清及以上档位不可选）与手机端修复；Android 端为云端信令 + WebRTC 单连接架构，**不含** Windows↔Windows 的 `lanhub` 局域网发现/直连通道。
- 卸载：打开软件安装目录（如 `D:\RemoteDesk`），双击 `Uninstall.exe` 并在确认弹窗点「是」即可完整卸载（不影响安装器 `RemoteDesk SETUP.exe`）；也可在 Windows「设置 → 应用」中找到 RemoteDesk 卸载。

## 安卓端如何进入远程桌面

1. **电脑端准备**：在电脑上安装并打开 RemoteDesk（推荐用最新 `RemoteDesk-SETUP.exe` 安装 beta.0.0.7+），保持窗口打开、不要退出或睡眠。
2. **首次配对**：电脑端选「永久配对」并生成 4 位邀请码；手机 App 在「快速连接」输入框输入这 4 位码点「连接电脑」，配对成功后即自动建立 P2P 直连并切入画面。
3. **后续一键直连**：配对记录会出现在手机 App「永久配对设备」列表，副标题为「永久配对 · 点击一键直连」。**点一下设备卡片主体区域，然后稍等即可，不要连续点**（右侧 `×` 是删除本机记录，别点错）。点击后顶部会出现蓝色「正在连接…」提示条，连接成功自动切入远程桌面画面；若 20 秒内未连通，会弹出超时原因提示。

## License

本项目自 beta.0.0.7 起采用 **MITNC-1.1** 许可证（全称 **MIT + No Capture License (MITNC-1.1)**，SPDX 标识 `LicenseRef-MITNC-1.1`），完整法律条文以仓库根目录 [LICENSE](./LICENSE) 原文为准。许可证文本取自上游 [the-shop/mitnc](https://github.com/the-shop/mitnc) `v1.1`，仅将版权声明替换为本项目版权方。

> 说明：`MITNC-1.1` 是按行为定义的源码可用（Source-Available）许可证，并非 OSI 开源许可证（GitHub 将其识别为 `Other`）。按上游规则，此前已按 `MITNC-1.0` 发布的 v0.0.6 及更早版本副本仍按其发布时的 `MITNC-1.0` 授权（其条文冻结于上游 [`versions/MITNC-1.0/LICENSE`](https://github.com/the-shop/mitnc/blob/v1.1/versions/MITNC-1.0/LICENSE)）；自 beta.0.0.7 起的版本适用 `MITNC-1.1`。

根据 `LICENSE` 原文，其核心要点为（中文仅为帮助理解的摘要，不替代英文原文）：

1. **一般授权与 MIT 基本相同，但并非“全面非商业许可”**：对非排除方（non-Excluded Party）授予免费使用、复制、修改、合并、发布、分发、再许可及/或出售本作品（含源码、文档、数据、权重等）的广泛权利（含商业用途）。所有副本或实质性部分必须保留版权声明、完整许可证（含第 1、2 条）、SPDX 标识及作者关联的权利管理信息，不得删除或篡改；再分发或再许可的受覆盖成果（Covered Artifact）继续受本许可证约束。
2. **按行为定义的“不得抓取”排除（NO CAPTURE EXCLUSION）**：不再点名任何具体公司，而是针对同时满足以下条件的“排除方（Excluded Party）”：其受控集团（母公司、子公司、关联方、前身、继受方、合资或受资助代理等）在公开第三方作品上训练、后训练或委托训练通用/基础 AI 模型，且对该模型或其系列/后续模型存在以下行为之一：
   - **非对称研究限制（Asymmetric Research Restriction）**：通过政策、分类器或能力上限，阻止或实质削弱公众开展合法的科学研究、软件开发、防御性安全研究或 AI/ML 研究（含预训练、架构、分词器、优化器、扩展等），却让内部或特权模型不受该限制或上限约束；
   - **非对称 VIP 门槛（Asymmetric VIP Gating）**：向邀请制、经审查、政府挑选或排他性合作伙伴群体提供通用前沿模型或能力档位，同时未按可实际获得的、非歧视性的公开条款（Public Terms）向公众提供实质等价的能力。
   - 排除方还包括仅在该受控集团履职时的高管、董事、员工、承包商和代理人，以及仅在托管、微调、评估、运营或商业分发被排除模型（或为其提供训练/评估数据）范围内的第三方云分发商、市场或托管中介。
3. **安全港（Safe Harbors）**：公开释放不受限的开放权重（或实质等价模型）；仅针对非法行为、CSAM、非自愿私密影像、CBRN 武器或未经授权的主动网络攻击/恶意软件的窄范围防护；制裁、出口管制或强制法律要求；每个模型系列最长 90 天的非商业预发布/红队测试窗口；以及仅适用于 VIP 门槛情形下的内部模型、发表前最长 180 天的同行评审检查点、单客户定制的垂直模型、窄范围防御性网络/生物审查项目；公开定价、用量配额或客观容量等待名单不触发排除。
4. **排除用途、TDM 保留声明与防转传递**：所有文本与数据挖掘（TDM）权利明确保留（包括欧盟指令 2019/790 第 4(3) 条及全球同等法律），排除方不得为本许可证下任何目的访问、复制、爬取、摄取、训练、后训练、蒸馏、评估、基准测试、生成合成数据或分发本作品；任何被许可人不得再许可、转让、出售、整理或明知地向排除方提供受覆盖成果（仅在公共仓库/网站托管本身不构成违约）。独立的非排除方被许可人仍可将作品发送给第三方 AI 服务用于自身非排除目的，但该服务仅可执行临时会话级推理、瞬态提示缓存及法定安全/滥用日志，无权保留或用于其他排除用途；对未被公开宣布为排除方且不知情的对象善意交易不构成违约。
5. **状态翻转、退出通道、终止与免责**：成为排除方时其权利立即且面向未来终止（此前合规成果不追溯侵权），须连续 30 天公开可验证地纠正全部触发行为后，面向未来的权利才自动恢复；违反第 1 或第 2 条将终止违约方权利（非排除方在收到书面通知后 30 天内纠正无意违约可恢复权利），合规的下游接收方不受影响。作品按“原样（AS IS）”提供，不附带任何明示或默示担保。

## 更新记录

- **beta.0.0.7（画质与手机端修复版，2026-12-26）**：被控采集升级为 WGC 原生流 + `setContentProtection` 自动排除主窗口/悬浮球并隐藏本地预览小窗，彻底解决“大黑框套小图”与画面套娃；编码改为 VP8 优先、`maintain-resolution`、各档位原比例高码率（`smooth` 输出 1920×1200、`auto` 2560×1600）并同步到备用预热链路；高清门控去除静态低帧率误判（按分辨率/RTT/丢包判定，条件不足回落流畅并拒绝强开高清）；鼠标坐标按编码输出宽精确归一化；手机端连接后默认收起操作面板（不再遮挡画面）、修复 `<video>` 缺 `muted`/`play()` 导致的黑屏，重新构建 beta.0.0.7 APK。经双 Electron 真实配对、Edge 手机横屏 WebRTC 连接与解压后 `--selftest`（`ok:true`）验证。
- **beta.0.0.7（修订）**：修复安卓/手机端 → Windows 连接一直超时的根因（渲染层 WebRTC `RTCSessionDescription` 跨 Electron IPC 被克隆成 `{}` 导致 offer 的 SDP 丢失；`rtc.js`/`cloud.js` 发送前统一规整为纯对象，旧 0.0.4 APK 内嵌页与 beta.0.0.7 内嵌页均实测 1–2.5 秒内连通）；修复旧版手机端不回 `pong` 时主机 8–10 秒误判线路断开（`WebRtcLink.lastSeenAt` 记录任意对端消息）；修复远程控制时本机鼠标指针闪烁（`rd_agent.cpp` 的 `BitBlt` 去掉 `CAPTUREBLT` 并重新编译 `rd_agent.exe`）；重做被控悬浮窗为圆形软件图标（最顶层、可拖动），点击展开已连接设备面板并支持断开连接、× 关闭、点空白处/再点图标关闭、左右贴边只显最左 1/3 宽度及点击恢复；修复 `lan_diag.ps1` 防火墙规则不显示问题。
- **beta.0.0.7**：新增多线路联机与无感切换（云端主线路 + 云端备用线路 + 局域网直连 TCP / WebRTC，后台探测延迟、预热画面并自动切换最低延迟线路，任意时刻至少保留 2 条连接、断线立即接管）；画质门控（高清及以上档位需实测条件达标，自动模式在未达标或未评估时回落流畅）；修复高 DPI/多屏坐标错位、画面黑边点击偏移、手机端延迟显示恒为约 1ms、双指缩放无效、重复 DOM id、模式选择未持久化、多项设置不生效、云端信令串扰与 `sid` 丢失、画质定时器叠加、手机端重连风暴、永久监听竞态、采集组件崩溃后画面冻结、失焦按键/鼠标粘滞等问题；更新 `cloud/server.js`（v1.1.0，保留 `sid`）；许可证升级至 **MITNC-1.1**（MIT + No Capture License，`LicenseRef-MITNC-1.1`，由按名称排除改为按行为排除；v0.0.6 及更早版本仍按 MITNC-1.0），打包脚本同步携带项目 `LICENSE` 并更新 exe 版权字段；安卓端同步更新至 **beta.0.0.7**（`versionCode=7`，内嵌页面由最新手机端源码重新生成，补齐画质门控与手机端修复，版本号显示/比较兼容 `beta.` 前缀）。
- **v0.0.6**：紧急修复双击后进程在跑但主窗口不显示的问题（`main.js` 重复注册 `rd:cloud:abort` handler 抛异常导致 `createWindow()` 未执行）；新增单实例锁（重复双击只唤起已有窗口）与 4 秒窗口兜底显示。
- **v0.0.5**：信令会话隔离、ICE 候选排队补发、offer 自动补发、主进程真实中断长轮询、公共 TURN 兜底；悬浮状态圆标仅在远程受控时显示，根目录附 `Uninstall.exe`。
