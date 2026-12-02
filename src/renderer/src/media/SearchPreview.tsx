import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, AudioLines, X } from 'lucide-react'
import { Pill, Segments } from '../ui'
import type { Playback } from '../../../shared/ipc/clips'
import type { SearchHit, Waveform as AudioEnvelope } from '../../../shared/ipc/media'
import { ClipPlayer } from './ClipPlayer'
import { Waveform, waveformRegions, type WaveMode } from './Waveform'
import { media, time, useActions } from './common'

export function SearchPreview({
  hit, close, viewClip,
}: { hit: SearchHit; close: () => void; viewClip: (id: number, ms: number) => void }) {
  const [info, setInfo] = useState<Playback>()
  const [data, setData] = useState<AudioEnvelope>()
  const [error, setError] = useState('')
  const [waveError, setWaveError] = useState('')
  const [now, setNow] = useState(hit.cue.startMs)
  const current = useRef(now)
  const [target, setTarget] = useState({ ms: hit.cue.startMs })
  const [threshold, setThreshold] = useState(-35)
  const [thresholdInput, setThresholdInput] = useState('-35')
  const [filterThreshold, setFilterThreshold] = useState(-35)
  const [denoise, setDenoise] = useState(false)
  const [mode, setMode] = useState<WaveMode>('all')
  const { busy, act, setNotice } = useActions()
  const { recordingId, cue } = hit
  const root = useRef<HTMLElement>(null)

  const seek = (ms: number) => {
    current.current = ms
    setNow(ms)
    setTarget({ ms })
  }
  useEffect(() => {
    let live = true
    media('playback', recordingId).then(
      (value) => { if (live) setInfo(value) },
      (e) => { if (live) setError(String(e)) },
    )
    media('waveform', recordingId).then(
      (value) => { if (live) setData(value) },
      (e) => { if (live) setWaveError(String(e)) },
    )
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    return () => { live = false }
  }, [recordingId])
  useEffect(() => {
    seek(cue.startMs)
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [cue.id])
  useEffect(() => {
    if (!denoise || filterThreshold === threshold) return
    const timer = setTimeout(() => {
      seek(current.current)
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
  const regions = useMemo(() => data ? waveformRegions(data.rms, threshold) : [], [data, threshold])
  const voice = regions.filter((region) => region.voice)
  const percent = data ? Math.round(100 * voice.reduce((n, r) => n + r.until - r.from, 0) / data.rms.length) : 0
  const regionTime = (bucket: number) => data ? Math.round(bucket * data.durationMs / data.rms.length) : 0
  const next = (speaking: boolean) =>
    regions.find((region) => region.voice === speaking && regionTime(region.from) > now + 5)
  function changeThreshold(value: number) {
    const db = Math.round(Math.max(-60, Math.min(-5, value)))
    setThreshold(db)
    setThresholdInput(String(db))
  }

  return (
    <section className="panel media-box media-stack search-preview" ref={root}>
      <div className="media-row">
        <div><small>搜索命中预览</small><h2>{hit.title}</h2></div>
        <div className="buttons">
          <button onClick={() => seek(cue.startMs)}>回到命中 · {time(cue.startMs)}</button>
          <button className="primary" onClick={() => viewClip(recordingId, now)}>打开片段提取工作台 <ArrowUpRight size={14} /></button>
          <button className="icon ghost" aria-label="关闭预览" onClick={close}><X size={16} /></button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="preview-columns">
        {playback ? <ClipPlayer info={playback} target={target} now={now}
          setTime={(ms) => { current.current = ms; setNow(ms) }} seek={seek}
          clip={{ title: cue.text, startMs: cue.startMs, endMs: cue.endMs }} ranges={[]} highlights={[]}
          spacePlayback /> : !error && <p role="status">正在读取播放源…</p>}
        <aside className="preview-context">
          <Pill tone="info">{time(cue.startMs)} — {time(cue.endMs)}</Pill>
          <blockquote>{cue.text}</blockquote>
          <small><kbd>Space</kbd> 播放 / 暂停</small>
          {!info?.url && hit.syncStatus === 'nas_only' && <button disabled={busy} onClick={() => void act(async () =>
            setNotice('拉取任务 #' + (await media('pull', recordingId)) + '，完成后重新打开预览'),
          )}>拉取到本地缓存</button>}
        </aside>
      </div>
      <section className="preview-wave">
        <div className="media-row">
          <h3><AudioLines size={17} /> 音量波形</h3>
          <label className="preview-noise">
            <input type="checkbox" role="switch" checked={denoise} disabled={!info?.url}
              onChange={(e) => {
                seek(current.current)
                setFilterThreshold(threshold)
                setDenoise(e.target.checked)
              }} /> 智能去背景音
          </label>
        </div>
        <div className="waveform-tools">
          <label>分贝阈值
            <input type="range" min={-60} max={-5} step={1} value={threshold} onChange={(e) => changeThreshold(+e.target.value)} />
          </label>
          <label className="waveform-value">
            <input type="number" min={-60} max={-5} step={1} aria-label="精确分贝阈值"
              value={thresholdInput} onChange={(e) => {
                setThresholdInput(e.target.value)
                const db = Number(e.target.value)
                if (db >= -60 && db <= -5) setThreshold(db)
              }}
              onBlur={() => changeThreshold(thresholdInput ? Number(thresholdInput) : threshold)} /> dBFS
          </label>
          <Segments label="波形筛选" value={mode} change={setMode}
            choices={[[ 'all', '全部波形' ], ['voice', '高亮说话区'], ['background', '筛选背景音区']]} />
        </div>
        {data ? <>
          <Waveform data={data} threshold={threshold} mode={mode} now={now} start={cue.startMs} end={cue.endMs} seek={seek} />
          <div className="media-row">
            <small>说话区 {voice.length} 段 · {percent}%　背景音 / 静音 {regions.length - voice.length} 段 · {100 - percent}%</small>
            <div className="buttons">
              {([true, false] as const).map((speaking) => {
                const region = next(speaking)
                return <button className="sm" key={String(speaking)} disabled={!region || !info?.url}
                  onClick={() => region && seek(regionTime(region.from))}>{speaking ? '下一段说话' : '下一段背景音'}</button>
              })}
            </div>
          </div>
        </> : <p role={waveError ? 'alert' : 'status'}>{waveError || '正在分析音轨，首次分析需要读取完整音轨…'}</p>}
        <div className="media-row">
          <small>橙线是分贝阈值。智能去背景音会处理预览音轨，保留原片。</small>
          <button className="sm" disabled={busy || !info?.url} onClick={() => void act(async () => {
            const { defaultAsr } = await media('aiSettings', undefined)
            const id = await media('asr', { id: recordingId, engine: defaultAsr, denoise: { enabled: true, thresholdDb: threshold } })
            setNotice('已安排去背景音转写 · 任务 #' + id)
          })}>开启智能去背景音重跑字幕</button>
        </div>
      </section>
    </section>
  )
}
