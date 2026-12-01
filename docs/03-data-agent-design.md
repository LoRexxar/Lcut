# Lcut 数据模型、长期字幕检索与内置 `pi` Agent 设计

## 1. 本地数据库总体设计（SQLite Single-File First）

Lcut 将全部结构化元数据、极空间多目录配置、长期字幕库、全文与语义索引、提取片段、外部精剪回挂成片、多平台发布台账及后台任务队列统一保存在用户数据目录下的单文件 `lcut.db`（开启 `WAL` 模式、`foreign_keys = ON`）。
优势：**零外部数据库运维、备份极简（可直接通过 `rclone` 定时备份 `lcut.db` 快照到极空间 NAS）**。

### 1.1 核心实体关系图（ER Diagram）

```mermaid
erDiagram
    NAS_CONNECTIONS ||--o{ STORAGE_DIRECTORIES : "hosts remote dirs"
    STORAGE_DIRECTORIES ||--o{ SYNC_RULES : "source / target"
    STORAGE_DIRECTORIES ||--o{ RECORDING_LOCATIONS : "stores replicas"
    RECORDINGS ||--o{ RECORDING_LOCATIONS : "has locations"
    RECORDINGS ||--o{ TRANSCRIPTS : "has versions"
    TRANSCRIPTS ||--o{ TRANSCRIPT_SEGMENTS : "sentences"
    TRANSCRIPTS ||--o{ TRANSCRIPT_CHUNKS : "sliding windows"
    RECORDINGS ||--o{ HIGHLIGHTS : "candidates"
    RECORDINGS ||--o{ EXTRACTED_CLIPS : "extracts"
    EXTRACTED_CLIPS ||--o{ PUBLISH_ASSETS : "source or refined"
    PUBLISH_ACCOUNTS ||--o{ PUBLISH_TASKS : "publishes via"
    PUBLISH_ASSETS ||--o{ PUBLISH_TASKS : "distributed as"
```

### 1.2 核心表设计要点

| 表名 | 核心职责 | 关键字段说明 |
| --- | --- | --- |
| `nas_connections` | 极空间 NAS 连接实例（支持多台） | `id`, `name`, `smb_host`, `smb_share`, `webdav_url`, `credential_ref` (指向 safeStorage 加密凭据), `prefer_protocol` (`smb_first` / `webdav_only` / `smb_only`) |
| `storage_directories` | **自由配置的多目录**（本地目录 + 极空间目录） | `id`, `name`, `kind` (`local` / `zspace`), `nas_connection_id` (可空), `path` (本地绝对路径或极空间内相对目录), `default_streamer`, `default_category`, `watch_enabled`, `index_only` (仅拉元数据与字幕、不自动拉原片), `enabled` |
| `sync_rules` | 自由目录映射与同步规则 | `id`, `name`, `source_dir_id`, `target_dir_id`, `mode` (`upload_backup` / `pull_local` / `bidirectional`), `trigger` (`after_ready` / `after_asr` / `scheduled` / `manual`), `preserve_subdirs`, `evict_local_after_verify`, `bwlimit_mbps`, `enabled` |
| `recordings` | 逻辑录像资产（一份录像一条主记录） | `id`, `title`, `streamer_name`, `category`, `recorded_at`, `duration_ms`, `file_size`, `fast_fingerprint`, `video_codec`, `audio_codec`, `width`, `height`, `fps`, `thumb_path`, `sprite_path`, `summary_md`, `tags_json`, `asr_status`, `sync_status`, `created_at` |
| `recording_locations` | 录像在各个本地/极空间目录中的物理副本 | `id`, `recording_id`, `directory_id`, `relative_path`, `state` (`present` / `syncing` / `missing` / `evicted`), `verified_at`, `last_accessed_at` |
| `transcripts` | 字幕主表（支持不同引擎重跑与外部导入） | `id`, `recording_id`, `engine` (`sensevoice` / `paraformer` / `whisper` / `cloud` / `imported`), `language`, `is_active`, `segment_count`, `word_count`, `created_at`, `updated_at` |
| `transcript_segments` | **分句级持久化字幕** | `id`, `transcript_id`, `recording_id`, `seq`, `start_ms`, `end_ms`, `text`, `edited_text`, `confidence` |
| `transcript_segments_fts` | **SQLite FTS5 全文虚表** | 索引 `COALESCE(edited_text, text)`，支持中文分词精准匹配口癖/人名/台词 |
| `transcript_chunks` | **60~90 秒滑窗语块**（语义搜索载体） | `id`, `transcript_id`, `recording_id`, `start_ms`, `end_ms`, `chunk_text`, `embedding_model`, `updated_at` |
| `vec_transcript_chunks` | **`sqlite-vec` 向量虚表** | `chunk_id`, `embedding float[N]`（与 `lcut.db` 同文件存储，切换 Embedding 模型可一键后台重建） |
| `highlights` | AI 自动识别或人工标记的高光候选 | `id`, `recording_id`, `source` (`ai_auto` / `pi_agent` / `manual`), `title`, `reason`, `score`, `start_ms`, `end_ms`, `tags_json`, `status` (`candidate` / `accepted` / `dismissed`) |
| `extracted_clips` | **纯净提取的片段记录**（极简，不做多轨后期） | `id`, `recording_id`, `highlight_id` (可空), `title`, `start_ms`, `end_ms`, `extract_mode` (`lossless` / `accurate`), `video_path`, `subtitle_srt_path` (可空), `file_size`, `created_at` |
| `publish_assets` | **待发布视频资产**（统一承接 Lcut 提取片段与外部精剪回挂成片） | `id`, `source_type` (`extracted_clip` / `external_refined` / `standalone`), `extracted_clip_id` (可空), `recording_id` (可空), `title`, `file_path`, `cover_path`, `duration_ms`, `notes`, `created_at` |
| `publish_accounts` | 多平台账号台账 | `id`, `platform` (`bilibili`/`douyin`/`xiaohongshu`/`channels`/`kuaishou`), `nickname`, `auth_store_ref` (`biliup` 加密 cookie 路径或 Electron Partition key), `auth_status`, `last_checked_at` |
| `publish_tasks` | 多平台发布队列与已发布作品台账 | `id`, `asset_id`, `account_id`, `platform`, `title`, `description`, `tags_json`, `cover_path`, `platform_extra_json`, `status` (`draft`/`queued`/`uploading`/`needs_user_action`/`published`/`failed`), `remote_video_id`, `remote_url`, `error_message`, `published_at` |
| `jobs` | 持久化后台任务队列 | `id`, `type` (`scan`/`rclone_sync`/`asr`/`embed`/`ai_summary`/`extract_clip`/`publish`), `payload_json`, `priority`, `status`, `progress`, `attempts`, `max_attempts`, `last_error`, `created_at`, `updated_at` |

> **注**：AI 对话历史与分支会话直接交给内置 **`pi` Agent** 的原生会话持久化目录（`<userData>/pi-sessions/`）管理，Lcut 不重复造对话历史表。

---

## 2. 长期字幕数据管理与混合检索架构

直播单句字幕极短（常仅 5~15 字），单句向量化语义缺失严重；纯关键词又难以召回抽象话题或情绪场面。因此采用 **「双粒度落库 + 混合召回 + RRF 融合排序」**：

```mermaid
flowchart LR
    Query["用户搜索框 / pi Agent 查询\n+ 过滤(目录/主播/时间范围)"]
    Query --> FTS["FTS5 中文全文检索\n(查 transcript_segments_fts)\n擅长: 精确台词/人名/游戏梗"]
    Query --> VEC["sqlite-vec 语义检索\n(查 60-90s 滑窗 transcript_chunks)\n擅长: 模糊话题/名场面/情绪"]
    FTS --> RRF["RRF 倒数排名融合\n合并同场录像邻近命中区间"]
    VEC --> RRF
    RRF --> Ctx["上下文窗口展开 (±30s 字幕)\n+ 附带存储位置(本地/极空间)"]
    Ctx --> Result["前端高亮展示 / 返回给 pi Agent"]
```

### 核心特性
- **滑窗切片**：字幕落库后按 60~90 秒（约 350 字）、重叠 15 秒切块，支持**云端低价 Embedding API**（如 `BAAI/bge-m3`）或**本地轻量 ONNX 模型**（`bge-small-zh-v1.5`，纯离线零费用）。
- **与原片解耦**：原片仅存于极空间或被冷清理后，检索结果依然完整可用，点选需要提取的片段时才按需触发 `rclone` 拉取或局域网 SMB 直读。

---

## 3. 内置成熟 Agent（`pi`）的轻量化集成设计

为了**不把 Agent 底层开发与维护负担留给 Lcut 程序本身**，Lcut 直接内嵌开源 TypeScript Agent 框架 **`pi`**（`@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` / `@earendil-works/pi-coding-agent`，原 `@mariozechner/*`）。

### 3.1 职责切分：`pi` 负责什么 vs Lcut 负责什么

| 模块 | **由内置 `pi` 直接提供（零自研）** | **由 Lcut 提供（极薄业务胶水层）** |
| --- | --- | --- |
| **多模型接入与切换** | `@earendil-works/pi-ai` 原生支持 15+ 主流提供商、OpenAI 兼容接口（DeepSeek/通义千问/Kimi/硅基流动/Ollama 等）、流式归一化与会话中途切模型 | 在设置页提供一个简单的模型/API Key 表单，写入加密存储并注入 `pi` 的 `ModelRegistry` |
| **Agent 核心循环** | `@earendil-works/pi-agent-core` 自带 ReAct / Tool Calling 循环、入参校验、事件流（`agent.subscribe`）、中断与跟进（Steering / Follow-up） | 将 `agent.subscribe` 产生的事件流通过 Electron IPC 转发到 React 聊天面板 |
| **会话与上下文治理** | `@earendil-works/pi-coding-agent` 自带树状会话持久化、自动上下文压缩（Compaction）、Skill / System Prompt 注入 | 指定会话存储路径到 `<userData>/pi-sessions/`，渲染会话列表与恢复按钮 |
| **业务工具与安全边界** | 仅负责按 Schema 调度工具并消费返回值（**关闭或严格隔离 `bash`/`write` 等通用系统修改工具**，避免误动用户本机文件） | 注册 7~8 个精简的 **Lcut 专属业务 Tool** 与前端 **Action Card 确认卡片** |

### 3.2 内置 `pi` 集成架构图

```mermaid
flowchart LR
    UI["React 对话面板\n(流式消息 + Action Card 确认)"]
    IPC["Electron IPC Stream"]
    Host["Lcut PiHost (Main / UtilityProcess)"]
    PiCore["pi Agent Runtime\n(pi-agent-core + pi-ai + Session)"]
    Tools["Lcut Custom Tools (白名单注册)"]
    Services["Lcut 核心服务\n(Search / Library / Sync / Extractor / Publish)"]

    UI <--> IPC <--> Host
    Host <--> PiCore
    PiCore <--> Tools
    Tools <--> Services
```

### 3.3 注入给 `pi` 的精简 Lcut 业务工具集

仅向 `pi` 暴露明确、可控、高价值的 Lcut 业务工具（不暴露危险的任意 Shell 执行权限）：

| 工具名 | 权限类别 | 功能说明 |
| --- | --- | --- |
| `lcut_search_subtitles` | 只读 | 调用本地混合检索（FTS5 + 向量 + 时间/目录/主播过滤），返回跨场次命中录像、时间区间与字幕摘要 |
| `lcut_read_transcript_window` | 只读 | 读取指定录像 `[start_ms, end_ms]` 内的逐句带时间戳字幕，用于精准确定片段入点/出点 |
| `lcut_get_library_status` | 只读 | 查询多目录录像概况、单场录像元数据、本地/极空间副本位置与同步任务状态 |
| `lcut_save_highlights` | 低风险写入 | 将识别出的高光候选区间（标题、起止时间、理由、评分）保存至 `highlights` 表 |
| `lcut_propose_extract_clips` | **需用户确认** | 返回一份结构化「待提取片段清单草案」（单段或多段，默认无损快剪 + 可选伴随 `.srt`），UI 渲染 Action Card，用户点击「确认提取」才入队执行 FFmpeg |
| `lcut_propose_nas_pull` | **需用户确认** | 当目标录像仅在极空间 NAS 时，生成拉取确认卡片，用户同意后通过 `rclone` 拉取到本地缓存 |
| `lcut_propose_publish_drafts` | **需用户确认** | 读取片段对应字幕，为 B站/抖音/小红书/视频号/快手生成各平台标题、简介与标签草案卡片，用户确认后写入发布草稿箱 |

### 3.4 后台自动化管线（复用 `pi` Headless 模式）

后台自动化同样不另写一套大模型调用框架，而是直接通过 `pi` 的编程式无头会话（Headless Session）执行确定性任务：

```mermaid
flowchart LR
    E1["本地/极空间目录发现新录像"] --> S1["写入稳定守卫\n(静默60s无锁)"]
    S1 --> S2["FFprobe 探测 + 封面/雪碧图"]
    S2 --> S3["自动 ASR 字幕提取\n(sherpa-onnx离线为主 / 可切云端)"]
    S3 --> S4["字幕落库 + FTS5\n+ 滑窗向量索引"]
    S4 --> S5["pi Headless Map-Reduce\n生成本场摘要 + 高光候选"]
    S5 --> S6["rclone 按目录同步规则\n上传极空间备份 (可选释放本地)"]
```

- **长录像省 Token 策略**：后台摘要与高光发现按每 30 分钟一段字幕并发 Map，再 Reduce 汇总全场大纲与 Top 高光，并在模型配置中允许为「后台批量任务」单独绑定低价快速模型（如 DeepSeek-Chat / Qwen-Turbo / 本地 Ollama），为「前端交互对话」绑定强推理模型。
- **未来零成本外放**：若后续需要让外部 Agent（如 Claude Code / Codex）也能操控 Lcut，只需把上述 7 个 Lcut Custom Tools 包装一层薄薄的 MCP Server 即可复用全部逻辑。
