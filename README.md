# Lcut — 直播录像智能管理、检索、片段提取与多平台发布工具

**Lcut** 是一款面向 Windows 桌面端、零外部环境依赖、一键安装与自动更新的直播录像全生命周期管理工具。它坚持**「组合可控的成熟开源能力，聚焦自身核心工作流」**原则，围绕**「多目录/极空间自由同步 → 自动字幕沉淀与长期检索 → 内置 `pi` Agent 智能搜片与高光规划 → 极速纯净片段提取 → 国内多平台发布管理」**构建高效闭环。

> 当前阶段：**需求规划与技术选型阶段**（尚未进入编码开发）。

## 核心特性规划

1. **Windows 快捷安装、使用与更新**：NSIS 一键安装 + `electron-updater` 差分自动更新；无需手动配置 Python / Node / Docker / FFmpeg / CUDA；所有原生引擎均以单文件 Sidecar 或内嵌 SDK 受控打包。
2. **多目录与极空间 NAS 自由配置同步**：自由添加任意数量的本地目录与极空间目录（SMB / WebDAV），自定义目录映射与同步方向，基于内置 `rclone` 提供稳定断点续传、校验与冷热分层。
3. **长期字幕数据中心与混合检索**：自动离线提取字幕（支持切换云端 API）并持久化至本地 SQLite（FTS5 中文全文 + `sqlite-vec` 语义向量）；原片归档至极空间后，多年历史字幕依然秒级可搜。
4. **内置 `pi` AI Agent 联动**：直接嵌入成熟开源 Agent 运行时 `pi`（自带多模型网关、流式执行、会话管理与上下文压缩），Lcut 只需提供业务工具集与安全确认卡片，大幅降低开发维护负担。
5. **轻量看片与纯净片段提取**：字幕联动播放定位，专注**无损快剪提取片段**（可选精确单段提取与附带片段字幕），不做冗余特效后期，一键交由剪映/PR 等专业软件精剪并支持成片回挂发布。
6. **国内多平台上传与作品管理**：覆盖 B站、抖音、小红书、微信视频号、快手；B站可控接入 `biliup` 单文件引擎，其余平台复用 Electron 原生多账号隔离会话（支持验证码人工接管）。

## 规划文档导航

| 文档 | 说明 |
| --- | --- |
| [01-product-prd.md](./docs/01-product-prd.md) | 产品需求规格说明（六大核心模块、极空间自由多目录、极简片段提取边界与外部软件衔接） |
| [02-tech-architecture.md](./docs/02-tech-architecture.md) | 技术选型、可控开源软件接入矩阵、系统分层架构、五大工程难点解法与目录结构 |
| [03-data-agent-design.md](./docs/03-data-agent-design.md) | SQLite 数据模型、长期字幕混合检索、内置 `pi` Agent 集成与后台自动化管线设计 |
| [04-roadmap.md](./docs/04-roadmap.md) | 分阶段开发里程碑（Phase 0 → MVP → Phase 2 → Phase 3 → 远期）、验收标准与风险缓解 |

## 核心技术栈与可控开源集成速览

- **桌面端与自动更新**：Electron + TypeScript + React 19 + Vite + `electron-builder` (NSIS) + `electron-updater`
- **内置 AI Agent 运行时**：**`pi`**（`@earendil-works/pi-agent-core` / `@earendil-works/pi-coding-agent` + `@earendil-works/pi-ai`）
- **NAS 多目录同步引擎**：内置 **`rclone.exe`**（本地 `rcd` JSON API 受控调度 SMB / WebDAV）
- **离线/云端 ASR 引擎**：内置 **`sherpa-onnx`**（`Silero VAD` + `SenseVoice-Small` / `Paraformer-zh`，DirectML/CPU）+ 可选 `whisper.cpp` + 云端 ASR 适配
- **音视频探测与纯净提取**：内置静态 **`ffmpeg.exe` / `ffprobe.exe`**（无损 `-c copy` 为主，可选硬件编码精确单段提取）
- **本地数据库与检索**：SQLite (`better-sqlite3`, WAL) + FTS5（中文分词） + `sqlite-vec`（语义向量）
- **多平台上传**：B站可控接入单文件 **`biliup.exe`**；抖音/小红书/视频号/快手采用 Electron `session.fromPartition` 隔离浏览器会话自动化（预留外部 CLI 上传插件扩展口）
