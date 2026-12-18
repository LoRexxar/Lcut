import { AudioWaveformPanel, useAudioPreview } from './AudioWaveformPanel'
import { cueRange, Transcript } from './ClipTranscript'
import { Segments, Pill } from '../ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Cue } from '../../../shared/ipc/media'
import type { Favorite, ClipCaptionDraft, ClipMusic, ClipMusicSources, ClipSettings, ExtractInput, Interval, Playback, clipInputs } from '../../../shared/ipc/clips'
import type { z } from 'zod'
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
    [mode, setMode] = useState<ExtractInput['mode']>(initialRange && ('source' in initialRange && String(initialRange.source) !== 'favorite' || segmentsOf(initialRange).length > 1) ? 'accurate' : 'lossless'),
    [srt, setSrt] = useState(false)
  const [burn, setBurn] = useState<ExtractInput['burn']>()
  const [track, setTrack] = useState<ClipMusic>()
  const [musicSources, setMusicSources] = useState<ClipMusicSources>()
  const [musicChoice, setMusicChoice] = useState<'none' | 'auto' | 'comic' | 'suspense' | 'jazzy' | 'action' | 'file'>('none')
  const [mixPreview, setMixPreview] = useState<{ url: string; name: string; startMs: number }>()
  const [polish, setPolish] = useState(false)
  const [autoPolish, setAutoPolish] = useState(true)
  const [draftCaptions, setDraftCaptions] = useState<ClipCaptionDraft>()
  const [showOriginal, setShowOriginal] = useState(false)
  const [volume, setVolume] = useState(.27)
  const [fade, setFade] = useState(true)
  const [duck, setDuck] = useState(true)
  const [effectsOpen, setEffectsOpen] = useState(false)
  const music: ExtractInput['music'] = musicChoice === 'auto' || track ?
    { track: musicChoice === 'auto' ? 'auto' : track!.id, smart: musicChoice !== 'file', volume, fade, duck } : undefined
  const hasEffects = !!(burn || music || polish && srt)
  const effects = { burn, music, subtitleReview: autoPolish && polish && !!(burn || srt) }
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
  const validDraft = !!(info && draft.title.trim() && draft.startMs >= 0 && draft.endMs > draft.startMs && draft.endMs <= info.durationMs)
  const exportRanges = ranges.length ? ranges : validDraft ? [draft] : []
  const precise = hasEffects || exportRanges.some((range) => segmentsOf(range).length > 1)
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
          setAutoPolish(s.autoPolish)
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
  const captionRevision = changedJobs(jobs, ['ai_summary'])
  useEffect(() => {
    setDraftCaptions(undefined)
    setShowOriginal(false)
    if (!active || !validDraft) return
    let live = true
    media('clipSubtitleDraft', { recordingId, range: draft, polish: false }).then(
      (captions) => { if (live) setDraftCaptions(captions) },
      () => {},
    )
    return () => { live = false }
  }, [active, recordingId, draft, validDraft, captionRevision, cues])
  useEffect(() => { setMixPreview(undefined) }, [draft, ranges, musicChoice, track, volume, fade, duck, musicSources, polish])
  useEffect(() => () => { if (mixPreview) URL.revokeObjectURL(mixPreview.url) }, [mixPreview])
  function changeMusicSources(change?: z.input<typeof clipInputs.clipMusicSources>) {
    void act(async () => setMusicSources(await media('clipMusicSources', change)))
  }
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
    await refreshFavorites()
    setNotice('已收藏片段')
  })
  const exportOne = (range: Interval, id = recordingId, highlight = false) => void act(async () => {
    const extraction = highlight || hasEffects || segmentsOf(range).length > 1 ? 'accurate' : mode
    const [job] = await media('extract', { recordingId: id, ranges: [range],
      mode: extraction, subtitles: srt, directory, ...effects })
    setNotice('已加入' + (extraction === 'accurate' ? '精确提取' : '无损快剪') + '任务 #' + job)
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
                {side === '字幕' ? (<>
                  {validDraft && <details className="clip-caption-draft">
                    <summary>成片字幕 · {draftCaptions?.state === 'reviewed' ? '模型已精校' :
                      draftCaptions?.state === 'unavailable' ? '模型不可用，使用本地字幕' :
                      draftCaptions?.state === 'local' ? '已本地断句' : '沿用原字幕'}</summary>
                    <div className="buttons">
                      <button disabled={busy} onClick={() => void act(async () => {
                        const result = await media('clipSubtitleDraft', { recordingId, range: draft, polish: true })
                        setDraftCaptions(result)
                        setNotice(result.state === 'reviewed' ? '精校稿将用于同切点导出。' : '已保留本地成片字幕。')
                      })}>{autoPolish ? '补精校当前片段' : '生成本地成片字幕'}</button>
                      {draftCaptions?.cues.length ? <button onClick={() => setShowOriginal(!showOriginal)}>
                        {showOriginal ? '查看成片稿' : '对照原字幕'}</button> : null}
                    </div>
                    <small>精校稿独立保存。仅向已配置的模型提交片内台词、本机听写文本和热词。</small>
                    <div className="clip-caption-lines">
                      {(showOriginal || !draftCaptions?.cues.length ? draftCaptions?.original : draftCaptions.cues)?.map((line, index) =>
                        <div key={index}><small>{time(line.startMs)} </small>{line.text}</div>)}
                    </div>
                  </details>}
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
                    jump={selectHighlight} favorite={favorite} exportOne={(h) => exportOne(h, recordingId, true)}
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
            <Segments
              label="提取模式"
              value={precise ? 'accurate' : mode}
              change={(value) => { if (!precise) setMode(value) }}
              choices={[
                ...(precise ? [] : [['lossless', '无损快剪'] as const]),
                ['accurate', '精确提取'],
              ]}
            />
            <label>
              <input type="checkbox" checked={srt} onChange={(e) => setSrt(e.target.checked)} /> 导出对应
              .srt
            </label>
            <small>
              {hasEffects ? '字幕或配乐已启用，使用精确提取。' : precise ? '多段按当前预览切点精确提取。' : mode === 'lossless'
                ? '原始编码与音轨，起点可能提前至关键帧。'
                : '重新编码此区间，按视频帧对齐。'}
            </small>
          </div>
          <details className="clip-effects" open={effectsOpen} onToggle={(event) => setEffectsOpen(event.currentTarget.open)}>
            <summary>字幕烧录与配乐{hasEffects && ' · 已启用'}</summary>
            <div className="clip-effect-fields">
              <label>中文字幕烧录
                <select value={burn ?? ''} onChange={(event) => setBurn((event.target.value || undefined) as ExtractInput['burn'])}>
                  <option value="">关闭</option>
                  <option value="outline">白字黑边</option>
                  <option value="box">白字半透明底</option>
                </select>
              </label>
              <label><input type="checkbox" checked={autoPolish} disabled={busy} onChange={(event) => {
                const enabled = event.target.checked
                void act(async () => setAutoPolish((await media('clipAutoPolish', enabled)).autoPolish))
              }} /> AI 高光生成后自动精校字幕</label>
              <label><input type="checkbox" checked={polish && autoPolish} disabled={!autoPolish || !(srt || burn)}
                onChange={(event) => setPolish(event.target.checked)} /> 本次导出也精校普通片段</label>
              <small>仅向已配置的高光模型发送片内字幕、本机听写文本和热词。普通导出需手动开启。</small>
              <div className="buttons">
                <label>配乐 <select aria-label="配乐风格" value={musicChoice} disabled={busy} onChange={(event) => {
                  const choice = event.target.value as typeof musicChoice
                  if (choice === 'none' || choice === 'auto') { setTrack(undefined); setMusicChoice(choice); return }
                  void act(async () => {
                    const selected = await media('clipMusic', choice)
                    if (selected) { setTrack(selected); setMusicChoice(choice) }
                  })
                }}>
                  <option value="none">无配乐</option>
                  <option value="auto">智能配乐 · 自动选曲</option>
                  <option value="comic">喜剧反差</option>
                  <option value="suspense">低音悬念</option>
                  <option value="jazzy">轻松吐槽</option>
                  <option value="action">紧张推进</option>
                  <option value="file">选择本地音频</option>
                </select></label>
                {music && <button disabled={busy || !exportRanges.length} onClick={() => void act(async () => {
                  const result = await media('clipMixPreview', { recordingId, range: exportRanges[0], music, subtitleReview: effects.subtitleReview })
                  const bytes = Uint8Array.from(atob(result.audio), (char) => char.charCodeAt(0))
                  setMixPreview({ ...result, url: URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' })) })
                })}>试听原声混音</button>}
              </div>
              <details className="clip-source-options" onToggle={(event) => {
                if (event.currentTarget.open && !musicSources) changeMusicSources()
              }}>
                <summary>智能配乐曲源</summary>
                {musicSources && <div className="clip-effect-fields">
                  <label><input type="checkbox" checked={musicSources.online} disabled={busy} onChange={(event) =>
                    changeMusicSources({ action: 'online', value: event.target.checked })} /> 使用在线曲库</label>
                  <small>{musicSources.onlineCounts.map(({ id, count }) => `${{ ncs: 'NCS', wsos: 'WSOS', wikimedia: '维基共享' }[id] ?? id} ${count} 首`).join(' · ')} · 内置 4 首</small>
                  <div className="buttons">
                    <button disabled={busy} onClick={() => changeMusicSources({ action: 'add' })}>添加音乐目录</button>
                    <button disabled={busy} onClick={() => changeMusicSources({ action: 'refresh' })}>刷新曲库</button>
                    <small>本地 {musicSources.localCount} 首</small>
                  </div>
                  {musicSources.directories.map((path, index) => <div key={path} className="clip-source-directory">
                    <code title={path}>{path}</code><button disabled={busy} aria-label={`移除音乐目录 ${path}`}
                      onClick={() => changeMusicSources({ action: 'remove', index })}>移除</button>
                  </div>)}
                  <details><summary>流行曲来源参考 · {musicSources.references.length} 首</summary>
                    <small>仅打开原曲页面。已有音频可以通过本地目录或手选单曲使用。</small>
                    <div className="clip-source-references">{musicSources.references.map(({ id, title, artist }) =>
                      <button key={id} onClick={() => void act(async () => media('clipMusicReference', id))}>{title} · {artist}</button>)}</div>
                  </details>
                </div>}
              </details>
              {mixPreview && <div className="clip-music-preview"><small>{mixPreview.name} · 片内 {time(mixPreview.startMs)} 起</small>
                <audio controls src={mixPreview.url} preload="metadata" aria-label="试听原声混音" /></div>}
              {music && <>
                {track && <div className="clip-music-preview"><b>{track.name}</b><audio key={track.id} controls src={track.url} preload="metadata" aria-label="试听曲目" /></div>}
                <label>配乐音量 {Math.round(volume * 100)}%
                  <input type="range" min="0" max="1" step=".01" value={volume} onChange={(e) => setVolume(Number(e.target.value))} />
                </label>
                <div className="clip-music-options">
                  <label><input type="checkbox" checked={fade} onChange={(e) => setFade(e.target.checked)} /> 淡入淡出</label>
                  <label><input type="checkbox" checked={duck} onChange={(e) => setDuck(e.target.checked)} /> 原声响起时压低配乐</label>
                </div>
                <small>{musicChoice === 'auto' ? '高光和收藏可用已配置模型按片内字幕安排音乐，普通片段沿用本次精校开关。导出会附用曲清单。' :
                  '闪避依据实际原声，含游戏声和已有音乐。'}</small>
              </>}
            </div>
          </details>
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
                disabled={busy || !exportRanges.length || !info.url}
                onClick={() =>
                  void act(async () => {
                    const ids = await media('extract', {
                      recordingId,
                      ranges: exportRanges,
                      mode: precise ? 'accurate' : mode,
                      subtitles: srt,
                      ...effects,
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
