import { AudioWaveformPanel, useAudioPreview } from './AudioWaveformPanel'
import { cueRange, Transcript } from './ClipTranscript'
import { Segments, Pill } from '../ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Cue } from '../../../shared/ipc/media'
import type { Favorite, ClipSettings, ExtractInput, Interval, Playback } from '../../../shared/ipc/clips'
import { changedJobs, media, time, useActions } from './common'
import { Highlights, useInsights } from './Insights'
import { segmentsOf, type Segment } from '../../../shared/ipc/clips'
import { sourceToVirtual, virtualToSource } from './focusTimeline'
import { RangeSummary } from './RangeSummary'
import { ClipPlayer, type PlayTarget } from './ClipPlayer'
import { cuesInWaveRange, type WaveRange } from './waveRange'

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
    </section>
  )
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
    [mode, setMode] = useState<ExtractInput['mode']>('lossless'),
    [srt, setSrt] = useState(false)
  const [directory, setDirectory] = useState(''),
    { act, setNotice, busy } = useActions()
  const [preselect, setPreselect] = useState(edit ? initialRange : undefined)
  const [side, setSide] = useState('字幕')

  const [favorites, setFavorites] = useState<Favorite[]>([])
  const [favoriteEdit, setFavoriteEdit] = useState<{ id: number; title: string }>()
  const [defaultDir, setDefault] = useState('')
  const initialized = useRef(false)
  const insights = useInsights(recordingId, changedJobs(jobs, ['ai_summary']) + active)
  const exportPanel = useRef<HTMLElement>(null)
  const columns = useRef<HTMLDivElement>(null)
  const [ratio, setRatio] = useState(() => {
    const saved = Number(localStorage.getItem('lcut.clipSplitRatio'))
    return saved >= 28 && saved <= 76 ? saved : 58
  })
  const resize = (value: number) => setRatio(Math.min(76, Math.max(28, Math.round(value))))
  const saveRatio = (value: number) => localStorage.setItem('lcut.clipSplitRatio', String(value))
  const queuedRanges = useMemo(() => jobs
    .filter((job) => job.type === 'extract' && (job.status === 'pending' || job.status === 'running'))
    .map((job) => JSON.parse(job.payloadJson) as Interval & { recordingId: number })
    .filter((range) => range.recordingId === recordingId), [jobs, recordingId])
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
  const subtitleRevision = changedJobs(jobs, ['asr'])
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
  const playFavorite = (f: Favorite) => f.recordingId === recordingId ? playRange(f) : openRecording(f.recordingId, f)
  const audio = useAudioPreview(info, () => jumpFocused(now))
  const apply = (range: Interval) => {
    setDraft(range)
    jumpFocused(range.startMs)
  }
  const refreshFavorites = async () => setFavorites(await media('favorites', undefined))
  const favorite = (range: Interval) => void act(async () => {
    await media('favoriteSave', { recordingId, range })
    await refreshFavorites()
    setNotice('已收藏片段')
  })
  const exportOne = (range: Interval, id = recordingId) => void act(async () => {
    const [job] = await media('extract', { recordingId: id, ranges: [range], mode: 'lossless', subtitles: srt })
    setNotice('已用默认目录安排无损快剪 · 任务 #' + job)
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
          <button onClick={viewAssets}>查看成片与片段 →</button>
          <button onClick={choose}>选择其他录像</button>
        </div>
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
                {side === '字幕' ? (
                  <Transcript
                    key={waveRange ? `${waveRange.startMs}:${waveRange.endMs}` : 'all'}
                    cues={visibleCues} preselect={preselect} play={(range) => playRange(range, true)}
                    waveRange={waveRange}
                    clearWaveRange={() => setWaveRange(null)}
                    favorite={favorite}
                    exportOne={exportOne}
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
                ) : side === '收藏' ? (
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
                    jump={playRange} favorite={favorite} exportOne={exportOne}
                    edit={(h) => {
                      setWaveRange(null)
                      setPreselect(h)
                      setSide('字幕')
                      playRange(h)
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
              disabled={
                !draft.title.trim() ||
                draft.startMs < 0 ||
                draft.endMs <= draft.startMs ||
                draft.endMs > info.durationMs
              }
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
            <Segments
              label="提取模式"
              value={mode}
              change={setMode}
              choices={[
                ['lossless', '无损快剪'],
                ['accurate', '精确提取'],
              ]}
            />
            <label>
              <input type="checkbox" checked={srt} onChange={(e) => setSrt(e.target.checked)} /> 导出对应
              .srt
            </label>
            <small>
              {mode === 'lossless'
                ? '原始编码与音轨，起点可能提前至关键帧。'
                : '重新编码此区间，按视频帧对齐。'}
            </small>
          </div>
          <div className="media-row">
            <div>
              <small>本次导出目录</small>
              <code>{directory || defaultDir}</code>
            </div>
            <div className="buttons">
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
                disabled={busy || !ranges.length || !info.url}
                onClick={() =>
                  void act(async () => {
                    const ids = await media('extract', {
                      recordingId,
                      ranges,
                      mode,
                      subtitles: srt,
                      directory,
                    })
                    setRanges([])
                    setNotice('已加入 ' + ids.length + ' 个独立提取任务')
                  })
                }
              >
                提交提取{ranges.length ? '（' + ranges.length + '）' : ''}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}
