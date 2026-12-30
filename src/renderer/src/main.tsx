import type { RecordingSelection } from '../../shared/ipc/management'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  ChevronRight,
  Clapperboard,
  Cpu,
  Flag,
  FolderOpen,
  HardDrive,
  LayoutDashboard,
  ListChecks,
  LoaderCircle,
  MessageSquare,
  Monitor,
  Network,
  Moon,
  Sun,
  Copy,
  PanelLeft,
  Languages,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Scissors,
  Upload,
} from 'lucide-react'
import type { Desktop, Job, JobPage, Overview, Settings } from '../../shared/ipc'
import { coalescedRefresh } from './media/refresh'
import { JobPhase, highlightJobLabel, highlightRetryLabel } from './media/FeedControls'
import './style.css'
import { LibraryPage } from './media/Library'
import { SearchPage } from './media/Search'
import { AsrQueue } from './media/AsrQueue'
import type { Interval } from '../../shared/ipc/clips'
import { Clips, ClipPreferences } from './media/Clips'
import { notify, PageActions, Pill, Segments, Toasts } from './ui'
import { ClipsLibrary } from './media/ClipsLibrary'
import { ClipReviewPage, type ReviewPanel } from './media/ClipReviewPage'
import { HighlightsPage } from './media/HighlightsPage'
import { PublishPage } from './media/Publish'
import { AgentPage, AgentPreferences } from './media/Agent'
import { NasSettings } from './media/Nas'
import { UpdatePanel, useUpdateState } from './Updates'
import { MediaSettingsPage } from './media/Settings'
import './media/style.css'

declare global {
  interface Window {
    lcut: Desktop
  }
}
function applyTheme(dark: boolean) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#141415' : '#fafafa')
}
applyTheme(localStorage.getItem('lcut.theme') === 'dark')
const categories = [
  ['常规与存储', HardDrive],
  ['语音转写与检索', Languages],
  ['极空间与同步', Network],
  ['AI 与自动化', Cpu],
] as const
const api = window.lcut
const settingLinks = [
  ['工作台偏好与诊断', '常规与存储', 'settings-general', '数据目录 托盘 播放 日志'],
  ['软件更新', '常规与存储', 'app-update', '版本 安装'],
  ['片段导出与精剪', '常规与存储', 'settings-extract', '输出 字幕 本地音乐 曲库'],
  ['转写引擎优先级', '语音转写与检索', 'settings-transcribe', '语音 识别 热词'],
  ['离线语音模型', '语音转写与检索', 'settings-offline', '本地 SenseVoice'],
  ['极空间实例', '极空间与同步', 'settings-nas', 'NAS 连接 目录'],
  ['同步规则', '极空间与同步', 'settings-sync', '备份 缓存'],
  ['模型配置与连通性诊断', 'AI 与自动化', 'settings-models', '主对话 后台 九宫格 思考 实测 诊断'],
  ['自定义兼容接口', 'AI 与自动化', 'custom-providers', 'OpenAI Anthropic Base URL 代理 中转 自定义'],
  ['提供商授权', 'AI 与自动化', 'provider-access', '登录 API 密钥 pi'],
  ['高光策略', 'AI 与自动化', 'settings-highlights', '技能 Skill'],
  ['目录自动化', 'AI 与自动化', 'settings-automation', '自动高光 自动转写 分组'],
] as const
const nav = [
  ['系统状态概览', LayoutDashboard],
  ['录像库', Clapperboard],
  ['字幕搜索', Search],
  ['AI 高光', Flag],
  ['片段提取', Scissors],
  ['片段管理', FolderOpen],
  ['多平台发布', Upload],
  ['AI 助手', MessageSquare],
  ['任务中心', ListChecks],
  ['设置', Settings2],
] as const
type Page = (typeof nav)[number][0]
const navGroups = [
  ['工作流', nav.slice(1, 8)],
  ['系统', [nav[0], ...nav.slice(8)]],
] as const
const labels = {
  pending: '等待中',
  running: '执行中',
  waiting: '等待录制结束',
  ignored: '已忽略',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const jobNames: Record<string, string> = {
  publish: '作品投稿',
  health: '系统健康检查',
  scan: '扫描录像目录',
  asr: '语音转字幕',
  model: '下载离线模型',
  embed: '建立语义索引',
  extract: '片段提取',
  sync: '极空间同步与归档',
  library_manage: '录像库批量治理',
  pull: '拉取极空间缓存',
  ai_summary: 'AI 摘要与高光',
}
const engineLabels = {
  ffmpeg: '音视频处理',
  ffprobe: '媒体探测',
  rclone: '存储同步',
  'sherpa-onnx': '离线语音识别',
  biliup: '哔哩哔哩上传',
}
const vendor = { h264_nvenc: 'NVIDIA', h264_qsv: 'Intel', h264_amf: 'AMD' }
const displayTime = (value: number) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false })

function Badge({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <span className={'badge ' + (ok ? 'ok' : '')}>
      <i />
      {children}
    </span>
  )
}

function Status({ info }: { info: Overview }) {
  const ready = info.binaries.filter((bin) => bin.ready).length
  const availableEncoders = info.encoders.filter((e) => e.available).length
  return (
    <>
      <div className="stats">
        <article>
          <header><small>本地数据库</small><i className="dot" aria-hidden="true" /></header>
          <strong>已连接</strong>
          <span>SQLite {info.database.version}</span>
        </article>
        <article>
          <header><small>受控引擎</small><span className="count">{ready === info.binaries.length ? '全部就绪' : '需检查'}</span></header>
          <strong>
            {ready}
            <em> / {info.binaries.length}</em>
          </strong>
          <span>通过版本检查</span>
        </article>
        <article>
          <header><small>硬件编码器</small><span className="count">H.264</span></header>
          <strong>
            {availableEncoders}
            <em> / {info.encoders.length} 可用</em>
          </strong>
          <span>单帧试编码探测</span>
        </article>
      </div>
      <div className="panels">
        <section className="panel">
          <header>
            <Network size={16} />
            <h2>Sidecar 引擎</h2>
          </header>
          {info.binaries.map((bin) => (
            <div className="engine" key={bin.name}>
              <div>
                <b>{bin.name}</b>
                <small>{engineLabels[bin.name]}</small>
              </div>
              <span title={bin.detail}>{bin.ready ? 'v' + bin.detail : bin.detail}</span>
              <Badge ok={bin.ready}>{bin.ready ? '就绪' : '异常'}</Badge>
            </div>
          ))}
        </section>
        <div className="stack">
          <section className="panel">
            <header>
              <Cpu size={16} />
              <h2>硬件编码器</h2>
            </header>
            {info.encoders.map((e) => (
              <div className="row" key={e.name} title={e.detail}>
                <div>
                  <b>{vendor[e.name]}</b>
                  <small>{e.name}</small>
                </div>
                <Badge ok={e.available === true}>
                  {e.available === null ? '待检测' : e.available ? '可用' : '不可用'}
                </Badge>
              </div>
            ))}
          </section>
          <section className="panel">
            <header>
              <HardDrive size={16} />
              <h2>存储信息</h2>
            </header>
            <div className="storage">
              <div className="path-line">
                <code>{info.database.path}</code>
                <button
                  className="ghost icon"
                  aria-label="复制数据库路径"
                  onClick={() =>
                    void navigator.clipboard.writeText(info.database.path).then(
                      () => notify('数据库路径已复制', 'good'),
                      (e) => notify(String(e), 'bad'),
                    )
                  }
                >
                  <Copy size={16} />
                </button>
              </div>
              <small>
                {info.database.journal.toUpperCase()} 日志模式 · sqlite-vec {info.database.vector}
              </small>
            </div>
          </section>
        </div>
      </div>
    </>
  )
}

function Tasks({
  retry,
  cancel,
  busy,
}: {
  retry: (id: number) => void
  cancel: (id: number) => void
  busy: boolean
}) {
  const [filter, setFilter] = useState<Job['status'] | 'all'>('all'),
    [kind, setKind] = useState('')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState<JobPage>()
  const refresh = useRef(() => {})
  useEffect(() => {
    let live = true
    const load = coalescedRefresh(() => api.listJobs({ type: kind || undefined, status: filter === 'all' ? undefined : filter, offset })
      .then((value) => { if (live) setData(value) }, (error) => { if (live) notify(String(error), 'bad') }))
    refresh.current = () => load.request(true)
    refresh.current()
    const off = api.onJobs((types) => { if (types.some((type) => type !== 'asr')) load.request() })
    return () => { live = false; load.stop(); off() }
  }, [filter, kind, offset])
  const shown = data?.rows ?? []
  return (
    <section className="panel">
      <header>
        <ListChecks size={16} />
        <h2>任务记录</h2>
        <span className="count">{data?.total ?? 0}</span>
      </header>
      <div className="filter-strip">
        <Segments
          label="任务状态"
          value={filter}
          change={(next) => { setFilter(next); setOffset(0) }}
          choices={[
            ['all', '全部 ' + (data?.total ?? 0)],
            ...(Object.keys(labels) as Job['status'][]).map(
              (key) => [key, labels[key] + ' ' + (data?.counts[key] ?? 0)] as const,
            ),
          ]}
        />
        <div className="buttons">
          <select aria-label="任务类型" value={kind} onChange={(e) => { setKind(e.target.value); setOffset(0) }}>
            <option value="">全部类型</option>
            {Object.entries(jobNames).filter(([kind]) => kind !== 'asr').map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => refresh.current()} disabled={busy}><RefreshCw size={16} />刷新任务</button>
        </div>
      </div>
      {!shown.length ? (
        <div className="empty">
          <ListChecks />
          <h3>{data ? '暂无符合条件的任务' : '正在读取任务'}</h3>
        </div>
      ) : (
        <div className="tasks">
          {shown.map((job) => (
            <div className="task" key={job.id}>
              <div>
                <small>
                  #{job.id} · {new Date(job.createdAt).toLocaleString('zh-CN')}
                </small>
                <b>{jobNames[job.type] ?? job.type}</b>
                {job.target && <small>{job.target}</small>}
                {job.lastError && !job.highlightRun && <p className="errorText">{job.lastError}</p>}
              </div>
              <div className="task-meter">
                <JobPhase job={job} />
                <small>尝试 {job.attempts} / {job.maxAttempts}</small>
                <progress max="100" aria-label="任务进度" value={job.progress} />
                <small>{job.progress}%</small>
              </div>
              <div>
                <Pill
                  tone={
                    job.status === 'succeeded'
                      ? 'good'
                      : job.status === 'failed'
                        ? 'bad'
                        : job.status === 'running'
                          ? 'info'
                          : 'neutral'
                  }
                >
                  {highlightJobLabel(job) ?? labels[job.status]}
                </Pill>
                {(job.status === 'running' || job.status === 'pending') && job.type !== 'health' && (
                  <button onClick={() => cancel(job.id)}>取消</button>
                )}
                {(job.status === 'failed' || job.type === 'ai_summary' && job.status === 'cancelled') &&
                  <button onClick={() => retry(job.id)}>{job.type === 'ai_summary' ? highlightRetryLabel(job) : '重试'}</button>}
              </div>
            </div>
          ))}
        </div>
      )}
      {data && data.matched > data.limit && <div className="buttons">
        <button disabled={!data.offset} onClick={() => setOffset(data.offset - data.limit)}>上一页</button>
        <small>{data.offset + 1}–{data.offset + shown.length} / {data.matched}</small>
        <button disabled={data.offset + shown.length >= data.matched} onClick={() => setOffset(data.offset + data.limit)}>下一页</button>
      </div>}
    </section>
  )
}

function App() {
  const [taskTab, setTaskTab] = useState('asr')
  const [assetRecording, setAssetRecording] = useState<number>()
  const [review, setReview] = useState<{ id: number; panel: ReviewPanel }>()
  const [publishAsset, setPublishAsset] = useState<number>()
  function viewAssets(id?: number) { setAssetRecording(id); setReview(undefined); setPage('片段管理') }
  function openReview(id: number, panel: ReviewPanel) {
    setReview({ id, panel }); setPage('片段管理'); content.current?.scrollTo(0,0)
  }
  const [publishDraft, setPublishDraft] = useState<number>()
  const [agentSelection, setAgentSelection] = useState<RecordingSelection[]>([])
  const [agentDraft, setAgentDraft] = useState<string>()
  const [page, setPage] = useState<Page>('系统状态概览')
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    content.current?.scrollTo(0, 0)
  }, [page])
  const [clip, setClip] = useState<{ id: number; ms: number; endMs?: number; range?: Interval; edit?: boolean; visit: number }>()
  useEffect(() => api.onRecordings(() => {
    if (clip) void api.media('libraryAvailable', { recordingId: clip.id }).then((available) => {
      if (!available) {
        setClip((current) => current === clip ? undefined : current)
        if (page === '片段提取') notify('原片当前无可用来源，已停止预览')
      }
    }).catch(() => {})
    if (review) void api.media('libraryAvailable', { draftId: review.id }).then((available) => {
      if (!available) {
        setReview((current) => current === review ? undefined : current)
        notify('审阅素材当前不可用，已返回片段管理')
      }
    }).catch(() => {})
  }), [clip, review, page])
  function viewClip(id: number, ms = 0, endMs?: number, range?: Interval, edit = false) {
    void api.media('libraryAvailable', { recordingId: id }).then((available) => {
      if (!available) { notify('原录像当前没有可用来源，请检查目录或排除规则'); return }
      setClip((previous) => ({ id, ms, endMs, range, edit, visit: (previous?.visit ?? 0) + 1 }))
      setPage('片段提取')
    }, (error) => notify(String(error), 'bad'))
  }
  const [info, setInfo] = useState<Overview>()
  const [loadingOverview, setLoadingOverview] = useState(true)
  const [settings, setSettings] = useState<Settings>()
  const update = useUpdateState(api)
  const [updateVisit, setUpdateVisit] = useState(0)
  const [jobs, setJobs] = useState<Job[]>([])
  const [busy, setBusy] = useState(false)
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark')
  const [category, setCategory] = useState<string>('常规与存储')
  const [settingQuery, setSettingQuery] = useState('')
  const [settingTarget, setSettingTarget] = useState<{ id: string }>()
  const settingMatches = settingLinks.filter((item) => item.join(' ').toLowerCase().includes(settingQuery.trim().toLowerCase()))
  useLayoutEffect(() => {
    if (page !== '设置' || !settingTarget) return
    const findSection = () => {
      const element = document.getElementById(settingTarget.id)
      if (!element) return false
      element.scrollIntoView({ block: 'start' })
      element.focus({ preventScroll: true })
      return true
    }
    if (findSection() || !content.current) return
    const watch = new MutationObserver(() => { if (findSection()) watch.disconnect() })
    watch.observe(content.current, { childList: true, subtree: true })
    return () => watch.disconnect()
  }, [page, category, settingTarget])
  const [authVisit, setAuthVisit] = useState(0)
  const openProviderAccess = () => {
    setCategory('AI 与自动化')
    setPage('设置')
    setAuthVisit((n) => n + 1)
  }
  useLayoutEffect(() => {
    if (authVisit) {
      const section = document.getElementById('provider-access')
      section?.scrollIntoView({ block: 'nearest' })
      section?.focus({ preventScroll: true })
    }
  }, [authVisit])
  useLayoutEffect(() => {
    if (updateVisit) document.getElementById('app-update')?.scrollIntoView({ block: 'center' })
  }, [updateVisit])
  const toggleTheme = () => {
    applyTheme(!dark)
    localStorage.setItem('lcut.theme', dark ? 'light' : 'dark')
    setDark(!dark)
  }
  const themeButton = (
    <button
      className="ghost icon"
      title={dark ? '切换浅色' : '切换深色'}
      aria-label={dark ? '切换浅色' : '切换深色'}
      onClick={toggleTheme}
    >
      {dark ? <Sun size={16} /> : <Moon size={16} />}
    </button>
  )
  const running = jobs.filter((j) => j.status === 'running').length
  async function action(fn: () => Promise<void>) {
    setBusy(true)
    try {
      await fn()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), 'bad')
    } finally {
      setBusy(false)
    }
  }
  async function refresh() {
    setInfo(await api.overview())
  }
  useEffect(() => {
    let live = true
    const activity = coalescedRefresh(() => api.jobActivity().then((rows) => {
      if (live) setJobs(rows)
    }, (error) => { if (live) notify(String(error), 'bad') }))
    const off = api.onJobs(() => activity.request())
    activity.request(true)
    void Promise.all([
      refresh().finally(() => setLoadingOverview(false)),
      api.settings().then(setSettings),
    ]).catch((error: Error) => notify(error.message, 'bad'))
    return () => { live = false; off(); activity.stop() }
  }, [])
  function preference(key: 'autoCheck' | 'tray' | 'autoPlayOnSelect') {
    if (settings)
      void action(async () =>
        setSettings(
          await api.preferences({
            autoPlayOnSelect: settings.autoPlayOnSelect,
            tray: settings.tray,
            autoCheck: settings.autoCheck,
            [key]: !settings[key],
          }),
        ),
      )
  }
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brandmark">
            <Clapperboard size={16} />
          </span>
          <strong>Lcut</strong>
          <i className="brand-tally" aria-hidden="true" />
        </div>
        <nav aria-label="主导航">
          {navGroups.map(([group, items]) => (
            <div className="nav-group" key={group}>
              <small>{group}</small>
              {items.map(([name, Icon]) => (
                <button
                  key={name}
                  aria-label={name}
                  aria-current={name === page ? 'page' : undefined}
                  onClick={() => { setAssetRecording(undefined); setReview(undefined); setPublishDraft(undefined); setPublishAsset(undefined); setPage(name) }}
                >
                  <Icon size={16} />
                  {name}
                  {name === '任务中心' && running > 0 && <span className="count">{running}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="foot">
          <span className="machine">
            <Monitor size={16} />
          </span>
          <div>
            <b>本地工作台</b>
            <small>
              <i className="dot" /> {info ? '已连接' : '连接中'}
            </small>
          </div>
          {themeButton}
        </div>
      </aside>
      <main>
        <div className="bar">
          <PanelLeft size={16} />
          <span>工作台</span>
          <ChevronRight size={14} />
          <b>{page}</b>
          <div className="bar-actions">
            {' '}
            {page === '系统状态概览' && (
              <button className="primary" disabled={busy || loadingOverview} onClick={() => void action(refresh)}>
                <RefreshCw size={16} />
                重新检测
              </button>
            )}
            {page === '任务中心' && (
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    await api.enqueueHealth()
                  })
                }
              >
                <Activity size={16} />
                运行健康检查
              </button>
            )}
          </div>
          <div className="bar-end">
            {(update?.status === 'available' || update?.status === 'downloaded') && (
              <button
                className="update-badge"
                onClick={() => {
                  setPage('设置')
                  setCategory('常规与存储')
                  setUpdateVisit((n) => n + 1)
                }}
              >
                <ArrowDownToLine size={14} />
                {update.status === 'downloaded' ? '重启更新' : '有新版本'}
              </button>
            )}
            <i className="dot" />
            {info ? '本机在线' : '连接中'}
            {themeButton}
          </div>
        </div>
        <div
          ref={content}
          className={'content ' + (page === '片段提取' && clip ? 'clip-page' : page === 'AI 助手' || page === '片段提取' ? 'studio' : '')}
        >
          {!(page === '片段提取' && clip) && <div className="heading">
            <div>
              <h1>{page === '设置' ? '基础设置' : page}</h1>
              {page === '系统状态概览' && (
                <p>{info ? '上次检测 ' + displayTime(info.checkedAt) : '正在读取本机状态…'}</p>
              )}
              {page === '任务中心' && <p>查看后台任务的进度、重试次数与执行结果。</p>}
            </div>
            {(page === '系统状态概览' || page === '任务中心') && <PageActions>
              <button onClick={() => void action(() => api.openDiagnostics())}>打开诊断日志</button>
            </PageActions>}
          </div>}

          {page === '系统状态概览' &&
            (info ? <Status info={info} /> : (busy || loadingOverview) && <LoaderCircle className="spin" />)}
          {page === '任务中心' && (
            <div className="media-stack">
              <Segments label="任务中心视图" value={taskTab} change={setTaskTab}
                choices={ [['asr','转写队列'], ['other','其他任务']] } />
              {taskTab === 'asr' ? <AsrQueue /> : <Tasks
              busy={busy}
              retry={(id) => void action(() => api.retryJob(id))}
              cancel={(id) => void action(() => api.media('cancel', id))}
              />}
            </div>
          )}
          {page === '录像库' && (
            <LibraryPage
              jobs={jobs}
              openAgent={(rows) => {
                setAgentSelection(rows)
                setPage('AI 助手')
              }}
              openDedupeAgent={(draft) => {
                setAgentSelection([])
                setAgentDraft(draft)
                setPage('AI 助手')
              }}
              viewClip={viewClip}
              openAsrQueue={() => { setTaskTab('asr'); setPage('任务中心') }}
              openNas={() => {
                setCategory('极空间与同步')
                setPage('设置')
              }}
            />
          )}
          {page === '字幕搜索' && (
            <SearchPage autoplay={settings?.autoPlayOnSelect ?? true}
              viewClip={viewClip}
              openNas={() => {
                setCategory('极空间与同步')
                setPage('设置')
              }}
            />
          )}
          {clip && (
            <div className="clip-host" hidden={page !== '片段提取'}>
              <Clips
                key={clip.visit}
                active={page === '片段提取'}
                recordingId={clip.id}
                startMs={clip.ms}
                endMs={clip.endMs}
                initialRange={clip.range} edit={clip.edit} autoplay={settings?.autoPlayOnSelect ?? true}
                jobs={jobs}
                choose={() => setPage('录像库')}
                viewAssets={() => viewAssets(clip.id)}
                openRecording={(id, range) => viewClip(id, range.startMs, range.endMs, range)}
              />
            </div>
          )}
          {page === '片段提取' && !clip && (
            <section className="panel empty">
              <Scissors />
              <h3>选择要提取的录像</h3>
              <p>从录像库打开原片，或从字幕命中位置开始。</p>
              <button className="primary" onClick={() => setPage('录像库')}>
                选择录像
              </button>
            </section>
          )}
          {page === '设置' && (
            <div className="settings-layout">
              <nav className="settings-nav" aria-label="设置分类">
                <label className="settings-find">查找设置 <input value={settingQuery}
                  placeholder="如热词、同步、导出" onChange={(event) => setSettingQuery(event.target.value)} /></label>
                {!!settingQuery.trim() && <div className="settings-matches">
                  {settingMatches.map(([label, target, id]) =>
                    <button key={id} type="button" onClick={() => { setCategory(target); setSettingTarget({ id }) }}>{label}</button>)}
                  {!settingMatches.length && <small>没有匹配设置</small>}
                </div>}
                {categories.map(([n, I]) => (
                  <button
                    key={n}
                    aria-current={category === n ? 'page' : undefined}
                    onClick={() => { setCategory(n); setSettingTarget(undefined); content.current?.scrollTo(0, 0) }}
                  >
                    <I size={16} />
                    {n}
                  </button>
                ))}
              </nav>
              <div className="settings-body">
                {category === '常规与存储' && settings && (
                  <section className="panel settings" id="settings-general" tabIndex={-1}>
                    <header>
                      <SlidersHorizontal size={16} />
                      <h2>工作台偏好</h2>
                    </header>
                    <div className="row">
                      <div>
                        <b>数据目录</b>
                        <code>{settings.dataDir}</code>
                        <small>选择其他目录后，下次启动时打开该目录中的数据库。现有数据保留在原目录。</small>
                        {settings.nextDataDir !== settings.dataDir && (
                          <small>下次启动使用 {settings.nextDataDir}</small>
                        )}
                      </div>
                      <button
                        disabled={busy}
                        onClick={() => void action(async () => setSettings(await api.selectDirectory()))}
                      >
                        <FolderOpen size={15} />
                        选择目录
                      </button>
                    </div>
                    {(
                      [
                        ['autoPlayOnSelect', '点击字幕 / 收藏 / 高光自动播放', '点击联动字幕、收藏片段或 AI 高光区间时自动开始播放；关闭后仅跳转定位不自动播放。'],
                        ['tray', '托盘常驻', '关闭窗口后继续处理任务，可从托盘菜单退出。'],
                        ['autoCheck', '自动检查更新', '安装版启动时检查新版本。'],
                      ] as const
                    ).map(([key, title, description]) => (
                      <div className="row" key={key}>
                        <div>
                          <b>{title}</b>
                          <small>{description}</small>
                        </div>
                        <button
                          className={'switch ' + (settings[key] ? 'on' : '')}
                          aria-label={title}
                          role="switch"
                          aria-checked={settings[key]}
                          disabled={busy}
                          onClick={() => preference(key)}
                        >
                          <i />
                        </button>
                      </div>
                    ))}
                    <div className="row">
                      <div><b>本地诊断记录</b><small>记录任务阶段、耗时与异常。日志保存在本机。</small></div>
                      <button onClick={() => void action(() => api.openDiagnostics())}><FolderOpen size={15} />打开日志目录</button>
                    </div>
                    <div className="row">
                      <b>Sidecar 与硬件编码器</b>
                      <button
                        disabled={busy}
                        onClick={() =>
                          void action(async () => {
                            setPage('系统状态概览')
                            await refresh()
                          })
                        }
                      >
                        检查引擎 <ArrowRight size={15} />
                      </button>
                    </div>
                  </section>
                )}
                {category === '语音转写与检索' && <MediaSettingsPage jobs={jobs} openAuth={openProviderAccess} />}
                {category === '常规与存储' && (
                  <UpdatePanel api={api} state={update} settings={settings} onSave={setSettings} />
                )}
                {category === '常规与存储' && <div id="settings-extract" tabIndex={-1}><ClipPreferences /></div>}
                {category === 'AI 与自动化' && <AgentPreferences />}
                {category === '极空间与同步' && <NasSettings jobs={jobs} />}
              </div>
            </div>
          )}
          {page === 'AI 助手' && (
            <AgentPage
              openAuth={openProviderAccess}
              selection={agentSelection}
              initialDraft={agentDraft}
              consumeDraft={() => setAgentDraft(undefined)}
              clearSelection={() => setAgentSelection([])}
              jobStatus={(id) => {
                const job = jobs.find((j) => j.id === id)
                return job ? labels[job.status as keyof typeof labels] : ''
              }}
              jobReady={(id) => jobs.some((job) => job.id === id && job.status === 'succeeded')}
              publish={(id) => { setPublishAsset(undefined); setPublishDraft(id); setPage('多平台发布') }}
              tasks={() => setPage('任务中心')}
              clip={viewClip}
            />
          )}
          {page === 'AI 高光' && <HighlightsPage jobs={jobs} playClip={(id, range) => viewClip(id, range.startMs, range.endMs, range)}
            editClip={(id, range) => void action(async () => openReview((await api.media('clipDraftSave', { recordingId: id, range })).id, 'captions'))}
            viewAssets={() => viewAssets()} choose={() => setPage('录像库')} />}
          {page === '片段管理' && (review ? <ClipReviewPage key={review.id} id={review.id} panel={review.panel}
            navigate={(panel) => openReview(review.id, panel)} close={() => setReview(undefined)} />
            : <ClipsLibrary jobs={jobs} viewClip={viewClip} initialRecording={assetRecording} review={openReview}
              choose={() => setPage(clip ? '片段提取' : '录像库')}
              publish={(id) => { setPublishDraft(undefined); setPublishAsset(id); setPage('多平台发布') }} />)}
          {page === '多平台发布' && <PublishPage selectedAssetId={publishAsset} jobs={jobs} viewClip={viewClip} openDraft={publishDraft} />}
        </div>
      </main>
      <Toasts />
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
