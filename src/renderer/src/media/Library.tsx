import { BatchEditor, DedupePanel, DirectoryPriorities, sizeLabel } from './Management'
import type { LibraryFolder, LibraryGroup, RecordingSelection } from '../../../shared/ipc/management'
import { Grid3X3, LayoutGrid, List, FolderOpen, ScanLine, RotateCw, Film, ArrowUpRight, Search, PanelLeftOpen, Plus, Settings2, ChevronRight } from 'lucide-react'
import { Segments, Pill, Empty, Drawer, FilterDetails, MoreActions, PageActions, notify } from '../ui'
import { useEffect, useState } from 'react'
import { NasDirectories, ReplicaPanel } from './Nas'
import { BlacklistEditor } from './BlacklistEditor'
import { LibraryFolders, type FolderSelection } from './LibraryFolders'
import { GroupField, GroupManager } from './LibraryGroups'
import type { Connection, NasDir, SyncStatus } from '../../../shared/ipc/nas'
import type { AsrRecordingState, Cue, Directory, Params, Recording } from '../../../shared/ipc/media'
import { asrEngine, type AsrEngine } from '../../../shared/ipc/agent'
import type { Interval } from '../../../shared/ipc/clips'
import type { Job } from '../../../shared/ipc'
import { media, time, statusName, useActions, changedJobs } from './common'

const engineLabel = { offline: '内置离线模型', audio: '大模型语音识别', cloud: '专用云端语音' }
const blank: Params<'saveDirectory'> = {
  path: '',
  name: '',
  defaultStreamer: '',
  defaultCategory: '',
  enabled: true,
  watchEnabled: true,
  autoAsr: true,
  excludedSubdirs: [],
}
const syncNames: Record<SyncStatus, string> = {
  local_only: '仅本地',
  synced: '已同步极空间',
  nas_only: '仅在极空间',
}
type ExclusionSource = (Directory | NasDir) & { sourceKind: 'local' | 'zspace' }

function Exclusions({ sources, initial, close, saved }: {
  sources: ExclusionSource[]; initial: { id?: number; path?: string }; close: () => void; saved: () => void
}) {
  const first = sources.find((source) => source.id === initial.id) ?? sources[0]
  const [id, select] = useState<number | undefined>(first?.id)
  const [draft, setDraft] = useState(() => [...new Set([...(first?.excludedSubdirs ?? []), ...(initial.path ? [initial.path] : [])])])
  const { act, busy } = useActions()
  const source = sources.find((item) => item.id === id)
  const dirty = JSON.stringify(draft) !== JSON.stringify(source?.excludedSubdirs ?? [])
  function discard() { return !dirty || window.confirm('放弃尚未保存的排除规则？') }
  return <Drawer title="排除子目录" close={() => { if (!busy && discard()) close() }}>
    <div className="media-stack exclusion-panel">
      <label>录像来源 <select value={id ?? ''} disabled={busy || !sources.length} onChange={(event) => {
        if (!discard()) return
        const next = sources.find((item) => item.id === Number(event.target.value))
        select(next?.id)
        setDraft(next?.excludedSubdirs ?? [])
      }}>
        {sources.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.sourceKind === 'local' ? '本地' : '极空间'}</option>)}
      </select></label>
      {source ? <>
        <code className="path-line">{source.path}</code>
        <div className="inline"><Pill>已生效 {source.excludedSubdirs.length} 条</Pill>{dirty && <Pill tone="warn">有未保存的修改</Pill>}
          {!source.enabled && <Pill>目录已停用</Pill>}</div>
        <BlacklistEditor key={source.id} kind={source.sourceKind} directoryId={source.id}
          localPath={source.sourceKind === 'local' ? source.path : undefined}
          value={draft} onChange={setDraft} disabled={busy} />
        <PageActions><button onClick={() => { if (discard()) close() }}>关闭</button>
          <button className="primary" disabled={!dirty || busy} onClick={() => void act(async () => {
            const next = await media('setDirectoryExcludedSubdirs', { id: source.id, excludedSubdirs: draft })
            notify(next.excludedSubdirs.length
              ? '排除规则已保存 · 当前隐藏 ' + next.removedRecordings + ' 条无其他来源的录像'
              : '已恢复此来源的所有子目录，启用中的目录将重新检查', 'good')
            saved()
            close()
          })}>保存并应用</button></PageActions>
      </> : <p>请先在录像目录管理添加来源。</p>}
    </div>
  </Drawer>
}
function Directories({ rows, groups, groupId, refresh, exclusions }: {
  rows: Directory[]; groups: LibraryGroup[]; groupId?: number; refresh: () => void; exclusions: (id: number) => void
}) {
  const [draft, set] = useState<Params<'saveDirectory'>>(),
    { act, busy, setNotice } = useActions()
  return (
    <section className="directory-panel">
      {rows.map((d) => (
        <div className="media-row" key={d.id}>
          <div>
            <b>{d.name}</b>
            <small>
              {groups.find((group) => group.id === d.groupId)?.name ?? '未分组'} ·{' '}
              {d.path} · {d.enabled ? (d.watchEnabled ? '自动监听' : '手动扫描') : '已停用'} · {d.autoAsr ? '自动转写' : '手动转写'} · {d.autoHighlights ? '自动高光' : '手动高光'}
              {d.excludedSubdirs.length > 0 && ` · 已屏蔽 ${d.excludedSubdirs.length} 个子目录`}
            </small>
          </div>
          <div className="buttons">
            <button
              disabled={!d.enabled || busy}
              onClick={() =>
                void act(async () => {
                  setNotice('扫描任务 #' + (await media('scan', d.id)) + ' 已加入队列')
                })
              }
            >
              扫描
            </button>
            <button onClick={() => exclusions(d.id)}>排除子目录{d.excludedSubdirs.length ? '（' + d.excludedSubdirs.length + '）' : ''}</button>
            <MoreActions>
            <button onClick={() => set({ ...d, groupId: d.groupId ?? undefined })}>编辑</button>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await media('saveDirectory', { ...d, groupId: d.groupId ?? undefined, enabled: !d.enabled })
                  refresh()
                })
              }
            >
              {d.enabled ? '停用' : '启用'}
            </button>
            <button
              className="danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  if (window.confirm('移除此目录关联及相关同步规则？已入库的录像与字幕会保留。')) {
                    await media('removeDirectory', d.id)
                    set(undefined)
                    refresh()
                  }
                })
              }
            >
              移除
            </button>
            </MoreActions>
          </div>
        </div>
      ))}
      {!draft ? (
        <button onClick={() => set({ ...blank, groupId })}>添加本地目录</button>
      ) : (
        <form
          className="media-form"
          onSubmit={(e) => {
            e.preventDefault()
            void act(async () => {
              await media('saveDirectory', draft)
              set(undefined)
              refresh()
            })
          }}
        >
          <label className="wide">
            目录路径
            <div className="buttons">
              <input required value={draft.path} onChange={(e) => set({ ...draft, path: e.target.value })} />
              <button
                type="button"
                onClick={() =>
                  void act(async () => {
                    const p = await media('chooseFolder', undefined)
                    if (p) set({ ...draft, path: p, name: draft.name || p.split(/[\\/]/).pop() || p })
                  })
                }
              >
                浏览
              </button>
            </div>
          </label>
          {(
            [
              ['name', '目录名称'],
              ['defaultStreamer', '默认主播'],
              ['defaultCategory', '默认分类'],
            ] as const
          ).map(([k, l]) => (
            <label key={k}>
              {l}
              <input
                required={k === 'name'}
                value={draft[k]}
                onChange={(e) => set({ ...draft, [k]: e.target.value })}
              />
            </label>
          ))}
          <GroupField groups={groups} value={draft.groupId} change={(groupId) => set({ ...draft, groupId })} />
          <label>
            <input
              type="checkbox"
              checked={draft.watchEnabled}
              onChange={(e) => set({ ...draft, watchEnabled: e.target.checked })}
            />{' '}
            自动监听新增与变更
          </label>
          <label>
            <input type="checkbox" checked={!!draft.autoAsr}
              onChange={(e) => set({ ...draft, autoAsr: e.target.checked })} />
            新增录像自动转写字幕
          </label>
          <label><input type="checkbox" checked={!!draft.autoHighlights}
            onChange={(e) => set({ ...draft, autoHighlights: e.target.checked })} />
            新增录像字幕完成后自动生成 AI 高光
          </label>
          <BlacklistEditor
            kind="local"
            directoryId={draft.id}
            localPath={draft.path}
            value={draft.excludedSubdirs ?? []}
            onChange={(excludedSubdirs) => set({ ...draft, excludedSubdirs })}
            disabled={busy}
          />
          <div className="buttons">
            <button disabled={busy}>保存目录</button>
            <button type="button" onClick={() => set(undefined)}>
              取消
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
function Cover({ r }: { r: Recording }) {
  const [src, set] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    if (r.hasThumb)
      void media('thumbnail', r.id).then(
        (v) => {
          if (live) set(v)
        },
        () => {
          if (live) set(null)
        },
      )
    return () => {
      live = false
    }
  }, [r.id, r.hasThumb])
  return src ? (
    <img className="cover" alt="" decoding="async" src={src} />
  ) : (
    <span className="cover placeholder">
      <Film size={34} />
    </span>
  )
}
import { Highlights, useInsights } from './Insights'
type OpenClip = (id: number, ms?: number, endMs?: number, range?: Interval, edit?: boolean) => void
function Detail({
  record, viewClip,
  close,
  refresh,
  revision,
  liveJob, openAsrQueue,
}: {
  record: Recording
  viewClip: OpenClip
  close: () => void
  refresh: () => void
  revision: string
  liveJob?: Job
  openAsrQueue: () => void
}) {
  const [engine, setEngine] = useState<AsrEngine>()
  const insights = useInsights(record.id, revision)
  const [draft, set] = useState({ ...record, tags: record.tags.join('，') }),
    [cues, show] = useState<Cue[]>([]),
    [cuePage, setCuePage] = useState(0),
    [editing, edit] = useState<Cue>(),
    [rev, reload] = useState(0)
  const { act, setNotice, busy } = useActions()
  const [asrState, setAsrState] = useState<AsrRecordingState>({ status: record.asrStatus, error: null })
  useEffect(() => {
    let live = true
    const load = () => void media('asrRecordingState', record.id).then((state) => { if (live) setAsrState(state) }, () => {})
    load()
    const off = window.lcut.onRecordings(load)
    return () => { live = false; off() }
  }, [record.id, revision])
  const asrStatus = liveJob?.status === 'pending' ? 'queued' : liveJob?.status ?? asrState.status
  useEffect(() => {
    let live = true
    void media('transcript', record.id).then(
      (v) => {
        if (live) {
          show(v)
          setCuePage((n) => Math.min(n, Math.max(0, Math.ceil(v.length / 80) - 1)))
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [record.id, rev, revision])
  const [tab, setTab] = useState('info')
  return (
    <Drawer title={record.title} close={close}>
      <Segments
        label="录像详情"
        value={tab}
        change={setTab}
        choices={[
          ['info', '信息与副本'],
          ['subs', '字幕校对'],
          ['ai', '摘要与高光'],
        ]}
      />
      <div className="inline">
        <Pill tone={asrStatus === 'failed' ? 'bad' : asrStatus === 'running' ? 'info' : 'neutral'}>
          {asrStatus === 'failed' ? '转写失败' : statusName[asrStatus] ?? asrStatus}
          {liveJob?.status === 'running' && ' ' + liveJob.progress + '%'}
        </Pill>
        {['queued','waiting','running'].includes(asrStatus) && <button className="sm" onClick={openAsrQueue}>转写队列</button>}
        {asrStatus === 'failed' && asrState.error && <small className="errorText">{asrState.error}</small>}
      </div>
      {tab === 'info' && (
        <>
          {record.folder && <p className="inline record-folder">
            <FolderOpen size={15} /> {record.folder.directoryName}{record.folder.folderPath && ' · ' + record.folder.folderPath}
          </p>}
          <form
            className="media-form"
            onSubmit={(e) => {
              e.preventDefault()
              void act(async () => {
                await media('metadata', {
                  id: record.id,
                  title: draft.title,
                  category: draft.category,
                  streamerName: draft.streamerName,
                  tags: draft.tags
                    .split(/[,，]/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
                refresh()
                setNotice('录像信息已保存')
              })
            }}
          >
            {(
              [
                ['title', '标题'],
                ['streamerName', '主播'],
                ['category', '分类'],
                ['tags', '标签（逗号分隔）'],
              ] as const
            ).map(([k, l]) => (
              <label key={k}>
                {l}
                <input
                  required={k === 'title'}
                  value={draft[k]}
                  onChange={(e) => set({ ...draft, [k]: e.target.value })}
                />
              </label>
            ))}
            <button disabled={busy}>保存录像信息</button>
          </form>
          <ReplicaPanel id={record.id} revision={revision} />
        </>
      )}
      {tab === 'subs' && (
        <>
          <h3>字幕（{cues.length} 句）</h3>
          <div className="buttons">
            <select
              value={engine ?? ''}
              aria-label="转写引擎"
              onChange={(e) => setEngine(e.target.value ? e.target.value as AsrEngine : undefined)}
            >
              <option value="">按优先级自动兜底</option>
              {asrEngine.options.map((value) => (
                <option key={value} value={value}>
                  仅用{engineLabel[value]}
                </option>
              ))}
            </select>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const id = await media('asr', { id: record.id, engine })
                  setNotice('转写任务 #' + id + ' 已加入队列')
                })
              }
            >
              开始转写
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  if (await media('importSubs', record.id)) {
                    reload((n) => n + 1)
                    refresh()
                  }
                })
              }
            >
              导入 SRT / VTT
            </button>
            {(['srt', 'txt'] as const).map((format) => (
              <button
                disabled={!cues.length || busy}
                key={format}
                onClick={() =>
                  void act(async () => {
                    if (await media('exportSubs', { id: record.id, format })) setNotice('字幕已导出')
                  })
                }
              >
                导出 {format.toUpperCase()}
              </button>
            ))}
          </div>
          {cues.length > 80 && (
            <div className="buttons">
              <button disabled={cuePage === 0} onClick={() => setCuePage((n) => n - 1)}>
                上一组字幕
              </button>
              <span>
                第 {cuePage + 1} / {Math.ceil(cues.length / 80)} 页
              </span>
              <button disabled={(cuePage + 1) * 80 >= cues.length} onClick={() => setCuePage((n) => n + 1)}>
                下一组字幕
              </button>
            </div>
          )}
          <div className="cue-list">
            {cues.slice(cuePage * 80, (cuePage + 1) * 80).map((c) => (
              <div className="media-row" key={c.id}>
                <small>{time(c.startMs)}</small>
                {editing?.id === c.id ? (
                  <>
                    <textarea
                      value={editing.text}
                      onChange={(e) => edit({ ...editing, text: e.target.value })}
                    />
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await media('editCue', { id: c.id, text: editing.text })
                          edit(undefined)
                          reload((n) => n + 1)
                        })
                      }
                    >
                      保存校对
                    </button>
                    <button onClick={() => edit(undefined)}>取消</button>
                  </>
                ) : (
                  <>
                    <span>{c.text}</span>
                    <button onClick={() => edit(c)}>校对</button>
                  </>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {tab === 'ai' && <Highlights id={record.id} state={insights}
        jump={(h) => viewClip(record.id, h.startMs, h.endMs, h)}
        edit={(h) => viewClip(record.id, h.startMs, h.endMs, h, true)}
        favorite={(range) => void act(async () => {
          await media('favoriteSave', { recordingId: record.id, range })
          setNotice('已收藏高光片段')
        })}
        exportOne={(h) => void act(async () => {
          await media('extract', { recordingId: record.id, ranges: [h], mode: 'accurate', subtitles: false })
          setNotice('已安排精确提取')
        })} />}
    </Drawer>
  )
}
let lastLibraryQuery: Params<'recordings'> = { offset: 0 }
export function LibraryPage({
  jobs,
  viewClip,
  openNas,
  openAgent,
  openDedupeAgent,
  openAsrQueue,
}: {
  jobs: Job[]
  viewClip: OpenClip
  openNas: () => void
  openAgent: (rows: RecordingSelection[]) => void
  openDedupeAgent: (draft: string) => void
  openAsrQueue: () => void
}) {
  const [dirs, setDirs] = useState<Directory[]>([]),
    [connections, setConnections] = useState<Connection[]>([]),
    [remote, setRemote] = useState<NasDir[]>([]),
    [rows, setRows] = useState<Recording[]>([]),
    [selected, select] = useState<Recording>(),
    [rev, bump] = useState(0)
  const [view, setView] = useState<'small' | 'grid' | 'list'>(() => {
    const saved = localStorage.getItem('lcut.libraryView')
    return saved === 'list' || saved === 'small' ? saved : 'grid'
  })
  const [manage, setManage] = useState(false)
  const [exclude, setExclude] = useState<{ id?: number; path?: string }>()
  const [issues, setIssues] = useState<Awaited<ReturnType<typeof window.lcut.media<'libraryIssues'>>>>()
  const [groups, setGroups] = useState<LibraryGroup[]>()
  const [total, setTotal] = useState(0)
  const [groupKey, setGroupKey] = useState(() => localStorage.getItem('lcut.libraryGroup') ?? '')
  const [groupEditor, setGroupEditor] = useState<'new' | 'manage'>()
  const [folders, setFolders] = useState<LibraryFolder[]>([])
  const [collapsed, setCollapsed] = useState(false)
  const [directoryTab, setDirectoryTab] = useState<'local' | 'remote' | 'priority'>('local')
  const [selection, choose] = useState<Record<number, RecordingSelection>>({})
  const [batch, setBatch] = useState(false),
    [dedupe, setDedupe] = useState(false)
  const chosen = Object.values(selection)
  function toggle(row: Recording, checked: boolean) {
    choose((prev) => {
      const next = { ...prev }
      if (checked) next[row.id] = row
      else delete next[row.id]
      return next
    })
  }
  const { act, busy } = useActions()
  const [query, set] = useState<Params<'recordings'>>(lastLibraryQuery),
    [error, fail] = useState('')
  const group = groupKey === 'all' ? undefined : groups?.find(({ id }) => String(id) === groupKey) ?? groups?.[0]
  const groupId = group?.id
  const scopeReady = groups !== undefined
  const revision = changedJobs(jobs, ['scan', 'asr', 'sync', 'pull', 'ai_summary'])
  useEffect(() => { lastLibraryQuery = query }, [query])
  const liveAsr = new Map<number, Job>()
  for (const job of jobs) if (job.type === 'asr' && job.recordingId !== null && job.status === 'running')
    liveAsr.set(job.recordingId, job)
  useEffect(() => {
    let live = true
    Promise.all([
      media('directories', undefined),
      media('nasDirs', undefined),
      media('nasConnections', undefined),
      media('libraryGroups', undefined),
      media('libraryCount', undefined),
    ]).then(
      ([d, n, servers, groups, count]) => {
        if (live) {
          setDirs(d)
          setRemote(n)
          setConnections(servers)
          setGroups(groups)
          setTotal(count)
        }
      },
      (e) => {
        if (live) fail(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [rev, revision])
  useEffect(() => {
    if (!scopeReady) return
    let live = true
    media('recordings', { ...query, groupId }).then(
      (next) => {
        if (!live) return
        if (!next.length && query.offset) {
          set((old) => ({ ...old, offset: Math.max(0, (old.offset ?? 0) - 50) }))
          return
        }
        setRows(next)
        fail('')
      },
      (error) => { if (live) fail(String(error)) },
    )
    return () => { live = false }
  }, [scopeReady, query, groupId, rev, revision])
  useEffect(() => {
    if (!scopeReady) return
    let live = true
    media('libraryFolders', { groupId }).then(
      (next) => { if (live) setFolders(next) },
      (error) => { if (live) fail(String(error)) },
    )
    return () => { live = false }
  }, [scopeReady, groupId, rev, revision])
  const inGroup = (dir: Directory | NasDir) => groupId === undefined || dir.groupId === groupId
  const scopedDirs = dirs.filter(inGroup)
  const scopedRemote = remote.filter(inGroup)
  const enabled = [...scopedDirs, ...scopedRemote].some(
    (d) => d.enabled && (!query.directoryId || d.id === query.directoryId),
  )
  const refreshDirs = () => bump((n) => n + 1)
  const sources: ExclusionSource[] = [
    ...dirs.map((dir) => ({ ...dir, sourceKind: 'local' as const })),
    ...remote.map((dir) => ({ ...dir, sourceKind: 'zspace' as const })),
  ]
  const excludedCount = sources.reduce((sum, dir) => sum + dir.excludedSubdirs.length, 0)
  useEffect(() => {
    if (!query.directoryId || !query.folderPath || folders.some((dir) =>
      dir.directoryId === query.directoryId && dir.folderPath.toLowerCase() === query.folderPath?.toLowerCase())) return
    if (!folders.some((dir) => dir.directoryId === query.directoryId)) return
    set((old) => ({ ...old, offset: 0, folderPath: '' }))
  }, [folders, query.directoryId, query.folderPath])
  useEffect(() => window.lcut.onRecordings(() => bump((n) => n + 1)), [])
  useEffect(() => {
    const ids = [...new Set([...chosen.map(({ id }) => id), ...(selected ? [selected.id] : [])])]
    if (!ids.length) return
    let live = true
    void media('libraryVisibleIds', ids).then((visible) => {
      if (!live || visible.length === ids.length) return
      const remaining = new Set(visible)
      const checked = new Set(ids)
      choose((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => !checked.has(+key) || remaining.has(+key))))
      if (selected && !remaining.has(selected.id)) select(undefined)
      notify('已移除无可用来源的选择')
    }, (error) => notify(String(error), 'bad'))
    return () => { live = false }
  }, [rev])
  const update = (v: Partial<typeof query>) => set((old) => ({ ...old, offset: 0, ...v }))
  const changeFolder = ({ directoryId, folderPath }: FolderSelection) => {
    choose({})
    update({ directoryId, folderPath })
  }
  function changeGroup(key: string) {
    setGroupKey(key)
    localStorage.setItem('lcut.libraryGroup', key)
    setRows([])
    setFolders([])
    select(undefined)
    changeFolder({})
  }
  const openedFolder = [...scopedDirs, ...scopedRemote].find((d) => d.id === query.directoryId)
  const segments = query.folderPath ? query.folderPath.split('/') : []
  return (
    <div className="media-stack">
      <div className="library-group-bar">
        <nav aria-label="录像分组">
          {groups?.map((item) => <button key={item.id} type="button" disabled={busy} aria-current={groupId === item.id ? 'page' : undefined}
            onClick={() => { if (groupId !== item.id) changeGroup(String(item.id)) }}>
            {item.name} <span className="count">{item.recordingCount}</span>
          </button>)}
          <button type="button" disabled={busy || !scopeReady} aria-current={scopeReady && groupId === undefined ? 'page' : undefined}
            onClick={() => { if (groupId !== undefined) changeGroup('all') }}>全部 <span className="count">{total}</span></button>
        </nav>
        <PageActions>
          <button onClick={() => setManage(true)}><FolderOpen size={16} /> 录像目录管理</button>
          <button onClick={() => setExclude({ id: query.directoryId })}>排除子目录{excludedCount ? '（' + excludedCount + '）' : ''}</button>
          <MoreActions>
            <button type="button" onClick={() => setGroupEditor('new')}><Plus size={15} /> 新建分组</button>
            <button type="button" onClick={() => setGroupEditor('manage')}><Settings2 size={15} /> 分组管理</button>
            <button onClick={() => setDedupe(true)}>去重清理</button>
            <button onClick={() => void act(async () => setIssues(await media('libraryIssues', undefined)))}>失效来源</button>
          </MoreActions>
        </PageActions>
      </div>
      {groupEditor && <GroupManager groups={groups ?? []} create={groupEditor === 'new'}
        close={() => setGroupEditor(undefined)} refresh={(created, deleted) => {
          if (created !== undefined) changeGroup(String(created))
          else if (deleted !== undefined && deleted === groupId) changeGroup('')
          else changeFolder({})
          refreshDirs()
        }} />}
      <div className="collection-bar">
        <div className="inline">
          <small>当前页</small>
          <span className="count">
            {rows.length}
            {rows.length === 50 ? '＋' : ''}
          </span>
        </div>
        <div className="buttons">
          <button
            className="primary"
            disabled={busy || !enabled}
            onClick={() =>
              void act(async () => {
                const tasks = await media('scanLibrary', { directoryId: query.directoryId, groupId })
                notify('已加入 ' + tasks.length + ' 个目录扫描任务', 'good')
              })
            }
          >
            <ScanLine />
            扫描目录
          </button>
        </div>
      </div>
      {chosen.length > 0 && (
        <div className="bulk-bar" aria-label="批量操作栏">
          <div>
            <b>已选 {chosen.length} 条</b>
            <small>{sizeLabel(chosen.reduce((n, r) => n + (r.size ?? 0), 0))}</small>
          </div>
          <div className="buttons">
            <button className="primary" onClick={() => setBatch(true)}>
              批量管理
            </button>
            <button onClick={() => openAgent(chosen)}>交给 AI 批量整理</button>
          </div>
        </div>
      )}
      {batch && (
        <BatchEditor rows={chosen} remote={scopedRemote} groupId={groupId} close={() => setBatch(false)} refresh={refreshDirs} />
      )}
      {dedupe && <DedupePanel groupId={group?.id} libraryGroups={groups ?? []} close={() => setDedupe(false)} refresh={refreshDirs}
        openAgent={(draft) => { setDedupe(false); openDedupeAgent(draft) }} />}
      {manage && (
        <Drawer title="录像目录管理" close={() => setManage(false)}>
          <Segments
            choices={[
              ['local', '本地目录'],
              ['remote', '极空间目录'],
              ['priority', '优先策略'],
            ]}
            value={directoryTab}
            change={setDirectoryTab}
            label="录像目录类型"
          />
          {directoryTab === 'priority' ? (
            <DirectoryPriorities />
          ) : directoryTab === 'local' ? (
            <Directories rows={dirs} groups={groups ?? []} groupId={groupId} exclusions={(id) => setExclude({ id })}
              refresh={() => { changeFolder({}); refreshDirs() }} />
          ) : (
            <NasDirectories
              inline
              connections={connections}
              directories={remote}
              groups={groups ?? []}
              groupId={groupId}
              exclusions={(id) => setExclude({ id })}
              refresh={() => { changeFolder({}); refreshDirs() }}
              openSettings={() => {
                setManage(false)
                openNas()
              }}
            />
          )}
        </Drawer>
      )}
      {exclude && <Exclusions sources={sources} initial={exclude} close={() => setExclude(undefined)} saved={refreshDirs} />}
      {issues && <Drawer title="失效来源" close={() => setIssues(undefined)}>
        <div className="media-stack">
          <p>{issues.total ? '有 ' + issues.total + ' 条录像暂不可用，已保留原有创作记录。' : '暂无失效来源。'}</p>
          <PageActions><button onClick={() => { setIssues(undefined); setManage(true) }}>检查录像目录</button>
            <button onClick={() => { setIssues(undefined); setExclude({}) }}>查看排除规则</button></PageActions>
          {issues.recordings.map(({ title, reason }, index) => <div className="media-row" key={index}><b>{title}</b><small>{reason}</small></div>)}
          {issues.total > issues.recordings.length && <small>显示最近 {issues.recordings.length} 条</small>}
        </div>
      </Drawer>}
      <div className="media-filters library-filters">
        <label className="search-input">
          <Search size={16} />
          <input
            aria-label="搜索录像"
            placeholder="搜索标题、分类或标签"
            value={query.keyword ?? ''}
            onChange={(e) => update({ keyword: e.target.value })}
          />
        </label>
        <select
          aria-label="录像目录"
          value={query.directoryId ?? ''}
          onChange={(e) => {
            const directoryId = Number(e.target.value) || undefined
            changeFolder({ directoryId, folderPath: directoryId ? '' : undefined })
          }}
        >
          <option value="">所有目录</option>
          <optgroup label="本地目录">
            {scopedDirs.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="极空间目录">
            {scopedRemote.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </optgroup>
        </select>
        <FilterDetails count={[query.streamer, query.storage, query.status].filter(Boolean).length}
          clear={() => update({ streamer: undefined, storage: undefined, status: undefined })}>
        <input
          aria-label="主播"
          placeholder="主播"
          value={query.streamer ?? ''}
          onChange={(e) => update({ streamer: e.target.value })}
        />
        <select
          aria-label="存储位置"
          value={query.storage ?? ''}
          onChange={(e) => update({ storage: (e.target.value || undefined) as typeof query.storage })}
        >
          <option value="">所有存储位置</option>
          {Object.entries(syncNames).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select
          aria-label="转写状态"
          value={query.status ?? ''}
          onChange={(e) => update({ status: e.target.value })}
        >
          <option value="">所有转写状态</option>
          {Object.entries(statusName).map(([k, v]) => (
            <option key={k} value={k}>
              {k === 'failed' ? '转写失败' : v}
            </option>
          ))}
        </select>
        </FilterDetails>
        <Segments
          label="录像视图"
          value={view}
          change={(v) => {
            setView(v)
            localStorage.setItem('lcut.libraryView', v)
          }}
          choices={[
            ['small', <><Grid3X3 size={14} /> 小图</>],
            ['grid', <><LayoutGrid size={14} /> 大图</>],
            ['list', <><List size={14} /> 列表</>],
          ]}
        />
      </div>
      <div className={'library-layout' + (collapsed ? ' is-collapsed' : '')}>
      {!collapsed && <LibraryFolders key={groupId ?? 'all'} folders={folders} selection={query}
        choose={changeFolder} collapse={() => setCollapsed(true)} subtotal={query.includeSubfolders !== false}
        onBlacklist={(folder) => setExclude({ id: folder.directoryId, path: folder.folderPath })} />}
      <div className="library-results media-stack">
      <div className="library-location-bar">
        {collapsed && <button type="button" onClick={() => setCollapsed(false)}><PanelLeftOpen size={15} /> 文件夹</button>}
        {openedFolder && <nav className="library-breadcrumb" aria-label="当前文件夹">
          <button type="button" onClick={() => changeFolder({})}>全部文件夹</button>
          <ChevronRight size={13} />
          <button type="button" aria-current={segments.length === 0 ? 'location' : undefined}
            onClick={() => changeFolder({ directoryId: openedFolder.id, folderPath: '' })}>{openedFolder.name}</button>
          {segments.map((segment, index) => <span key={index}><ChevronRight size={13} />
            <button type="button" aria-current={index === segments.length - 1 ? 'location' : undefined}
              onClick={() => changeFolder({ directoryId: openedFolder.id, folderPath: segments.slice(0, index + 1).join('/') })}>{segment}</button>
          </span>)}
        </nav>}
        {openedFolder && <Segments label="文件夹范围" value={query.includeSubfolders === false ? 'current' : 'subfolders'}
          choices={[[ 'subfolders', '含子文件夹' ], [ 'current', '仅当前文件夹' ]]}
          change={(value) => { choose({}); update({ includeSubfolders: value === 'subfolders' }) }} />}
      </div>
      <div className="library-selection media-row">
        <div className="buttons">
          <button
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const { offset: _, ...filter } = query
                const all = await media('librarySelect', { ...filter, groupId })
                choose((prev) => ({ ...prev, ...Object.fromEntries(all.map((r) => [r.id, r])) }))
                notify('已选中当前筛选下的 ' + all.length + ' 条录像', 'good')
              })
            }
          >
            全选当前筛选结果
          </button>
          {chosen.length > 0 && <button onClick={() => choose({})}>清空选择</button>}
        </div>
        {chosen.length > 0 && (
          <small>
            {chosen.length} 条已选 · {sizeLabel(chosen.reduce((n, r) => n + (r.size ?? 0), 0))}
          </small>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {selected && (
        <Detail
          key={selected.id}
          record={selected} viewClip={viewClip}
          liveJob={liveAsr.get(selected.id)} openAsrQueue={openAsrQueue}
          close={() => select(undefined)}
          revision={revision}
          refresh={() => bump((n) => n + 1)}
        />
      )}
      <div className={'recordings ' + view}>
        {rows.map((r) => (
          <article className="recording" key={r.id}>
            <label className="record-check" title={'选择 ' + r.title}>
              <input
                type="checkbox"
                aria-label={'选择 ' + r.title}
                checked={Object.hasOwn(selection, r.id)}
                onChange={(e) => toggle(r, e.target.checked)}
              />
            </label>
            <button className="frame" aria-label={'打开录像 ' + r.title} onClick={() => viewClip(r.id)}>
              <Cover r={r} />
              <span className="format">{r.format.toUpperCase()}</span>
              <time>{r.durationMs === null ? '时长待识别' : time(r.durationMs)}</time>
            </button>
            <div className="record-body">
              <h3 title={r.title}>{r.title}</h3>
              <small>
                {r.streamerName || '未指定主播'} · {new Date(r.recordedAt).toLocaleDateString('zh-CN')}
                {r.size !== null &&
                  ' · ' + (r.size / 1e6).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' MB'}
              </small>
              {r.folder && <small className="record-folder" title={r.folder.folderPath || r.folder.directoryName}>
                <FolderOpen size={12} />
                <span>{r.folder.directoryName}{r.folder.folderPath && ' · ' + r.folder.folderPath}</span>
              </small>}
              <div className="tags">
                <Pill tone={r.asrStatus === 'ready' ? 'good' : r.asrStatus === 'failed' ? 'bad' : 'neutral'}>
                  {r.asrStatus === 'failed' ? '转写失败' : statusName[r.asrStatus] || r.asrStatus}
                  {r.asrStatus === 'running' && liveAsr.get(r.id)?.status === 'running' && ' ' + liveAsr.get(r.id)!.progress + '%'}
                </Pill>
                <Pill tone={r.syncStatus === 'local_only' ? 'neutral' : 'info'}>
                  {syncNames[r.syncStatus]}
                </Pill>
              </div>
            </div>
            <footer>
              {r.asrStatus === 'failed' && <button className="sm retry-asr" aria-label="重试转写" title="重试转写" disabled={busy} onClick={() => void act(async () => {
                const jobs = await media('retryFailedAsr', r.id)
                notify(jobs.length ? '已重新安排转写 · 任务 #' + jobs[0] : '该录像已在队列中或不再需要重试')
                bump((n) => n + 1)
              })}><RotateCw size={13} /><span>重试转写</span></button>}
              <button className="sm ghost" onClick={() => select(r)}>
                详情
              </button>
              <button className="sm" onClick={() => viewClip(r.id)}>
                查看与提取
                <ArrowUpRight size={13} />
              </button>
            </footer>
          </article>
        ))}
      </div>
      {!rows.length && (
        <Empty icon={<Film />} title="没有匹配的录像">
          调整筛选条件，或在本地目录管理中添加录像目录。
        </Empty>
      )}
      <div className="buttons">
        <button disabled={!query.offset} onClick={() => update({ offset: (query.offset ?? 0) - 50 })}>
          上一页
        </button>
        <span>第 {1 + (query.offset ?? 0) / 50} 页</span>
        <button disabled={rows.length < 50} onClick={() => update({ offset: (query.offset ?? 0) + 50 })}>
          下一页
        </button>
      </div>
      </div>
      </div>
    </div>
  )
}
