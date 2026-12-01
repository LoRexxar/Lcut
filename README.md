# Lcut — 直播录像智能管理、检索、片段提取与多平台发布工具

**Lcut** 是一款面向 Windows 桌面端、零外部环境依赖、一键安装与自动更新的直播录像全生命周期管理工具。它坚持**「组合可控的成熟开源能力，聚焦自身核心工作流」**原则，围绕**「多目录/极空间自由同步 → 自动字幕沉淀与长期检索 → 内置 `pi` Agent 智能搜片与高光规划 → 极速纯净片段提取 → 国内多平台发布管理」**构建高效闭环。

> 当前阶段为 **Phase 1B 轻量看片与纯净片段提取**。可从录像库或字幕搜索打开原片，批量提取独立区间，并回挂外部精剪成片。

## 录像入库与字幕检索

1. 在「录像库 → 录像目录」添加本地目录，可填写默认主播和分类。开启监听会自动扫描，也可点击「扫描」。默认写入静默窗口为 20 秒，可在设置调整。相同快速指纹的多个副本共用一条录像。录像日期取首次入库文件的修改时间。
2. 在设置中下载 SenseVoice-Small INT8。下载优先使用国内镜像，可从临时文件续传，并逐个核对模型和词表的 SHA256。在录像详情中选择「离线转字幕」，后台按 16 kHz 单声道 PCM 的静音间隔分段识别。任务中心可查看进度、取消运行中的任务或重试失败任务。
3. 云端转写使用设置中的 OpenAI 兼容服务地址与模型名。选择「云端转字幕」时会向该服务发送音频段。纠偏词典按行填写 `原词 => 替换词`，在转写字幕入库前应用。详情页也支持导入 UTF-8 SRT/VTT、校对当前字幕版本，以及导出 SRT/TXT。
4. 「字幕搜索」可按目录、主播及录像日期过滤。默认使用中文 FTS5。配置向量服务后，后台将字幕滑窗发送到该服务生成向量，按模型返回的维度建立索引，并以 RRF 合并两路排名。变更服务地址或模型会重建索引。API Key 通过系统凭证库加密保存。
5. 原片离线时仍可检索字幕。移除录像目录只解除副本关联，历史录像和字幕保留。

核心测试中的真实离线转写用例可通过 `LCUT_ASR_DATA` 和 `LCUT_ASR_SAMPLE` 启用。前者指向已下载模型的数据目录，后者指向模型发布仓库的中文开放时间样音 `test_wavs/zh.wav`。

## 看片与片段提取

在录像库选择「查看与提取」，或在字幕搜索结果中从命中时间开始播放。MP4、MOV 通过本机字节范围请求播放，FLV、TS、MKV 按播放位置实时转封装。可用播放器按钮设定入点、出点，或在两条字幕旁分别选择「从此句开始」「至此句结束」。

每个待提取区间生成一个任务和一个独立文件。默认无损快剪复制原始视频和音轨，实际起点可能提前至关键帧。需要精确入点时选择「精确提取」。选择导出字幕后，有重合字幕的片段会附带同名 SRT，按所选入点归零。输出默认位于数据目录的 `clips` 子目录，可在设置中更改或为当前一批临时选择目录。

在结果列表打开所在目录或将片段交给外部精剪软件。完成精剪后可回挂到原录像或对应片段。删除资产记录会保留磁盘文件。

## 本地开发与 Windows 构建

开发机使用 Windows x64、Node.js 22.13 或更高版本及 pnpm 10.32.1。安装依赖时会为 Electron 重建原生 SQLite 模块。如果本机缺少可用的预编译文件，源码重建需要 Visual Studio C++ 构建工具和 Python。最终用户运行安装版无需这些工具。

```powershell
pnpm install --frozen-lockfile
pnpm sidecars
pnpm sidecars --check
pnpm dev
```

引擎拉取脚本通过 Windows 自带的 curl 与 tar 下载固定版本，先核对发布包 SHA256，再核对解压成员。开发机离线时可使用已校验的本地缓存；检查模式仅读取 `resources/bin`。

```powershell
pnpm typecheck
pnpm test
pnpm pack:win
pnpm dist:win
```

核心测试使用 Electron 自带的 Node 运行时。更换 Electron 版本后执行 `pnpm rebuild`。打包默认输出到 `release`。NSIS 生成安装包、差分块映射与更新元数据，以上命令仅生成本地产物。自动更新读取本仓库的 GitHub Releases。手动发布时按 `latest.yml` 内的文件名上传安装包，上传同名追加 `.blockmap` 的块映射，并附上 `latest.yml`。

设置页可以指定其他盘符。重启后会打开所选目录下的 `lcut.db`，选择空目录会初始化新库，切回原目录可以继续使用原有数据。凭证密文存于同一数据库，解密依赖当前 Windows 用户的系统加密环境。默认向量维度为 512，全文索引使用中文分词并跟随字幕编辑和删除操作同步更新。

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
