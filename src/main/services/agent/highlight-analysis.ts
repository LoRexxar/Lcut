import { activeDuration, segmentsOf, type Segment } from '../../../shared/ipc/clips'
import type { z } from 'zod'
import type { highlightSchema } from '../../../shared/ipc/agent'
import type { Waveform } from '../../../shared/ipc/media'
import type { Line } from '../asr/subtitles'

export type Span = Segment
export type AudioPeak = Span & { peakDb: number; rmsDb: number; intensity: number }
type Finding = z.infer<typeof highlightSchema>
const windowMs = 1_800_000
const overlapMs = 150_000
const charLimit = 14_000
const size = (cue: Line) => cue.text.length + 32

export function analysisWindows(lines: Line[]) {
  const windows: Line[][] = []
  let cues: Line[] = [], anchor = 0, chars = 0
  for (const line of lines) {
    if (!cues.length || line.startMs >= anchor + windowMs || chars + size(line) > charLimit) {
      if (cues.length) windows.push(cues)
      const boundary = Math.min(line.startMs, anchor + windowMs)
      cues = cues.slice(-25).filter((cue) => cue.endMs > boundary - overlapMs)
      chars = cues.reduce((sum, cue) => sum + size(cue), 0)
      while (cues.length && chars + size(line) > charLimit) chars -= size(cues.shift()!)
      anchor = line.startMs
    }
    cues.push(line)
    chars += size(line)
  }
  if (cues.length) windows.push(cues)
  return windows
}

const overlap = (a: Span, b: Span) => Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs))
const duration = (span: Span) => span.endMs - span.startMs
const round1 = (value: number) => Math.round(value * 10) / 10

export function energyPeaks({ durationMs, rms, peak }: Waveform): AudioPeak[] {
  if (!rms.length) return []
  const levels = rms.map((db, i) => db * .7 + peak[i] * .3)
  const mean = levels.reduce((sum, db) => sum + db, 0) / levels.length
  const deviation = Math.sqrt(levels.reduce((sum, db) => sum + (db - mean) ** 2, 0) / levels.length)
  if (deviation < 1) return []
  const threshold = Math.max(-60, mean + deviation * 1.1)
  const bucketMs = durationMs / levels.length
  const peaks: AudioPeak[] = []
  for (const [i, db] of levels.entries()) {
    if (db < threshold) continue
    const item = {
      startMs: Math.round(i * bucketMs),
      endMs: Math.round((i + 1) * bucketMs),
      rmsDb: rms[i],
      peakDb: peak[i],
      intensity: round1((db - mean) / deviation),
    }
    const previous = peaks.at(-1)
    if (previous && item.startMs - previous.endMs <= 3000) {
      previous.endMs = item.endMs
      previous.peakDb = Math.max(previous.peakDb, item.peakDb)
      previous.rmsDb = Math.max(previous.rmsDb, item.rmsDb)
      previous.intensity = Math.max(previous.intensity, item.intensity)
    } else peaks.push(item)
  }
  return peaks.sort((a, b) => b.intensity - a.intensity || b.peakDb - a.peakDb).slice(0, 20)
    .sort((a, b) => a.startMs - b.startMs)
}

export function windowSpan(cues: Line[]): Span {
  return { startMs: cues[0].startMs, endMs: cues.reduce((end, cue) => Math.max(end, cue.endMs), 0) }
}

export const inside = (span: Span, bounds: Span) => span.startMs >= bounds.startMs && span.endMs <= bounds.endMs

export function grounded(span: Span, evidence: Span[], windows: Span[], lines: Line[]) {
  return evidence.some((e) => overlap(e, span) >= duration(span) * .65) ||
    (windows.some((w) => inside(span, w)) &&
      lines.some((c) => c.startMs <= span.startMs && c.endMs > span.startMs) &&
      lines.some((c) => c.startMs < span.endMs && c.endMs >= span.endMs))
}

export function snapHighlight(span: Span, lines: Line[], recordingEndMs: number): Span | null {
  const covered = lines.filter((cue) => overlap(cue, span) > 0)
  if (!covered.length) return null
  const snapped = windowSpan(covered)
  const startFloor = lines.reduce((end, c) => c.endMs <= snapped.startMs ? Math.max(end, c.endMs) : end, 0)
  const endCeiling = lines.find((c) => c.startMs >= snapped.endMs)?.startMs ?? recordingEndMs
  const startMs = Math.min(recordingEndMs, Math.max(startFloor, snapped.startMs - 250))
  const endMs = Math.min(recordingEndMs, endCeiling, snapped.endMs + 350)
  return endMs > startMs ? { startMs, endMs } : null
}

export function refineHighlights(items: Finding[], lines: Line[], endMs: number) {
  let remaining = items.flatMap((item) => {
    const segments: Span[] = []
    for (const proposed of segmentsOf(item)) {
      const span = snapHighlight(proposed, lines, endMs)
      if (!span) continue
      const last = segments.at(-1)
      if (last && span.startMs - last.endMs < 2500) last.endMs = Math.max(last.endMs, span.endMs)
      else segments.push(span)
    }
    let budget = 300_000
    const parts: Span[] = []
    for (const span of segments) {
      if (duration(span) > budget) {
        const limit = span.startMs + budget
        const cue = lines.findLast((c) => c.endMs > span.startMs && c.endMs <= limit)
        if (budget > 0) parts.push({ startMs: span.startMs, endMs: cue?.endMs ?? limit })
        break
      }
      parts.push(span)
      budget -= duration(span)
    }
    if (parts.reduce((sum, s) => sum + duration(s), 0) < (endMs < 30_000 ? 5000 : 20_000)) return []
    return [{ ...item, segments: parts, startMs: parts[0].startMs, endMs: parts.at(-1)!.endMs }]
  }).sort((a, b) => b.score - a.score || a.startMs - b.startMs)
  const kept: Finding[] = []
  while (remaining.length && kept.length < 8) {
    const separation = (item: Span) => Math.min(...kept.map((a) => Math.abs(a.startMs - item.startMs)))
    const best = remaining.reduce((a, b) => a.score === b.score && separation(b) > separation(a) ? b : a)
    kept.push(best)
    remaining = remaining.filter((item) => {
      const shared = best.segments.reduce((sum, s) =>
        sum + item.segments.reduce((n, other) => n + overlap(s, other), 0), 0)
      const a = activeDuration(best), b = activeDuration(item)
      return shared / (a + b - shared) < .45 && shared / Math.min(a, b) < .75
    })
  }
  return kept
}
