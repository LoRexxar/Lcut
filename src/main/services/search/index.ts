import { z } from 'zod'
import type { Store } from '../../db'
import type { Cue, Params, SearchHit } from '../../../shared/ipc/media'
import type { MediaSettings } from '../asr/config'
import { cueFields } from '../asr/subtitles'
import { sourceStatus, visibleLocation, visibleRecording } from '../library/visibility'

const responseSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()).min(1).max(8192) })),
})
const scope = `t.is_active=1 AND EXISTS(
  SELECT 1 FROM recording_locations loc JOIN storage_directories d ON d.id=loc.directory_id
  WHERE loc.recording_id=r.id AND ${visibleLocation('loc', 'd')} AND (@dir IS NULL OR d.id=@dir)
    AND (@group IS NULL OR d.group_id=@group))
 AND (@source='all' OR (@source IN ('synced','nas_only','local_only') AND (${sourceStatus('r.id')})=@source) OR EXISTS(
   SELECT 1 FROM recording_locations replica JOIN storage_directories dir ON dir.id=replica.directory_id
   WHERE replica.recording_id=r.id AND ${visibleLocation('replica', 'dir')} AND dir.kind=@source
     AND (@group IS NULL OR dir.group_id=@group)))
 AND (@stream='' OR r.streamer_name=@stream) AND (@from IS NULL OR r.recorded_at>=@from) AND (@until IS NULL OR r.recorded_at<@until)`

export class SubtitleSearch {
  private generation = 0
  constructor(
    private db: Store['sqlite'],
    private settings: MediaSettings,
    private request: (url: string, init?: RequestInit) => Promise<Response>,
    private online: (id: number) => Promise<boolean>,
    private requestIndex: () => void = () => {},
  ) {}
  private clearVectors(dim?: number) {
    if (dim !== undefined)
      this.db.exec(
        `DROP TABLE vec_transcript_chunks; CREATE VIRTUAL TABLE vec_transcript_chunks USING vec0(chunk_id INTEGER PRIMARY KEY,embedding float[${dim}])`,
      )
    else this.db.exec('DELETE FROM vec_transcript_chunks')
    this.db.exec('UPDATE transcript_chunks SET embedding_model=NULL')
  }
  reset(dim?: number) {
    this.generation++
    this.db.transaction(() => this.clearVectors(dim))()
  }
  private dimension() {
    return Number(
      (
        this.db.prepare("SELECT sql FROM sqlite_master WHERE name='vec_transcript_chunks'").get() as {
          sql: string
        }
      ).sql.match(/float\[(\d+)\]/i)![1],
    )
  }
  private async vectors(text: string[], signal: AbortSignal) {
    const { baseUrl, model } = this.settings.read().embedding
    const res = await this.request(baseUrl + '/embeddings', {
      method: 'POST',
      headers: { ...this.settings.auth('embedding'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: text }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      redirect: 'error',
    })
    if (!res.ok) throw new Error('向量服务 HTTP ' + res.status)
    const data = responseSchema.parse(await res.json()).data.sort((a, b) => a.index - b.index)
    if (
      data.length !== text.length ||
      data.some((v, i) => v.index !== i || v.embedding.length !== data[0].embedding.length)
    )
      throw new Error('向量服务返回的批次数量或维度不一致')
    return data.map((v) => v.embedding)
  }
  async index(progress: (n: number) => void, signal: AbortSignal) {
    const model = this.settings.read().embedding
    if (!model.baseUrl) return
    const key = JSON.stringify(model),
      epoch = this.generation
    const pending = `FROM transcript_chunks c JOIN transcripts t ON t.id=c.transcript_id WHERE t.is_active=1 AND c.embedding_model IS NOT ?`
    const count = () =>
      Number(
        this.db
          .prepare('SELECT count(*) n ' + pending)
          .pluck()
          .get(key),
      )
    let total = count(),
      done = 0,
      observedDim: number | undefined
    while (this.generation === epoch) {
      signal.throwIfAborted()
      const batch = this.db
        .prepare('SELECT c.id,c.transcript_id tid,c.chunk_text text ' + pending + ' ORDER BY c.id LIMIT 16')
        .all(key) as { id: number; tid: number; text: string }[]
      if (!batch.length) break
      const vectors = await this.vectors(
        batch.map((c) => c.text),
        signal,
      )
      signal.throwIfAborted()
      if (this.generation !== epoch) return
      this.db.transaction(() => {
        const dim = vectors[0].length
        if (observedDim !== undefined && observedDim !== dim)
          throw new Error('向量服务在同一索引任务中返回了不同维度')
        observedDim = dim
        if (this.dimension() !== dim) {
          this.clearVectors(dim)
          done = 0
          total = count()
        }
        const mark = this.db.prepare(
          'UPDATE transcript_chunks SET embedding_model=? WHERE id=? AND transcript_id=? AND chunk_text=?',
        )
        for (const [i, c] of batch.entries())
          if (mark.run(key, c.id, c.tid, c.text).changes) {
            this.db.prepare('DELETE FROM vec_transcript_chunks WHERE chunk_id=?').run(BigInt(c.id))
            this.db
              .prepare('INSERT INTO vec_transcript_chunks(chunk_id,embedding) VALUES(?,?)')
              .run(BigInt(c.id), Buffer.from(Float32Array.from(vectors[i]).buffer))
          }
      })()
      done += batch.length
      progress(Math.min(99, Math.floor((done * 100) / Math.max(1, total))))
    }
  }
  async find(f: Params<'search'>, signal = new AbortController().signal): Promise<SearchHit[]> {
    const filter = {
      group: f.groupId ?? null,
      dir: f.directoryId ?? null,
      source: f.source ?? 'all',
      stream: f.streamer ?? '',
      from: f.from ?? null,
      until: f.until ?? null,
    }
    const terms = String(this.db.prepare('SELECT lcut_tokens(?)').pluck().get(f.query))
      .split(' ')
      .filter(Boolean)
    const model = this.settings.read().embedding,
      epoch = this.generation
    const lexical =
      (f.mode !== 'semantic' || !model.baseUrl) && terms.length
        ? (this.db
            .prepare(
              `SELECT s.id,s.transcript_id tid,s.start_ms ms FROM transcript_segments_fts JOIN transcript_segments s ON s.id=transcript_segments_fts.rowid
     JOIN transcripts t ON t.id=s.transcript_id JOIN recordings r ON r.id=t.recording_id
     WHERE transcript_segments_fts MATCH @match AND ${scope} ORDER BY rank LIMIT 80`,
            )
            .all({
              ...filter,
              match: terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' OR '),
            }) as { id: number; tid: number; ms: number }[])
        : []
    const ranks = new Map<number, { score: number; sources: string[] }>()
    const add = (id: number, i: number, source: string) => {
      const r = ranks.get(id) ?? { score: 0, sources: [] }
      if (!r.sources.includes(source)) {
        r.score += 1 / (61 + i)
        r.sources.push(source)
        ranks.set(id, r)
      }
    }
    lexical.forEach((row, i) => add(row.id, i, '关键词'))
    if (f.mode !== 'keyword' && model.baseUrl) {
      const [vec] = await this.vectors([f.query], signal)
      if (epoch === this.generation && vec.length !== this.dimension()) {
        this.reset(vec.length)
        this.requestIndex()
      } else if (epoch === this.generation) {
        const semantic = this.db
          .prepare(
            `SELECT c.transcript_id tid,c.start_ms a,c.end_ms b FROM (
      SELECT chunk_id,distance FROM vec_transcript_chunks WHERE embedding MATCH @vector AND k=60 AND chunk_id IN (
       SELECT c.id FROM transcript_chunks c JOIN transcripts t ON t.id=c.transcript_id JOIN recordings r ON r.id=t.recording_id
       WHERE c.embedding_model=@model AND ${scope}) ORDER BY distance
     ) AS nearest JOIN transcript_chunks c ON c.id=nearest.chunk_id ORDER BY nearest.distance`,
          )
          .all({
            ...filter,
            vector: Buffer.from(Float32Array.from(vec).buffer),
            model: JSON.stringify(model),
          }) as { tid: number; a: number; b: number }[]
        const first = this.db.prepare(
          'SELECT id FROM transcript_segments WHERE transcript_id=? AND start_ms>=? AND start_ms<? ORDER BY start_ms LIMIT 1',
        )
        semantic.forEach((c, i) => {
          const row =
            lexical.find((r) => r.tid === c.tid && r.ms >= c.a && r.ms < c.b) ??
            (first.get(c.tid, c.a, c.b) as { id: number } | undefined)
          if (row) add(row.id, i, '语义')
        })
      }
    }
    const get = this.db.prepare(
      `SELECT ${cueFields},s.transcript_id tid,r.id recordingId,r.title,${sourceStatus('r.id')} syncStatus,
      coalesce(r.streamer_name,'') streamer FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id AND t.is_active=1
      JOIN recordings r ON r.id=t.recording_id WHERE s.id=? AND ${visibleRecording('r.id')}`,
    )
    const around = this.db.prepare(
      `SELECT ${cueFields} FROM transcript_segments s WHERE s.transcript_id=? AND s.text<>'' AND s.end_ms>=? AND s.start_ms<=? ORDER BY s.seq`,
    )
    const result: SearchHit[] = []
    const online = new Map<number, boolean>()
    for (const [id, rank] of [...ranks].sort((a, b) => b[1].score - a[1].score).slice(0, 40)) {
      signal.throwIfAborted()
      const row = get.get(id) as
        | (Cue & {
            tid: number
            recordingId: number
            title: string
            streamer: string
            syncStatus: SearchHit['syncStatus']
          })
        | undefined
      if (!row) continue
      const { tid, recordingId, title, streamer, syncStatus, ...cue } = row
      if (!online.has(recordingId)) online.set(recordingId, await this.online(recordingId))
      result.push({
        cue,
        recordingId,
        syncStatus,
        title,
        streamer,
        context: around.all(tid, cue.startMs - 30000, cue.endMs + 30000) as Cue[],
        online: online.get(recordingId)!,
        terms,
        ...rank,
      })
    }
    return result
  }
}
