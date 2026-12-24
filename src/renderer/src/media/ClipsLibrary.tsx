import { Search, FolderOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import { activeDuration, type Favorite, type LibraryAsset, type ClipFilter, type ManagedClip } from '../../../shared/ipc/clips'
import { Empty, MoreActions, Pill, Segments, notify } from '../ui'
import { changedJobs, media, time, useActions } from './common'
import { GroupSelect, FeedProgress } from './FeedControls'
import type { ReviewPanel } from './ClipReviewPage'
import { RangeSummary } from './RangeSummary'

import { useSpacePlayback } from './useSpacePlayback'

function AssetPreview({ url }: { url: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useSpacePlayback(true, () => {
    const video = ref.current
    if (!video) return
    if (video.paused) void video.play().catch((e) => notify(String(e), 'bad'))
    else video.pause()
  })
  return <video ref={ref} controls autoPlay src={url} aria-label="成片预览"
    onError={() => notify('无法播放该成片，请检查文件或使用外部软件打开', 'bad')} />
}

type Props = { jobs: Job[]; initialRecording?: number; publish: (id: number) => void;
  viewClip: (id: number, start: number, end?: number, range?: Favorite) => void;
  review: (id: number, panel: ReviewPanel) => void; choose: () => void }
let lastTab: 'drafts' | 'favorites' | 'assets' = 'drafts'
let lastFilter: ClipFilter = {}

export function ClipsLibrary({ jobs, initialRecording, publish, viewClip, review, choose }: Props) {
  const [tab, setTab] = useState(lastTab)
  const [drafts, setDrafts] = useState<ManagedClip[]>([])
  const [favorites, setFavorites] = useState<Favorite[]>([])
  const [filter, setFilter] = useState<ClipFilter>({ ...lastFilter, recordingId: initialRecording ?? lastFilter.recordingId })
  const [items, setItems] = useState<LibraryAsset[]>([])
  const [preview, setPreview] = useState<{ id: number; url: string }>()
  const [version, refresh] = useState(0)
  const [picking, setPicking] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [records, setRecords] = useState<{ id: number; title: string }[]>([])
  const { busy, act } = useActions()
  const revision = changedJobs(jobs, ['extract'])
  useEffect(() => { lastTab = tab }, [tab])
  useEffect(() => { lastFilter = filter }, [filter])
  useEffect(() => window.lcut.onRecordings(() => refresh((n) => n + 1)), [])
  useEffect(() => {
    if (tab !== 'assets') return
    let live = true
    void media('allClips', filter).then((rows) => {
      if (!live) return
      setItems(rows)
      setPreview((old) => old && rows.some(({ id }) => id === old.id) ? old : undefined)
    }, (e) => notify(String(e), 'bad'))
    return () => { live = false }
  }, [filter, revision, version, tab])
  useEffect(() => {
    let live = true
    if (tab === 'drafts') void media('clipDrafts', { recordingId: filter.recordingId })
      .then((rows) => { if (live) setDrafts(rows) }, (error) => notify(String(error), 'bad'))
    if (tab === 'favorites') void media('favorites', undefined)
      .then((rows) => { if (live) setFavorites(rows) }, (error) => notify(String(error), 'bad'))
    return () => { live = false }
  }, [tab, filter.recordingId, version])
  useEffect(() => {
    if (!picking) return
    let live = true
    void media('recordings', { keyword: keyword.trim() || undefined, groupId: filter.groupId }).then(
      (rows) => { if (live) setRecords(rows) }, (e) => notify(String(e), 'bad'))
    return () => { live = false }
  }, [keyword, picking, filter.groupId, version])
  const attach = (recordingId: number, clipId?: number) => void act(async () => {
    if (await media('attachClip', { recordingId, clipId })) {
      refresh((n) => n + 1)
      setPicking(false)
    }
  })
  const tabs = <div className="panel media-box feed-toolbar">
    <Segments label="片段管理视图" value={tab} change={setTab}
      choices={[[ 'drafts', '待编辑片段' ], [ 'favorites', '收藏' ], [ 'assets', '已导出成片' ]]} />
    {filter.recordingId && <button onClick={() => setFilter({ ...filter, recordingId: undefined })}>仅看此录像 ×</button>}
    <button onClick={choose}>去选片</button>
  </div>
  const promote = (source: { favoriteId: number } | { assetId: number }) => void act(async () => {
    await media('clipDraftSave', source)
    refresh((n) => n + 1); setTab('drafts')
    notify('已存为待编辑片段')
  })
  if (tab === 'drafts') return <div className="media-stack">
    {tabs}
    <FeedProgress type="extract" jobs={jobs} />
    {!drafts.length && <div className="panel"><Empty icon={<FolderOpen />} title="暂无待编辑片段" /></div>}
    {drafts.map((draft) => <DraftCard key={draft.id} draft={draft} review={review} />)}
  </div>
  if (tab === 'favorites') return <div className="media-stack">
    {tabs}
    {favorites.filter((f) => !filter.recordingId || f.recordingId === filter.recordingId).map((item) =>
      <article className="panel media-box media-stack" key={item.id}>
        <div><h3>{item.title}</h3><small>{item.recordingTitle}</small></div>
        <RangeSummary range={item} />
        <div className="buttons">
          <button onClick={() => viewClip(item.recordingId, item.startMs, item.endMs, item)}>播放区间</button>
          <button disabled={busy} onClick={() => promote({ favoriteId: item.id })}>存为待编辑片段</button>
        </div>
      </article>)}
  </div>
  return <div className="media-stack">
    {tabs}
    <div className="panel media-box feed-toolbar">
      <label className="search-input"><Search size={15} /><input aria-label="搜索成片" placeholder="搜索片段名或原录像名" value={filter.keyword ?? ''}
        onChange={(e) => setFilter({ ...filter, keyword: e.target.value })} /></label>
      <Segments label="成片来源" value={filter.source ?? 'all'} change={(source) => setFilter({ ...filter, source })}
        choices={[[ 'all','全部'],['extracted_clip','提取片段'],['external_refined','外部精剪']]} />
      <GroupSelect value={filter.groupId} change={(groupId) => setFilter({ ...filter, groupId })} />
      <button disabled={busy} onClick={() => filter.recordingId ? attach(filter.recordingId) : setPicking(!picking)}>回挂外部精剪成片</button>
    </div>
    {picking && <section className="panel media-box feed-toolbar">
      <label className="search-input"><Search size={15} /><input placeholder="查找要回挂的原录像" aria-label="查找原录像" value={keyword} onChange={(e) => setKeyword(e.target.value)} /></label>
      <select aria-label="回挂原录像" value="" disabled={busy} onChange={(e) => attach(Number(e.target.value))}>
        <option value="">选择原录像</option>{records.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}
      </select>
      <button onClick={() => setPicking(false)}>取消</button>
    </section>}
    <FeedProgress type="extract" jobs={jobs} />
    {!items.length && <div className="panel"><Empty icon={<FolderOpen />} title="暂无成片与片段" /></div>}
    {items.map((a) => <article key={a.id} className="panel media-box feed-card">
      <div className="feed-card-head"><h3>{a.title}</h3><Pill tone="info">{a.source === 'standalone' ? '独立成片' : a.source === 'external_refined' ? '外部精剪' : a.mode === 'accurate' ? '精确提取' : '无损快剪'}</Pill>
        <Pill>{time(a.durationMs)}</Pill>{a.recordingId && !a.sourceAvailable && <Pill tone="warn">原录像不可用 · 成片可用</Pill>}</div>
      <small className="feed-card-meta">{[a.groupName, a.recordingTitle ?? '未关联录像', a.startMs !== null && a.endMs !== null ? time(a.startMs) + ' – ' + time(a.endMs) : '整部成片'].filter(Boolean).join(' · ')}</small>
      <code className="path-line">{a.path}</code>
      {preview?.id === a.id && <div className="asset-preview"><AssetPreview key={preview.url} url={preview.url} /></div>}
      <div className="feed-card-actions">
        <button className="sm" disabled={!a.exists || busy} onClick={() => void act(async () => setPreview(
          preview?.id === a.id ? undefined : { id: a.id, url: await media('assetPlayback', a.id) }))}>{preview?.id === a.id ? '收起预览' : '播放预览'}</button>
        <button className="sm" disabled={!a.exists} onClick={() => publish(a.id)}>去发布</button>
        <button className="sm" disabled={busy} onClick={() => promote({ assetId: a.id })}>存为待编辑片段</button>
        <MoreActions>
        {a.recordingId && a.sourceAvailable && <><button className="sm" onClick={() => viewClip(a.recordingId!, a.startMs ?? 0, a.endMs ?? undefined)}>原录像</button>
          <button className="sm" disabled={busy} onClick={() => attach(a.recordingId!, a.clipId ?? undefined)}>回挂精剪成片</button></>}
        {(['reveal','open','copy','remove'] as const).map((action,i) => <button key={action} disabled={busy}
          className={'sm ' + (action === 'remove' ? 'danger' : 'ghost')} onClick={() => void act(async () => {
            if (action === 'remove' && !window.confirm('删除此资产记录？磁盘文件会保留。')) return
            await media('assetAction', { id: a.id, action })
            if (action === 'remove') refresh((n) => n + 1)
          })}>{['打开目录','外部软件打开','复制路径','删除记录'][i]}</button>)}
        </MoreActions>
      </div>
    </article>)}
  </div>
}

function DraftCard({ draft, review }: { draft: ManagedClip; review: Props['review'] }) {
  const [copy, setCopy] = useState(false)
  const [directory, setDirectory] = useState('')
  const { act, busy } = useActions()
  return <article className="panel media-box media-stack feed-card">
    <div className="feed-card-head"><h3>{draft.range.title}</h3><Pill>{(activeDuration(draft.range) / 1000).toFixed(2)} 秒</Pill></div>
    <small>{draft.recordingTitle ?? '独立成片'} · {draft.hasCaptions ? '有已保存字幕' : '未保存字幕'} · {draft.music?.name ?? '原声'}</small>
    <RangeSummary range={draft.range} />
    <div className="buttons">
      <button onClick={() => review(draft.id, 'captions')}>字幕审阅</button>
      <button onClick={() => review(draft.id, 'music')}>配乐审阅</button>
      <details>
        <summary>导出选项</summary>
        <div className="media-stack draft-export">
          <label><input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> 无损剪辑（复制视频流）</label>
          <small>{copy ? '入点须为关键帧并关闭烧录。出点受视频包边界影响，配乐只重编码音频。' :
            '精确高画质，按帧剪辑，烧录时保留分辨率与帧率。'}</small>
          <div className="buttons"><button onClick={() => void act(async () => {
            const path = await media('chooseFolder', undefined)
            if (path) setDirectory(path)
          })}>临时选择目录</button>{directory && <button onClick={() => setDirectory('')}>恢复默认目录</button>}</div>
          {directory && <code>{directory}</code>}
        </div>
      </details>
      <button className="primary" disabled={busy} onClick={() => void act(async () => {
        const id = await media('clipDraftExport', { id: draft.id, mode: copy ? 'lossless' : 'accurate', directory })
        notify('已按保存的审阅版本排队 · 任务 #' + id)
      })}>导出成片</button>
    </div>
  </article>
}
