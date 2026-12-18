import { createHash } from 'node:crypto'
import type { Store } from '../../db'
import type { Source } from '../source'
import type { Segment, ClipCaptionDraft } from '../../../shared/ipc/clips'
import { correctText, type Line } from '../asr/subtitles'
import { alignExportSubtitle, exportSubtitleText } from './subtitle-boundary'
import { captionTimeline, captionWindows, cleanCaptionSpeech, type Caption, type CaptionPart } from './caption-timeline'
import type { reviewCaptions } from './caption-review'

export type ReviewClipCaptions = (parts: CaptionPart[], terms: string, signal: AbortSignal) => ReturnType<typeof reviewCaptions>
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
    return { id, parts, terms, key: 'clip-captions-v2:' + id + ':' + fingerprint }
  }

  private stored(key: string): Stored | undefined {
    const value = this.db.prepare('SELECT value FROM media_settings WHERE key=?').pluck().get(key)
    return typeof value === 'string' ? JSON.parse(value) : undefined
  }

  peek(id: number, spans: Segment[]): ClipCaptionDraft {
    const { key, parts } = this.input(id, spans)
    return this.stored(key) ?? { state: 'original', cues: [], original: this.original(parts) }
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
    const { id, parts, terms, key } = input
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
      part.cues = part.cues.map((cue) => {
        const span = clipped(cue, part.span)
        if (!boundary(cue, part.span)) return { ...cue, ...span }
        const aligned = alignExportSubtitle(cue, span, evidence(part.heard.filter((line) => overlap(line, span)), span))
        if (aligned?.text && aligned.endMs > aligned.startMs) return { ...cue, ...aligned }
        unaligned++
        return { ...span, edited: true, text: '〔字幕边界待校对〕' }
      })
    }
    cleanCaptionSpeech(parts)
    const review = online && this.polish && await this.polish(parts, terms, signal).catch(() => {
      signal.throwIfAborted()
      return undefined
    })
    const cues = captionTimeline(parts)
    const proposed = review ? review.music : undefined
    const within = proposed ? cues.filter(({ startMs, endMs }) => startMs < proposed.endMs && endMs > proposed.startMs) : []
    const nested = proposed?.quote ? within.find((cue) => cue.text.includes(proposed.quote!)) : within.at(-1)
    const music = proposed && nested ? { mood: proposed.mood, startMs: nested.startMs, endMs: nested.endMs } : proposed
    const stored: Stored = { state: review ? 'reviewed' : online ? 'unavailable' : 'local',
      cues, original, unaligned, corrections: review ? review.count : undefined, music }
    signal.throwIfAborted()
    const spans = parts.map(({ span }) => span)
    if (key !== this.input(id, spans).key) return this.prepare(id, src, spans, false, signal)
    this.db.prepare('INSERT OR REPLACE INTO media_settings(key,value) VALUES(?,?)').run(key, JSON.stringify(stored))
    return stored
  }

}
