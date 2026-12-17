import type { Store } from '../../db'
import type { Cue } from '../../../shared/ipc/media'
export type TimedWord = { startMs: number; endMs: number; text: string }
export type Line = Pick<Cue, 'startMs' | 'endMs' | 'text'> & { events?: string[]; words?: TimedWord[] }
const senseVoiceEvents = new Set(['HAPPY', 'SURPRISED', 'ANGRY', 'SAD', 'FEARFUL', 'DISGUSTED',
  'Laughter', 'Applause', 'Crying', 'Sobbing', 'Sigh', 'Breath', 'Cough', 'Sneeze'])

export function splitSenseVoice(raw: string) {
  const events = new Set<string>()
  const text = raw.replace(/<\|([^|]*)\|>/g, (_, tag: string) => {
    if (senseVoiceEvents.has(tag)) events.add(tag)
    return ''
  }).trim()
  return { text, events: events.size ? [...events] : undefined }
}
const timestamp = /(?:(\d+):)?(\d{2}):(\d{2})[,.](\d{3})/
function millis(s: string) {
  const m = timestamp.exec(s)
  if (!m) throw new Error('字幕时间格式无效')
  return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4])
}
export function parseSubtitles(input: string): Line[] {
  const lines: Line[] = []
  for (const block of input
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    .split(/\n[ \t]*\n/)) {
    const rows = block.trim().split('\n')
    if (/^(WEBVTT|NOTE(?:\s|$)|STYLE$|REGION$)/.test(rows[0])) continue
    const index = rows.findIndex((l) => l.includes('-->'))
    if (index < 0) continue
    const [a, b] = rows[index].split('-->'),
      startMs = millis(a),
      endMs = millis(b)
    if (endMs <= startMs) throw new Error('字幕结束时间必须晚于起始时间')
    const text = rows
      .slice(index + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
      .trim()
    if (text) lines.push({ startMs, endMs, text })
  }
  if (!lines.length) throw new Error('文件中没有有效字幕')
  return lines.sort((a, b) => a.startMs - b.startMs)
}
export function correctText(text: string, rules: string) {
  for (const line of rules.split(/\r?\n/)) {
    const i = line.indexOf('=>')
    if (i > 0) text = text.replaceAll(line.slice(0, i).trim(), line.slice(i + 2).trim())
  }
  return text
}
function stamp(ms: number) {
  const two = (n: number) => String(n).padStart(2, '0')
  return (
    two(Math.floor(ms / 3600000)) +
    ':' +
    two(Math.floor(ms / 60000) % 60) +
    ':' +
    two(Math.floor(ms / 1000) % 60) +
    ',' +
    String(ms % 1000).padStart(3, '0')
  )
}
export function formatSubtitles(cues: Line[], format: 'srt' | 'txt') {
  return (
    cues.filter((c) => c.text)
      .map((c, i) =>
        format === 'txt'
          ? c.text
          : i + 1 + '\n' + stamp(c.startMs) + ' --> ' + stamp(c.endMs) + '\n' + c.text,
      )
      .join(format === 'txt' ? '\n' : '\n\n') + '\n'
  )
}

const windowMs = 75_000
export function windows(cues: Line[]) {
  const chunks: Line[] = []
  let left = 0,
    previousRight = 0,
    start = cues[0]?.startMs ?? 0
  while (left < cues.length) {
    if (cues[left].startMs >= start + windowMs) start = cues[left].startMs
    const limit = start + windowMs
    let right = left + 1
    while (right < cues.length && cues[right].startMs < limit) right++
    const slice = cues.slice(left, right)
    if (right > previousRight)
      chunks.push({
        startMs: start,
        endMs: slice.reduce((end, c) => Math.max(end, c.endMs), start),
        text: slice.map((c) => c.text).join(' '),
      })
    if (right === cues.length) break
    previousRight = right
    start = limit - 15_000
    while (left < right && cues[left].startMs < start) left++
  }
  return chunks
}
export const cueFields = 's.id,s.seq,s.start_ms startMs,s.end_ms endMs,coalesce(s.edited_text,s.text) text'
export class Subtitles {
  constructor(
    private db: Store['sqlite'],
    private index: (transcriptId: number) => void,
  ) {}
  list(recording: number) {
    return this.db
      .prepare(
        `SELECT ${cueFields} FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id WHERE t.recording_id=? AND t.is_active=1 AND s.text<>'' ORDER BY s.seq`,
      )
      .all(recording) as Cue[]
  }
  private chunk(t: number, r: number) {
    const cues = this.list(r),
      put = this.db.prepare(
        'INSERT INTO transcript_chunks(transcript_id,recording_id,start_ms,end_ms,chunk_text) VALUES(?,?,?,?,?)',
      )
    for (const c of windows(cues)) put.run(t, r, c.startMs, c.endMs, c.text)
    this.index(t)
  }
  save(r: number, engine: string, lines: Line[], jobId?: number) {
    const count = lines.filter((c) => c.text).length
    if (!count) throw new Error('未识别到语音')
    return this.db.transaction(() => {
      if (jobId && this.db.prepare('SELECT 1 FROM transcripts WHERE source_job_id=?').get(jobId)) return
      this.db.prepare('UPDATE transcripts SET is_active=0 WHERE recording_id=? AND is_active=1').run(r)
      const t = Number(
        this.db
          .prepare(
            'INSERT INTO transcripts(recording_id,engine,segment_count,word_count,source_job_id) VALUES(?,?,?,?,?)',
          )
          .run(
            r,
            engine,
            count,
            lines.reduce((n, c) => n + c.text.length, 0),
            jobId ?? null,
          ).lastInsertRowid,
      )
      const stmt = this.db.prepare(
        'INSERT INTO transcript_segments(transcript_id,recording_id,seq,start_ms,end_ms,text,audio_events) VALUES(?,?,?,?,?,?,?)',
      )
      lines.forEach((c, i) => stmt.run(t, r, i, c.startMs, c.endMs, c.text, c.events?.length ? JSON.stringify(c.events) : null))
      this.db.prepare("UPDATE recordings SET asr_status='ready' WHERE id=?").run(r)
      this.chunk(t, r)
      return t
    })()
  }
  edit(id: number, text: string) {
    this.db.transaction(() => {
      const row = this.db
        .prepare(
          'SELECT s.transcript_id t,s.start_ms ms,coalesce(s.edited_text,s.text) old FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id WHERE s.id=? AND t.is_active=1',
        )
        .get(id) as { t: number; ms: number; old: string } | undefined
      if (!row) throw new Error('字幕版本已更新，请重新打开')
      if (row.old === text) return
      this.db.prepare('UPDATE transcript_segments SET edited_text=? WHERE id=?').run(text, id)
      this.db
        .prepare('UPDATE transcripts SET updated_at=?,word_count=word_count+? WHERE id=?')
        .run(Date.now(), text.length - row.old.length, row.t)
      const affected = this.db
        .prepare(
          'SELECT id,start_ms start FROM transcript_chunks WHERE transcript_id=? AND start_ms>? AND start_ms<=?',
        )
        .all(row.t, row.ms - windowMs, row.ms) as { id: number; start: number }[]
      const content = this.db
        .prepare(
          "SELECT group_concat(coalesce(edited_text,text),' ' ORDER BY seq) FROM transcript_segments WHERE transcript_id=? AND start_ms>=? AND start_ms<?",
        )
        .pluck()
      const update = this.db.prepare(
        'UPDATE transcript_chunks SET chunk_text=?,embedding_model=NULL,updated_at=? WHERE id=?',
      )
      for (const c of affected) {
        update.run(content.get(row.t, c.start, c.start + windowMs), Date.now(), c.id)
        this.db.prepare('DELETE FROM vec_transcript_chunks WHERE chunk_id=?').run(BigInt(c.id))
      }
      this.index(row.t)
    })()
  }
}
