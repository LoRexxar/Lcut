import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { Waveform as Envelope } from '../../../shared/ipc/media'
import { time } from './common'
import './waveform.css'

export type WaveMode = 'all' | 'voice' | 'background'
export type WaveMark = { startMs: number; endMs: number; kind: 'selection' | 'queued' | 'highlight' | 'favorite' }
const guides = [-20, -40, -60]
const baselineY = 94
const laneY = (db: number) => baselineY - (baselineY - 8) * Math.max(0, 1 + db / 70)

export function waveformRegions(rms: number[], threshold: number) {
  const regions: { from: number; until: number; voice: boolean }[] = []
  for (const [i, level] of rms.entries()) {
    const voice = level >= threshold
    const last = regions.at(-1)
    if (last?.voice === voice) last.until = i + 1
    else regions.push({ from: i, until: i + 1, voice })
  }
  return regions
}

export function Waveform({ data, threshold, mode, now, marks, seek, realtime }: {
  data: Envelope
  threshold: number
  mode: WaveMode
  now: number
  marks: WaveMark[]
  seek: (ms: number) => void
  realtime: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark')
  const [hover, setHover] = useState<number>()
  const [drag, setDrag] = useState<number>()
  const lastScrub = useRef(0)
  useEffect(() => {
    const el = canvas.current!
    const size = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setBox({ width, height })
    })
    const theme = new MutationObserver(() => setDark(document.documentElement.dataset.theme === 'dark'))
    size.observe(el)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => { size.disconnect(); theme.disconnect() }
  }, [])
  useEffect(() => {
    const { width, height } = box
    if (!width || !height) return
    const el = canvas.current!
    const ctx = el.getContext('2d')!
    const pixel = devicePixelRatio
    el.width = Math.round(width * pixel)
    el.height = Math.round(height * pixel)
    ctx.scale(el.width / width, el.height / height)
    const baseline = height * baselineY / 100
    const gradient = (tip: string, base: string) => {
      const fill = ctx.createLinearGradient(0, height * laneY(0) / 100, 0, baseline)
      fill.addColorStop(0, tip)
      fill.addColorStop(1, base)
      return fill
    }
    const speech = gradient(dark ? '#72dcf3' : '#20a8dc', dark ? '#a48cff' : '#6856dc')
    const ambient = gradient(dark ? '#9bb1ca' : '#8faeca', dark ? '#647592' : '#8798b2')
    const speechPeak = gradient(dark ? '#77c8fd56' : '#3eaade41', dark ? '#ac9aff32' : '#8472eb26')
    const ambientPeak = gradient(dark ? '#a6bdd845' : '#91acc748', dark ? '#859ab829' : '#9eb0c42d')
    const bars = Math.min(data.rms.length, Math.max(1, Math.floor(width / 2.6)))
    const step = width / bars
    const bar = Math.min(5, step * .68)
    const draw = (x: number, db: number, padding: number) => {
      const top = height * laneY(db) / 100
      const h = baseline - top
      if (h <= 0) return
      const w = bar + padding
      const r = Math.min(w / 2, h)
      ctx.beginPath()
      ctx.roundRect(x - padding / 2, top, w, h, [r, r, 0, 0])
      ctx.fill()
    }
    for (let i = 0; i < bars; i++) {
      const first = Math.floor(i * data.rms.length / bars)
      const end = Math.floor((i + 1) * data.rms.length / bars)
      let rms = -90, peak = -90, audible = false
      for (let n = first; n < end; n++) {
        const voice = data.rms[n] >= threshold
        if (mode === 'background' && voice) continue
        audible = true
        rms = Math.max(rms, data.rms[n])
        peak = Math.max(peak, data.peak[n])
      }
      if (!audible) continue
      const voice = rms >= threshold
      const dim = mode === 'voice' && !voice
      ctx.globalAlpha = dim ? .37 : 1
      ctx.fillStyle = voice ? speechPeak : ambientPeak
      draw(i * step + (step - bar) / 2, peak, .7)
      ctx.fillStyle = voice ? speech : ambient
      draw(i * step + (step - bar) / 2, rms, 0)
    }
  }, [box, data, threshold, mode, dark])

  const fraction = (ms: number) => Math.max(0, Math.min(1, ms / data.durationMs))
  const position = (event: PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return Math.round(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * data.durationMs)
  }
  return <div className="waveform-view">
    <div className="waveform-scale" aria-hidden="true">
      {guides.map((db) => <small key={db} style={{ top: laneY(db) + '%' }}>{db}</small>)}
      <small className="waveform-unit">dBFS</small>
    </div>
    <div className="waveform-plot">
      <div className="waveform-guides" aria-hidden="true">
        <i className="waveform-baseline" style={{ top: baselineY + '%' }} />
        {guides.map((db) => <i key={db} style={{ top: laneY(db) + '%' }} />)}
        {[.25, .5, .75].map((x) => <i className="waveform-tick" key={x} style={{ left: x * 100 + '%' }} />)}
        {marks.filter((mark) => mark.endMs > mark.startMs).map(({startMs, endMs, kind}, i) => (
          <span key={i} className={'waveform-mark ' + kind}
            style={{ left: fraction(startMs) * 100 + '%', width: (fraction(endMs) - fraction(startMs)) * 100 + '%' }} />
        ))}
      </div>
      <canvas ref={canvas} tabIndex={0} role="slider" aria-label="音量波形播放位置"
        aria-valuemin={0} aria-valuemax={data.durationMs} aria-valuenow={Math.round(fraction(now) * data.durationMs)}
        aria-valuetext={time(now)}
        onKeyDown={(event) => {
          const next = { ArrowLeft: now - 1000, ArrowRight: now + 1000, Home: 0, End: data.durationMs }[event.key]
          if (next === undefined) return
          event.preventDefault()
          seek(Math.round(fraction(next) * data.durationMs))
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          const ms = position(event)
          setDrag(ms)
          if (realtime) { seek(ms); lastScrub.current = performance.now() }
        }}
        onPointerMove={(event) => {
          const ms = position(event)
          setHover(ms)
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          setDrag(ms)
          if (realtime && performance.now() - lastScrub.current > 55) {
            seek(ms)
            lastScrub.current = performance.now()
          }
        }}
        onPointerUp={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          seek(position(event))
          setDrag(undefined)
        }}
        onPointerCancel={() => setDrag(undefined)}
        onPointerLeave={() => setHover(undefined)}
      />
      <div className="waveform-threshold" style={{ top: laneY(threshold) + '%' }} aria-hidden="true">
        <span>{threshold} dB</span>
      </div>
      <i className="waveform-head" style={{ left: fraction(drag ?? now) * 100 + '%' }} aria-hidden="true" />
      {hover !== undefined && (
        <output className="waveform-tooltip" style={{ left: 12 + fraction(hover) * 76 + '%' }}>
          {time(hover)} · {data.rms[Math.min(data.rms.length - 1, Math.floor(fraction(hover) * data.rms.length))].toFixed(1)} dBFS
        </output>
      )}
    </div>
    <div className="waveform-axis" aria-hidden="true">
      {[0, .25, .5, .75, 1].map((f) => <small key={f}>{time(data.durationMs * f)}</small>)}
    </div>
  </div>
}
