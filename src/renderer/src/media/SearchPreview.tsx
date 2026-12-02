import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, X } from 'lucide-react'
import { Pill } from '../ui'
import type { Playback } from '../../../shared/ipc/clips'
import type { SearchHit } from '../../../shared/ipc/media'
import { ClipPlayer } from './ClipPlayer'
import { AudioWaveformPanel, useAudioPreview } from './AudioWaveformPanel'
import { media, time, useActions } from './common'

export function SearchPreview({
  hit, close, viewClip,
}: { hit: SearchHit; close: () => void; viewClip: (id: number, ms: number) => void }) {
  const [info, setInfo] = useState<Playback>()
  const [error, setError] = useState('')
  const [now, setNow] = useState(hit.cue.startMs)
  const [target, setTarget] = useState({ ms: hit.cue.startMs })
  const { busy, act, setNotice } = useActions()
  const { recordingId, cue } = hit
  const root = useRef<HTMLElement>(null)

  const seek = (ms: number) => {
    setNow(ms)
    setTarget({ ms })
  }
  const audio = useAudioPreview(info, () => seek(now))
  const { playback } = audio
  useEffect(() => {
    let live = true
    media('playback', recordingId).then(
      (value) => { if (live) setInfo(value) },
      (e) => { if (live) setError(String(e)) },
    )
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    return () => { live = false }
  }, [recordingId])
  useEffect(() => {
    seek(cue.startMs)
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [cue.id])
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
          setTime={setNow} seek={seek}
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
      <AudioWaveformPanel recordingId={recordingId} now={now} seek={seek} audio={audio}
        marks={[{ startMs: cue.startMs, endMs: cue.endMs, kind: 'selection' }]} />
    </section>
  )
}
