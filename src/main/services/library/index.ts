import { libraryPolicies } from './policies'
import { directoryGroup, locationPath, slashPath } from './groups'
import { excluded, excludedPaths, isBlacklisted, mountRows, normalizeExcludedSubdirs, parseExcludedSubdirs, reconcileMounts, relativeMount } from './mounts'
import { localPath, relPath } from '../sync/storage'
import { sourceInput, type Source, type RemoteSource } from '../source'
import { createHash } from 'node:crypto'
import { open, readdir, stat, realpath, mkdir, readFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { watch, type FSWatcher } from 'chokidar'
import type { Store } from '../../db'
import type { SidecarManager } from '../../sidecars/manager'
import type { Directory, Params, Recording, WaitingFile } from '../../../shared/ipc/media'
import { WaitForRecording } from '../queue'
import { visibleLocation, visibleRecording } from './visibility'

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
const busyFile = (e: unknown) =>
  ['EACCES', 'EBUSY', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')
type FileVersion = { size: number; mtimeMs: number; ino?: number; dev?: number }
type KnownRecording = { hash: string | null; originalSize: number | null }
type LocalAsr = { path: string; root: string; directory?: Directory; file: string; version: FileVersion; locationId: number; recordingId: number }
const changedVersion = (a: FileVersion, b: FileVersion) => a.size !== b.size || a.mtimeMs !== b.mtimeMs ||
  (a.ino !== undefined && b.ino !== undefined && (a.ino !== b.ino || a.dev !== b.dev))
async function matchesOriginal(path: string, size: number, original: KnownRecording, fullHash?: string) {
  const { hash, originalSize } = original
  return !!hash && !!originalSize && size >= originalSize &&
    (size === originalSize && fullHash !== undefined ? fullHash : await fingerprint(path, originalSize)) === hash
}
const incompleteMedia = (e: unknown) => /moov atom not found|Invalid data found|End of file|being used by another process|文件在采样过程中发生变化/i.test(String(e))
async function observeStat(path: string) {
  try {
    return await fileStat(path)
  } catch (e) {
    if (!busyFile(e)) throw e
    return { size: 0, mtimeMs: 0 }
  }
}
async function fileStat(file: string) {
  try {
    return await stat(file)
  } catch (e) {
    if (!missing(e)) throw e
  }
}

export type AsrReadiness = { priority: number; requested: boolean; reread: boolean; partial: boolean }
export class Library {
  private watchers = new Map<number, { watcher: FSWatcher; timer?: NodeJS.Timeout }>()
  private stopping = false
  private life = new AbortController()
  private rejected = new Map<string, { version: FileVersion; error: unknown }>()
  private residents = new Map<
    string,
    WaitingFile & {
      mtime: number
      timer?: NodeJS.Timeout
      work?: Promise<void>
      partial?: number
      path: string
      priority: number
      requested?: boolean
      repair?: { locationId: number; recordingId: number }
    }
  >()
  isPartial(id: number) {
    return [...this.residents.values()].some((v) => v.partial === id)
  }
  waiting(): WaitingFile[] {
    return [...this.residents.values()].map(({ dir, directory, file, bytes, since, changed, recordingId }) => ({
      dir,
      directory,
      file,
      bytes,
      since,
      changed,
      recordingId,
    }))
  }
  private forget(key: string) {
    clearTimeout(this.residents.get(key)?.timer)
    if (this.residents.delete(key)) this.nas?.changed?.()
  }

  constructor(
    private db: Store['sqlite'],
    private dataDir: string,
    private tools: SidecarManager,
    private quietMs: () => number,
    private requestScan: (id: number) => void,
    private nas?: {
      ready: (recording: number, dir: number, state: AsrReadiness) => void
      changed?: () => void
      unavailable?: (ids: number[]) => void
      match: (size: number, hash: string, signal: AbortSignal) => Promise<number | undefined>
      source: (id: number, hydrate: boolean, locationId?: number) => Promise<string | null>
      stream?: (id: number, locationId: number, hydrate: boolean) => Promise<RemoteSource | null>
    },
  ) {}

  private markMissing(directory: number, exact: string, subtree = false) {
    const path = locationPath('recording_locations')
    return this.db.prepare(`UPDATE recording_locations SET state='missing',verified_at=NULL
      WHERE directory_id=@directory AND state='present' AND (
        ${path}=@exact COLLATE NOCASE OR (@subtree AND substr(${path},1,length(@exact)+1)=(@exact||'/') COLLATE NOCASE))
      RETURNING recording_id`).pluck().all({ directory, exact: slashPath(exact), subtree: +subtree }) as number[]
  }

  private notifyMissing(ids: number[]) {
    if (!ids.length) return
    this.nas?.unavailable?.([...new Set(ids)])
    this.nas?.changed?.()
  }

  directories(): Directory[] {
    const rows = this.db
      .prepare(
        `SELECT id,name,path,coalesce(default_streamer,'') defaultStreamer,coalesce(default_category,'') defaultCategory,
      watch_enabled watchEnabled,enabled,auto_asr autoAsr,auto_highlights autoHighlights,priority,group_id groupId,
      excluded_subdirs_json excludedSubdirsJson FROM storage_directories WHERE kind='local' AND NOT is_cache ORDER BY priority DESC,id`,
      )
      .all() as (Omit<Directory, 'excludedSubdirs'> & { excludedSubdirsJson: string | null })[]
    return rows.map(({ excludedSubdirsJson, ...r }) => ({
      ...r,
      enabled: !!r.enabled,
      watchEnabled: !!r.watchEnabled,
      autoHighlights: !!r.autoHighlights,
      autoAsr: !!r.autoAsr,
      excludedSubdirs: parseExcludedSubdirs(excludedSubdirsJson),
    }))
  }
  async save(
    input: Params<'saveDirectory'>,
    onAutoAsrDisabled?: () => void,
    onHighlightsDisabled?: () => void,
    onBlacklistUpdated?: (id: number, excludedSubdirs: string[]) => void,
  ) {
    if (!isAbsolute(input.path)) throw new Error('请选择绝对目录')
    const old = this.directories().find((d) => d.id === input.id)
    const path = input.path === old?.path ? old.path : await realpath(input.path)
    const cacheRelative = relative(resolve(this.dataDir, 'nas-cache'), path)
    if (cacheRelative !== '..' && !cacheRelative.startsWith('..' + sep) && !isAbsolute(cacheRelative))
      throw new Error('拉取缓存由工作台管理，请选择其他录像目录')
    if ((!old || path !== old.path) && !(await stat(path)).isDirectory()) throw new Error('路径不是目录')
    if (this.directories().some((d) => d.id !== input.id && d.path.toLowerCase() === path.toLowerCase()))
      throw new Error('目录已存在')
    const group = directoryGroup(this.db, input.groupId ?? old?.groupId ?? undefined)
    const autoHighlights = input.autoHighlights ?? old?.autoHighlights ?? false
    const autoAsr = input.autoAsr ?? old?.autoAsr ?? true
    const excludedSubdirs =
      input.excludedSubdirs !== undefined
        ? normalizeExcludedSubdirs(input.excludedSubdirs)
        : (old?.excludedSubdirs ?? [])
    const excludedJson = JSON.stringify(excludedSubdirs)
    const values = [
      input.name,
      path,
      input.defaultStreamer,
      input.defaultCategory,
      +input.enabled,
      +input.watchEnabled,
      group,
      +autoAsr, +autoHighlights,
      excludedJson,
    ]
    const id = this.db.transaction(() => {
      if (input.id === undefined) {
        const created = Number(
          this.db
            .prepare(
              "INSERT INTO storage_directories(name,path,default_streamer,default_category,enabled,watch_enabled,group_id,auto_asr,auto_highlights,excluded_subdirs_json,kind) VALUES(?,?,?,?,?,?,?,?,?,?,'local')",
            )
            .run(...values).lastInsertRowid,
        )
        reconcileMounts(this.db, 'local')
        onBlacklistUpdated?.(created, excludedSubdirs)
        return created
      }
      if (!old) throw new Error('目录已移除')
      if (path !== old.path) {
        reconcileMounts(this.db, 'local', undefined, old.id)
        this.db.prepare('DELETE FROM recording_locations WHERE directory_id=?').run(old.id)
      }
      this.db
        .prepare(
          'UPDATE storage_directories SET name=?,path=?,default_streamer=?,default_category=?,enabled=?,watch_enabled=?,group_id=?,auto_asr=?,auto_highlights=?,excluded_subdirs_json=? WHERE id=?',
        )
        .run(...values, old.id)
      reconcileMounts(this.db, 'local')
      onBlacklistUpdated?.(old.id, excludedSubdirs)
      if (old.autoHighlights && (!autoHighlights || !input.enabled)) onHighlightsDisabled?.()
      if (old.autoAsr && !autoAsr) onAutoAsrDisabled?.()
      return old.id
    })()
    this.forgetExcluded(id)
    await this.refreshMounts(id, [path, ...(old ? [old.path] : [])])
  }
  forgetExcluded(id: number) {
    const dirs = this.directories()
    const d = dirs.find((dir) => dir.id === id)
    const roots = d?.enabled ? excludedPaths(dirs, d) : null
    for (const [key, v] of this.residents) {
      if (v.dir === id && (roots === null || excluded(v.file, roots))) this.forget(key)
    }
    for (const key of [...this.rejected.keys()]) {
      if (!key.startsWith(id + '/')) continue
      const rel = key.slice(String(id).length + 1)
      if (roots === null || excluded(rel, roots)) this.rejected.delete(key)
    }
  }
  async listSubdirs(basePath: string, subpath = '') {
    if (!isAbsolute(basePath)) throw new Error('请选择绝对目录')
    const sub = relPath(subpath)
    const target = sub ? await localPath(basePath, sub) : await realpath(basePath)
    const st = await stat(target)
    if (!st.isDirectory()) throw new Error('路径不是目录')
    const cacheDir = resolve(this.dataDir, 'nas-cache')
    const entries = await readdir(target, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory() && relative(cacheDir, join(target, entry.name)) !== '')
      .map((entry) => ({
        name: entry.name,
        path: relPath([sub, entry.name].filter(Boolean).join('/')),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  }
  async remove(id: number) {
    const previous = this.directories().find((d) => d.id === id)
    this.db.transaction(() => {
      if (previous) reconcileMounts(this.db, 'local', undefined, id)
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
    if (previous) await this.refreshMounts(id, [previous.path])
  }
  private async refreshMounts(id: number, paths: string[]) {
    const affected = this.directories().filter((d) => d.id === id || paths.some((p) => relativeMount(p, d.path)))
    if (!affected.some((d) => d.id === id)) await this.unwatch(id)
    await Promise.all(affected.map((d) => this.watchDirectory(d.id)))
    for (const d of affected) if (d.enabled) this.requestScan(d.id)
  }
  private async unwatch(id: number) {
    for (const [key, v] of this.residents) if (v.dir === id) this.forget(key)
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
    const roots = excludedPaths(this.directories(), d)
    const watcher = watch(d.path, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: (path) => excluded(relative(d.path, path), roots),
    })
    const item: { watcher: FSWatcher; timer?: NodeJS.Timeout } = { watcher }
    this.watchers.set(id, item)
    watcher
      .on('all', (event, path) => {
        const subtree = event === 'unlinkDir'
        if (!subtree && !video.test(path)) return
        const rel = relative(d.path, path),
          key = d.id + '/' + rel
        if (excluded(rel, roots)) return
        if (event === 'unlink' || subtree) {
          if (!rel) return
          void Promise.all([fileStat(d.path), fileStat(path)]).then(([root, current]) => {
            if (!root?.isDirectory() || current || this.watchers.get(id) !== item) return
            this.forget(key)
            if (subtree) for (const [residentKey, resident] of this.residents)
              if (resident.dir === id && excluded(resident.file, [slashPath(rel).toLowerCase()])) this.forget(residentKey)
            this.notifyMissing(this.markMissing(id, rel, subtree))
          }).catch((error) => console.error('核实录像移除失败', error))
        } else if (event === 'add' || event === 'change') {
          void observeStat(path)
            .then((st) => {
              if (st && this.watchers.get(id) === item) this.observe(d, rel, st, true)
            })
            .catch((e) => console.error('检查录像失败', e))
        }
      })
      .on('error', (e) => console.error('目录监听出错', d.path, e))
  }
  async stop() {
    this.stopping = true
    this.life.abort()
    const work = [...this.residents.values()].map((v) => v.work)
    for (const k of this.residents.keys()) this.forget(k)
    await Promise.allSettled(work)
    await Promise.all([...this.watchers.keys()].map((id) => this.unwatch(id)))
  }

  async scan(id: number, progress: (n: number) => void, signal: AbortSignal, requested = false) {
    const d = this.directories().find((d) => d.id === id)
    if (!d?.enabled) return
    const roots = excludedPaths(this.directories(), d)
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
          if (relative(join(this.dataDir, 'nas-cache'), path) === '' || excluded(relative(d.path, path), roots)) continue
          await walk(path)
          continue
        }
        if (!entry.isFile() || !video.test(entry.name)) continue
        const rel = relative(d.path, path),
          s = await observeStat(path)
        if (!s) continue
        seen.add(rel)
        const prev = known.get(rel)
        if (prev?.state !== 'present' || prev.size !== s.size || prev.mtimeMs !== s.mtimeMs)
          observed.set(rel, s)
      }
    }
    if (!(await fileStat(d.path))?.isDirectory()) return
    await walk(d.path)
    if (!valid()) return
    if (!(await fileStat(d.path))?.isDirectory() || !valid()) return
    const current = this.directories().find((dir) => dir.id === id)!
    const excludedNow = excludedPaths(this.directories(), current)
    const missingPaths = prior.filter(({ path, state }) => state === 'present' && !seen.has(path) &&
      !excluded(path, roots) && !excluded(path, excludedNow)).map(({ path }) => path)
    const missingIds = missingPaths.length ? this.db.prepare(`UPDATE recording_locations SET state='missing',verified_at=NULL
      WHERE directory_id=? AND state='present' AND relative_path IN (SELECT value FROM json_each(?))
      RETURNING recording_id`).pluck().all(id, JSON.stringify(missingPaths)) as number[] : []
    this.notifyMissing(missingIds)
    const total = observed.size
    const errors: string[] = []
    for (const [rel, st] of observed) {
      if (excluded(rel, excludedNow)) { observed.delete(rel); continue }
      this.observe(current, rel, st, false)
      const resident = this.residents.get(d.id + '/' + rel)
      if (requested && resident) resident.requested = true
    }
    for (let round = 0; round < 2 && observed.size; round++) {
      await delay(this.quietMs(), undefined, { signal })
      for (const [rel] of [...observed].sort((a, b) => b[1].mtimeMs - a[1].mtimeMs)) {
        if (!valid()) return
        try {
          await this.check(d, rel, false, signal)
        } catch (e) {
          signal.throwIfAborted()
          errors.push(rel + '：' + String(e))
        }
        if (!this.residents.has(d.id + '/' + rel)) observed.delete(rel)
      }
      progress(Math.floor((99 * (total - observed.size)) / total))
    }
    for (const rel of observed.keys()) this.arm(d, rel)
    if (errors.length) throw new Error(errors.slice(0, 3).join('\n'))
  }
  private observe(d: Directory, rel: string, st: { size: number; mtimeMs: number }, monitor: boolean) {
    if (isBlacklisted(rel, d.excludedSubdirs)) return
    const path = join(d.path, rel),
      key = d.id + '/' + rel,
      v = this.residents.get(key),
      now = Date.now()
    const failure = this.rejected.get(key)
    if (failure && !changedVersion(failure.version, st)) return
    this.rejected.delete(key)
    if (!v) {
      const recordingId = this.db.prepare(`SELECT recording_id FROM recording_locations
        WHERE directory_id=? AND relative_path=?`).pluck().get(d.id, rel) as number | undefined
      this.residents.set(key, {
        path,
        dir: d.id,
        directory: d.name,
        file: rel,
        bytes: st.size,
        mtime: st.mtimeMs,
        since: now,
        changed: now,
        priority: monitor ? 1 : 0,
        recordingId,
      })
      this.nas?.changed?.()
    } else if (v.bytes !== st.size || v.mtime !== st.mtimeMs) {
      Object.assign(v, { bytes: st.size, mtime: st.mtimeMs, changed: now, priority: 1 })
    }
    if (monitor) this.arm(d, rel)
  }

  private nextObservation() { return Date.now() + Math.max(500, Math.min(5000, this.quietMs())) }

  private recent(version: FileVersion, observedAt = 0) {
    return Date.now() - Math.max(version.mtimeMs, observedAt) < Math.max(45_000, this.quietMs() * 3)
  }
  private arm(d: Directory, rel: string) {
    const v = this.residents.get(d.id + '/' + rel)
    if (!v || v.timer || this.stopping) return
    v.timer = setTimeout(
      () => {
        v.timer = undefined
        void this.check(d, rel, false, this.life.signal)
          .catch((e) => {
            if (!this.stopping) console.error('驻留监测', rel, e)
          })
          .finally(() => this.arm(d, rel))
      },
      Math.max(250, Math.min(5000, this.quietMs())),
    )
  }
  async readWaiting(id: number, rel: string) {
    const d = this.directories().find((x) => x.id === id && x.enabled)
    if (!d || excluded(rel, excludedPaths(this.directories(), d)) || this.residents.get(d.id + '/' + rel)?.file !== rel)
      throw new Error('文件已结束驻留，请刷新')
    await this.check(d, rel, true, this.life.signal)
  }
  private async check(d: Directory, rel: string, manual: boolean, signal: AbortSignal) {
    const key = d.id + '/' + rel,
      v = this.residents.get(key)
    if (!v) return
    if (v.work) {
      await v.work
      if (manual && this.residents.has(key)) await this.check(d, rel, true, signal)
      return
    }
    const repair = v.repair
    v.work = (async () => {
      try {
        if (repair && !this.enabledLocation(repair.locationId, repair.recordingId, d.path, rel)) {
          this.forget(key)
          return
        }
        const path = repair ? await localPath(d.path, rel) : join(d.path, rel)
        const s = await fileStat(path),
          id = d.id
        if (!s) {
          this.forget(key)
          return
        }
        this.observe(d, rel, s, false)
        if (!manual && Date.now() - v.changed < this.quietMs()) return
        const hash = await fingerprint(path, s.size)
        const record = this.db
          .prepare('SELECT id,duration_ms duration FROM recordings WHERE fast_fingerprint=?')
          .get(hash) as { id: number; duration: number | null } | undefined
        const prior = this.db.prepare(`SELECT r.id,l.id locationId,r.fast_fingerprint hash,
          coalesce(r.file_size,l.observed_size) originalSize
          FROM recording_locations l JOIN recordings r ON r.id=l.recording_id WHERE l.directory_id=? AND l.relative_path=?`)
          .get(id, rel) as (KnownRecording & { id: number; locationId: number }) | undefined
        if (repair && (!prior || prior.id !== repair.recordingId || prior.locationId !== repair.locationId ||
          !await matchesOriginal(path, s.size, prior, hash))) {
          this.forget(key)
          return
        }
        // 只有原字节前缀与已入库版本一致，才把同一路径的增长归回原录像。
        const continued = !repair && !record && !v.partial && prior?.originalSize && s.size > prior.originalSize &&
          await matchesOriginal(path, s.size, prior) ? prior.id : undefined
        const existing = repair?.recordingId ?? record?.id ?? v.partial ?? continued ?? (await this.nas?.match(s.size, hash, signal))
        const meta = !repair && record?.duration ? null : await this.probe(path, hash, signal)
        const end = await fileStat(path)
        if (!end || this.stopping || this.residents.get(key) !== v || v.repair !== repair) return
        if (repair && !this.enabledLocation(repair.locationId, repair.recordingId, d.path, rel)) {
          this.forget(key)
          return
        }
        const mounts = this.directories()
        const current = mounts.find((mount) => mount.id === d.id && mount.enabled && mount.path === d.path)
        if (!current || excluded(rel, excludedPaths(mounts, current))) {
          this.forget(key)
          return
        }
        if ((repair || !manual) && changedVersion(s, end)) {
          this.observe(d, rel, end, false)
          if (repair && manual) throw new Error('文件在采样过程中发生变化')
          return
        }
        this.db.transaction(() => {
          const recordingId =
            existing ??
            v.partial ??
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
          if ((existing || v.partial) && meta) this.saveProbe(Number(recordingId), hash, meta)
          if (repair || v.partial === recordingId || continued === recordingId)
            this.db
              .prepare('UPDATE recordings SET file_size=?,recorded_at=? WHERE id=?')
              .run(s.size, Math.round(s.mtimeMs), recordingId)
          if (manual) v.partial = Number(recordingId)
          v.recordingId = Number(recordingId)
          this.db
            .prepare(
              `INSERT INTO recording_locations(recording_id,directory_id,relative_path,state,verified_at,observed_size,observed_mtime) VALUES(?,?,?,'present',?,?,?)
                ON CONFLICT(directory_id,relative_path) DO UPDATE SET recording_id=excluded.recording_id,state='present',verified_at=excluded.verified_at,observed_size=excluded.observed_size,observed_mtime=excluded.observed_mtime`,
            )
            .run(recordingId, id, rel, Date.now(), s.size, s.mtimeMs)
          this.nas?.ready(Number(recordingId), id, {
            priority: manual || v.priority ? 2 : 0,
            requested: manual || !!v.requested,
            reread: manual || (!!v.partial && !record) || !!continued || !!repair,
            partial: manual,
          })
        })()

        if (!manual) this.forget(key)
        else v.repair = undefined
      } catch (e) {
        signal.throwIfAborted()
        if ((busyFile(e) || incompleteMedia(e)) && this.recent({ size: v.bytes, mtimeMs: v.mtime }, v.changed)) {
          v.priority = 1
          if (manual) throw new Error('文件仍被占用或尚无可读媒体头，已继续驻留')
          return
        }
        this.rejected.set(key, { version: { size: v.bytes, mtimeMs: v.mtime }, error: e })
        this.forget(key)
        throw e
      }
    })()
    try {
      await v.work
    } finally {
      v.work = undefined
    }
  }
  private async probe(path: Source, hash: string, signal: AbortSignal) {
    const raw = await this.tools.run(
      'ffprobe',
      ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', ...sourceInput(path)],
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
        ...(typeof path === 'string' ? [] : sourceInput(path).slice(0, 2)),
        '-i',
        typeof path === 'string' ? path : path.url,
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
  list(f: Params<'recordings'>, limit = 50): Recording[] {
    const order = {
      newest: 'recorded_at DESC,r.id DESC',
      oldest: 'recorded_at ASC,r.id ASC',
      largest: 'file_size DESC,r.id DESC',
      title: 'title COLLATE NOCASE,r.id DESC',
    }[f.sort ?? 'newest']
    const path = locationPath('loc')
    const status = `CASE WHEN r.asr_status IN ('pending','ready') AND r.id IN (SELECT value FROM json_each(@residentIds))
      THEN 'waiting' ELSE r.asr_status END`
    const rows = this.db
      .prepare(
        `SELECT r.id,title,coalesce(streamer_name,'') streamerName,coalesce(category,'') category,coalesce(tags_json,'[]') tags,
      CASE WHEN EXISTS(SELECT 1 FROM recording_locations vl JOIN storage_directories vd ON vd.id=vl.directory_id
        WHERE vl.recording_id=r.id AND vd.kind<>d.kind AND ${visibleLocation('vl', 'vd')}) THEN 'synced'
        WHEN d.kind='zspace' THEN 'nas_only' ELSE 'local_only' END syncStatus,
      duration_ms durationMs,file_size size,${status} asrStatus,recorded_at recordedAt,thumb_path IS NOT NULL hasThumb,
      shown.relative_path path,d.id directoryId,d.name directoryName
      FROM recordings r LEFT JOIN recording_locations shown ON shown.id=(
        SELECT loc.id FROM recording_locations loc JOIN storage_directories dirs ON dirs.id=loc.directory_id
        WHERE loc.recording_id=r.id AND ${visibleLocation('loc', 'dirs')} AND (@group IS NULL OR dirs.group_id=@group)
          AND (@dir IS NULL OR loc.directory_id=@dir)
          AND (@folder IS NULL OR (dirs.enabled AND loc.state='present'
            AND (@folder='' OR substr(${path},1,length(@folder)+1)=(@folder||'/') COLLATE NOCASE)
            AND (@subfolders OR instr(substr(${path},CASE WHEN @folder='' THEN 1 ELSE length(@folder)+2 END),'/')=0)))
        ORDER BY dirs.priority DESC,loc.id LIMIT 1
      ) LEFT JOIN storage_directories d ON d.id=shown.directory_id
      WHERE shown.id IS NOT NULL
      AND (@storage='' OR syncStatus=@storage) AND (@stream='' OR streamer_name=@stream) AND (@status='' OR (${status})=@status)
      AND (@q='' OR instr(lower(title||' '||coalesce(tags_json,'')||' '||coalesce(category,'')||' '||coalesce(streamer_name,'')),lower(@q))>0)
      AND (@category='' OR category=@category) AND (@from IS NULL OR recorded_at>=@from) AND (@until IS NULL OR recorded_at<@until)
      ORDER BY ${order} LIMIT @limit OFFSET @offset`,
      )
      .all({
        dir: f.directoryId ?? null,
        group: f.groupId ?? null,
        folder: f.directoryId && f.folderPath !== undefined ? relPath(f.folderPath) : null,
        subfolders: f.includeSubfolders === false ? 0 : 1,
        storage: f.storage ?? '',
        stream: f.streamer ?? '',
        status: f.status ?? '',
        residentIds: JSON.stringify(this.waiting().flatMap((file) => file.recordingId ?? [])),
        q: f.keyword ?? '',
        category: f.category ?? '',
        from: f.from ?? null,
        until: f.until ?? null,
        limit,
        offset: f.offset ?? 0,
      }) as (Omit<Recording, 'tags'> & { tags: string; path: string | null; directoryId: number; directoryName: string })[]
    return rows.map(({ path, tags, directoryName, directoryId, ...r }) => ({
      ...r,
      tags: JSON.parse(tags),
      hasThumb: !!r.hasThumb,
      folder: path === null ? undefined : {
        directoryId, directoryName, folderPath: slashPath(path).split('/').slice(0, -1).join('/'),
      },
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
    const result = await this.pick(id, hydrate, false)
    return typeof result === 'string' ? result : null
  }
  private enabledLocation(locationId: number, recordingId: number, root: string, file: string) {
    return !!this.db.prepare(`SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
      WHERE l.id=? AND l.recording_id=? AND d.path=? AND l.relative_path=? AND d.kind='local' AND d.enabled`)
      .get(locationId, recordingId, root, file)
  }

  async asrLocal(id: number, partial: boolean): Promise<LocalAsr | undefined> {
    const directories = new Map(this.directories().filter((d) => d.enabled).map((d) => [d.id, d]))
    const rows = this.db.prepare(`SELECT l.id,l.directory_id dir,l.relative_path file,l.observed_size size,l.observed_mtime mtime,
        l.state,d.path root,d.is_cache cache,r.fast_fingerprint hash,coalesce(r.file_size,l.observed_size) originalSize
      FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id JOIN recordings r ON r.id=l.recording_id
      WHERE l.recording_id=? AND d.kind='local' AND d.enabled
        AND (l.state='present' OR (NOT d.is_cache AND l.state='missing'))
      ORDER BY d.is_cache,l.state='present' DESC,d.priority DESC,l.verified_at IS NOT NULL DESC,l.id`)
      .all(id) as (KnownRecording & { id: number; dir: number; file: string; root: string; state: string; cache: number;
        size: number | null; mtime: number | null })[]
    for (const row of rows) {
      const directory = directories.get(row.dir)
      if (!row.cache && (!directory || excluded(row.file, excludedPaths([...directories.values()], directory)))) continue
      const key = row.dir + '/' + row.file
      let version: FileVersion | undefined
      try {
        const path = await localPath(row.root, row.file)
        const s = await stat(path)
        if (!s.isFile()) throw new Error('录像位置不再是文件')
        version = s
        if (row.cache) {
          // 缓存仅作为已登记的只读副本，不进入录像驻留，也不接受增长后的文件。
          if (row.hash ? s.size !== row.originalSize || !await matchesOriginal(path, s.size, row)
            : s.size !== row.size || s.mtimeMs !== row.mtime) continue
        } else if (row.state === 'missing') {
          const rejected = this.rejected.get(key)
          if (rejected && !changedVersion(rejected.version, s)) throw rejected.error
          if (this.residents.get(key)?.repair?.locationId === row.id) throw new WaitForRecording(this.nextObservation())
          if (!await matchesOriginal(path, s.size, row) || !this.enabledLocation(row.id, id, row.root, row.file)) continue
          const current = this.db.prepare('SELECT state FROM recording_locations WHERE id=?').pluck().get(row.id)
          if (current === 'missing') {
            this.observe(directory!, row.file, s, true)
            const resident = this.residents.get(key)
            if (resident) resident.repair = { locationId: row.id, recordingId: id }
          }
          // 若扫描恰好先完成，则下一次从已核验的登记版本读取。
          throw new WaitForRecording(this.nextObservation())
        } else if (!partial) {
          const rejected = this.rejected.get(key)
          if (rejected && !changedVersion(rejected.version, version)) throw rejected.error
          if (this.residents.has(key) || row.size !== null && (row.size !== s.size || row.mtime !== s.mtimeMs)) {
            this.observe(directory!, row.file, version, true)
            throw new WaitForRecording(this.nextObservation())
          }
        }
        const readable = await open(path, 'r')
        const end = await readable.stat().finally(() => readable.close())
        if (!this.enabledLocation(row.id, id, row.root, row.file)) continue
        if (changedVersion(s, end) && !partial) {
          if (!directory) continue
          this.observe(directory, row.file, end, true)
          throw new WaitForRecording(this.nextObservation())
        }
        if (row.cache && changedVersion(s, end)) continue
        return { path, root: row.root, directory, file: row.file, version, locationId: row.id, recordingId: id }
      } catch (error) {
        if (missing(error)) {
          this.db.prepare("UPDATE recording_locations SET state='missing',verified_at=NULL WHERE id=? AND recording_id=?").run(row.id, id)
          this.forget(key)
          continue
        }
        const observed = version ?? { size: row.size ?? 0, mtimeMs: row.mtime ?? 0 }
        if (row.cache && busyFile(error)) continue
        if (directory && this.rejected.get(key)?.error !== error && busyFile(error) &&
          (this.recent(observed) || (error as NodeJS.ErrnoException).code === 'EBUSY' &&
          this.recent(observed, this.residents.get(key)?.since ?? Date.now()))) {
          if (row.state === 'missing' && (!row.hash || !row.originalSize || !this.enabledLocation(row.id, id, row.root, row.file))) continue
          this.observe(directory, row.file, observed, true)
          const resident = this.residents.get(key)
          if (row.state === 'missing' && resident) resident.repair = { locationId: row.id, recordingId: id }
          throw new WaitForRecording(this.nextObservation())
        }
        throw error
      }
    }
  }

  async verifyAsrSource(local: LocalAsr, error?: unknown) {
    if (!this.enabledLocation(local.locationId, local.recordingId, local.root, local.file)) throw new Error('录像副本位置已停用或变化')
    const current = await stat(local.path).catch((cause) => {
      if (missing(cause)) this.db.prepare(`UPDATE recording_locations SET state='missing',verified_at=NULL
        WHERE id=? AND recording_id=?`).run(local.locationId, local.recordingId)
      throw cause
    })
    if (!local.directory) {
      if (changedVersion(local.version, current)) throw new Error('本地缓存副本在转写期间发生变化')
      return
    }
    if (!changedVersion(local.version, current) && !(error && incompleteMedia(error) && this.recent(current))) return
    this.observe(local.directory, local.file, current, true)
    throw new WaitForRecording(this.nextObservation())
  }

  async pick(id: number, hydrate = true, stream = true, localOnly = false): Promise<Source | null> {
    if (!this.db.prepare(`SELECT 1 WHERE ${visibleRecording('?')}`).get(id)) return null
    for (const v of this.residents.values()) if (v.partial === id) return v.path
    const { readPolicy } = libraryPolicies(this.db)
    const rows = this.db
      .prepare(
        `SELECT l.id,l.directory_id dir,d.path,d.kind,d.is_cache isCache,d.excluded_subdirs_json excludedSubdirsJson,l.relative_path file,l.observed_size size,l.observed_mtime mtime
      FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
      WHERE l.recording_id=? AND l.state='present' AND d.enabled
      ORDER BY d.is_cache,
      CASE WHEN ?='local_first' THEN d.kind='local' WHEN ?='zspace_first' THEN d.kind='zspace' ELSE 0 END DESC,
      d.priority DESC,l.verified_at IS NOT NULL DESC,l.id`,
      )
      .all(id, readPolicy, readPolicy) as {
      id: number
      dir: number
      path: string
      kind: string
      isCache: number
      excludedSubdirsJson: string | null
      file: string
      size: number | null
      mtime: number | null
    }[]
    for (const r of rows) {
      if (!r.isCache && isBlacklisted(r.file, parseExcludedSubdirs(r.excludedSubdirsJson))) continue
      if (r.kind === 'zspace') {
        if (localOnly) continue
        const path = await this.nas?.source(id, hydrate, r.id)
        if (path) return path
        const remote = stream && (await this.nas?.stream?.(id, r.id, hydrate))
        if (remote) return remote
        continue
      }
      try {
        const path = await localPath(r.path, r.file)
        const handle = await open(path, 'r')
        try {
          const st = await handle.stat()
          if (st.isFile() && (r.size === null || (st.size === r.size && st.mtimeMs === r.mtime))) return path
          const directory = this.directories().find((d) => d.id === r.dir)
          if (st.isFile() && directory) this.observe(directory, r.file, st, true)
          continue
        } finally {
          await handle.close()
        }
      } catch (error) {
        if (!missing(error)) continue
      }
      if ((await fileStat(r.path).catch(() => undefined))?.isDirectory())
        this.notifyMissing(this.markMissing(r.dir, r.file))
    }
    return null
  }
  private saveProbe(id: number, hash: string, meta: Awaited<ReturnType<Library['probe']>>) {
    this.db
      .prepare(
        'UPDATE recordings SET fast_fingerprint=?,duration_ms=?,video_codec=?,audio_codec=?,width=?,height=?,fps=?,thumb_path=? WHERE id=?',
      )
      .run(hash, meta.duration, meta.video, meta.audio, meta.width, meta.height, meta.fps, meta.thumb, id)
  }
  async hydrate(id: number, path: Source, hash: string, s: AbortSignal) {
    this.saveProbe(id, hash, await this.probe(path, hash, s))
  }
}
