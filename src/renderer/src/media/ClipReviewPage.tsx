import { useEffect, useMemo, useState } from 'react'
import { Captions, Music2, Play, Save } from 'lucide-react'
import { activeDuration, segmentsOf, type DraftTrack, type ManagedClip, type ReviewedMusic, type SavedCaptions, type Playback } from '../../../shared/ipc/clips'
import type { ClipResults } from '../../../shared/ipc/clips'
import { ClipPlayer, preciseTime, type PlayTarget } from './ClipPlayer'
import { media, useActions } from './common'
import { sourceToVirtual, virtualToSource } from './focusTimeline'
import { RangeSummary } from './RangeSummary'

export type ReviewPanel = 'captions' | 'music'
const seconds = (value: string) => Math.round(Number(value) * 1000)

export function ClipReviewPage({ id, panel, navigate, close }: {
  id: number; panel: ReviewPanel; navigate: (next: ReviewPanel) => void; close: () => void
}) {
  const [data, setData] = useState<{ draft: ManagedClip; playback: Playback }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    media('clipDraftGet', id).then((value) => { if (live) setData(value) }, (e) => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [id, panel])
  return <section className="media-stack">
    <div className="panel media-box media-row review-toolbar">
      <div><h2>{panel === 'captions' ? '字幕审阅' : '配乐审阅'}{data ? ' · ' + data.draft.range.title : ''}</h2>
        {data && <RangeSummary range={data.draft.range} />}</div>
      <div className="buttons">
        <button onClick={() => navigate(panel === 'captions' ? 'music' : 'captions')}>
          {panel === 'captions' ? <Music2 size={15} /> : <Captions size={15} />}
          {panel === 'captions' ? '配乐审阅' : '字幕审阅'}
        </button>
        <button onClick={close}>返回片段管理</button>
      </div>
    </div>
    {error && <p className="errorText">{error}</p>}
    {data && <ReviewContent key={id + ':' + panel} {...data} panel={panel} />}
  </section>
}

function ReviewContent({ draft, playback, panel }: { draft: ManagedClip; playback: Playback; panel: ReviewPanel }) {
  const parts = useMemo(() => segmentsOf(draft.range), [draft.range])
  const [now, setNow] = useState(parts[0].startMs)
  const [target, setTarget] = useState<PlayTarget>({ ms: now, segments: parts, autoplay: false })
  const [caption, setCaption] = useState<SavedCaptions>()
  const [music, setMusic] = useState(draft.music)
  const at = sourceToVirtual(parts, now)
  const jump = (ms: number, autoplay = false) => {
    const position = virtualToSource(parts, ms).ms
    setNow(position)
    setTarget({ ms: position, segments: parts, autoplay })
  }
  const visible = panel === 'captions' && caption?.cues.filter((line) => line.startMs <= at && line.endMs > at) || []
  return <div className="clip-review-grid">
    <div className="media-stack review-picture">
      <ClipPlayer info={playback} target={target} now={now} setTime={setNow}
        seek={(ms) => jump(sourceToVirtual(parts, ms))} clip={draft.range} ranges={[]} highlights={[]}
        focusSegments={parts} focused spacePlayback
        overlay={visible.length > 0 && <div className={'review-overlay ' + caption?.style}>
          {visible.map((line, i) => <span key={i}>{line.text}</span>)}
        </div>} />
      {draft.assetId && <small>当前以已生成成片为素材。保留其原有剪辑和时间轴。</small>}
    </div>
    {panel === 'captions'
      ? <CaptionReview key={draft.id} draft={draft} now={at} seek={jump} onCaption={setCaption} />
      : <MusicReview key={draft.id} draft={draft} now={at} seek={jump} current={music} onMusic={setMusic} />}
  </div>
}

function CaptionReview({ draft, now, seek, onCaption }: {
  draft: ManagedClip; now: number; seek: (ms: number, play?: boolean) => void; onCaption: (caption: SavedCaptions) => void
}) {
  const [reference, setReference] = useState<ClipResults['clipDraftCaptions']>()
  const [source, setSource] = useState<'original' | 'baseline'>('original')
  const [drafted, setDrafted] = useState<SavedCaptions>()
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState('')
  const { act, busy, setNotice } = useActions()
  const length = activeDuration(draft.range)
  function set(next: SavedCaptions, changed = true) {
    setDrafted(next); onCaption(next); setDirty(changed)
  }
  useEffect(() => {
    let live = true
    media('clipDraftCaptions', draft.id).then((value) => {
      if (!live) return
      setReference(value)
      set(value.saved ?? { cues: value.baseline, srt: true, burn: false, style: 'outline' }, !value.saved)
    }, (e) => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [draft.id])
  if (!drafted) return <div className="panel media-box">{error || '正在读取成片字幕与可用精校稿…'}</div>
  const update = (index: number, patch: Partial<SavedCaptions['cues'][number]>) =>
    set({ ...drafted, cues: drafted.cues.map((cue, i) => i === index ? { ...cue, ...patch } : cue) })
  function split(index: number) {
    const cue = drafted!.cues[index]
    const mid = now > cue.startMs && now < cue.endMs ? now : Math.floor((cue.startMs + cue.endMs) / 2)
    const glyphs = [...cue.text], divider = Math.ceil(glyphs.length / 2)
    const left = glyphs.slice(0, divider).join(''), right = glyphs.slice(divider).join('')
    const cues = drafted!.cues.toSpliced(index, 1, { ...cue, endMs: mid, text: left }, { ...cue, startMs: mid, text: right })
    set({ ...drafted!, cues })
  }
  return <section className="panel media-box media-stack review-editor">
    <header><h3>成片字幕</h3><small>{dirty ? '有待保存的修改' : '已保存'}</small></header>
    <div className="buttons">
      <label><input type="checkbox" checked={drafted.srt} onChange={(e) => set({ ...drafted, srt: e.target.checked })} /> 随成片导出 SRT</label>
      <label><input type="checkbox" checked={drafted.burn} onChange={(e) => set({ ...drafted, burn: e.target.checked })} /> 烧录字幕</label>
      <select aria-label="字幕样式" value={drafted.style} onChange={(e) => set({ ...drafted, style: e.target.value as SavedCaptions['style'] })}>
        <option value="outline">白字黑边</option><option value="box">白字半透明底</option>
      </select>
    </div>
    <details>
      <summary>对照原文和精校稿</summary>
      <div className="buttons">
        <button className="sm" aria-pressed={source === 'original'} onClick={() => setSource('original')}>原文</button>
        <button className="sm" aria-pressed={source === 'baseline'} onClick={() => setSource('baseline')}>
          {reference?.state === 'reviewed' ? '精校稿' : '本地成片字幕'}</button>
        {!draft.assetId && <button className="sm" disabled={busy} onClick={() => void act(async () => {
          const next = await media('clipDraftPolish', draft.id)
          setReference(next); setSource('baseline')
          setNotice(next.state === 'reviewed' ? '已更新精校对照稿' : '模型精校未应用，保留本地对照稿')
        })}>补精校参考</button>}
      </div>
      {!draft.assetId && <small>精校只提交片内文字、本机听写和关联词，结果供对照。</small>}
      <div className="review-reference">
        {reference?.[source].map((cue, i) => <button className="ghost" key={i} onClick={() => seek(cue.startMs)}>
          {preciseTime(cue.startMs)}　{cue.text}</button>)}
      </div>
    </details>
    <div className="review-cues">
      {drafted.cues.map((cue, i) => <article key={i} className={now >= cue.startMs && now < cue.endMs ? 'current' : ''}>
        <div className="buttons">
          <button className="sm ghost" aria-label={`播放第 ${i + 1} 句`} onClick={() => seek(cue.startMs, true)}><Play size={13} /></button>
          <label>起 <input aria-label={`第 ${i + 1} 句起点`} type="number" min="0" max={length / 1000} step=".01"
            value={cue.startMs / 1000} onChange={(e) => update(i, { startMs: seconds(e.target.value) })} /></label>
          <label>止 <input aria-label={`第 ${i + 1} 句终点`} type="number" min="0" max={length / 1000} step=".01"
            value={cue.endMs / 1000} onChange={(e) => update(i, { endMs: seconds(e.target.value) })} /></label>
          <button className="sm" disabled={[...cue.text].length < 2 || cue.endMs - cue.startMs < 2} onClick={() => split(i)}>拆分</button>
          <button className="sm" disabled={!drafted.cues[i + 1]} onClick={() => {
            const next = drafted.cues[i + 1]
            set({ ...drafted, cues: drafted.cues.toSpliced(i, 2, {
              ...cue, endMs: Math.max(cue.endMs, next.endMs), text: cue.text + ' ' + next.text,
            }) })
          }}>并入下一句</button>
          <button className="sm ghost" onClick={() => set({ ...drafted, cues: drafted.cues.toSpliced(i, 1) })}>移除</button>
        </div>
        <textarea aria-label={`第 ${i + 1} 句文案`} rows={2} maxLength={800} value={cue.text}
          onChange={(e) => update(i, { text: e.target.value })} />
      </article>)}
    </div>
    <div className="buttons">
      <button disabled={now + 1 >= length} onClick={() => set({ ...drafted,
        cues: [...drafted.cues, { startMs: now, endMs: Math.min(length, now + 1500), text: '' }] })}>在当前位置添加一句</button>
      <button className="primary" disabled={!dirty || busy} onClick={() => void act(async () => {
        await media('clipDraftSaveCaptions', { id: draft.id, captions: drafted })
        setDirty(false); setNotice('字幕审阅已保存')
      })}><Save size={15} />保存字幕</button>
      <button disabled={dirty || busy} onClick={() => void act(async () => {
        if (await media('clipDraftSrt', draft.id)) setNotice('已导出 SRT')
      })}>仅导出 SRT</button>
    </div>
  </section>
}

function MusicReview({ draft, now, seek, current, onMusic }: {
  draft: ManagedClip; now: number; seek: (ms: number) => void; current: ReviewedMusic | null
  onMusic: (music: ReviewedMusic | null) => void
}) {
  const [choice, setChoice] = useState(current ? 'saved' : 'none')
  const [query, setQuery] = useState('')
  const [tracks, setTracks] = useState<DraftTrack[]>([])
  const [dirty, setDirty] = useState(false)
  const [sample, setSample] = useState<{ url: string; name: string; startMs: number }>()
  const { act, busy, setNotice } = useActions()
  const duration = activeDuration(draft.range)
  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      void media('clipDraftMusicTracks', query).then((value) => { if (live) setTracks(value) }, (error) => setNotice(String(error)))
    }, 180)
    return () => { live = false; clearTimeout(timer) }
  }, [query])
  useEffect(() => {
    return () => { if (sample) URL.revokeObjectURL(sample.url) }
  }, [sample])
  const select = async (track: string | number) => {
    const result = await media('clipDraftPickMusic', { id: draft.id, track })
    setChoice(result.choice); onMusic(result.music); setSample(undefined); setDirty(true)
  }
  const input = { id: draft.id, choice, options: current ??
    { sourceMs: 0, enterMs: 0, endMs: duration, volume: 0, fadeInMs: 0, fadeOutMs: 0, duck: false } }
  const patch = (options: Partial<ReviewedMusic>) => {
    if (!current) return
    onMusic({ ...current, ...options }); setDirty(true); setSample(undefined)
  }
  return <section className="panel media-box media-stack review-editor review-music">
    <header><h3>背景音乐</h3><small>{dirty ? '有待保存的修改' : '已保存'}</small></header>
    <div className="buttons">
      <button disabled={busy} onClick={() => void act(() => select('auto'))}>AI 推荐</button>
      <button disabled={busy} onClick={() => void act(async () => {
        const file = await media('clipMusic', 'file')
        if (file) await select(file.id)
      })}>选择本地音频</button>
      <button disabled={busy || !current} onClick={() => {
        onMusic(null); setChoice('none'); setSample(undefined); setDirty(true)
      }}>取消配乐</button>
    </div>
    <label>曲库搜索<input aria-label="搜索配乐" value={query} placeholder="输入曲名或艺人" onChange={(e) => setQuery(e.target.value)} /></label>
    <select aria-label="从曲库换曲" value="" disabled={busy} onChange={(e) => { if (e.target.value) void act(() => select(e.target.value)) }}>
      <option value="">从曲库换曲</option>
      {tracks.map((track) => <option key={track.id} value={track.id}>{track.title}{track.artist ? ' · ' + track.artist : ''}</option>)}
    </select>
    {current ? <>
      <div className="media-row"><div><b>{current.name}</b><small>{current.artist || '本地音频'} · {preciseTime(current.trackMs)}</small></div>
        {current.page && <button onClick={() => void act(() => media('clipMusicReference', current.trackId))}>打开来源</button>}</div>
      {current.reason && <small>{current.reason}</small>}
      {current.notice && <small>{current.notice}</small>}
      <div className="media-form review-parameters">
        {([['sourceMs', '曲目起点', current.trackMs], ['enterMs', '成片入场', duration], ['endMs', '成片退场', duration],
          ['fadeInMs','淡入',30_000], ['fadeOutMs','淡出',30_000]] as const).map(([key, label, max]) =>
          <label key={key}>{label}（秒）<input type="number" min="0" max={max / 1000} step=".01" value={current[key] / 1000}
            onChange={(e) => patch({ [key]: seconds(e.target.value) })} /></label>)}
        <label>配乐音量 {Math.round(current.volume * 100)}%
          <input type="range" min="0" max="1" step=".01" value={current.volume} onChange={(e) => patch({ volume: Number(e.target.value) })} /></label>
      </div>
      <label><input type="checkbox" checked={current.duck} onChange={(e) => patch({ duck: e.target.checked })} /> 原声响起时压低配乐</label>
    </> : <small>保留原声。</small>}
    <div className="buttons">
      <button disabled={busy} onClick={() => void act(async () => {
        const result = await media('clipDraftMixPreview', { ...input, atMs: now })
        const bytes = Uint8Array.from(atob(result.audio), (char) => char.charCodeAt(0))
        setSample({ ...result, url: URL.createObjectURL(new Blob([bytes], { type: 'audio/mpeg' })) })
        seek(result.startMs)
      })}><Play size={15} />试听当前位置混音</button>
      <button className="primary" disabled={!dirty || busy} onClick={() => void act(async () => {
        const saved = await media('clipDraftSaveMusic', input)
        onMusic(saved.music); setChoice(saved.music ? 'saved' : 'none'); setDirty(false); setNotice('配乐计划已保存')
      })}><Save size={15} />保存配乐</button>
    </div>
    {sample && <div className="review-sample"><small>{sample.name} · 成片 {preciseTime(sample.startMs)} 起</small>
      <audio controls src={sample.url} aria-label="配乐与原声混音" /></div>}
    <small>使用 AI 推荐时，会把片内字幕和候选曲目交给已配置的模型。</small>
  </section>
}
