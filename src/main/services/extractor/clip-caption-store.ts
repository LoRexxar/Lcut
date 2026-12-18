import { createHash } from 'node:crypto'
import type { Store } from '../../db'
import type { Source } from '../source'
import { segmentJson, type Segment, type ClipCaptionDraft } from '../../../shared/ipc/clips'
import { correctText, type Line } from '../asr/subtitles'
import { alignExportSubtitle, exportSubtitleText } from './subtitle-boundary'
import { captionTimeline, captionWindows, cleanCaptionSpeech, type Caption, type CaptionPart } from './caption-timeline'
import { applyTimedCaptionEdits, relatedCaptionTerms, type reviewCaptions } from './caption-review'

export type ReviewClipCaptions = (parts: CaptionPart[], terms: string, signal: AbortSignal, related?: string[]) => ReturnType<typeof reviewCaptions>
type Stored = ClipCaptionDraft & { unaligned: number; music?: { mood: 'comic' | 'suspense' | 'jazzy' | 'action'; startMs: number; endMs: number } }
const overlap = (a: Segment, b: Segment) => a.startMs < b.endMs && a.endMs > b.startMs
const clipped = (a: Segment, b: Segment) => ({ startMs: Math.max(a.startMs, b.startMs), endMs: Math.min(a.endMs, b.endMs) })
const boundary = (line: Caption, part: Segment) =>
  (line.endMs - line.startMs >= 4500 || /[。！？!?；;][^\p{L}\p{N}]*[\p{L}\p{N}]/u.test(line.text)) &&
  (part.startMs - line.startMs > 350 || line.endMs - part.endMs > 350)

function evidence(lines: Line[], span: Segment) {
  return lines.flatMap((line) => {
    if (!line.words?.length) return line.startMs >= span.startMs && line.endMs <= span.endMs ? [line] : []
    const words = line.words.filter((word) => word.startMs >= span.startMs && word.startMs < span.endMs)
    return words.length ? [{ ...line, words, startMs: words[0].startMs,
      endMs: Math.min(span.endMs, words.at(-1)!.endMs), text: words.map((word) => word.text).join('').trim() }] : []
  })
}

// 旧稿只存在成片时间轴上。先归回同一跳剪内的原字幕，再用本地词时标重分屏。
function reuseCaptions(part: CaptionPart, cues: Line[]): Caption[] {
  const limit = part.offset + part.span.endMs - part.span.startMs
  const saved = cues.filter((cue) => cue.startMs >= part.offset && cue.endMs <= limit).map((cue) => ({ ...cue,
    startMs: cue.startMs - part.offset + part.span.startMs, endMs: cue.endMs - part.offset + part.span.startMs, edited: true }))
  if (!saved.length || !part.heard.some((line) => line.words?.length)) return saved
  const groups = new Map<number, typeof saved>()
  for (const cue of saved) {
    const index = part.cues.findIndex((source) => cue.startMs >= source.startMs - 200 && cue.endMs <= source.endMs + 200)
    if (index < 0) return saved
    const group = groups.get(index) ?? []
    group.push(cue)
    groups.set(index, group)
  }
  return [...groups.values()].map((group) => ({
    startMs: group[0].startMs, endMs: group.at(-1)!.endMs, edited: true,
    text: group.map((cue) => cue.text).reduce((text, next) => text +
      (/[A-Za-z0-9]$/u.test(text) && /^[A-Za-z0-9]/u.test(next) ? ' ' : '') + next, ''),
  }))
}

export class ClipCaptionStore {
  private pending = new Map<string, Promise<Stored>>()
  constructor(private db: Store['sqlite'], private calibrate?: (src: Source, spans: Segment[], signal: AbortSignal) => Promise<Line[][]>,
    private polish?: ReviewClipCaptions, private terms = () => '') {}

  private input(id: number, spans: Segment[]) {
    const select = this.db.prepare(`SELECT s.start_ms startMs,s.end_ms endMs,coalesce(s.edited_text,s.text) text,
      s.edited_text IS NOT NULL edited FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id
      WHERE t.recording_id=? AND t.is_active=1 AND s.end_ms>? AND s.start_ms<? ORDER BY s.start_ms,s.seq`)
    let offset = 0
    const terms = this.terms()
    const parts: CaptionPart[] = spans.map((span) => {
      const cues = (select.all(id, span.startMs, span.endMs) as Caption[]).filter((cue) => cue.text.trim())
        .map((cue) => ({ ...cue, text: exportSubtitleText(cue.edited ? cue.text : correctText(cue.text, terms)) }))
      const part = { span, cues, offset, heard: [] }
      offset += span.endMs - span.startMs
      return part
    })
    const revision = this.db.prepare('SELECT fast_fingerprint,recorded_at,file_size FROM recordings WHERE id=?').get(id)
    const fingerprint = createHash('sha256').update(JSON.stringify([parts, revision, terms])).digest('hex')
    return { id, parts, terms, key: 'clip-captions-v3:' + id + ':' + fingerprint, legacyKey: 'clip-captions-v2:' + id + ':' + fingerprint }
  }

  private stored(key: string): Stored | undefined {
    const value = this.db.prepare('SELECT value FROM media_settings WHERE key=?').pluck().get(key)
    return typeof value === 'string' ? JSON.parse(value) : undefined
  }

  peek(id: number, spans: Segment[]): ClipCaptionDraft {
    const { key, parts } = this.input(id, spans)
    return this.stored(key) ?? { state: 'original', cues: [], original: this.original(parts) }
  }

  needsRetime(id: number, spans: Segment[]) {
    const { key, legacyKey } = this.input(id, spans)
    return !this.stored(key) && !!this.stored(legacyKey)
  }

  private related(id: number, parts: CaptionPart[]) {
    const startMs = parts[0].span.startMs, endMs = parts.at(-1)!.span.endMs
    const segments = parts.map(({ span }) => span)
    const rationale = (this.db.prepare(`SELECT reason FROM highlights WHERE recording_id=? AND start_ms=? AND end_ms=?
      AND segments_json IS ? AND source='ai_auto' AND status<>'dismissed' LIMIT 3`)
      .all(id, startMs, endMs, segmentJson({ segments, startMs, endMs })) as { reason: string }[]).map(({ reason }) => reason).join(' ')
    if (!rationale) return []
    const near = this.db.prepare(`SELECT s.start_ms startMs,s.end_ms endMs,coalesce(s.edited_text,s.text) text
      FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id
      WHERE t.recording_id=? AND t.is_active=1 AND s.end_ms>? AND s.start_ms<?
      ORDER BY abs(s.start_ms-?) LIMIT 160`).all(id, startMs - 165_000, endMs + 165_000, endMs) as Line[]
    return relatedCaptionTerms(parts, rationale, near.filter((line) => !segments.some((span) => overlap(line, span))).map((line) => line.text))
  }

  private original(parts: CaptionPart[]) {
    return parts.flatMap(({ span, offset, cues }) => cues.map((cue) => ({
      startMs: Math.max(span.startMs, cue.startMs) - span.startMs + offset,
      endMs: Math.min(span.endMs, cue.endMs) - span.startMs + offset, text: cue.text,
    })))
  }

  async prepare(id: number, src: Source, spans: Segment[], online: boolean, signal: AbortSignal): Promise<Stored> {
    const input = this.input(id, spans)
    if (online || !this.pending.has(input.key)) {
      const saved = this.stored(input.key)
      if (saved && (!online || saved.state === 'reviewed')) return saved
    }
    const running = this.pending.get(input.key)
    if (running) {
      const value = await running
      signal.throwIfAborted()
      if (!online || value.state !== 'local') return value
      return this.prepare(id, src, spans, true, signal)
    }
    const result = this.compute(src, input, online, signal)
    this.pending.set(input.key, result)
    try { return await result }
    finally { this.pending.delete(input.key) }
  }

  private async compute(src: Source, input: ReturnType<ClipCaptionStore['input']>, online: boolean, signal: AbortSignal) {
    const { id, parts, terms, key, legacyKey } = input
    const cached = this.stored(legacyKey)
    const legacy = cached && (!online || cached.state === 'reviewed') ? cached : undefined
    const original = this.original(parts)
    let unaligned = 0
    const windows = parts.flatMap((part) => part.cues.length ? captionWindows(part.span).map((window) => ({ ...window, part })) : [])
    if (this.calibrate) {
      for (let i = 0; i < windows.length; i += 6) {
        const batch = windows.slice(i, i + 6)
        const timed = await this.calibrate(src, batch.map((window) => window.read), signal).catch(() => {
          signal.throwIfAborted()
          return []
        })
        for (const [j, window] of batch.entries()) window.part.heard.push(...evidence(timed[j] ?? [], window.span))
      }
    }
    for (const part of parts) {
      part.heard = part.heard.map((line) => ({ ...line, text: correctText(line.text, terms) }))
      if (legacy) {
        part.cues = reuseCaptions(part, legacy.cues)
        continue
      }
      part.cues = part.cues.map((cue) => {
        const span = clipped(cue, part.span)
        if (!boundary(cue, part.span)) return { ...cue, ...span }
        const aligned = alignExportSubtitle(cue, span, evidence(part.heard.filter((line) => overlap(line, span)), span))
        if (aligned?.text && aligned.endMs > aligned.startMs) return { ...cue, ...aligned }
        unaligned++
        return { ...span, edited: true, text: '〔字幕边界待校对〕' }
      })
    }
    if (!legacy) cleanCaptionSpeech(parts)
    const review = !legacy && online && this.polish && await this.polish(parts, terms, signal, this.related(id, parts)).catch(() => {
      signal.throwIfAborted()
      return undefined
    })
    const cues = captionTimeline(parts)
    const proposed = review ? review.music : undefined
    const within = proposed ? cues.filter(({ startMs, endMs }) => startMs < proposed.endMs && endMs > proposed.startMs) : []
    const nested = proposed?.quote ? within.find((cue) => cue.text.includes(proposed.quote!)) : within.at(-1)
    const music = proposed && nested ? { mood: proposed.mood, startMs: nested.startMs, endMs: nested.endMs } : proposed
    const supplemental = review && review.supplemental ? applyTimedCaptionEdits(cues, review.supplemental) : 0
    const stored: Stored = { state: legacy?.state ?? (review ? 'reviewed' : online ? 'unavailable' : 'local'),
      cues, original, unaligned: legacy?.unaligned ?? unaligned, corrections: legacy?.corrections ?? (review ? review.count + supplemental : undefined),
      music: legacy?.music ?? music }
    signal.throwIfAborted()
    const spans = parts.map(({ span }) => span)
    if (key !== this.input(id, spans).key) return this.prepare(id, src, spans, false, signal)
    this.db.prepare('INSERT OR REPLACE INTO media_settings(key,value) VALUES(?,?)').run(key, JSON.stringify(stored))
    return stored
  }

}
