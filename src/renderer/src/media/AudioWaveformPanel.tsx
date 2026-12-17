import { useEffect, useEffectEvent, useMemo, useState } from 'react'
import { AudioLines, ChevronDown, ChevronUp, X } from 'lucide-react'
import { Segments } from '../ui'
import { segmentsOf, type Playback, type Segment } from '../../../shared/ipc/clips'
import type { Waveform as Envelope } from '../../../shared/ipc/media'
import { Waveform, waveformRegions, type WaveMark, type WaveMode } from './Waveform'
import { media, useActions } from './common'
import type { WaveRange } from './waveRange'
import { focusTimeline, sliceWaveformForSegments, sourceToVirtual, splitFocusRange, virtualToSource } from './focusTimeline'

export function useAudioPreview(info: Playback | undefined, resumeAtCurrent: () => void) {
  const [threshold, setThreshold] = useState(-35)
  const [filterThreshold, setFilterThreshold] = useState(-35)
  const [denoise, setDenoise] = useState(false)
  const resume = useEffectEvent(resumeAtCurrent)
  useEffect(() => {
    if (!denoise || filterThreshold === threshold) return
    const timer = setTimeout(() => {
      resume()
      setFilterThreshold(threshold)
    }, 300)
    return () => clearTimeout(timer)
  }, [threshold, denoise, filterThreshold])
  const playback = useMemo(() => {
    if (!info?.url || !denoise) return info
    const url = new URL(info.url)
    url.searchParams.set('denoise', String(filterThreshold))
    return { ...info, url: url.toString(), remux: true, audioCodec: info.audioCodec && 'aac' }
  }, [info, denoise, filterThreshold])
  return {
    playback, threshold, denoise, setThreshold,
    toggleDenoise(on: boolean) {
      resumeAtCurrent()
      setFilterThreshold(threshold)
      setDenoise(on)
    },
  }
}

export function AudioWaveformPanel({ recordingId, now, marks, seek, audio, range, onRangeChange, compact = false, onSelectVoice, focusSegments }: {
  recordingId: number
  now: number
  marks: WaveMark[]
  seek: (ms: number) => void
  audio: ReturnType<typeof useAudioPreview>
  range: WaveRange | null
  onRangeChange: (range: WaveRange | null) => void
  compact?: boolean
  onSelectVoice?: (startMs: number, endMs: number) => void
  focusSegments?: Segment[]
}) {
  const [data, setData] = useState<Envelope>()
  const [error, setError] = useState('')
  const [open, setOpen] = useState(true)
  const [mode, setMode] = useState<WaveMode>('all')
  const [thresholdInput, setThresholdInput] = useState(String(audio.threshold))
  const { busy, act, setNotice } = useActions()
  const url = audio.playback?.url
  // 降噪开关只更改试听流。分析与缓存始终来自原始音轨。
  const online = Boolean(url)
  const clearRange = useEffectEvent(() => onRangeChange(null))
  const hasRange = Boolean(range)
  useEffect(() => {
    if (!hasRange) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.activeElement?.closest('[role="menu"]')) clearRange()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [hasRange])
  useEffect(() => {
    if (!online) return
    let live = true
    setError('')
    media('waveform', recordingId).then(
      (value) => { if (live) setData(value) },
      (e) => { if (live) setError(String(e)) },
    )
    return () => { live = false }
  }, [recordingId, online])

  const { threshold, setThreshold } = audio
  const focus = useMemo(() => focusSegments?.length ? focusTimeline(focusSegments) : undefined, [focusSegments])
  const sliced = useMemo(() => data && focusSegments?.length ? sliceWaveformForSegments(data, focusSegments) : undefined, [data, focusSegments])
  const shown = sliced?.envelope ?? data
  const duration = shown?.durationMs ?? 0
  const virtualNow = focus ? sourceToVirtual(focus, now) : now
  const buckets = shown?.rms.length || 1
  const timeAt = (bucket: number) => Math.round(bucket * duration / buckets)
  const sourceMs = (ms: number) => focus ? virtualToSource(focus, ms).ms : ms
  const seekAt = (ms: number) => seek(sourceMs(ms))
  const regions = useMemo(() => shown ? waveformRegions(shown.rms, threshold) : [], [shown, threshold])
  const voice = regions.filter((r) => r.voice)
  const percent = Math.round(100 * voice.reduce((n, r) => n + r.until - r.from, 0) / buckets)
  const jumpVoice = voice.find((r) => timeAt(r.from) > virtualNow + 5)
  const jumpBackground = regions.find((r) => !r.voice && timeAt(r.from) > virtualNow + 5)
  const currentVoice = voice.find((r) => timeAt(r.until) > virtualNow)
  const project = <T extends Segment>(item: T) => focus ? focus.parts.flatMap((part) => {
    const start = Math.max(part.startMs, item.startMs), end = Math.min(part.endMs, item.endMs)
    const offset = part.virtualStartMs - part.startMs
    return end > start ? [{ ...item, startMs: start + offset, endMs: end + offset }] : []
  }) : [item]
  const projectedRange = range && segmentsOf(range).flatMap(project)
  const displayedRange = projectedRange?.length ? { startMs: projectedRange[0].startMs, endMs: projectedRange.at(-1)!.endMs } : null
  const selectRange = (picked: WaveRange) => {
    if (!focus) { onRangeChange(picked); return }
    const segments = splitFocusRange(focus, picked.startMs, picked.endMs)
    if (segments.length) onRangeChange({ startMs: segments[0].startMs, endMs: segments.at(-1)!.endMs, segments })
  }
  const changeThreshold = (value: number) => {
    const db = Math.round(Math.max(-60, Math.min(-5, value)))
    setThreshold(db)
    setThresholdInput(String(db))
  }

  return <section className={'audio-waveform' + (compact ? ' compact' : '')} aria-label="音量波形与分贝筛选">
    <header className="wave-panel-head">
      <h3><AudioLines size={16} /> 音量波形</h3>
      {open && <div className="waveform-tools">
        <div className="waveform-gain">
          <label>分贝阈值
            <input type="range" aria-label="分贝阈值" min={-60} max={-5} step={1} value={threshold}
              onChange={(event) => changeThreshold(+event.target.value)} />
          </label>
          <label className="waveform-value">
            <input type="number" min={-60} max={-5} step={1} aria-label="精确分贝阈值"
              value={thresholdInput} onChange={(event) => {
                const value = event.target.value
                setThresholdInput(value)
                if (Number.isInteger(+value) && +value >= -60 && +value <= -5) setThreshold(+value)
              }}
              onBlur={() => changeThreshold(thresholdInput ? +thresholdInput : threshold)} /> dBFS
          </label>
        </div>
        <Segments label="波形筛选" value={mode} change={setMode}
          choices={[[ 'all', '全部波形' ], ['voice', '高亮说话区'], ['background', '筛选背景音区']]} />
      </div>}
      <div className="buttons">
        {range && <button className="waveform-clear sm ghost" onClick={() => onRangeChange(null)}>
          <X size={13} /> 清除框选
        </button>}
        <label className="preview-noise">
          <input type="checkbox" role="switch" checked={audio.denoise} disabled={!online || !audio.playback?.audioCodec}
            onChange={(event) => audio.toggleDenoise(event.target.checked)} /> 智能去背景音
        </label>
        {compact && <button className="icon sm ghost" aria-label={open ? '折叠音量波形' : '展开音量波形'} aria-expanded={open}
          onClick={() => setOpen(!open)}>{open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</button>}
      </div>
    </header>
    {open && <>
      {shown && online ? (
        <Waveform data={shown} threshold={threshold} mode={mode} now={virtualNow} marks={marks.flatMap(project)} seek={seekAt}
          range={displayedRange} onRangeChange={selectRange} breaks={sliced?.breaks}
          sourceAt={focus ? sourceMs : undefined} axisStartMs={focus?.parts.length === 1 ? focus.parts[0].startMs : 0} />
      ) : <p role={error ? 'alert' : 'status'} className="waveform-placeholder">
        {!online ? '连接原片后可查看音量波形' : error || '正在分析原始音轨，完成后会缓存波形'}
      </p>}
      <footer className="wave-panel-footer">
        {data && online && <div className="waveform-caption">
          <span><i className="wave-dot voice" /> 说话 {voice.length} 段 · {percent}%</span>
          <span><i className="wave-dot ambient" /> 背景 / 静音 {regions.length - voice.length} 段 · {100 - percent}%</span>
        </div>}
        <div className="waveform-actions buttons">
          <button className="sm" disabled={!online || !jumpVoice}
            onClick={() => jumpVoice && seekAt(timeAt(jumpVoice.from))}>下一段说话</button>
          <button className="sm" disabled={!online || !jumpBackground}
            onClick={() => jumpBackground && seekAt(timeAt(jumpBackground.from))}>下一段背景音</button>
          {onSelectVoice && <button className="sm wave-select" disabled={!online || !currentVoice}
            onClick={() => {
              if (!currentVoice) return
              const start = timeAt(currentVoice.from), end = timeAt(currentVoice.until)
              const part = focus ? splitFocusRange(focus, start, end).find((item) => item.endMs > now) : { startMs: start, endMs: end }
              if (part) onSelectVoice(part.startMs, part.endMs)
            }}>当前说话段设为区间</button>}
          <button className="sm ghost" disabled={busy || !online || !audio.playback?.audioCodec}
            onClick={() => void act(async () => {
              const job = await media('asr', { id: recordingId, denoise: { enabled: true, thresholdDb: threshold } })
              setNotice('已安排降噪转写 · 任务 #' + job)
            })}>降噪重跑字幕</button>
        </div>
      </footer>
    </>}
  </section>
}
