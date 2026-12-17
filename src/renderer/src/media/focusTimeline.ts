import type { Segment } from '../../../shared/ipc/clips'
import type { Waveform as Envelope } from '../../../shared/ipc/media'

export function focusTimeline(segments: readonly Segment[]) {
  let totalDurationMs = 0
  const parts = segments.map((part, index) => {
    const virtualStartMs = totalDurationMs
    totalDurationMs += part.endMs - part.startMs
    return { ...part, index, virtualStartMs, virtualEndMs: totalDurationMs }
  })
  return { parts, totalDurationMs }
}

type Timeline = ReturnType<typeof focusTimeline>
type FocusSource = Timeline | readonly Segment[]
const timelineOf = (source: FocusSource): Timeline => 'parts' in source ? source : focusTimeline(source)
const clamp = (ms: number, start: number, end: number) => Math.max(start, Math.min(end, ms))

export function sourceToVirtual(source: FocusSource, sourceMs: number, activeIndex?: number) {
  const { parts, totalDurationMs } = timelineOf(source)
  const part = parts[activeIndex ?? -1] ?? parts.find((item) => sourceMs < item.endMs)
  return part ? part.virtualStartMs + clamp(sourceMs, part.startMs, part.endMs) - part.startMs : totalDurationMs
}

export function virtualToSource(source: FocusSource, virtualMs: number) {
  const { parts, totalDurationMs } = timelineOf(source)
  const ms = clamp(virtualMs, 0, totalDurationMs)
  const part = parts.find((item) => ms < item.virtualEndMs) ?? parts.at(-1)
  return part ? { index: part.index, ms: part.startMs + ms - part.virtualStartMs } : { index: -1, ms: 0 }
}

export function splitFocusRange(source: FocusSource, startMs: number, endMs: number): Segment[] {
  return timelineOf(source).parts.flatMap((part) => {
    const start = Math.max(startMs, part.virtualStartMs)
    const end = Math.min(endMs, part.virtualEndMs)
    const offset = part.startMs - part.virtualStartMs
    return end > start ? [{ startMs: start + offset, endMs: end + offset }] : []
  })
}

export function sliceWaveformForSegments(waveform: Envelope, segments: readonly Segment[]) {
  const timeline = focusTimeline(segments)
  const { parts, totalDurationMs } = timeline
  const breaks = parts.slice(1).map((part) => part.virtualStartMs / totalDurationMs)
  const envelope: Envelope = { durationMs: totalDurationMs, rms: [], peak: [] }
  if (!totalDurationMs || !waveform.rms.length || !waveform.durationMs) return { envelope, breaks }
  const size = Math.max(1, Math.ceil(waveform.rms.length * totalDurationMs / waveform.durationMs))
  for (let i = 0; i < size; i++) {
    const { ms } = virtualToSource(timeline, (i + .5) * totalDurationMs / size)
    const bucket = clamp(Math.floor(ms / waveform.durationMs * waveform.rms.length), 0, waveform.rms.length - 1)
    envelope.rms.push(waveform.rms[bucket])
    envelope.peak.push(waveform.peak[bucket])
  }
  return { envelope, breaks }
}
