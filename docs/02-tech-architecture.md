# Lcut 技术选型、开源接入矩阵与系统架构设计

## 1. 核心架构选型：Windows 快捷安装、零依赖与极低维护成本

围绕「**Windows 下快捷安装、即开即用、自动更新、不依赖外部环境、善用成熟开源减少自研负担**」的目标，最终推荐架构为：

> **Electron + TypeScript（React 19 + Vite） + 内嵌 `pi` Agent SDK + 受控单文件原生 Sidecar（`rclone` / `FFmpeg` / `sherpa-onnx` / `biliup`） + 单文件 SQLite（FTS5 + `sqlite-vec`）**

### 为什么选这套组合（方案对比）

| 评估维度 | **推荐方案：Electron + TS + 内置 `pi` + 原生 Sidecar** | 备选 A：Tauri 2 (Rust) + Sidecar | 备选 B：Python 后端 + 桌面套壳 |
| --- | --- | --- | --- |
| **与 `pi` Agent 集成成本** | **零成本原生嵌入**。`pi` 本身就是 TypeScript/Node 包，直接在主进程内调用，无需跨语言通信 | 需额外打包 Node/Bun 运行时来跑 `pi`，增加复杂度与体积 | 跨语言桥接繁琐 |
| **Windows 快捷安装与自动更新** | **非常成熟**。`electron-builder` NSIS 一键安装 + `electron-updater` 差分增量更新，干净 Windows 系统零预装要求 | 安装包更小，但加上内置浏览器/Node 运行时后体积优势消失 | PyInstaller 体积臃肿、启动慢、容易触发杀软误报 |
| **国内多平台上传（抖音/小红书/视频号/快手）** | **天然优势**。自带 Chromium + `session.fromPartition` 账号隔离，免捆绑 Playwright，遇验证码可直接弹窗给用户 | WebView2 难以做多平台 DOM 自动化，通常仍要额外捆绑 Chromium | 往往需要打包 Python + Playwright + Chromium（>400MB） |
| **重计算与大文件可靠性** | **全部交给成熟单文件原生工具**：`rclone`、`ffmpeg`、`sherpa-onnx`、`biliup`、`better-sqlite3`，主进程只做编排 | 原生级，但 Rust + TS 双栈研发周期明显更长 | 依赖管理与分发兼容性差 |

---

## 2. 可控开源软件接入矩阵（不重复造轮子）

Lcut 的核心策略是**「把最复杂、最易踩坑的底层能力交由经过大规模验证的单文件/原生开源组件，以受控方式打包在应用内部，对用户完全透明」**。

| 能力域 | 接入开源项目 | 许可证 | 集成形态与可控边界 | 省去的自研负担 |
| --- | --- | --- | --- | --- |
| **AI Agent 运行时** | **`pi`**（`@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` / `@earendil-works/pi-coding-agent`） | MIT | 直接作为 npm 依赖嵌入 Electron 主进程（或 UtilityProcess），通过 `agent.subscribe()` 桥接 UI 流式展示，仅注册 Lcut 业务工具 | 免自研多模型协议适配、流式状态机、Tool Calling 循环、上下文压缩、会话树管理 |
| **极空间多目录同步与传输** | **`rclone`**（`rclone.exe`，单文件 Go 二进制） | MIT | 随应用内置 `rclone.exe`；Lcut 按需拉起受控 `rclone rcd`（仅监听 `127.0.0.1` 随机端口 + 随机凭证），通过本地 HTTP JSON API 控制同步/拷贝/限速/校验与实时进度查询 | 免自研 WebDAV/SMB 断点续传、分块校验、重试退避、带宽限速与多目录差异比对引擎 |
| **音视频探测与纯净片段提取** | **`FFmpeg` / `FFprobe`**（静态 `ffmpeg.exe` / `ffprobe.exe`） | LGPL / GPL（按构建选型） | 随应用内置，受控子进程调用；片段提取参考 `LosslessCut` 的成熟无损切片参数实践 | 免自研封装解析、音频抽取、无损切片与 Windows 硬编（NVENC/QSV/AMF）调用 |
| **本地离线中文 ASR** | **`sherpa-onnx`**（`SenseVoice-Small` / `Paraformer-zh` + `Silero VAD`）+ 可选 **`whisper.cpp`** | Apache-2.0 / MIT | 内置原生推理进程，采用 **ONNX Runtime DirectML**（Windows 系统自带，N/A/I 卡通用，**免装 CUDA**），无独显自动降级 CPU；模型通过软件内国内镜像按需下载 | 免自研语音活动检测、长音频切分、标点恢复与跨显卡推理适配 |
| **B站高速投稿** | **`biliup`**（`biliup.exe`，原 `biliup-rs`，单文件 Rust 二进制） | MIT / Apache-2.0 | 随应用内置 `biliup.exe`，Lcut 为每个 B站账号管理独立的加密 `cookies.json` 路径，通过 CLI 子进程执行扫码登录、线路选择与多并发分片投稿 | 免自研与长期逆向维护 B站分片上传协议、多线路测速与投稿签名 |
| **抖音 / 小红书 / 视频号 / 快手上传** | **Electron 内置 Chromium 适配器**（流程参考 `social-auto-upload` / `MultiPost` 等开源社区实现）+ **外部 CLI 上传插件预留口** | — | **刻意不直接捆绑 Python 版 `social-auto-upload`**，避免把 Python + Playwright（400MB+）带进安装包破坏零依赖体验；直接复用 Electron 自带 Chromium 做轻量适配器，同时支持高级用户通过外部 CLI 插件扩展 | 保持安装包轻便、零环境依赖，同时保留社区生态扩展能力 |

> **受控接入统一规范**：
> 1. 所有内置 Sidecar 二进制均存放在应用私有 `resources/bin/` 目录，不写入系统 `PATH`，不污染用户系统环境。
> 2. 进程生命周期与 Lcut 主进程强绑定（应用退出或崩溃时通过 Windows Job Object / 清理钩子确保无僵尸进程残留）。
> 3. 所有 Sidecar 均封装在统一的 Service Adapter 之后，未来可平滑升级版本或替换实现而不影响上层业务与数据库。

---

## 3. 系统分层架构

```mermaid
flowchart TB
    subgraph Renderer["渲染进程 (React 19 + TypeScript + Vite)"]
        UI_Lib["多目录录像库 & 极空间管理"]
        UI_Sub["长期字幕搜索中心"]
        UI_Clip["轻量播放器 & 纯净片段提取台"]
        UI_Pub["多平台上传与作品台账"]
        UI_Agent["内置 pi Agent 对话工作台"]
        UI_Task["任务队列 / 模型中心 / 自动更新"]
    end

    subgraph IPC["类型安全 IPC 层 (Preload ContextBridge + Zod)"]
        Bridge["Typed IPC Channel"]
    end

    subgraph Main["主进程核心 (Electron Main / UtilityProcess)"]
        Updater["自动更新服务 (electron-updater)"]
        Scheduler["持久化任务队列 (SQLite Jobs)"]
        Pipeline["后台自动化管线 (目录监听 + 规则引擎)"]
        MediaSvc["本地媒体流代理 (HTTP Range / Transmux)"]
        SyncMgr["多目录同步调度层 (rclone RC Client + 本地扫描)"]
        SearchSvc["字幕混合检索引擎 (FTS5 + sqlite-vec + RRF)"]
        PiHost["pi Agent 宿主 (ModelRegistry + Lcut Tools + Action Cards)"]
        UploadMgr["多平台上传调度 (biliup 封装 + Partitioned WebContents)"]
        Vault["凭证加密库 (Windows DPAPI / safeStorage)"]
    end

    subgraph Sidecars["内置受控单文件原生 Sidecar (零外部依赖)"]
        Rclone["rclone.exe (本地 rcd JSON API)"]
        FFmpeg["ffmpeg.exe / ffprobe.exe"]
        ASR["sherpa-onnx (DirectML/CPU) / whisper-cli"]
        Biliup["biliup.exe (B站分片投稿)"]
    end

    subgraph Storage["数据与外部连接"]
        DB[("SQLite WAL (lcut.db)\n业务表 + FTS5 + sqlite-vec")]
        LocalFS[("本地多目录 & 缓存目录")]
        ZSpace[("极空间 NAS 自由多目录\nSMB / WebDAV")]
        CloudAPI(("外部服务\nLLM / 云端ASR / 平台创作者中心"))
    end

    Renderer <--> Bridge <--> Main
    Main --> Sidecars
    Main --> DB
    Rclone <--> LocalFS
    Rclone <--> ZSpace
    PiHost <--> CloudAPI
    UploadMgr <--> CloudAPI
    Biliup <--> CloudAPI
```

---

## 4. 关键工程实现细节

### 4.1 Windows 快捷安装、零依赖与无缝自动更新
- **安装包形态**：`electron-builder` 打包 Windows NSIS 安装包（单文件 `.exe`，约 130~170MB，包含 Electron + `ffmpeg` + `rclone` + `sherpa-onnx` + `biliup`），支持**一键默认安装**与**自定义数据/缓存路径**（引导放非 C 盘）。
- **差分增量更新**：集成 `electron-updater`（利用 `.blockmap` 块级差分），发新版本时用户只需下载几 MB 差异包，重启即完成升级；支持配置国内镜像更新源（如对象存储 / Cloudflare R2 / 自建静态源）保障下载速度。
- **离线模型按需托管**：ASR 模型（~230MB）不塞进初始安装包，首次打开模型向导时从国内镜像一键拉取并做 SHA256 校验。

### 4.2 极空间自由多目录配置与 `rclone` 受控同步
- **自由多目录架构**：
  - 用户可在设置中先添加「极空间连接配置」（支持一个或多个极空间实例，每台可填局域网 SMB 凭据与 WebDAV 地址），再基于该实例**自由挂载任意多个极空间目录**（例如 `/录像/游戏`、`/录像/杂谈`、`/冷归档/2026`），与本地任意多个目录自由配对。
  - 每个目录都拥有独立的元数据标签（如默认主播/分类）和独立的同步规则（自动上传备份 / 自动拉取 / 仅扫描建字幕索引 / 仅手动操作）。
- **`rclone rcd` 受控驱动机制**：
  - Lcut 启动时（或有传输任务时）在内存中动态生成临时 `rclone` 配置参数（不把明文密码长期落盘），拉起 `rclone rcd --rc-addr 127.0.0.1:<随机端口>`。
  - 所有上传、下载、目录比对均调用 `rclone` 的异步 RC 接口（`operations/copyfile`、`sync/copy`、`core/stats`、`job/stop`）：
    - 自动获得**大文件断点续传、分块校验、并发数控制、实时速度/ETA 统计、随时限速（`core/bwlimit`）与安全取消**。
    - 写入端启用临时后缀，传输校验成功后再原子重命名。
    - 局域网已挂载 SMB 盘符或 UNC 路径时，支持直连本地文件系统高速读取（免走代理），外网自动回落 WebDAV 通道。
- **录播写入稳定守卫**：
  - 针对本地监控目录新出现的 `.flv` / `.ts` / `.mp4` / `.mkv`，通过句柄占用检测 + 连续 60 秒（可调）体积静默窗口确认录制结束，再触发入库与后续管线。

### 4.3 中文长录像 ASR 管线（离线为主 + 云端切换）
1. **音频提取**：`ffmpeg -vn -ac 1 -ar 16000` 流式提取单声道音频。
2. **VAD 切分（Silero VAD）**：按人声静音间隙切出 5~30 秒纯净片段并记录 `offset_ms`，跳过无声/纯 BGM，避免长录像幻觉。
3. **语音识别与标点**：
   - 离线默认：`sherpa-onnx` 运行 `SenseVoice-Small`（或 `Paraformer-zh` + 标点模型），通过 Windows 原生 **DirectML** 调用显卡加速（N/A/I 卡通用，免 CUDA），不兼容时自动回落多线程 CPU。
   - 云端可选：同样复用 VAD 切片，压缩为轻量音频并发调用配置的云端 ASR API（硅基流动 / 阿里云 FunASR / OpenAI 兼容接口）。
4. **热词纠偏与入库**：应用用户维护的专有名词替换表，写入 SQLite 触发 FTS5 与滑窗向量索引。

### 4.4 轻量看片与纯净片段提取（极简聚焦）
- **格式兼容回放**：
  - 主进程运行仅绑定 `127.0.0.1` + 一次性 Token 的本地媒体代理服务：MP4 走原生 HTTP `206 Range` 秒拖；`.flv` / `.mkv` / `.ts` 支持按 seek 位置实时无损转封装为 fMP4/HLS 流，或开启入库时可选「自动无损转封装 MP4 (`-c copy -movflags +faststart`)」。
- **纯净片段提取（仅提取，不做额外后期）**：
  - **无损快剪（默认）**：`ffmpeg -ss <in> -to <out> -i <src> -map 0 -c copy -avoid_negative_ts make_zero out.mp4`（几秒完成，保留原始画质与全部音轨，无重编码损失）。
  - **精确单段提取（可选）**：仅当用户明确要求避免关键帧偏移时启用，对单段使用自动探测到的本机硬件编码器（`h264_nvenc` / `h264_qsv` / `h264_amf`，兜底 `libx264`）输出帧精确片段。
  - **批量独立导出 + 片段字幕伴随**：一次选择多个区间时，循环导出各自独立的片段文件，并可选同步切片生成对应时间归零后的 `.srt` 文件。
  - **外部精剪衔接**：提取完成直接支持 `shell.showItemInFolder`、一键唤起用户配置的外部剪辑软件（剪映/PR/DaVinci），以及在成片库中「导入外部精剪成片并关联到原片段/原录像」。

### 4.5 国内五大平台多账号上传架构
- **B站**：直接封装内置 `biliup.exe`，按账号分配独立加密存储的 cookie 文件路径；登录、线路测速、分片并发投稿与进度解析稳定度极高。
- **抖音 / 小红书 / 微信视频号 / 快手**：
  - 复用 Electron 自带 Chromium，每个账号绑定独立 `session.fromPartition('persist:platform_<p>_<accountId>')`，扫码登录态长期隔离保存。
  - 上传时拉起受控 `BrowserWindow`，通过 `webContents.debugger`（CDP `DOM.setFileInputFiles`）静默注入成片路径、填入标题/话题/封面/定时参数并监听发布完成响应。
  - 遇到滑块/短信/扫码风控时，自动暂停并将该窗口置顶提示用户人工验证，通过后继续完成发布。
- **外部上传插件预留**：所有平台统一实现 `PlatformUploader` 接口，除内置适配器外，预留标准 JSON-in / JSON-out 的外部 CLI 插件协议，方便未来接入新的开源上传器或社区脚本。

---

## 5. 推荐项目目录结构

```text
Lcut/
├── docs/                          # 规划与设计文档
├── electron.vite.config.ts        # Electron + Vite 构建配置
├── electron-builder.yml           # Windows NSIS 打包与差分自动更新配置
├── scripts/
│   └── fetch-sidecars.ts          # 开发/CI 期按版本号自动拉取校验 ffmpeg/rclone/sherpa-onnx/biliup
├── resources/
│   └── bin/                       # 打包附带的受控单文件二进制（Git 忽略，由脚本拉取）
├── src/
│   ├── shared/                    # 前后端共享类型、Zod Schema、IPC 契约
│   ├── main/                      # Electron 主进程
│   │   ├── index.ts               # 应用入口、托盘、单实例锁、自动更新
│   │   ├── db/                    # Drizzle Schema、SQLite WAL、FTS5 + sqlite-vec
│   │   ├── sidecars/              # 受控 Sidecar 生命周期与进程守护封装
│   │   │   ├── rclone.ts          # rclone rcd 启动、临时配置与 HTTP RC 客户端
│   │   │   ├── ffmpeg.ts          # ffprobe 探测、音频提取、纯净无损/精确片段提取
│   │   │   ├── sherpa.ts          # sherpa-onnx 离线 ASR 进程管理
│   │   │   └── biliup.ts          # biliup.exe 多账号登录与分片投稿封装
│   │   ├── services/
│   │   │   ├── library/           # 多目录扫描、写入稳定守卫、媒体资产与成片回挂
│   │   │   ├── sync/              # 极空间自由多目录规则调度、冷热分层、校验
│   │   │   ├── asr/               # 离线+云端 ASR 编排、VAD、热词纠偏、模型下载器
│   │   │   ├── search/            # 长期字幕混合检索 (FTS5 + sqlite-vec + RRF)
│   │   │   ├── media/             # 本地 HTTP Range/Transmux 播放代理、批量片段提取服务
│   │   │   ├── agent/             # 内置 pi Agent 宿主、Lcut Tools 注册、后台自动化管线
│   │   │   ├── publish/           # 多平台账号会话隔离、发布队列、平台适配器与 CLI 插件口
│   │   │   └── queue/             # SQLite 持久化任务调度器
│   │   └── ipc/                   # IPC Handler 注册
│   ├── preload/                   # 安全 ContextBridge
│   └── renderer/                  # React 19 前端工作台
│       ├── pages/                 # Library / Search / Extractor / Publish / Agent / Tasks / Settings
│       └── components/
└── tests/                         # 单元与集成测试
```
