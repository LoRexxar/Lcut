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
import { audioConcat, audioInputs, musicFilters, musicOffset, pickMoment, soundtracks, subtitleAss, type MusicMix } from './effects'
import { exportSubtitleText } from './subtitle-boundary'
import { ClipCaptionStore, type ReviewClipCaptions } from './clip-caption-store'
import type { MusicMood } from './caption-review'
import { audioDemuxers, MusicLibrary, musicCredit, type Selection } from './music-library'

export type ClipJob = Interval & {
  recordingId: number
  mode: ExtractInput['mode']
  subtitles: boolean
  burn?: ExtractInput['burn']
  subtitleReview?: boolean
  music?: MusicMix
  file: string
}

export class Extractor {
  private encoder?: Promise<string>
  private readonly music = new Map<number, string>()
  private readonly captions: ClipCaptionStore
  readonly musicLibrary: MusicLibrary
  constructor(
    private db: Store['sqlite'],
    private dataDir: string,
    private tools: SidecarManager,
    private source: (id: number) => Promise<Source | null>,
    calibrate?: (source: Source, spans: Segment[], signal: AbortSignal) => Promise<Line[][]>,
    polish?: ReviewClipCaptions,
    hotwords?: () => string,
    library?: MusicLibrary,
  ) {
    this.captions = new ClipCaptionStore(db, calibrate, polish, hotwords)
    this.musicLibrary = library ?? new MusicLibrary(db, dataDir, tools, fetch)
  }

  private overrides(): Partial<ClipSettings> {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='clips'").pluck().get() as
      | string
      | undefined
    return row ? JSON.parse(row) : {}
  }
  settings(): ClipSettings {
    return { directory: join(this.dataDir, 'clips'), editor: '', autoPolish: true, ...this.overrides() }
  }
  preference(key: 'directory' | 'editor', value: string) {
    const prefs = this.overrides()
    if (value) prefs[key] = value
    else delete prefs[key]
    this.db
      .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('clips',?)")
      .run(JSON.stringify(prefs))
    return this.settings()
  }
  autoPolish(enabled: boolean) {
    this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('clips',?)")
      .run(JSON.stringify({ ...this.overrides(), autoPolish: enabled }))
    return this.settings()
  }

  async captionDraft(id: number, range: Interval, polish: boolean, signal: AbortSignal) {
    const parts = segmentsOf(range)
    if (!polish && !this.captions.needsRetime(id, parts)) return this.captions.peek(id, parts)
    const src = await this.source(id)
    if (!src) return this.captions.peek(id, parts)
    return this.captions.prepare(id, src, parts, polish && this.settings().autoPolish, signal)
  }

  async polishFindings(id: number, findings: Interval[], signal: AbortSignal) {
    if (!this.settings().autoPolish) return
    let unavailable = 0
    for (const finding of findings) {
      signal.throwIfAborted()
      try {
        if ((await this.captionDraft(id, finding, true, signal)).state !== 'reviewed') unavailable++
      } catch {
        signal.throwIfAborted()
        unavailable++
      }
    }
    if (unavailable) return `${unavailable} 条高光未能应用模型精校，保留高光和本地字幕。`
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
  private soundtrack(mood: MusicMood) { return join(dirname(this.tools.directory), 'music', soundtracks[mood].file) }
  async selectMusic(file?: string, mood: MusicMood = 'comic') {
    if (!file) file = this.soundtrack(mood)
    else await this.musicLibrary.duration(file)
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
    const music = input.music && this.musicOptions(input.music)
    const mode = input.burn || music || input.subtitleReview && input.subtitles ? 'accurate' : input.mode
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
        subtitleReview: input.subtitleReview,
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
    let captions: Awaited<ReturnType<ClipCaptionStore['prepare']>> | undefined
    let videoMoved = false,
      subtitleMoved = false,
      creditMoved = false,
      saved = false
    let credit: ReturnType<Extractor['musicDetails']> | undefined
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
      if (job.mode === 'accurate' && (job.burn || job.subtitles || job.music?.smart))
        captions = await this.captions.prepare(job.recordingId, src, parts, !!job.subtitleReview && this.settings().autoPolish, signal)
      if (job.mode === 'accurate' && (parts.length > 1 || job.burn || job.music)) {
        const audio = await this.hasAudio(src, signal)
        const filters: string[] = [], labels: string[] = []
        const inputs = audioInputs(sourceArgs, parts)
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
          if (!captions?.cues.length) throw new Error('该区间没有可烧录的字幕')
          const size = JSON.parse(await this.tools.run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height', '-of', 'json', ...input], 30000, signal)).streams[0]
          const filename = 'lcut-' + randomUUID() + '.ass'
          const file = join(dirname(job.file), filename)
          temporary.push(file)
          await writeFile(file, '\uFEFF' + subtitleAss(captions.cues, job.burn, size?.width, size?.height), 'utf8')
          filters.push('[v]ass=filename=' + filename + '[outv]')
          outputVideo = '[outv]'
        }
        if (job.music) {
          const resolved = await this.chooseMix(job.recordingId, job, job.music, captions, !!job.subtitleReview, signal)
          credit = resolved
          if (resolved.mix.path) {
            inputs.push(...this.musicInput(resolved.mix, seconds))
            filters.push(...musicFilters(parts.length, seconds, resolved.mix, audio))
          }
        }
        await encode([...inputs, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
          '-map', outputVideo, ...(credit?.mix.path ? ['-map', '[outa]'] : audio ? ['-map', '[a]'] : []),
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
        const cues = captions?.cues ?? this.losslessCues(job, parts, subtitleOffsets)
        srt = stem + '.srt'
        await writeFile(stem + '.partial.srt', cues.length ? formatSubtitles(cues, 'srt') : '', 'utf8')
      }
      const creditFile = stem + '.用曲.md'
      const creditTemp = stem + '.partial.用曲.md'
      if (credit) {
        temporary.push(creditTemp)
        await writeFile(creditTemp, musicCredit(credit.selection, credit, seconds * 1000), 'utf8')
      }
      signal.throwIfAborted()
      await rename(temp, job.file)
      videoMoved = true
      if (srt) {
        await rename(stem + '.partial.srt', srt)
        subtitleMoved = true
      }
      if (credit) {
        await rename(creditTemp, creditFile)
        creditMoved = true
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
      const warnings = []
      if (captions?.unaligned) warnings.push(`有 ${captions.unaligned} 条字幕无法核实裁剪处的文字，导出已标注待校对，原字幕已保留。`)
      if (job.subtitleReview && captions?.state !== 'reviewed') warnings.push('模型精校未应用，已导出本地字幕。')
      if (credit?.selection?.fallback) warnings.push(credit.selection.fallback)
      return warnings.join(' ') || undefined
    } finally {
      await Promise.all(temporary.map((file) => rm(file, { force: true })))
      if (!saved)
        await Promise.all(
          [
            temp,
            stem + '.partial.srt',
            ...(videoMoved ? [job.file] : []),
            ...(subtitleMoved && srt ? [srt] : []),
            ...(creditMoved ? [stem + '.用曲.md'] : []),
          ].map((f) => rm(f, { force: true })),
        )
    }
  }
  private losslessCues(job: ClipJob, parts: Segment[], offsets: number[]) {
    const query = this.db.prepare(`SELECT s.start_ms startMs,s.end_ms endMs,coalesce(s.edited_text,s.text) text
      FROM transcript_segments s JOIN transcripts t ON t.id=s.transcript_id
      WHERE t.recording_id=? AND t.is_active=1 AND s.end_ms>? AND s.start_ms<? ORDER BY s.start_ms,s.seq`)
    let offset = 0
    return parts.flatMap(({ startMs, endMs }, i) => {
      offset = offsets[i] ?? offset
      const rows = (query.all(job.recordingId, startMs, endMs) as Line[]).map((line) => ({
        startMs: Math.max(line.startMs, startMs) - startMs + offset,
        endMs: Math.min(line.endMs, endMs) - startMs + offset, text: exportSubtitleText(line.text),
      }))
      offset += endMs - startMs
      return rows.filter((line) => line.endMs > line.startMs && line.text)
    })
  }

  private musicOptions(input: NonNullable<ExtractInput['music']>): MusicMix {
    const { track, smart, ...options } = input
    if (track === 'auto') return { ...options, smart: true }
    const path = this.musicPath(track)
    if (!path) throw new Error('请重新选择配乐文件')
    return { ...options, path, smart }
  }

  private musicDetails(mix: MusicMix, selection?: Selection) {
    const bundled = (Object.keys(soundtracks) as MusicMood[]).find((mood) => this.soundtrack(mood) === mix.path)
    const track = selection?.track
    const reference = track ?? (bundled ? soundtracks[bundled] : undefined)
    return { mix, selection, name: reference?.title ?? (mix.path ? basename(mix.path) : '无配乐'),
      page: reference?.page, artist: reference?.artist, license: reference?.license }
  }

  private async chooseMix(recordingId: number, range: Interval, mix: MusicMix,
    captions: Awaited<ReturnType<ClipCaptionStore['prepare']>> | undefined, explicit: boolean, signal: AbortSignal) {
    const parts = segmentsOf(range), duration = activeDuration(range)
    const suggested = captions?.music
    const moment = suggested && suggested.startMs >= duration * .40 ? suggested :
      { ...pickMoment(captions?.cues ?? [], parts, duration), ...(suggested && { mood: suggested.mood }) }
    if (mix.path) {
      const path = mix.path, trackMs = await this.musicLibrary.duration(path, signal).catch(() => undefined)
      signal.throwIfAborted()
      const mood = (Object.keys(soundtracks) as MusicMood[]).find((item) => this.soundtrack(item) === path)
      if (trackMs) return this.musicDetails({ ...mix, trackMs, moment: mix.smart ? { ...moment, mood: mood ?? moment.mood } : undefined })
      return this.musicDetails({ ...mix, path: undefined }, { plan: { trackId: 'none', sourceMs: 0, enterMs: 0, endMs: duration, gain: 0 },
        fallback: '手选曲目无法读取，已保留原声。' })
    }
    const authorized = explicit || !!this.db.prepare(`SELECT 1 FROM highlights WHERE recording_id=? AND start_ms=? AND end_ms=? AND segments_json IS ?
      AND source IN ('ai_auto','favorite') AND status<>'dismissed' LIMIT 1`)
      .get(recordingId, range.startMs, range.endMs, segmentJson(range))
    const selected = await this.musicLibrary.choose({ recordingId, cuts: JSON.stringify(parts), title: range.title, durationMs: duration,
      cues: captions?.cues ?? [], moment, authorized }, signal)
    return this.musicDetails({ ...mix, path: selected.path, moment,
      arrangement: selected.plan, trackMs: selected.durationMs }, selected)
  }

  private musicInput(mix: MusicMix, seconds: number, offset = 0) {
    return ['-stream_loop', '-1', '-protocol_whitelist', 'file,pipe', '-format_whitelist', audioDemuxers,
      '-t', String(musicOffset(mix, offset) + seconds + .1), '-i', mix.path!]
  }

  private async hasAudio(src: Source, signal: AbortSignal) {
    return (await this.tools.run('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=index', '-of', 'csv=p=0', ...sourceInput(src)], 30_000, signal)).trim() !== ''
  }

  async mixPreview(id: number, range: Interval, music: NonNullable<ExtractInput['music']>, subtitleReview = false) {
    const src = await this.source(id)
    if (!src || range.endMs > this.recording(id).durationMs) throw new Error('请先选择可以播放的片段')
    const signal = AbortSignal.timeout(75_000)
    const parts = segmentsOf(range), duration = activeDuration(range)
    const options = this.musicOptions(music)
    const captions = options.smart ? await this.captions.prepare(id, src, parts, subtitleReview && this.settings().autoPolish, signal) : undefined
    const { mix, name } = await this.chooseMix(id, range, options, captions, subtitleReview, signal)
    const focus = mix.arrangement?.dip?.startMs ?? (mix.arrangement?.enterMs || mix.moment?.startMs || 0)
    const startMs = Math.max(0, Math.min(duration - 12_000, focus - 5500))
    const endMs = Math.min(duration, startMs + 12_000)
    let at = 0
    const sections = parts.flatMap((part) => {
      const length = part.endMs - part.startMs, cutStart = Math.max(0, startMs - at), cutEnd = Math.min(length, endMs - at)
      at += length
      return cutStart < cutEnd ? [{ startMs: part.startMs + cutStart, endMs: part.startMs + cutEnd }] : []
    })
    const original = await this.hasAudio(src, signal)
    const input = sourceInput(src)
    const inputs = original ? audioInputs([...input.slice(0, -1), '-i', input.at(-1)!], sections) : []
    const seconds = (endMs - startMs) / 1000
    const filters = original ? audioConcat(sections) : []
    if (mix.path) {
      inputs.push(...this.musicInput(mix, seconds, startMs / 1000))
      filters.push(...musicFilters(original ? sections.length : 0, seconds, mix, original, startMs / 1000, duration / 1000))
    } else if (!original) inputs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
    const task = this.tools.streamFFmpeg([...inputs,
      ...(filters.length ? ['-filter_complex_threads', '1', '-filter_complex', filters.join(';')] : []),
      '-map', mix.path ? '[outa]' : original ? '[a]' : '0:a:0', '-t', String(seconds), '-c:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1'], signal)
    const [bytes] = await Promise.all([(async () => {
      const chunks: Buffer[] = []
      for await (const chunk of task.stdout) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks).toString('base64')
    })(), task.done])
    return { audio: bytes, name, startMs }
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
