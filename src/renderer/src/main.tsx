import { useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  AudioLines,
  ChevronRight,
  CircleDashed,
  Clapperboard,
  Cpu,
  Database,
  FolderOpen,
  HardDrive,
  LayoutDashboard,
  ListChecks,
  LoaderCircle,
  Monitor,
  Network,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Scissors,
  Upload,
} from 'lucide-react'
import type { Desktop, Job, Overview, Settings } from '../../shared/ipc'
import './style.css'
import { LibraryPage } from './media/Library'
import { SearchPage } from './media/Search'
import { Clips, ClipPreferences } from './media/Clips'
import { AgentPage, AgentPreferences } from './media/Agent'
import { NasSettings } from './media/Nas'
import { MediaSettingsPage } from './media/Settings'
import './media/style.css'

declare global {
  interface Window {
    lcut: Desktop
  }
}
const api = window.lcut
const nav = [
  ['系统状态概览', LayoutDashboard],
  ['录像库', Clapperboard],
  ['字幕搜索', Search],
  ['片段提取', Scissors],
  ['多平台发布', Upload],
  ['AI 助手', Sparkles],
  ['任务中心', ListChecks],
  ['设置', Settings2],
] as const
type Page = (typeof nav)[number][0]
const labels = {
  pending: '等待中',
  running: '执行中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const jobNames: Record<string, string> = {
  health: '系统健康检查',
  scan: '扫描录像目录',
  asr: '语音转字幕',
  model: '下载离线模型',
  embed: '建立语义索引',
  extract: '片段提取',
  sync: '极空间同步与归档',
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
  return (
    <>
      <div className="stats">
        <article>
          <Database />
          <small>本地数据库</small>
          <strong>已连接</strong>
          <span>SQLite {info.database.version}</span>
        </article>
        <article>
          <Network />
          <small>受控引擎</small>
          <strong>
            {ready}
            <em> / {info.binaries.length}</em>
          </strong>
          <span>通过版本检查</span>
        </article>
        <article>
          <Cpu />
          <small>硬件编码器</small>
          <strong>
            {info.encoders.filter((e) => e.available).length}
            <em> 项可用</em>
          </strong>
          <span>H.264 单帧试编码</span>
        </article>
      </div>
      <div className="panels">
        <section className="panel">
          <header>
            <Network size={18} />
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
              <Cpu size={18} />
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
              <HardDrive size={18} />
              <h2>存储信息</h2>
            </header>
            <div className="storage">
              <code>{info.database.path}</code>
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
  jobs,
  retry,
  cancel,
}: {
  jobs: Job[]
  retry: (id: number) => void
  cancel: (id: number) => void
}) {
  return (
    <section className="panel">
      <header>
        <ListChecks size={18} />
        <h2>任务记录</h2>
        <span className="count">{jobs.length}</span>
      </header>
      {!jobs.length ? (
        <div className="empty">
          <ListChecks />
          <h3>暂无任务</h3>
          <p>运行健康检查后，可在这里查看进度和结果。</p>
        </div>
      ) : (
        <div className="tasks">
          {jobs.map((job) => (
            <div className="task" key={job.id}>
              <div>
                <small>
                  #{job.id} · {new Date(job.createdAt).toLocaleString('zh-CN')}
                </small>
                <b>{jobNames[job.type] ?? job.type}</b>
                {job.lastError && <p className="errorText">{job.lastError}</p>}
              </div>
              <div>
                <small>
                  尝试 {job.attempts} / {job.maxAttempts}
                </small>
                <progress max="100" aria-label="任务进度" value={job.progress} />{' '}
                <small>{job.progress}%</small>
              </div>
              <div>
                <Badge ok={job.status === 'succeeded'}>{labels[job.status]}</Badge>
                {(job.status === 'running' || job.status === 'pending') && job.type !== 'health' && (
                  <button onClick={() => cancel(job.id)}>取消</button>
                )}
                {job.status === 'failed' && <button onClick={() => retry(job.id)}>重试</button>}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function App() {
  const [page, setPage] = useState<Page>('系统状态概览')
  const [clip, setClip] = useState<{ id: number; ms: number; visit: number }>()
  function viewClip(id: number, ms = 0) {
    setClip((previous) => ({ id, ms, visit: (previous?.visit ?? 0) + 1 }))
    setNotice('')
    setPage('片段提取')
  }
  const [info, setInfo] = useState<Overview>()
  const [settings, setSettings] = useState<Settings>()
  const [jobs, setJobs] = useState<Job[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  async function action(fn: () => Promise<void>) {
    setBusy(true)
    setNotice('')
    try {
      await fn()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }
  async function refresh() {
    setInfo(await api.overview())
  }
  useEffect(() => {
    let liveUpdate = false
    const off = api.onJobs((rows) => {
      liveUpdate = true
      setJobs(rows)
    })
    void action(async () => {
      await Promise.all([
        refresh(),
        api.settings().then(setSettings),
        api.listJobs().then((rows) => {
          if (!liveUpdate) setJobs(rows)
        }),
      ])
    })
    return off
  }, [])
  function preference(key: 'autoCheck' | 'tray') {
    if (settings)
      void action(async () =>
        setSettings(
          await api.preferences({
            tray: settings.tray,
            autoCheck: settings.autoCheck,
            [key]: !settings[key],
          }),
        ),
      )
  }
  return (
    <div className="shell">
      <aside>
        <div className="brand">
          <span className="brandmark">
            <AudioLines />
          </span>
          <strong>Lcut</strong>
        </div>
        <nav aria-label="主导航">
          {nav.map(([name, Icon]) => (
            <button
              key={name}
              className={name === page ? 'selected' : ''}
              aria-current={name === page ? 'page' : undefined}
              onClick={() => {
                setPage(name)
                setNotice('')
              }}
            >
              <Icon size={18} />
              {name}
              {name === page && <ChevronRight size={14} />}
            </button>
          ))}
        </nav>
        <div className="foot">
          <Monitor size={17} />
          <span>本地工作台</span>
        </div>
      </aside>
      <main>
        <div className="bar">
          <span>工作台</span>
          <ChevronRight size={13} />
          {page}
          <span className="bar-end">
            <Radio size={15} /> 本机
          </span>
        </div>
        <div className="content">
          <div className="heading">
            <div>
              <h1>{page === '设置' ? '基础设置' : page}</h1>
              {page === '系统状态概览' && (
                <p>{info ? '上次检测 ' + displayTime(info.checkedAt) : '正在读取本机状态…'}</p>
              )}
              {page === '任务中心' && <p>查看后台任务的进度、重试次数与执行结果。</p>}
            </div>
            {page === '系统状态概览' && (
              <button className="primary" disabled={busy} onClick={() => void action(refresh)}>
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
          {notice && (
            <div className="notice" role="status">
              {notice}
            </div>
          )}
          {page === '系统状态概览' &&
            (info ? <Status info={info} /> : busy && <LoaderCircle className="spin" />)}
          {page === '任务中心' && (
            <Tasks
              jobs={jobs}
              retry={(id) => void action(() => api.retryJob(id))}
              cancel={(id) => void action(() => api.media('cancel', id))}
            />
          )}
          {page === '录像库' && <LibraryPage jobs={jobs} viewClip={viewClip} />}
          {page === '字幕搜索' && <SearchPage viewClip={viewClip} />}
          {clip && (
            <div hidden={page !== '片段提取'}>
              <Clips
                key={clip.visit}
                active={page === '片段提取'}
                recordingId={clip.id}
                startMs={clip.ms}
                jobs={jobs}
                choose={() => setPage('录像库')}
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
          {page === '设置' && settings && (
            <section className="panel settings">
              <header>
                <SlidersHorizontal size={18} />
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
                <b>应用更新</b>
                <button
                  disabled={busy}
                  onClick={() => void action(async () => setNotice(await api.checkUpdate()))}
                >
                  <ArrowDownToLine size={15} />
                  检查更新
                </button>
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
          {page === '设置' && <MediaSettingsPage jobs={jobs} />}
          {page === '设置' && <ClipPreferences />}
          {page === 'AI 助手' && (
            <AgentPage
              jobStatus={(id) => {
                const job = jobs.find((j) => j.id === id)
                return job ? labels[job.status as keyof typeof labels] : ''
              }}
              tasks={() => setPage('任务中心')}
              clip={viewClip}
            />
          )}
          {page === '设置' && <AgentPreferences />}
          {page === '设置' && <NasSettings jobs={jobs} />}
          {!['AI 助手', '录像库', '字幕搜索', '片段提取', '设置', '任务中心', '系统状态概览'].includes(
            page,
          ) && (
            <section className="panel empty">
              <CircleDashed />
              <h3>{page}将在后续阶段开放</h3>
            </section>
          )}
        </div>
      </main>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
