import { feedGroupFilter, feedGroupName } from '../library/groups'
import { activeDuration, segmentJson, segmentsOf, storedSegments } from '../../../shared/ipc/clips'
import type { ClipFilter, LibraryAsset, Favorite } from '../../../shared/ipc/clips'
import { sourceExtension, sourceInput, type Source } from '../source'
import { randomUUID } from 'node:crypto'
import { mkdir, stat, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Store } from '../../db'
import type { SidecarManager } from '../../sidecars/manager'
import type { Asset, ClipSettings, ExtractInput, Interval, Segment } from '../../../shared/ipc/clips'
import { formatSubtitles, type Line } from '../asr/subtitles'
import { musicFilters, subtitleAss, writeBuiltinMusic, type MusicMix } from './effects'
import { alignExportSubtitle, exportSubtitleText } from './subtitle-boundary'

export type ClipJob = Interval & {
  recordingId: number
  mode: ExtractInput['mode']
  subtitles: boolean
  burn?: ExtractInput['burn']
  music?: MusicMix
  file: string
}

export class Extractor {
  private encoder?: Promise<string>
  private readonly music = new Map<number, string>()
  private builtinMusic?: Promise<string>
  constructor(
    private db: Store['sqlite'],
    private dataDir: string,
    private tools: SidecarManager,
    private source: (id: number) => Promise<Source | null>,
    private calibrate?: (source: Source, spans: Segment[], signal: AbortSignal) => Promise<Line[][]>,
  ) {}

  private overrides(): Partial<ClipSettings> {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='clips'").pluck().get() as
      | string
      | undefined
    return row ? JSON.parse(row) : {}
  }
  settings(): ClipSettings {
    return { directory: join(this.dataDir, 'clips'), editor: '', ...this.overrides() }
  }
  preference(key: keyof ClipSettings, value: string) {
    const prefs = this.overrides()
    if (value) prefs[key] = value
    else delete prefs[key]
    this.db
      .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('clips',?)")
      .run(JSON.stringify(prefs))
    return this.settings()
  }
  favorites() {
    const rows = this.db.prepare(`
      SELECT h.id,h.recording_id recordingId,r.title recordingTitle,h.title,h.start_ms startMs,h.end_ms endMs,h.segments_json segmentsJson
      FROM highlights h JOIN recordings r ON r.id=h.recording_id
      WHERE h.source='favorite' ORDER BY h.id DESC
    `).all() as (Favorite & { segmentsJson: string | null })[]
    return rows.map(storedSegments)
  }

  favoriteSave({ recordingId, range }: { recordingId: number; range: Interval }) {
    const { durationMs } = this.recording(recordingId)
    if (durationMs && range.endMs > durationMs) throw new Error('收藏区间超出录像时长')
    const existing = this.db.prepare("SELECT id FROM highlights WHERE recording_id=? AND source='favorite' AND start_ms=? AND end_ms=? AND segments_json IS ?")
      .pluck().get(recordingId, range.startMs, range.endMs, segmentJson(range))
    if (existing !== undefined) return Number(existing)
    return Number(this.db.prepare(`
      INSERT INTO highlights(recording_id,source,title,start_ms,end_ms,segments_json,feedback_at) VALUES(?,'favorite',?,?,?,?,?)
    `).run(recordingId, range.title, range.startMs, range.endMs, segmentJson(range), Date.now()).lastInsertRowid)
  }

  favoriteRename(id: number, title: string) {
    if (!this.db.prepare("UPDATE highlights SET title=? WHERE id=? AND source='favorite'").run(title, id).changes)
      throw new Error('收藏片段不存在')
  }

  favoriteRemove(id: number) {
    this.db.prepare("DELETE FROM highlights WHERE id=? AND source='favorite'").run(id)
  }

  recording(id: number) {
    const row = this.db
      .prepare(
        'SELECT title,duration_ms durationMs,video_codec videoCodec,audio_codec audioCodec FROM recordings WHERE id=?',
      )
      .get(id) as
      | { title: string; durationMs: number; videoCodec: string; audioCodec: string | null }
      | undefined
    if (!row) throw new Error('录像不存在')
    return row
  }
  musicPath(id: number) { return this.music.get(id) }
  async selectMusic(file?: string) {
    if (!file) {
      file = await (this.builtinMusic ??= (async () => {
        const directory = join(this.dataDir, 'music')
        await mkdir(directory, { recursive: true })
        const path = join(directory, 'light-walk.wav')
        await writeBuiltinMusic(path)
        return path
      })().catch((error) => {
        this.builtinMusic = undefined
        throw error
      }))
    } else {
      const stream = await this.tools.run('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
        '-show_entries', 'stream=index', '-of', 'csv=p=0', file])
      if (!stream.trim()) throw new Error('请选择含有音轨的本地音频')
    }
    const id = [...this.music].find(([, path]) => path === file)?.[0] ?? this.music.size + 1
    this.music.set(id, file)
    return id
  }
  async plan(input: ExtractInput): Promise<ClipJob[]> {
    const path = await this.source(input.recordingId)
    if (!path) throw new Error('原片离线，请先恢复本地副本')
    const { durationMs } = this.recording(input.recordingId)
    const directory = input.directory || this.settings().directory
    if (!isAbsolute(directory)) throw new Error('导出目录必须是绝对路径')
    const original = sourceExtension(path)
    const musicPath = input.music && this.musicPath(input.music.track)
    if (input.music && !musicPath) throw new Error('请重新选择配乐文件')
    const music = input.music && musicPath ? { volume: input.music.volume, fade: input.music.fade, duck: input.music.duck, path: musicPath } : undefined
    const mode = input.burn || music ? 'accurate' : input.mode
    let ext = '.mp4'
    if (mode === 'lossless') {
      if (original === '.mov') ext = '.mov'
      else if (original !== '.mp4') {
        const tracks = JSON.parse(
          await this.tools.run('ffprobe', [
            '-v',
            'error',
            '-show_entries',
            'stream=codec_type,codec_name',
            '-of',
            'json',
            ...sourceInput(path),
          ]),
        ).streams as { codec_type: string; codec_name: string }[]
        const video = tracks.find((track) => track.codec_type === 'video')
        const compatible =
          video &&
          ['h264', 'hevc', 'av1'].includes(video.codec_name) &&
          tracks
            .filter((track) => track.codec_type === 'audio')
            .every((track) => ['aac', 'mp3', 'ac3', 'eac3', 'alac'].includes(track.codec_name))
        if (!compatible) ext = '.mkv'
      }
    }
    return input.ranges.map((range) => {
      if (range.endMs > durationMs) throw new Error('出点超出录像时长')
      const name = range.title
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .slice(0, 72)
        .replace(/[. ]+$/, '')
      return {
        ...range,
        recordingId: input.recordingId,
        mode,
        subtitles: input.subtitles,
        burn: input.burn,
        music,
        file: join(directory, '片段-' + name + '-' + randomUUID() + ext),
      }
    })
  }
  async inspect(path: string, signal?: AbortSignal) {
    const json = JSON.parse(
      await this.tools.run(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_type:format=duration',
          '-of',
          'json',
          path,
        ],
        30000,
        signal,
      ),
    )
    const duration = Math.round(Number(json.format.duration) * 1000)
    if (!json.streams.length || !(duration > 0)) throw new Error('请选择具有有效时长的视频文件')
    return duration
  }
  async run(job: ClipJob, progress: (p: number) => void, signal: AbortSignal) {
    if (this.db.prepare('SELECT 1 FROM extracted_clips WHERE video_path=?').get(job.file)) return
    const src = await this.source(job.recordingId)
    if (!src) throw new Error('原片离线，请恢复副本后重试')
    const ext = extname(job.file),
      stem = job.file.slice(0, -ext.length),
      temp = stem + '.partial' + ext
    const parts = segmentsOf(job)
    const seconds = activeDuration(job) / 1000
    const codec =
      job.mode === 'lossless'
        ? ['-c', 'copy', '-avoid_negative_ts', 'make_zero']
        : [
            '-c:v',
            await (this.encoder ??= this.tools
              .probeEncoders(true)
              .then((a) => a.find((x) => x.available)?.name ?? 'libx264')),
            '-c:a',
            'aac',
          ]
    await mkdir(dirname(job.file), { recursive: true })
    let srt: string | null = null
    let captions: { cues: Line[]; unaligned: number } | undefined
    let videoMoved = false,
      subtitleMoved = false,
      saved = false
    const input = sourceInput(src)
    const sourceArgs = [...input.slice(0, -1), '-i', input.at(-1)!]
    const temporary: string[] = []
    const subtitleOffsets: number[] = []
    // concat 使用分片容器时长，流复制还会把入点向前移动到关键帧。
    const timing = async (file: string) => {
      const result = JSON.parse(await this.tools.run('ffprobe', ['-v', 'error', '-select_streams', 'V:0',
        '-show_entries', 'stream=start_time:format=start_time,duration', '-of', 'json', file], 30000, signal))
      return { video: Number(result.streams[0].start_time ?? 0), start: Number(result.format.start_time ?? 0),
        duration: Number(result.format.duration) }
    }
    const encode = async (args: string[], output: string, offset = 0, cwd?: string) => {
      const task = this.tools.streamFFmpeg(['-y', ...args, '-progress', 'pipe:1', '-nostats', output], signal, cwd)
      createInterface({ input: task.stdout }).on('line', (line) => {
        if (line.startsWith('out_time_us=')) {
          const elapsed = Number(line.slice(12)) / 1e6
          if (Number.isFinite(elapsed)) progress(Math.max(0, Math.min(99, Math.floor(100 * (offset + elapsed) / seconds))))
        }
      })
      await task.done
    }
    try {
      if (job.mode === 'accurate' && (parts.length > 1 || job.burn || job.music)) {
        const audio = (await this.tools.run('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
          '-show_entries', 'stream=index', '-of', 'csv=p=0', ...input], 30000, signal)).trim() !== ''
        const filters: string[] = [], labels: string[] = []
        const inputs = parts.flatMap((part) => ['-ss', String(part.startMs / 1000),
          '-t', String((part.endMs - part.startMs) / 1000 + .5), '-threads', '2', ...sourceArgs])
        for (const [i, part] of parts.entries()) {
          const length = (part.endMs - part.startMs) / 1000
          filters.push(`[${i}:V:0]trim=duration=${length},setpts=PTS-STARTPTS[v${i}]`)
          labels.push('[v' + i + ']')
          if (audio) {
            filters.push(`[${i}:a:0]atrim=duration=${length},asetpts=PTS-STARTPTS[a${i}]`)
            labels.push('[a' + i + ']')
          }
        }
        filters.push(labels.join('') + 'concat=n=' + parts.length + ':v=1:a=' + Number(audio) + '[v]' + (audio ? '[a]' : ''))
        let outputVideo = '[v]'
        if (job.burn) {
          captions = await this.exportCues(job, src, parts, subtitleOffsets, signal)
          if (!captions.cues.length) throw new Error('该区间没有可烧录的字幕')
          const filename = 'lcut-' + randomUUID() + '.ass'
          const file = join(dirname(job.file), filename)
          temporary.push(file)
          await writeFile(file, '\uFEFF' + subtitleAss(captions.cues, job.burn), 'utf8')
          filters.push('[v]ass=filename=' + filename + '[outv]')
          outputVideo = '[outv]'
        }
        if (job.music) {
          inputs.push('-stream_loop', '-1', '-t', String(seconds), '-i', job.music.path)
          filters.push(...musicFilters(parts.length, seconds, job.music, audio))
        }
        await encode([...inputs, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
          '-map', outputVideo, ...(job.music ? ['-map', '[outa]'] : audio ? ['-map', '[a]'] : []),
          '-t', String(seconds), ...codec], temp, 0, dirname(job.file))
      } else {
        let offset = 0, concatSeconds = 0, firstVideoTime = 0
        for (const [i, part] of parts.entries()) {
          const length = (part.endMs - part.startMs) / 1000
          const output = parts.length === 1 ? temp : stem + '.part' + i + ext
          if (parts.length > 1) temporary.push(output)
          await encode([...(part.startMs ? ['-ss', String(part.startMs / 1000)] : []), ...sourceArgs,
            '-t', String(length), '-map', '0:V:0', '-map', '0:a?', ...codec], output, offset)
          if (parts.length > 1 && job.subtitles) {
            const packet = await this.tools.run('ffmpeg', ['-v', 'error', '-ss', String(part.startMs / 1000),
              ...sourceArgs, '-frames:v', '1', '-map', '0:V:0', '-c', 'copy', '-avoid_negative_ts', 'disabled',
              '-f', 'framecrc', 'pipe:1'], 30000, signal)
            const base = packet.match(/#tb 0: (\d+)\/(\d+)/)
            const pts = packet.match(/^0,\s*-?\d+,\s*(-?\d+),/m)
            if (!base || !pts) throw new Error('无法读取无损分片的首帧时间')
            const t = await timing(output)
            const relativeVideoTime = t.video - t.start
            if (!i) firstVideoTime = relativeVideoTime
            subtitleOffsets.push(1000 * (concatSeconds + relativeVideoTime - Number(pts[1]) * Number(base[1]) / Number(base[2])))
            concatSeconds += t.duration
          }
          offset += length
        }
        if (parts.length > 1) {
          const list = stem + '.ffconcat'
          const entries = temporary.map((file) => "file '" + basename(file).replaceAll("'", "'\\''") + "'")
          temporary.push(list)
          await writeFile(list, entries.join('\n'), 'utf8')
          await encode(['-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy'], temp)
          if (job.subtitles) {
            const muxShift = (await timing(temp)).video - firstVideoTime
            for (let i = 0; i < subtitleOffsets.length; i++) subtitleOffsets[i] = Math.round(subtitleOffsets[i] + 1000 * muxShift)
          }
        }
      }
      const duration = await this.inspect(temp, signal),
        size = (await stat(temp)).size
      if (job.subtitles) {
        captions ??= await this.exportCues(job, src, parts, subtitleOffsets, signal)
        srt = stem + '.srt'
        await writeFile(stem + '.partial.srt', captions.cues.length ? formatSubtitles(captions.cues, 'srt') : '', 'utf8')
      }
      signal.throwIfAborted()
      await rename(temp, job.file)
      videoMoved = true
      if (srt) {
        await rename(stem + '.partial.srt', srt)
        subtitleMoved = true
      }
      signal.throwIfAborted()
      this.db.transaction(() => {
        const id = this.db
          .prepare(
            'INSERT INTO extracted_clips(recording_id,title,start_ms,end_ms,extract_mode,video_path,subtitle_srt_path,file_size) VALUES(?,?,?,?,?,?,?,?)',
          )
          .run(
            job.recordingId,
            job.title,
            job.startMs,
            job.endMs,
            job.mode,
            job.file,
            srt,
            size,
          ).lastInsertRowid
        this.db
          .prepare(
            "INSERT INTO publish_assets(source_type,extracted_clip_id,recording_id,title,file_path,duration_ms) VALUES('extracted_clip',?,?,?,?,?)",
          )
          .run(id, job.recordingId, job.title, job.file, duration)
      })()
      saved = true
      if (captions?.unaligned) return `有 ${captions.unaligned} 条字幕无法核实裁剪处的文字，导出已标注待校对，原字幕已保留。`
    } finally {
      await Promise.all(temporary.map((file) => rm(file, { force: true })))
      if (!saved)
        await Promise.all(
          [
            temp,
            stem + '.partial.srt',
            ...(videoMoved ? [job.file] : []),
            ...(subtitleMoved && srt ? [srt] : []),
          ].map((f) => rm(f, { force: true })),
        )
    }
  }
  private async exportCues(job: ClipJob, src: Source, parts: Segment[], offsets: number[], signal: AbortSignal) {
    const query = this.db.prepare(`SELECT s.start_ms startMs,s.end_ms endMs,coalesce(s.edited_text,s.text) text
      FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id
      WHERE t.recording_id=? AND t.is_active=1 AND s.end_ms>? AND s.start_ms<? ORDER BY s.start_ms,s.seq`)
    const groups = parts.map(({ startMs, endMs }) =>
      (query.all(job.recordingId, startMs, endMs) as Line[]).filter((line) => line.text.trim()))
    const needsTiming = (line: Line, part: Segment) => job.mode === 'accurate' &&
      (line.endMs - line.startMs >= 4500 || /[。！？!?；;][^\p{L}\p{N}]*[\p{L}\p{N}]/u.test(line.text)) &&
      (part.startMs - line.startMs > 350 || line.endMs - part.endMs > 350)
    const edges = parts.flatMap((part, i) => groups[i].filter((line) => needsTiming(line, part))
      .map((line) => ({ line, span: { startMs: Math.max(part.startMs, line.startMs), endMs: Math.min(part.endMs, line.endMs) } })))
    const timed = edges.length && this.calibrate ? await this.calibrate(src, edges.map(({ span }) => span), signal)
      .catch(() => { signal.throwIfAborted(); return [] }) : []
    let unaligned = 0
    const replacement = new Map(edges.map(({ line, span }, i) => {
      const result = alignExportSubtitle(line, span, timed[i] ?? [])
      if (result?.text && result.endMs > result.startMs) return [line, result] as const
      unaligned++
      return [line, { ...span, text: '〔字幕边界待校对〕' }] as const
    }))
    let offset = 0
    const cues = parts.flatMap(({ startMs, endMs }, i) => {
      offset = offsets[i] ?? offset
      const rows = groups[i].map((line) => replacement.get(line) ?? line)
        .map((line) => ({ startMs: Math.max(line.startMs, startMs) - startMs + offset,
          endMs: Math.min(line.endMs, endMs) - startMs + offset, text: exportSubtitleText(line.text) }))
      offset += endMs - startMs
      return rows.filter((line) => line.endMs > line.startMs && line.text)
    })
    return { cues, unaligned }
  }
  list(id: number): Asset[] {
    return this.db
      .prepare(
        `SELECT a.id,a.extracted_clip_id clipId,a.title,a.file_path path,a.duration_ms durationMs,a.source_type source,
      c.extract_mode mode,c.start_ms startMs,c.end_ms endMs FROM publish_assets a LEFT JOIN extracted_clips c ON c.id=a.extracted_clip_id
      WHERE a.recording_id=? AND a.source_type IN ('extracted_clip','external_refined') ORDER BY a.id DESC`,
      )
      .all(id) as Asset[]
  }
  async allClips(filter: ClipFilter = {}): Promise<LibraryAsset[]> {
    const rows = this.db.prepare(`
      SELECT a.id,a.extracted_clip_id clipId,a.title,a.file_path path,a.duration_ms durationMs,
        a.source_type source,c.extract_mode mode,c.start_ms startMs,c.end_ms endMs,
        a.recording_id recordingId,r.title recordingTitle,a.created_at createdAt,${feedGroupName} groupName
      FROM publish_assets a LEFT JOIN extracted_clips c ON c.id=a.extracted_clip_id
      LEFT JOIN recordings r ON r.id=a.recording_id
      WHERE ${feedGroupFilter}
        AND (@recording IS NULL OR r.id=@recording) AND (@source='all' OR a.source_type=@source)
        AND (instr(lower(a.title),lower(@keyword)) OR instr(lower(r.title),lower(@keyword)))
      ORDER BY a.created_at DESC,a.id DESC
    `).all({ group: filter.groupId ?? null, recording: filter.recordingId ?? null,
      source: filter.source ?? 'all', keyword: filter.keyword?.trim() ?? '' }) as LibraryAsset[]
    return Promise.all(rows.map(async (row) => {
      const file = await stat(row.path).catch(() => null)
      return { ...row, exists: !!file?.isFile(), fileSize: file?.size ?? null }
    }))
  }

  playbackAsset(id: number) {
    return this.db.prepare(`SELECT file_path path, duration_ms durationMs, NULL audioCodec FROM publish_assets
      WHERE id=?`).get(id) as
      { path: string; durationMs: number; audioCodec: null } | undefined
  }

  async attach(recordingId: number, clipId: number | null, file: string) {
    this.recording(recordingId)
    const duration = await this.inspect(file)
    if (
      clipId !== null &&
      !this.db.prepare('SELECT 1 FROM extracted_clips WHERE recording_id=? AND id=?').get(recordingId, clipId)
    )
      throw new Error('片段与原录像不匹配')
    this.db
      .prepare(
        "INSERT INTO publish_assets(source_type,extracted_clip_id,recording_id,title,file_path,duration_ms) VALUES('external_refined',?,?,?,?,?)",
      )
      .run(clipId, recordingId, basename(file, extname(file)), file, duration)
  }
  asset(id: number) {
    const a = this.db
      .prepare(
        "SELECT file_path path,source_type source,extracted_clip_id clipId FROM publish_assets WHERE id=?",
      )
      .get(id) as Pick<LibraryAsset, 'path' | 'source' | 'clipId'> | undefined
    if (!a) throw new Error('资产记录不存在')
    return a
  }
  remove(id: number) {
    const a = this.asset(id)
    if (this.db.prepare('SELECT 1 FROM publish_tasks WHERE asset_id=?').get(id))
      throw new Error('该成片已关联发布台账，无法删除记录')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM publish_assets WHERE id=?').run(id)
      if (a.source === 'extracted_clip')
        this.db.prepare('DELETE FROM extracted_clips WHERE id=?').run(a.clipId)
    })()
  }
}
