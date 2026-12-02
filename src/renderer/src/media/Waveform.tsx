import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { Waveform as AudioEnvelope } from '../../../shared/ipc/media'
import { time } from './common'

export type WaveMode = 'all' | 'voice' | 'background'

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

export function Waveform({
  data, threshold, mode, now, start, end, seek,
}: {
  data: AudioEnvelope
  threshold: number
  mode: WaveMode
  now: number
  start: number
  end: number
  seek: (ms: number) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [width, setWidth] = useState(0)
  const [hover, setHover] = useState<number>()
  const [drag, setDrag] = useState<number>()
  const height = 122
  useEffect(() => {
    const el = canvas.current!
    const size = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    size.observe(el)
    return () => size.disconnect()
  }, [])
  useEffect(() => {
    if (!width) return
    const el = canvas.current!
    const ctx = el.getContext('2d')!
    const ratio = devicePixelRatio
    el.width = Math.round(width * ratio)
    el.height = Math.round(height * ratio)
    ctx.scale(ratio, ratio)
    const x = (ms: number) => Math.max(0, Math.min(width, (ms * width) / data.durationMs))
    const y = (db: number) => 8 + Math.min(1, -db / 75) * (height - 20)
    ctx.fillStyle = 'rgba(99,102,241,.18)'
    ctx.fillRect(x(start), 0, Math.max(3, x(end) - x(start)), height)
    ctx.strokeStyle = 'rgba(120,144,183,.24)'
    ctx.beginPath()
    for (let sec = 1; sec < 8; sec++) {
      const px = (sec * width) / 8
      ctx.moveTo(px, 0)
      ctx.lineTo(px, height)
    }
    ctx.stroke()
    const step = width / data.rms.length
    for (let i = 0; i < data.rms.length; i++) {
      const voice = data.rms[i] >= threshold
      if (mode === 'background' && voice) continue
      ctx.globalAlpha = mode === 'voice' && !voice ? .25 : 1
      ctx.fillStyle = voice ? '#477cf0' : '#8c9ab2'
      ctx.fillRect(i * step, y(data.peak[i]), Math.max(.75, step * .68), y(-75) - y(data.peak[i]) + 1)
      ctx.fillStyle = voice ? '#2759cf' : '#6d7d96'
      ctx.fillRect(i * step, y(data.rms[i]), Math.max(.75, step * .68), y(-75) - y(data.rms[i]) + 1)
    }
    ctx.globalAlpha = 1
    ctx.strokeStyle = '#e69028'
    ctx.setLineDash([5, 4])
    ctx.beginPath()
    ctx.moveTo(0, y(threshold))
    ctx.lineTo(width, y(threshold))
    ctx.stroke()
    ctx.setLineDash([])
    ctx.strokeStyle = '#e65275'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(x(drag ?? now), 0)
    ctx.lineTo(x(drag ?? now), height)
    ctx.stroke()
  }, [data, threshold, mode, now, drag, width, start, end])

  const position = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return Math.round(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * data.durationMs)
  }
  return (
    <div className="waveform-view">
      <canvas ref={canvas} style={{ height }} tabIndex={0} role="slider" aria-label="音量波形播放位置"
        aria-valuemin={0} aria-valuemax={data.durationMs} aria-valuenow={Math.min(data.durationMs, now)}
        aria-valuetext={time(now)} onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          seek(Math.min(data.durationMs, Math.max(0, now + (e.key === 'ArrowLeft' ? -1000 : 1000))))
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          setDrag(position(e))
        }}
        onPointerMove={(e) => {
          const ms = position(e)
          setHover(ms)
          if (e.currentTarget.hasPointerCapture(e.pointerId)) setDrag(ms)
        }}
        onPointerUp={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
          seek(position(e))
          setDrag(undefined)
        }}
        onPointerCancel={() => setDrag(undefined)}
        onPointerLeave={() => setHover(undefined)}
      />
      <div className="waveform-axis">
        {[0, .25, .5, .75, 1].map((f) => <small key={f}>{time(data.durationMs * f)}</small>)}
      </div>
      {hover !== undefined && (
        <output className="waveform-tooltip" style={{ left: Math.max(10, Math.min(90, hover / data.durationMs * 100)) + '%' }}>
          {time(hover)} · {data.rms[Math.min(data.rms.length - 1, Math.floor(hover / data.durationMs * data.rms.length))].toFixed(1)} dBFS
        </output>
      )}
    </div>
  )
}
