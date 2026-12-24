import { AudioWaveformPanel, useAudioPreview } from './AudioWaveformPanel'
import { cueRange, Transcript } from './ClipTranscript'
import { Segments, Pill, notify } from '../ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Cue } from '../../../shared/ipc/media'
import type { Favorite, ClipMusicSources, ClipSettings, ExtractInput, Interval, Playback } from '../../../shared/ipc/clips'
import { changedJobs, media, time, useActions } from './common'
import { Highlights, useInsights } from './Insights'
import { segmentsOf, type Segment } from '../../../shared/ipc/clips'
import { sourceToVirtual, virtualToSource } from './focusTimeline'
import { RangeSummary } from './RangeSummary'
import { ClipPlayer, type PlayTarget } from './ClipPlayer'
import { cuesInWaveRange, type WaveRange } from './waveRange'
import { FeedProgress, refreshHighlights } from './FeedControls'

export function ClipPreferences() {
  const [prefs, show] = useState<ClipSettings>(),
    { act, busy } = useActions()
  useEffect(() => {
    void act(async () => show(await media('clipSettings', undefined)))
  }, [])
  return (
    <section className="panel settings settings-extra">
      <header>
        <h2>片段导出与精剪</h2>
      </header>
      {prefs &&
        (['directory', 'editor'] as const).map((key) => (
          <div className="row" key={key}>
            <div>
              <b>{key === 'directory' ? '默认片段导出目录' : '外部剪辑软件'}</b>
              <code>{prefs[key] || '使用系统默认应用'}</code>
            </div>
            <div className="buttons">
              {[false, true].map((reset) => (
                <button
                  disabled={busy}
                  key={String(reset)}
                  onClick={() => void act(async () => show(await media('clipPreference', { key, reset })))}
                >
                  {reset ? '恢复默认' : key === 'editor' ? '选择软件' : '选择导出目录'}
                </button>
              ))}
            </div>
          </div>
        ))}
      {prefs && <div className="row">
        <div><b>高光字幕精校</b><small>只向已配置的模型提交片内字幕、本机听写文本和热词。</small></div>
        <label><input type="checkbox" checked={prefs.autoPolish} disabled={busy} onChange={(e) => {
          const enabled = e.target.checked
          void act(async () => show(await media('clipAutoPolish', enabled)))
        }} /> 自动精校</label>
      </div>}
      <MusicSources />
    </section>
  )
}

function MusicSources() {
  const [sources, show] = useState<ClipMusicSources>()
  const { act, busy } = useActions()
  return <details className="media-box" onToggle={(event) => {
    if (event.currentTarget.open && !sources) void act(async () => show(await media('clipMusicSources', undefined)))
  }}>
    <summary>智能配乐曲源</summary>
    {sources && <div className="media-stack">
      <label><input type="checkbox" checked={sources.online} disabled={busy} onChange={(event) => {
        const value = event.target.checked
        void act(async () => show(await media('clipMusicSources', { action: 'online', value })))
      }} /> 使用在线曲库</label>
      <small>{sources.onlineCounts.map(({ id, count }) => `${id} ${count} 首`).join(' · ')} · 本地 {sources.localCount} 首 · 内置 4 首</small>
      <div className="buttons">{(['add','refresh'] as const).map((action) => <button key={action} disabled={busy}
        onClick={() => void act(async () => show(await media('clipMusicSources', { action })))}>{action === 'add' ? '添加音乐目录' : '刷新曲库'}</button>)}</div>
      {sources.directories.map((path, index) => <div className="clip-source-directory" key={path}><code>{path}</code>
        <button disabled={busy} onClick={() => void act(async () => show(await media('clipMusicSources', { action: 'remove', index })))}>移除</button>
      </div>)}
      <details><summary>流行曲来源参考 · {sources.references.length} 首</summary>
        <div className="clip-source-references">{sources.references.map(({ id, title, artist }) =>
          <button key={id} onClick={() => void act(() => media('clipMusicReference', id))}>{title} · {artist}</button>)}</div>
      </details>
    </div>}
  </details>
}

export function Clips({
  recordingId, initialRange, edit, autoplay,
  startMs,
  endMs,
  jobs,
  choose,
  viewAssets,
  openRecording,
  active,
}: {
  recordingId: number
  startMs: number
  endMs?: number
  jobs: Job[]
  viewAssets: () => void
  choose: () => void
  autoplay: boolean
  initialRange?: Interval
  edit?: boolean
  openRecording: (id: number, range: Interval) => void
  active: boolean
}) {
  const [info, setInfo] = useState<Playback>(),
    [cues, setCues] = useState<Cue[]>([])
  const [now, setNow] = useState(startMs),
    [target, seek] = useState<PlayTarget>(() => initialRange ? { ms: startMs, segments: segmentsOf(initialRange), autoplay } : { ms: startMs }),
    [draft, setDraft] = useState<Interval>({ title: '', startMs, endMs: startMs })
  const [focusSegments, setFocusSegments] = useState<Segment[] | undefined>(() => target.segments)
  const [focused, setFocused] = useState(true)
  const [waveRange, setWaveRange] = useState<WaveRange | null>(null)
  const visibleCues = useMemo(() => waveRange ? cuesInWaveRange(cues, waveRange) : cues, [cues, waveRange])
  const [ranges, setRanges] = useState<Interval[]>([]),
    [mode, setMode] = useState<ExtractInput['mode']>(initialRange && ('source' in initialRange && String(initialRange.source) !== 'favorite' || segmentsOf(initialRange).length > 1) ? 'accurate' : 'lossless'),
    [srt, setSrt] = useState(false)
  const [directory, setDirectory] = useState(''),
    { act, setNotice, busy } = useActions()
  const [preselect, setPreselect] = useState(edit ? initialRange : undefined)
  const [selectionEpoch, resetSelection] = useState(0)
  const [side, setSide] = useState('字幕')

  const [favorites, setFavorites] = useState<Favorite[]>([])
  const [favoriteEdit, setFavoriteEdit] = useState<{ id: number; title: string }>()
  const [defaultDir, setDefault] = useState('')
  const initialized = useRef(false)
  const recordingJobs = jobs.filter((job) => job.recordingId === recordingId)
  const insights = useInsights(recordingId, refreshHighlights(recordingJobs) + active)
  const exportPanel = useRef<HTMLElement>(null)
  const validDraft = !!(info && draft.title.trim() && draft.startMs >= 0 && draft.endMs > draft.startMs && draft.endMs <= info.durationMs)
  const exportRanges = ranges.length ? ranges : validDraft ? [draft] : []
  const columns = useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = useState(() => {
    const saved = Number(localStorage.getItem('lcut.clipSplitRatio'))
    return saved >= 28 && saved <= 76 ? saved : 58
  })
  const resize = (value: number) => setRatio(Math.min(76, Math.max(28, Math.round(value))))
  const saveRatio = (value: number) => localStorage.setItem('lcut.clipSplitRatio', String(value))
  const queuedRanges = useMemo(() => jobs
    .filter((job) => job.type === 'extract' && (job.status === 'pending' || job.status === 'running'))
    .flatMap((job) => job.recordingId === recordingId && job.startMs !== null && job.endMs !== null
      ? [{ startMs: job.startMs, endMs: job.endMs }] : []), [jobs, recordingId])
  const replicaRevision = changedJobs(jobs, ['pull', 'sync'])
  useEffect(() => {
    if (!active) seek({ ms: now, segments: target.segments, autoplay: false })
  }, [active])
  useEffect(() => {
    if (!active) return
    let live = true
    Promise.all([
      media('playback', recordingId),
      media('clipSettings', undefined),
      media('favorites', undefined),
    ]).then(
      ([p, s, saved]) => {
        if (live) {
          setInfo(p)
          setFavorites(saved)
          setDefault(s.directory)
          if (!initialized.current) {
            setDraft(initialRange ?? {
              startMs,
              endMs: Math.min(endMs ?? startMs + 10000, p.durationMs),
              title: p.title.slice(0, 140) + ' 片段',
            })
            initialized.current = true
          }
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [recordingId, startMs, endMs, active, replicaRevision])
  const subtitleRevision = changedJobs(recordingJobs.filter(({ status }) => status === 'succeeded'), ['asr'])
  useEffect(() => {
    if (!active) return
    let live = true
    media('transcript', recordingId).then(
      (rows) => { if (live) setCues(rows) },
      (error) => { if (live) setNotice(String(error)) },
    )
    return () => { live = false }
  }, [recordingId, active, subtitleRevision])
  const jump = (ms: number, play?: boolean) => {
    setNow(ms)
    seek({ ms, autoplay: play })
  }
  const jumpFocused = (ms: number, play?: boolean) => {
    if (!focused || !focusSegments) { jump(ms, play); return }
    const position = virtualToSource(focusSegments, sourceToVirtual(focusSegments, ms)).ms
    setNow(position)
    seek({ ms: position, segments: focusSegments, autoplay: play })
  }
  const toggleFocus = () => {
    if (!focusSegments) return
    setWaveRange(null)
    if (!focused && target.segments !== focusSegments) {
      const ms = virtualToSource(focusSegments, sourceToVirtual(focusSegments, now)).ms
      setNow(ms)
      seek({ ms, segments: focusSegments })
    }
    setFocused(!focused)
  }
  const playRange = (range: Interval, play = autoplay) => {
    const segments = segmentsOf(range)
    setNow(range.startMs)
    setFocusSegments(segments)
    setFocused(true)
    setWaveRange(null)
    seek({ ms: range.startMs, segments, autoplay: play })
  }
  const selectHighlight = (range: Interval) => {
    setDraft(range)
    setMode('accurate')
    setPreselect(undefined)
    playRange(range)
  }
  const playFavorite = (f: Favorite) => f.recordingId === recordingId ? playRange(f) : openRecording(f.recordingId, f)
  const audio = useAudioPreview(info, () => jumpFocused(now))
  const apply = (range: Interval) => {
    setDraft(range)
    jumpFocused(range.startMs)
  }
  const refreshFavorites = async () => setFavorites(await media('favorites', undefined))
  const favorite = (range: Interval) => void act(async () => {
    await media('favoriteSave', { recordingId, range })
    setFocusSegments(undefined)
    setFocused(false)
    setWaveRange(null)
    setPreselect(undefined)
    setDraft({ title: '', startMs: nowRef.current, endMs: nowRef.current })
    resetSelection((value) => value + 1)
    seek({ ms: nowRef.current })
    await refreshFavorites()
    setNotice('已收藏片段')
  })
  const nowRef = useRef(now)
  nowRef.current = now
  const exportOne = (range: Interval, id = recordingId) => void act(async () => {
    const [job] = await media('extract', { recordingId: id, ranges: [range],
      mode, subtitles: srt, directory })
    setNotice('已加入' + (mode === 'accurate' ? '精确高画质' : '无损剪辑') + '任务 #' + job)
  })
  const manage = (intervals: Interval[], id = recordingId) => void act(async () => {
    for (const range of intervals) await media('clipDraftSave', { recordingId: id, range })
    setNotice('已存为待编辑片段')
    viewAssets()
  })
  const favoriteCurrent = () => {
    const cue = cues.findLast((c) => c.startMs <= now && c.endMs > now)
    if (cue) favorite(cueRange([cue]))
    else setNotice('当前播放位置没有字幕，请定位到字幕后再收藏')
  }
  return (
    <div className="workbench">
      <div className="clip-stage">
        <div className="media-row clip-title">
          <h2>{info?.title ?? '正在读取录像…'}</h2>
          {info && (
            <div className="tags">
              <Pill>{info.videoCodec.toUpperCase()}</Pill>
              <Pill>{time(info.durationMs)}</Pill>
            </div>
          )}
          {info?.nasOnly && (
            <div className="buttons">
              <small>仅在极空间{info.url ? ' · SMB 直读' : ''}</small>
              <button
                onClick={() =>
                  void act(async () => setNotice('拉取任务 #' + (await media('pull', recordingId))))
                }
              >
                拉取到本地缓存
              </button>
            </div>
          )}
          <button onClick={() => exportPanel.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>区间与导出{ranges.length > 0 && '（' + ranges.length + '）'}</button>
          <button onClick={viewAssets}>片段管理</button>
          <button onClick={choose}>选择其他录像</button>
        </div>
        <FeedProgress jobs={recordingJobs} type="ai_summary" compact />
        {info && (
          <>
            <div className="clip-columns" ref={columns} style={{ gridTemplateColumns:
              `minmax(min(225px, 28%), ${ratio}fr) 12px minmax(min(225px, 24%), ${100 - ratio}fr)` }}>
              {active && audio.playback && (
                <ClipPlayer
                  spacePlayback={active}
                  info={audio.playback}
                  target={target}
                  focusSegments={focusSegments}
                  focused={focused}
                  toggleFocus={toggleFocus}
                  now={now}
                  setTime={setNow}
                  seek={jump}
                  clip={draft}
                  ranges={ranges}
                  highlights={insights.data.highlights}
                  onFavorite={favoriteCurrent}
                  mark={(edge) => setDraft({ ...draft, segments: undefined, [edge]: now })}
                />
              )}
              <div className="clip-splitter" role="separator" aria-orientation="vertical"
                aria-label="调整视频区与字幕区宽度" aria-valuemin={28} aria-valuemax={76} aria-valuenow={ratio}
                aria-valuetext={ratio + '%'} tabIndex={0}
                onPointerDown={(e) => {
                  if (e.button !== 0) return
                  e.preventDefault()
                  e.currentTarget.focus()
                  e.currentTarget.setPointerCapture(e.pointerId)
                }}
                onPointerMove={(e) => {
                  if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
                  const bounds = columns.current!.getBoundingClientRect()
                  resize(100 * (e.clientX - bounds.left - 6) / (bounds.width - 12))
                }}
                onPointerUp={(e) => e.currentTarget.releasePointerCapture(e.pointerId)}
                onLostPointerCapture={() => saveRatio(ratio)}
                onDoubleClick={() => { resize(58); saveRatio(58) }}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                  e.preventDefault()
                  const next = Math.min(76, Math.max(28, ratio + (e.key === 'ArrowRight' ? 2 : -2)))
                  setRatio(next)
                  saveRatio(next)
                }} />
              <div className="side-editor">
                <Segments
                  label="片段辅助"
                  value={side}
                  change={setSide}
                  choices={[
                    ['字幕', '联动字幕'],
                    ['高光', 'AI 高光与摘要'],
                    ['收藏', '收藏片段'],
                  ]}
                />
                {side === '字幕' ? (<>
                  {!cues.length && <div className="media-row clip-empty-actions">
                    <small>添加字幕后可按台词定位、选段。</small>
                    <button onClick={() => void act(async () => { await media('asr', { id: recordingId }); notify('已安排转写') })}>开始转写</button>
                    <button onClick={() => void act(async () => { await media('importSubs', recordingId) })}>导入字幕</button>
                  </div>}
                  <Transcript
                    key={selectionEpoch + ':' + (waveRange ? `${waveRange.startMs}:${waveRange.endMs}` : 'all')}
                    cues={visibleCues} preselect={preselect} play={(range) => playRange(range, true)}
                    waveRange={waveRange}
                    clearWaveRange={() => setWaveRange(null)}
                    favorite={favorite}
                    exportOne={exportOne}
                    manage={(range) => manage([range])}
                    apply={apply}
                    busy={busy}
                    now={now}
                    seek={(ms) => jumpFocused(ms, autoplay)}
                    select={(c, edge) => {
                      jumpFocused(edge === 'startMs' ? c.startMs : c.endMs)
                      setDraft({
                        ...draft, segments: undefined,
                        [edge]: c[edge],
                        ...(edge === 'startMs' ? { title: c.text.slice(0, 160) } : {}),
                      })
                    }}
                  />
                </>) : side === '收藏' ? (
                  <section className="panel clip-cues">
                    <header><b>收藏片段</b><small>{favorites.length} 段</small></header>
                    <div className="clip-cue-scroll">
                      {!favorites.length && <p>在联动字幕中收藏单句或选中的字幕区间。</p>}
                      {favorites.map((f) => <div className="favorite-row" key={f.id} onClick={(e) => {
                        if (!(e.target as HTMLElement).closest('button,form,input')) playFavorite(f)
                      }}>
                        {favoriteEdit?.id === f.id ? (
                          <form className="buttons" onSubmit={(e) => {
                            e.preventDefault()
                            void act(async () => {
                              await media('favoriteRename', favoriteEdit)
                              setFavoriteEdit(undefined)
                              await refreshFavorites()
                            })
                          }}>
                            <input aria-label="收藏标题" maxLength={160} required value={favoriteEdit.title}
                              onChange={(e) => setFavoriteEdit({ ...favoriteEdit, title: e.target.value })} />
                            <button disabled={busy}>保存</button>
                            <button type="button" onClick={() => setFavoriteEdit(undefined)}>取消</button>
                          </form>
                        ) : <b title={f.title}>{f.title}</b>}
                        <small>{f.recordingTitle}</small><RangeSummary range={f} />
                        <div className="buttons">
                          <button className="sm ghost" onClick={() => playFavorite(f)}>播放区间</button>
                          <button className="sm ghost" onClick={() => f.recordingId === recordingId ? apply(f) : openRecording(f.recordingId, f)}> {f.recordingId === recordingId ? '填入区间' : '打开原录像'}</button>
                          <button className="sm" disabled={busy} onClick={() => exportOne(f, f.recordingId)}>直接导出</button>
                          <button className="sm ghost" onClick={() => setFavoriteEdit(f)}>编辑标题</button>
                          <button className="sm danger" disabled={busy} onClick={() => void act(async () => {
                            await media('favoriteRemove', f.id)
                            await refreshFavorites()
                          })}>取消收藏</button>
                        </div>
                      </div>)}
                    </div>
                  </section>
                ) : (
                  <Highlights
                    id={recordingId}
                    state={insights}
                    active={active}
                    jump={selectHighlight} favorite={favorite} exportOne={exportOne} manage={(h) => manage([h])}
                    edit={(h) => {
                      selectHighlight(h)
                      setPreselect(h)
                      setSide('字幕')
                    }}
                  />
                )}
              </div>
            </div>
            {active && <AudioWaveformPanel compact recordingId={recordingId} now={now} seek={jumpFocused} audio={audio}
              focusSegments={focused ? focusSegments : undefined}
              range={waveRange}
              onRangeChange={(range) => {
                setPreselect(undefined)
                setWaveRange(range)
                if (range) setSide('字幕')
              }}
              onSelectVoice={(startMs, endMs) => {
                setWaveRange(null)
                apply({ ...draft, segments: undefined, startMs, endMs })
              }}
              marks={[
                { ...draft, kind: 'selection' as const },
                ...[...ranges, ...queuedRanges].map((range) => ({ ...range, kind: 'queued' as const })),
                ...insights.data.highlights.map((range) => ({ ...range, kind: 'highlight' as const })),
                ...favorites.filter((range) => range.recordingId === recordingId)
                  .map((range) => ({ ...range, kind: 'favorite' as const })),
              ].flatMap((range) => segmentsOf(range).map((part) => ({ ...part, kind: range.kind })))} />}
          </>
        )}
      </div>
      {info && (
        <section ref={exportPanel} className="panel media-box clip-bottom">
          {draft.segments && draft.segments.length > 1 && <RangeSummary range={draft} />}
          <div className="clip-fields media-form">
            <label>
              片段标题
              <input
                maxLength={160}
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </label>
            {(['startMs', 'endMs'] as const).map((edge) => (
              <label key={edge}>
                {edge === 'startMs' ? '入点（秒）' : '出点（秒）'}
                <input
                  type="number"
                  min="0"
                  step=".001"
                  max={info.durationMs / 1000}
                  value={draft[edge] / 1000}
                  onChange={(e) =>
                    setDraft({ ...draft, segments: undefined, [edge]: Math.round(Number(e.target.value) * 1000) })
                  }
                />
              </label>
            ))}
            <button
              disabled={!validDraft}
              onClick={() => setRanges([...ranges, { ...draft }])}
            >
              添加区间
            </button>
          </div>
          {ranges.map((r, i) => (
            <div className="media-row" key={i}>
              <b>{r.title}</b>
              <RangeSummary range={r} />
              <button className="danger" onClick={() => setRanges(ranges.filter((_, j) => j !== i))}>
                移除
              </button>
            </div>
          ))}
          <div className="clip-options">
            <label><input type="checkbox" checked={mode === 'lossless'}
              onChange={(event) => setMode(event.target.checked ? 'lossless' : 'accurate')} /> 无损剪辑（复制视频流）</label>
            <label><input type="checkbox" checked={srt} onChange={(event) => setSrt(event.target.checked)} /> 导出 SRT</label>
            <small>{mode === 'lossless' ? '入点可能提前到关键帧。需要按原切点导出时请选择精确高画质。' :
              '精确高画质，按视频帧剪辑。字幕烧录与配乐可在片段管理中审阅。'}</small>
          </div>
          <div className="media-row">
            <div>
              <small>本次导出目录</small>
              <code>{directory || defaultDir}</code>
            </div>
            <div className="buttons">
              <button disabled={busy || !exportRanges.length} onClick={() => manage(exportRanges)}>存为待编辑片段</button>
              <button
                onClick={() =>
                  void act(async () => {
                    const path = await media('chooseFolder', undefined)
                    if (path) setDirectory(path)
                  })
                }
              >
                临时选择目录
              </button>
              {directory && <button onClick={() => setDirectory('')}>使用默认目录</button>}
              <button
                className="primary"
                disabled={busy || !exportRanges.length || !info.url}
                onClick={() =>
                  void act(async () => {
                    const ids = await media('extract', {
                      recordingId,
                      ranges: exportRanges,
                      mode,
                      subtitles: srt,
                      directory,
                    })
                    setRanges([])
                    setNotice('已加入 ' + ids.length + ' 个独立提取任务')
                  })
                }
              >
                提交提取{exportRanges.length ? '（' + exportRanges.length + '）' : ''}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}
