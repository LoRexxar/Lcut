import { ZspaceSubtitles } from './ZspaceSubtitles'
import { AsrQueue } from './AsrQueue'
import { AsrRefresh } from './AsrRefresh'
import { SearchPreview } from './SearchPreview'
import { Search, Captions, ArrowUpRight } from 'lucide-react'
import { FilterDetails, Segments, Pill, Empty } from '../ui'
import { useEffect, useRef, useState } from 'react'
import type { Directory, Params, SearchHit, InitState } from '../../../shared/ipc/media'
import type { LibraryGroup } from '../../../shared/ipc/management'
import { media, time, useActions } from './common'
import { coalescedRefresh } from './refresh'

const sourceChoices = {
  all: '全部来源', local: '包含本地', zspace: '包含极空间',
  local_only: '仅本地', nas_only: '仅极空间', synced: '已同步双端',
}
let currentQuery: Params<'search'> = { query: '', mode: 'hybrid' }
let currentDates = ['', '']
let previousHits: SearchHit[] | undefined

function highlight(text: string, terms: string[]) {
  const words = new Set(terms.map((t) => t.toLocaleLowerCase()))
  if (![...words].some((word) => text.toLocaleLowerCase().includes(word))) return <mark>{text}</mark>
  const escaped = Array.from(words)
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return text
    .split(new RegExp('(' + escaped.join('|') + ')', 'ig'))
    .map((part, i) => (words.has(part.toLocaleLowerCase()) ? <mark key={i}>{part}</mark> : part))
}
export function SearchPage({
  autoplay,
  viewClip,
  openNas,
}: {
  autoplay: boolean
  viewClip: (id: number, ms: number, endMs?: number) => void
  openNas: () => void
}) {
  const [groups, setGroups] = useState<LibraryGroup[]>([])
  const [dirs, setDirs] = useState<{ local: Pick<Directory, 'id' | 'name' | 'groupId'>[]; zspace: Pick<Directory, 'id' | 'name' | 'groupId'>[] }>({ local: [], zspace: [] }),
    [q, set] = useState(currentQuery),
    [from, start] = useState(currentDates[0]),
    [to, end] = useState(currentDates[1])
  const [hits, show] = useState(previousHits),
    { busy, act, setNotice } = useActions()
  useEffect(() => {
    void Promise.all([media('directories', undefined), media('nasDirs', undefined), media('libraryGroups', undefined)]).then(
      ([local, zspace, groups]) => { setDirs({ local, zspace }); setGroups(groups) },
      (e) => setNotice(String(e)),
    )
  }, [])
  const [preview, setPreview] = useState<SearchHit>()
  const match = useRef(previousHits)
  useEffect(() => { currentQuery = q; currentDates = [from, to] }, [q, from, to])
  useEffect(() => {
    let live = true
    const refresh = coalescedRefresh(async () => {
      const base = match.current
      if (!base?.length) return
      const allowed = new Set(await media('libraryVisibleIds', [...new Set(base.map(({ recordingId }) => recordingId))]))
      if (!live || match.current !== base) return
      const results = base.filter(({ recordingId }) => allowed.has(recordingId))
      previousHits = results
      show(results)
      setPreview((hit) => hit && allowed.has(hit.recordingId) ? hit : undefined)
    })
    refresh.request(true)
    const off = window.lcut.onRecordings(() => refresh.request())
    return () => { live = false; off(); refresh.stop() }
  }, [])
  const [init, update] = useState<InitState>()
  const [panel, setPanel] = useState<'queue' | 'manage'>()
  const [refreshHistory, setRefreshHistory] = useState(false)
  const groupId = q.groupId
  const refresh = async () => update(await media('subtitleInit', { groupId }))
  useEffect(() => {
    if (panel !== 'manage') return
    let alive = true
    const refreshState = coalescedRefresh(() => media('subtitleInit', { groupId }).then(
      (state) => { if (alive) update(state) },
      (error) => { if (alive) setNotice(String(error)) },
    ))
    refreshState.request(true)
    const offJobs = window.lcut.onJobs((types) => {
      if (types.some((type) => type === 'asr' || type === 'scan' || type === 'sync' || type === '*')) refreshState.request()
    }), offRecordings = window.lcut.onRecordings(() => refreshState.request())
    return () => { alive = false; refreshState.stop(); offJobs(); offRecordings() }
  }, [groupId, panel])
  const [scanError, setScanError] = useState('')
  const scan = () => void act(async () => {
    setScanError('')
    try {
      await media('fillSubtitles', { groupId })
    } catch (error) {
      setScanError(String(error))
      return
    }
    setNotice('已安排扫描与字幕补齐')
    await refresh()
  })
  const addLocal = () =>
    act(async () => {
      const path = await media('chooseFolder', undefined)
      if (!path) return
      await media('saveDirectory', {
        path,
        name: path.split(/[\\/]/).filter(Boolean).at(-1) || path,
        groupId,
        defaultStreamer: '',
        defaultCategory: '',
        enabled: true,
        watchEnabled: true,
        autoAsr: true,
      })
      setDirs({ local: await media('directories', undefined), zspace: dirs.zspace })
      await refresh()
    })
  const search = (filter: Params<'search'>) => void act(async () => {
    const a = from ? new Date(from + 'T00:00:00') : undefined
    const b = to ? new Date(to + 'T00:00:00') : undefined
    if (b) b.setDate(b.getDate() + 1)
    if (a && b && a >= b) throw new Error('日期范围无效')
    const found = await media('search', { ...filter, from: a?.getTime(), until: b?.getTime() })
    setPreview(undefined)
    match.current = previousHits = found
    show(found)
  })
  if (panel === 'queue') return <AsrQueue fixed={{ id: groupId, name: groups.find((group) => group.id === groupId)?.name }} close={() => setPanel(undefined)} />
  return (
    <div className="media-stack">
      {refreshHistory && <AsrRefresh close={() => setRefreshHistory(false)} initialGroup={groupId} />}
      <form
        className="panel media-box media-form search-form"
        onSubmit={(e) => {
          e.preventDefault()
          search(q)
        }}
      >
        <label className="search-input">
          <Search size={19} />
          <input
            aria-label="搜索字幕"
            required
            value={q.query}
            placeholder="搜索台词、关键词或话题"
            onChange={(e) => set({ ...q, query: e.target.value })}
          />
        </label>
        <Segments
          label="检索模式"
          value={q.mode}
          change={(mode) => set({ ...q, mode })}
          choices={[
            ['hybrid', '混合'],
            ['keyword', '关键词'],
            ['semantic', '语义'],
          ]}
        />
        <label className="search-source">
          <span>来源范围</span>
          <select aria-label="来源范围" value={q.source ?? 'all'} disabled={busy}
            onChange={(event) => {
              const next = { ...q, source: event.target.value as keyof typeof sourceChoices }
              set(next)
              if (hits && next.query.trim()) search(next)
            }}>
            {Object.entries(sourceChoices).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <button className="primary" disabled={busy}>
          搜索
        </button>
      <label className="inline library-search-scope">录像分组
        <select aria-label="录像分组" value={groupId ?? ''} disabled={busy} onChange={(event) => {
          set({ ...q, groupId: Number(event.target.value) || undefined, directoryId: undefined })
          show(undefined)
          match.current = previousHits = undefined
          setPreview(undefined)
          update(undefined)
          setScanError('')
        }}>
          <option value="">全部录像库</option>
          {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
      </label>
        <div className="buttons search-queue-actions">
          <button type="button" onClick={() => setPanel('queue')}>转写队列</button>
          <button type="button" aria-expanded={panel === 'manage'} onClick={() => setPanel(panel === 'manage' ? undefined : 'manage')}>字幕管理</button>
        </div>
        <FilterDetails count={[q.directoryId, q.streamer, from, to].filter(Boolean).length}
          clear={() => { set({ ...q, directoryId: undefined, streamer: undefined }); start(''); end('') }}>
            <label>
              目录
              <select
                value={q.directoryId ?? ''}
                onChange={(e) => set({ ...q, directoryId: Number(e.target.value) || undefined })}
              >
                <option value="">所有目录</option>
                {(['local', 'zspace'] as const).map((kind) => <optgroup key={kind} label={kind === 'local' ? '本地目录' : '极空间目录'}>
                  {dirs[kind].filter((dir) => groupId === undefined || dir.groupId === groupId)
                    .map((dir) => <option value={dir.id} key={dir.id}>{dir.name}</option>)}
                </optgroup>)}
              </select>
            </label>
            <label>
              主播
              <input value={q.streamer ?? ''} onChange={(e) => set({ ...q, streamer: e.target.value })} />
            </label>
            <label>
              录像起始日期
              <input type="date" value={from} onChange={(e) => start(e.target.value)} />
            </label>
            <label>
              录像结束日期
              <input type="date" value={to} onChange={(e) => end(e.target.value)} />
            </label>
        </FilterDetails>
      </form>
      {panel === 'manage' && init && (
        <section className="panel media-box media-stack">
          <div className="media-row">
            <div>
              <h2>字幕库初始化</h2>
              <small>
                {init.ready} / {init.total} 场已转写 ·{' '}
                {init.active
                  ? init.active.title + ' · ' + init.active.progress + '%'
                  : init.engine === 'off'
                    ? '自动识别已暂停'
                    : '等待新录像'}
              </small>
            </div>
            <div className="buttons">
              <label className="inline"><input type="checkbox" checked={init.engine !== 'off'} disabled={busy}
                onChange={(e) => {
                  const enabled = e.target.checked
                  void act(async () => { await media('setAutoAsr', enabled); await refresh() })
                }} />新增录像自动转写</label>
              <button onClick={() => setRefreshHistory(true)}>刷新历史字幕</button>
              <button
                disabled={busy}
                onClick={scan}
              >
                扫描并补齐字幕
              </button>
            </div>
          </div>
          {scanError && <div className="retry-banner" role="alert">{scanError}<button disabled={busy} onClick={scan}>重试</button></div>}
          {init.active && <progress max={100} value={init.active.progress} />}
          {!!init.zspace.directories.length && <ZspaceSubtitles key={groupId ?? 'all'} groupId={groupId}
            data={init.zspace} refresh={refresh} />}
          {!init.directories && (
            <div className="buttons">
              <button onClick={() => void addLocal()}>添加本地录像目录</button>
              <button onClick={openNas}>配置极空间目录</button>
            </div>
          )}
        </section>
      )}
      {(!hits || !hits.length) && (
        <Empty icon={<Captions />} title={hits ? '没有匹配的字幕' : '跨录像检索字幕'}>
          {hits ? '尝试缩短关键词，或放宽日期与目录范围。' : '输入一句台词，定位到对应的录像和时间点。'}
        </Empty>
      )}
      {hits && <h2>命中 {hits.length} 个片段</h2>}
      {preview && <SearchPreview autoplay={autoplay} key={preview.recordingId} hit={preview} close={() => setPreview(undefined)} viewClip={viewClip} />}
      {hits?.map((h) => (
        <article className="panel media-box search-hit" key={h.cue.id}>
          <header className="media-row search-hit-header">
            <div className="inline">
              <b>{h.title}</b>
              <div className="tags">
              <Pill tone={h.online ? 'good' : 'neutral'}>
                {h.syncStatus === 'nas_only' ? '仅在极空间' : h.online ? '有本地来源' : '暂无法读取'}
              </Pill>
              {h.sources.map((source) => (
                <Pill tone="info" key={source}>
                  {source}
                </Pill>
              ))}
              </div>
            </div>
            <button onClick={() => viewClip(h.recordingId, h.cue.startMs)}>
              从此处提取
              <ArrowUpRight size={14} />
            </button>
          </header>
          <p>
            <button className="sm ghost hit-play" title="在此处内联预览" onClick={() => setPreview({ ...h })}><time>{time(h.cue.startMs)}</time> {highlight(h.cue.text, h.terms)}</button>
          </p>
          <details>
            <summary>前后字幕</summary>
            {h.context.map((c) => (
              <div key={c.id}>
                <time>{time(c.startMs)}</time> {c.text}
              </div>
            ))}
          </details>
          <div className="buttons"><button className="sm" onClick={() => setPreview({ ...h })}>预览与波形</button>
          {h.syncStatus === 'nas_only' && (
            <button className="sm"
              onClick={() =>
                void act(async () => setNotice('拉取任务 #' + (await media('pull', h.recordingId))))
              }
            >
              拉取到本地缓存
            </button>
          )}</div>
        </article>
      ))}
    </div>
  )
}
