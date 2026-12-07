import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, ScanLine, X } from 'lucide-react'
import { Pill } from '../ui'
import type { Playback } from '../../../shared/ipc/clips'
import type { Cue, SearchHit } from '../../../shared/ipc/media'
import { ClipPlayer, type PlayTarget } from './ClipPlayer'
import { AudioWaveformPanel, useAudioPreview } from './AudioWaveformPanel'
import { waveRangeLabel, waveTime } from './Waveform'
import { cuesInWaveRange, type WaveRange } from './waveRange'
import { media, time, useActions } from './common'

export function SearchPreview({
  hit, close, viewClip, autoplay,
}: { hit: SearchHit; autoplay: boolean; close: () => void; viewClip: (id: number, ms: number, endMs?: number) => void }) {
  const [info, setInfo] = useState<Playback>()
  const [error, setError] = useState('')
  const [transcript, setTranscript] = useState<Cue[]>()
  const [transcriptError, setTranscriptError] = useState('')
  const [waveRange, setWaveRange] = useState<WaveRange | null>(null)
  const rangeCues = useMemo(() => waveRange && transcript ? cuesInWaveRange(transcript, waveRange) : [], [waveRange, transcript])
  const [now, setNow] = useState(hit.cue.startMs)
  const [target, setTarget] = useState<PlayTarget>({ ms: hit.cue.startMs, autoplay })
  const { busy, act, setNotice } = useActions()
  const { recordingId, cue } = hit
  const root = useRef<HTMLElement>(null)

  const seek = (ms: number, play?: boolean) => {
    setNow(ms)
    setTarget({ ms, autoplay: play })
  }
  const audio = useAudioPreview(info, () => seek(now))
  const { playback } = audio
  useEffect(() => {
    let live = true
    media('playback', recordingId).then(
      (value) => { if (live) setInfo(value) },
      (e) => { if (live) setError(String(e)) },
    )
    media('transcript', recordingId).then(
      (cues) => { if (live) setTranscript(cues) },
      (e) => { if (live) setTranscriptError(String(e)) },
    )
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    return () => { live = false }
  }, [recordingId])
  useEffect(() => {
    seek(cue.startMs, autoplay)
    setWaveRange(null)
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [hit])
  return (
    <section className="panel media-box media-stack search-preview" ref={root}>
      <div className="media-row">
        <div><small>搜索命中预览</small><h2>{hit.title}</h2></div>
        <div className="buttons">
          <button onClick={() => seek(cue.startMs, autoplay)}>回到命中 · {time(cue.startMs)}</button>
          <button className="primary" onClick={() => viewClip(recordingId, now)}>打开片段提取工作台 <ArrowUpRight size={14} /></button>
          <button className="icon ghost" aria-label="关闭预览" onClick={close}><X size={16} /></button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="preview-columns">
        {playback ? <ClipPlayer info={playback} target={target} now={now}
          setTime={setNow} seek={seek}
          clip={{ title: cue.text, startMs: cue.startMs, endMs: cue.endMs }} ranges={[]} highlights={[]}
          spacePlayback /> : !error && <p role="status">正在读取播放源…</p>}
        <aside className={'preview-context' + (waveRange ? ' preview-range' : '')}>
          {waveRange ? <>
            <div className="wave-cue-title" role="status">
              <ScanLine size={15} aria-hidden="true" />
              <h3>框选区间字幕</h3><time>{waveRangeLabel(waveRange)}</time>
              {transcript && <small>共 {rangeCues.length} 句</small>}
            </div>
            <div className="preview-range-list" key={waveRangeLabel(waveRange)} role="region" aria-label="框选区间内的台词" tabIndex={0}>
              {rangeCues.map((row) => <button key={row.id} className="cue-jump" onClick={() => seek(row.startMs, autoplay)}>
                <time>{waveTime(row.startMs)}</time><span>{row.text}</span>
              </button>)}
              {!rangeCues.length && <p role={transcriptError ? 'alert' : 'status'}>
                {transcriptError || (transcript ? '该框选区间内暂无字幕' : '正在读取录像字幕…')}
              </p>}
            </div>
            <div className="buttons">
              <button className="sm primary" onClick={() => viewClip(recordingId, waveRange.startMs, waveRange.endMs)}>
                以此区间打开片段提取 <ArrowUpRight size={13} />
              </button>
              <button className="sm ghost" onClick={() => setWaveRange(null)}>清除框选</button>
            </div>
          </> : <>
            <Pill tone="info">{time(cue.startMs)} — {time(cue.endMs)}</Pill>
            <blockquote>{cue.text}</blockquote>
            <small><kbd>Space</kbd> 播放 / 暂停</small>
          </>}
          {!info?.url && hit.syncStatus === 'nas_only' && <button disabled={busy} onClick={() => void act(async () =>
            setNotice('拉取任务 #' + (await media('pull', recordingId)) + '，完成后重新打开预览'),
          )}>拉取到本地缓存</button>}
        </aside>
      </div>
      <AudioWaveformPanel recordingId={recordingId} now={now} seek={seek} audio={audio}
        range={waveRange} onRangeChange={setWaveRange}
        marks={[{ startMs: cue.startMs, endMs: cue.endMs, kind: 'selection' }]} />
    </section>
  )
}
