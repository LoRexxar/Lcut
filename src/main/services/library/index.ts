import { createHash } from 'node:crypto'
import { open, readdir, stat, realpath, mkdir, readFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { watch, type FSWatcher } from 'chokidar'
import type { Store } from '../../db'
import type { SidecarManager } from '../../sidecars/manager'
import type { Directory, Params, Recording } from '../../../shared/ipc/media'

const video = /\.(mp4|flv|ts|mkv|mov)$/i
const sample = 1024 * 1024
export async function fingerprint(file: string, size: number) {
  const fd = await open(file, 'r')
  try {
    const digest = createHash('sha256')
    const length = Math.min(size, sample)
    const buffer = Buffer.alloc(length)
    for (const position of [0, Math.floor((size - length) / 2), size - length]) {
      let n = 0
      while (n < length) {
        const { bytesRead } = await fd.read(buffer, n, length - n, position + n)
        if (!bytesRead) throw new Error('文件在采样过程中发生变化')
        n += bytesRead
      }
      digest.update(buffer)
    }
    return digest.update(String(size)).digest('hex')
  } finally {
    await fd.close()
  }
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
async function fileStat(file: string) {
  try {
    return await stat(file)
  } catch (e) {
    if (!missing(e)) throw e
  }
}

export class Library {
  private watchers = new Map<number, { watcher: FSWatcher; timer?: NodeJS.Timeout }>()
  private stopping = false
  constructor(
    private db: Store['sqlite'],
    private dataDir: string,
    private tools: SidecarManager,
    private quietMs: () => number,
    private requestScan: (id: number) => void,
    private nas?: {
      ready: (recording: number, dir: number) => void
      match: (size: number, hash: string, signal: AbortSignal) => Promise<number | undefined>
      source: (id: number, hydrate: boolean) => Promise<string | null>
    },
  ) {}

  directories(): Directory[] {
    const rows = this.db
      .prepare(
        `SELECT id,name,path,coalesce(default_streamer,'') defaultStreamer,coalesce(default_category,'') defaultCategory,
      watch_enabled watchEnabled,enabled FROM storage_directories WHERE kind='local' AND NOT is_cache ORDER BY id`,
      )
      .all() as Directory[]
    return rows.map((r) => ({ ...r, enabled: !!r.enabled, watchEnabled: !!r.watchEnabled }))
  }
  async save(input: Params<'saveDirectory'>) {
    if (!isAbsolute(input.path)) throw new Error('请选择绝对目录')
    const old = this.directories().find((d) => d.id === input.id)
    const path = input.path === old?.path ? old.path : await realpath(input.path)
    const cacheRelative = relative(resolve(this.dataDir, 'nas-cache'), path)
    if (cacheRelative !== '..' && !cacheRelative.startsWith('..' + sep) && !isAbsolute(cacheRelative))
      throw new Error('拉取缓存由工作台管理，请选择其他录像目录')
    if ((!old || path !== old.path) && !(await stat(path)).isDirectory()) throw new Error('路径不是目录')
    if (this.directories().some((d) => d.id !== input.id && d.path.toLowerCase() === path.toLowerCase()))
      throw new Error('目录已存在')
    const values = [
      input.name,
      path,
      input.defaultStreamer,
      input.defaultCategory,
      +input.enabled,
      +input.watchEnabled,
    ]
    const id = this.db.transaction(() => {
      if (input.id === undefined)
        return Number(
          this.db
            .prepare(
              "INSERT INTO storage_directories(name,path,default_streamer,default_category,enabled,watch_enabled,kind) VALUES(?,?,?,?,?,?,'local')",
            )
            .run(...values).lastInsertRowid,
        )
      if (!old) throw new Error('目录已移除')
      if (path !== old.path)
        this.db.prepare('DELETE FROM recording_locations WHERE directory_id=?').run(old.id)
      this.db
        .prepare(
          'UPDATE storage_directories SET name=?,path=?,default_streamer=?,default_category=?,enabled=?,watch_enabled=? WHERE id=?',
        )
        .run(...values, old.id)
      return old.id
    })()
    await this.watchDirectory(id)
  }
  async remove(id: number) {
    this.db.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM recording_locations WHERE directory_id IN (SELECT id FROM storage_directories WHERE id=? AND kind='local' AND NOT is_cache)",
        )
        .run(id)
      this.db
        .prepare(
          "DELETE FROM sync_rules WHERE (source_dir_id=? OR target_dir_id=?) AND EXISTS(SELECT 1 FROM storage_directories WHERE id=? AND kind='local' AND NOT is_cache)",
        )
        .run(id, id, id)
      this.db.prepare("DELETE FROM storage_directories WHERE id=? AND kind='local' AND NOT is_cache").run(id)
    })()
    await this.unwatch(id)
  }
  private async unwatch(id: number) {
    const item = this.watchers.get(id)
    if (item) {
      this.watchers.delete(id)
      clearTimeout(item.timer)
      await item.watcher.close()
    }
  }
  async watchDirectory(id: number) {
    await this.unwatch(id)
    if (this.stopping || this.watchers.has(id)) return
    const d = this.directories().find((d) => d.id === id)
    if (!d?.enabled || !d.watchEnabled) return
    const watcher = watch(d.path, { ignoreInitial: true, followSymlinks: false })
    const item: { watcher: FSWatcher; timer?: NodeJS.Timeout } = { watcher }
    const changed = () => {
      clearTimeout(item.timer)
      item.timer = setTimeout(() => this.requestScan(id), 500)
    }
    this.watchers.set(id, item)
    watcher
      .on('all', (event, file) => {
        if (video.test(file) || event === 'unlinkDir' || event === 'addDir') changed()
      })
      .on('ready', changed)
      .on('error', (error) => {
        console.error('目录监听出错', d.path, error)
        changed()
      })
  }
  async stop() {
    this.stopping = true
    await Promise.all([...this.watchers.keys()].map((id) => this.unwatch(id)))
  }

  async scan(id: number, progress: (n: number) => void, signal: AbortSignal) {
    const d = this.directories().find((d) => d.id === id)
    if (!d?.enabled) return
    const observed = new Map<string, { size: number; mtimeMs: number }>()
    const seen = new Set<string>()
    const prior = this.db
      .prepare(
        'SELECT relative_path path, observed_size size, observed_mtime mtimeMs,state FROM recording_locations WHERE directory_id=?',
      )
      .all(id) as { path: string; size: number; mtimeMs: number; state: string }[]
    const known = new Map(prior.map((p) => [p.path, p]))
    const valid = () => {
      signal.throwIfAborted()
      return !!this.db
        .prepare('SELECT 1 FROM storage_directories WHERE id=? AND enabled=1 AND path=?')
        .get(id, d.path)
    }
    const walk = async (folder: string) => {
      const entries = await readdir(folder, { withFileTypes: true })
      for (const entry of entries) {
        signal.throwIfAborted()
        const path = join(folder, entry.name)
        if (entry.isDirectory()) {
          if (relative(join(this.dataDir, 'nas-cache'), path) === '') continue
          await walk(path)
          continue
        }
        if (!entry.isFile() || !video.test(entry.name)) continue
        const rel = relative(d.path, path),
          s = await fileStat(path)
        if (!s) continue
        seen.add(rel)
        const prev = known.get(rel)
        if (prev?.state !== 'present' || prev.size !== s.size || prev.mtimeMs !== s.mtimeMs)
          observed.set(rel, s)
      }
    }
    if (await fileStat(d.path)) await walk(d.path)
    if (!valid()) return
    this.db.transaction(() => {
      const mark = this.db.prepare(
        "UPDATE recording_locations SET state='missing' WHERE directory_id=? AND relative_path=?",
      )
      for (const p of prior) if (p.state === 'present' && !seen.has(p.path)) mark.run(id, p.path)
    })()
    const total = observed.size
    const errors: string[] = []
    // 写入几小时的直播不能独占扫描队列。跨两轮仍在增长的文件交给后续任务。
    for (let round = 0; observed.size && round < 2; round++) {
      await delay(this.quietMs(), undefined, { signal })
      for (const [rel, prev] of observed) {
        if (!valid()) return
        const path = join(d.path, rel)
        try {
          const s = await fileStat(path)
          if (s && (s.size !== prev.size || s.mtimeMs !== prev.mtimeMs)) {
            observed.set(rel, s)
            continue
          }
          if (s) {
            const hash = await fingerprint(path, s.size)
            const record = this.db
              .prepare('SELECT id,duration_ms duration FROM recordings WHERE fast_fingerprint=?')
              .get(hash) as { id: number; duration: number | null } | undefined
            const existing = record?.id ?? (await this.nas?.match(s.size, hash, signal))
            const meta = record?.duration ? null : await this.probe(path, hash, signal)
            const end = await fileStat(path)
            if (end && (s.size !== end.size || s.mtimeMs !== end.mtimeMs)) {
              observed.set(rel, end)
              continue
            }
            if (end && valid())
              this.db.transaction(() => {
                const recordingId =
                  existing ??
                  this.db
                    .prepare(
                      `INSERT INTO recordings(title,streamer_name,category,recorded_at,duration_ms,file_size,fast_fingerprint,video_codec,audio_codec,width,height,fps,thumb_path)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                    )
                    .run(
                      basename(path, extname(path)),
                      d.defaultStreamer,
                      d.defaultCategory,
                      Math.round(s.mtimeMs),
                      meta!.duration,
                      s.size,
                      hash,
                      meta!.video,
                      meta!.audio,
                      meta!.width,
                      meta!.height,
                      meta!.fps,
                      meta!.thumb,
                    ).lastInsertRowid
                if (existing && meta) this.saveProbe(existing, hash, meta)
                this.db
                  .prepare(
                    `INSERT INTO recording_locations(recording_id,directory_id,relative_path,state,verified_at,observed_size,observed_mtime) VALUES(?,?,?,'present',?,?,?)
                ON CONFLICT(directory_id,relative_path) DO UPDATE SET recording_id=excluded.recording_id,state='present',verified_at=excluded.verified_at,observed_size=excluded.observed_size,observed_mtime=excluded.observed_mtime`,
                  )
                  .run(recordingId, id, rel, Date.now(), s.size, s.mtimeMs)
                this.nas?.ready(Number(recordingId), id)
              })()
          }
        } catch (error) {
          signal.throwIfAborted()
          errors.push(rel + '：' + String(error))
        }
        observed.delete(rel)
        progress(Math.floor(((total - observed.size) * 99) / total))
      }
    }
    if (observed.size && valid()) this.requestScan(id)
    if (errors.length) throw new Error(errors.slice(0, 3).join('\n'))
  }
  private async probe(path: string, hash: string, signal: AbortSignal) {
    const raw = await this.tools.run(
      'ffprobe',
      ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', path],
      60000,
      signal,
    )
    const info = JSON.parse(raw) as {
      format: { duration: string }
      streams: {
        codec_type: string
        codec_name: string
        width: number
        height: number
        avg_frame_rate: string
      }[]
    }
    const v = info.streams.find((x) => x.codec_type === 'video'),
      a = info.streams.find((x) => x.codec_type === 'audio')
    if (!v) throw new Error('未找到视频轨道')
    const duration = Math.round(Number(info.format.duration) * 1000)
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('无法确定录像时长')
    const [num, den] = v.avg_frame_rate.split('/').map(Number)
    const thumb = hash + '.jpg'
    const folder = join(this.dataDir, 'thumbs')
    await mkdir(folder, { recursive: true })
    await this.tools.run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-i',
        path,
        '-frames:v',
        '1',
        '-vf',
        'scale=320:-2',
        '-q:v',
        '4',
        join(folder, thumb),
      ],
      60000,
      signal,
    )
    return {
      duration,
      video: v.codec_name,
      audio: a?.codec_name ?? null,
      width: v.width,
      height: v.height,
      fps: den ? num / den : null,
      thumb,
    }
  }
  list(f: Params<'recordings'>): Recording[] {
    const rows = this.db
      .prepare(
        `SELECT r.id,title,coalesce(streamer_name,'') streamerName,coalesce(category,'') category,coalesce(tags_json,'[]') tags,
      sync_status syncStatus,duration_ms durationMs,asr_status asrStatus,recorded_at recordedAt,thumb_path IS NOT NULL hasThumb,
      (SELECT relative_path FROM recording_locations WHERE recording_id=r.id ORDER BY state='present' DESC LIMIT 1) path
      FROM recordings r WHERE (@dir IS NULL OR EXISTS(SELECT 1 FROM recording_locations l WHERE l.recording_id=r.id AND l.directory_id=@dir))
      AND (@storage='' OR sync_status=@storage) AND (@stream='' OR streamer_name=@stream) AND (@status='' OR asr_status=@status)
      AND (@q='' OR instr(lower(title||' '||coalesce(tags_json,'')||' '||coalesce(category,'')||' '||coalesce(streamer_name,'')),lower(@q))>0)
      ORDER BY recorded_at DESC,r.id DESC LIMIT 50 OFFSET @offset`,
      )
      .all({
        dir: f.directoryId ?? null,
        storage: f.storage ?? '',
        stream: f.streamer ?? '',
        status: f.status ?? '',
        q: f.keyword ?? '',
        offset: f.offset ?? 0,
      }) as (Omit<Recording, 'tags'> & { tags: string; path: string | null })[]
    return rows.map(({ path, tags, ...r }) => ({
      ...r,
      tags: JSON.parse(tags),
      hasThumb: !!r.hasThumb,
      format: extname(path ?? '')
        .slice(1)
        .toUpperCase(),
    }))
  }
  edit(r: Params<'metadata'>) {
    this.db
      .prepare('UPDATE recordings SET title=?, streamer_name=?, category=?, tags_json=? WHERE id=?')
      .run(r.title, r.streamerName, r.category, JSON.stringify(r.tags), r.id)
  }
  async thumbnail(id: number) {
    const row = this.db.prepare('SELECT thumb_path path FROM recordings WHERE id=?').get(id) as
      | { path: string | null }
      | undefined
    if (!row?.path) return null
    try {
      return (
        'data:image/jpeg;base64,' +
        (await readFile(join(this.dataDir, 'thumbs', basename(row.path)))).toString('base64')
      )
    } catch (e) {
      if (missing(e)) return null
      throw e
    }
  }
  async source(id: number, hydrate = true) {
    const rows = this.db
      .prepare(
        `SELECT l.id,d.path,l.relative_path file,l.observed_size size,l.observed_mtime mtime FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
      WHERE l.recording_id=? AND l.state='present' AND d.kind='local' ORDER BY d.enabled DESC`,
      )
      .all(id) as { id: number; path: string; file: string; size: number | null; mtime: number | null }[]
    for (const r of rows) {
      const path = join(r.path, r.file)
      try {
        const s = await stat(path)
        if (s.isFile() && (r.size === null || (s.size === r.size && s.mtimeMs === r.mtime))) return path
        this.db
          .prepare("UPDATE recording_locations SET state='missing' WHERE id=? AND state='present'")
          .run(r.id)
      } catch (error) {
        if (missing(error))
          this.db
            .prepare("UPDATE recording_locations SET state='missing' WHERE id=? AND state='present'")
            .run(r.id)
        if (
          !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'EIO', 'ENODEV', 'ENXIO', 'UNKNOWN'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw error
      }
    }
    return this.nas?.source(id, hydrate) ?? null
  }
  private saveProbe(id: number, hash: string, meta: Awaited<ReturnType<Library['probe']>>) {
    this.db
      .prepare(
        'UPDATE recordings SET fast_fingerprint=?,duration_ms=?,video_codec=?,audio_codec=?,width=?,height=?,fps=?,thumb_path=? WHERE id=?',
      )
      .run(hash, meta.duration, meta.video, meta.audio, meta.width, meta.height, meta.fps, meta.thumb, id)
  }
  async hydrate(id: number, path: string, hash: string, s: AbortSignal) {
    this.saveProbe(id, hash, await this.probe(path, hash, s))
  }
}
