import { activeDuration, segmentsOf, type Segment } from '../../../shared/ipc/clips'
import type { z } from 'zod'
import type { highlightSchema } from '../../../shared/ipc/agent'
import type { Waveform } from '../../../shared/ipc/media'
import type { Line } from '../asr/subtitles'

export type Span = Segment
export type AudioPeak = Span & { peakDb: number; rmsDb: number; intensity: number }
type Finding = z.infer<typeof highlightSchema>
const size = (cue: Line) => cue.text.length + 32 + (cue.events?.join(',').length ?? 0)

export function analysisWindows<T extends Line>(lines: T[], {
  windowMs = 1_800_000, overlapMs = 150_000, charLimit = 14_000, maxOverlapCues = 25,
} = {}) {
  const windows: T[][] = []
  let cues: T[] = [], anchor = 0, chars = 0
  for (const line of lines) {
    if (!cues.length || line.startMs >= anchor + windowMs || chars + size(line) > charLimit) {
      if (cues.length) windows.push(cues)
      const boundary = Math.min(line.startMs, anchor + windowMs)
      cues = cues.slice(Math.max(0, cues.length - maxOverlapCues)).filter((cue) => cue.endMs > boundary - overlapMs)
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

type Surge = { type: 'local_surge'; dbAboveBaseline: number } | { type: 'pace_surge'; unitsPerSecond: number; baseline: number }
export type ProsodySignal = Span & (
  | Surge
  | { type: 'emotion_event'; events: string[] }
)

export function extractProsodySignals(waveform: Waveform | undefined, lines: Line[]): ProsodySignal[] {
  const signals: ProsodySignal[] = []
  const surges = (values: number[], bucket: number, measure: (level: number, baseline: number) => Surge | undefined) => {
    const radius = Math.max(2, Math.round(30_000 / bucket))
    for (const [i, level] of values.entries()) {
      const neighbors = values.slice(Math.max(0, i - radius), i)
        .concat(values.slice(i + 1, i + radius + 1)).sort((a, b) => a - b)
      if (neighbors.length < 3) continue
      const evidence = measure(level, neighbors[Math.floor(neighbors.length / 2)])
      if (evidence) signals.push({ ...evidence, startMs: Math.round(i * bucket), endMs: Math.round((i + 1) * bucket) })
    }
  }
  if (waveform?.rms.length && waveform.durationMs > 0) {
    surges(waveform.rms.map((rms, i) => rms * .8 + waveform.peak[i] * .2), waveform.durationMs / waveform.rms.length,
      (level, baseline) => level > -48 && level - baseline >= 8 ? { type: 'local_surge', dbAboveBaseline: round1(level - baseline) } : undefined)
  }

  const paceBucket = 5000
  const pace = Array<number>(Math.ceil(lines.reduce((end, line) => Math.max(end, line.endMs), 0) / paceBucket)).fill(0)
  const emotions: (Span & { type: 'emotion_event'; events: string[] })[] = []
  for (const line of lines) {
    const units = line.text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{Script=Latin}\p{N}]+/gu)?.length ?? 0
    for (let i = Math.floor(line.startMs / paceBucket); i < Math.ceil(line.endMs / paceBucket); i++) {
      const covered = overlap(line, { startMs: i * paceBucket, endMs: (i + 1) * paceBucket })
      pace[i] = (pace[i] ?? 0) + units * covered / duration(line) / (paceBucket / 1000)
    }
    if (line.events?.length) {
      const previous = emotions.at(-1)
      if (previous && line.startMs <= previous.endMs + 2500) {
        previous.endMs = Math.max(previous.endMs, line.endMs)
        previous.events = [...new Set([...previous.events, ...line.events])]
      } else emotions.push({ type: 'emotion_event', startMs: line.startMs, endMs: line.endMs, events: line.events })
    }
  }
  surges(pace, paceBucket, (level, baseline) => level >= 3 && level >= baseline * 1.6 && level - baseline >= 1.8
    ? { type: 'pace_surge', unitsPerSecond: round1(level), baseline: round1(baseline) } : undefined)
  return signals.concat(emotions).sort((a, b) => a.startMs - b.startMs)
}

export function windowSpan(cues: Line[]): Span {
  return { startMs: cues[0].startMs, endMs: cues.reduce((end, cue) => Math.max(end, cue.endMs), 0) }
}

export const inside = (span: Span, bounds: Span) => span.startMs >= bounds.startMs && span.endMs <= bounds.endMs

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
  const refined = items.flatMap((item) => {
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
  })
  return deduplicateHighlights(refined)
}

export function deduplicateHighlights(items: Finding[], limit = 8) {
  let remaining = [...items].sort((a, b) => b.score - a.score || a.startMs - b.startMs)
  const kept: Finding[] = []
  while (remaining.length && kept.length < limit) {
    const separation = (item: Span) => Math.min(...kept.map((a) => Math.abs(a.startMs - item.startMs)))
    const best = remaining.reduce((a, b) => a.score === b.score && separation(b) > separation(a) ? b : a)
    kept.push(best)
    remaining = remaining.filter((item) => {
      const shared = segmentsOf(best).reduce((sum, s) =>
        sum + segmentsOf(item).reduce((n, other) => n + overlap(s, other), 0), 0)
      const a = activeDuration(best), b = activeDuration(item)
      return shared / (a + b - shared) < .45 && shared / Math.min(a, b) < .75
    })
  }
  return kept
}
