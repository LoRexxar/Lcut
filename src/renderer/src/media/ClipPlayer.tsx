import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Pause, Play, RotateCcw, RotateCw, Star } from 'lucide-react'
import { segmentsOf, type Segment, type Interval, type Playback } from '../../../shared/ipc/clips'
import { time } from './common'
import { streamPlayback } from './remux'

export const preciseTime = (ms: number) => time(ms) + '.' + String(Math.floor(ms) % 1000).padStart(3, '0')
export type PlayTarget = { ms: number; autoplay?: boolean; segments?: Segment[] }
type Props = {
  info: Playback
  target: PlayTarget
  now: number
  setTime: (ms: number) => void
  seek: (ms: number) => void
  clip: Interval
  highlights: Interval[]
  ranges: Interval[]
  spacePlayback?: boolean
  onFavorite?: () => void
  mark?: (edge: 'startMs' | 'endMs') => void
}

export function ClipPlayer({ info, target, now, setTime, seek, clip, ranges, highlights, mark, spacePlayback, onFavorite }: Props) {
  const ref = useRef<HTMLVideoElement>(null),
    resume = useRef(false)
  const [playing, setPlaying] = useState(false),
    [rate, setRate] = useState(1),
    [drag, setDrag] = useState<number>(),
    [error, setError] = useState('')
  const [step, setStep] = useState<{ owner: PlayTarget; index: number; ms: number; autoplay: boolean }>()
  const current = step?.owner === target ? step : undefined
  const index = current?.index ?? 0
  const parts = target.segments
  const positionMs = current?.ms ?? parts?.[0]?.startMs ?? target.ms
  const finished = useRef(false)
  const lastRate = useRef(rate)
  useEffect(() => {
    const video = ref.current
    return () => {
      if (video) {
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
    }
  }, [])
  useEffect(() => {
    lastRate.current = rate
    if (ref.current) ref.current.playbackRate = rate
  }, [rate])
  useEffect(() => {
    const v = ref.current
    if (!v || !info.url) return
    const start = Math.min(positionMs / 1000, Math.max(0, (info.durationMs - 1) / 1000))
    const controller = new AbortController()
    setError('')
    finished.current = false
    const autoplay = current?.autoplay ?? target.autoplay ?? resume.current
    v.pause()
    const ready = () => {
      if (controller.signal.aborted) return
      v.playbackRate = lastRate.current
      if (autoplay) void v.play().catch((e) => {
        if (!controller.signal.aborted && e.name !== 'AbortError') setError(String(e))
      })
    }
    if (info.remux) {
      void streamPlayback(v, info, start, controller.signal, ready).catch((e) => {
        if (!controller.signal.aborted) {
          setError(String(e))
          controller.abort()
        }
      })
    } else {
      const position = () => {
        if (v.currentTime === start && !v.seeking) ready()
        else {
          v.addEventListener('seeked', ready, { once: true, signal: controller.signal })
          v.currentTime = start
        }
      }
      if (v.src !== info.url) {
        v.addEventListener('loadedmetadata', position, { once: true, signal: controller.signal })
        v.src = info.url
      } else if (v.readyState) position()
      else v.addEventListener('loadedmetadata', position, { once: true, signal: controller.signal })
    }
    return () => {
      resume.current = !v.paused
      controller.abort()
      if (info.remux) {
        v.removeAttribute('src')
        v.load()
      }
    }
  }, [info, target, current])
  useEffect(() => {
    const video = ref.current
    const part = parts?.[index]
    if (!video || !part) return
    let timer: ReturnType<typeof setTimeout>
    let advanced = false
    const check = () => {
      clearTimeout(timer)
      if (advanced || video.seeking || (video.paused && !video.ended)) return
      const left = part.endMs - video.currentTime * 1000
      if (left > 8 && !video.ended) {
        timer = setTimeout(check, Math.max(16, left / video.playbackRate))
      } else {
        advanced = true
        video.pause()
        const next = parts?.[index + 1]
        if (next) setStep({ owner: target, index: index + 1, ms: next.startMs, autoplay: true })
        else {
          finished.current = true
          video.currentTime = part.endMs / 1000
        }
      }
    }
    const events = ['playing', 'timeupdate', 'ratechange', 'ended']
    events.forEach((e) => video.addEventListener(e, check))
    return () => {
      clearTimeout(timer)
      events.forEach((e) => video.removeEventListener(e, check))
    }
  }, [info, target, current, parts, index])
  const toggle = () => {
    const video = ref.current
    if (!video) return
    if (!video.paused) video.pause()
    else if (finished.current && parts?.length) {
      setStep({ owner: target, index: 0, ms: parts[0].startMs, autoplay: true })
    } else void video.play().catch((error) => setError(String(error)))
  }
  useEffect(() => {
    if (!spacePlayback || !info.url) return
    const onKey = (event: KeyboardEvent) => {
      const focused = document.activeElement as HTMLElement | null
      if (event.code !== 'Space' || event.repeat || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
          focused?.isContentEditable || focused?.closest('input, textarea, select, [role="menu"]')) return
      event.preventDefault()
      toggle()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [spacePlayback, info.url, parts, target])
  const jump = (n: number) => {
    const ms = Math.min(info.durationMs, Math.max(0, n))
    const at = parts?.findIndex((s) => s.startMs <= ms && ms < s.endMs) ?? -1
    if (at >= 0) setStep({ owner: target, index: at, ms, autoplay: !ref.current?.paused })
    else seek(ms)
  }
  const marker = (r: Interval, i: number, kind: 'range' | 'highlight' | 'selection') => segmentsOf(r).map((part, j) => (
    <i
      key={kind + i + '-' + j}
      className={kind}
      title={(kind === 'highlight' ? '高光 · ' : '') + r.title}
      style={{
        left: (part.startMs / info.durationMs) * 100 + '%',
        width: (Math.max(0, part.endMs - part.startMs) / info.durationMs) * 100 + '%',
      }}
    />
  ))
  return (
    <section className="panel clip-player">
      <div className="screen">
        {info.url ? (
          <video
            ref={ref}
            playsInline
            preload="metadata"
            aria-label="录像预览"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => {
              const ms = Math.round(e.currentTarget.currentTime * 1000)
              setTime(ms)
            }}
            onError={(e) => {
              if (e.currentTarget.error) setError('无法播放此视频：' + e.currentTarget.error.message)
            }}
          />
        ) : (
          <p>原片离线 · 恢复本地副本后即可播放与提取</p>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="transport">
        <strong>{preciseTime(drag ?? now)}</strong>
        <small> / {time(info.durationMs)}</small>
        <div className="clip-track">
          {highlights.map((h, i) => marker(h, i, 'highlight'))}
          {ranges.map((r, i) => marker(r, i, 'range'))}
          {marker(clip, -1, 'selection')}
        </div>
        <input
          type="range"
          className="scrub"
          style={{ '--played': ((drag ?? now) / info.durationMs) * 100 + '%' } as CSSProperties}
          aria-label="播放位置"
          min={0}
          max={info.durationMs}
          step={1}
          value={drag ?? now}
          onChange={(e) => setDrag(Number(e.target.value))}
          onPointerUp={(e) => {
            jump(Number(e.currentTarget.value))
            setDrag(undefined)
          }}
          onKeyUp={(e) => {
            jump(Number(e.currentTarget.value))
            setDrag(undefined)
          }}
          disabled={!info.url}
        />
        <div className="transport-actions">
          <div className="buttons transport-playback">
          <button
            disabled={!info.url}
            aria-label={playing ? '暂停' : '播放'}
            onClick={toggle}
          >
            {playing ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <button disabled={!info.url} aria-label="后退5秒" onClick={() => jump(now - 5000)}>
            <RotateCcw size={14} /> 5s
          </button>
          <button disabled={!info.url} aria-label="前进5秒" onClick={() => jump(now + 5000)}>
            <RotateCw size={14} /> 5s
          </button>
          <select aria-label="播放倍速" value={rate} onChange={(e) => setRate(+e.target.value)}>
            {[0.5, 1, 1.25, 1.5, 2].map((n) => (
              <option value={n} key={n}>
                {n}×
              </option>
            ))}
          </select>
          </div>
          {(mark || onFavorite) && <div className="buttons transport-edit">
          {mark && <>
            <button onClick={() => mark('startMs')}>设入点</button>
            <button onClick={() => mark('endMs')}>设出点</button>
          </>}
          {onFavorite && <button onClick={onFavorite}><Star size={14} /> 收藏当前字幕</button>}
          </div>}
        </div>
      </div>
    </section>
  )
}
