import { libraryPolicies } from '../library/policies'
import type { RemoteSource } from '../source'
import type { WaitingFile } from '../../../shared/ipc/media'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, stat, lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, posix } from 'node:path'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import type { Store } from '../../db'
import type { Location, Rule } from '../../../shared/ipc/nas'
import { Library, fingerprint, type AsrReadiness } from '../library'
import { excluded, excludedPaths, isBlacklisted, mountRows, owner, parseExcludedSubdirs } from '../library/mounts'
import { Storage, relPath, localPath, smbMount } from './storage'
import type { Entry } from '../../sidecars/rclone'

type Dir = {
  id: number
  kind: Location['kind']
  path: string
  connectionId: number | null
  enabled: number
  indexOnly: number
  excludedSubdirs: string[]
}
type RecordInfo = { id: number; size: number; hash: string | null; duration: number | null }
export type SyncTask = {
  action: 'scan' | 'rule' | 'backup' | 'pull' | 'evict' | 'clean'
  id?: number
  dir?: number
  location?: number
  recording?: number
  event?: Rule['trigger']
  manual?: boolean
  afterAsrJob?: number
  groupId?: number
}
const alive = new AbortController().signal
const inspect = (p: string) =>
  stat(p).catch((e) => {
    if (e.code !== 'ENOENT') throw e
    return undefined
  })
export class Sync {
  private readonly waitingFiles = new Map<
    string,
    WaitingFile & { mtime: number; timer?: NodeJS.Timeout; partial?: number; requested?: boolean }
  >()
  private readonly monitoring = new AbortController()
  isPartial(id: number) {
    return [...this.waitingFiles.values()].some((v) => v.partial === id)
  }
  waiting(): WaitingFile[] {
    return [...this.waitingFiles.values()].map(({ dir, directory, file, bytes, since, changed }) => ({
      dir,
      directory,
      file,
      bytes,
      since,
      changed,
    }))
  }
  clearWaiting(dir?: number) {
    for (const [key, v] of this.waitingFiles)
      if (dir === undefined || v.dir === dir) {
        clearTimeout(v.timer)
        this.waitingFiles.delete(key)
      }
  }
  forgetExcluded(dirId: number) {
    const d = this.storage.dirs().find((dir) => dir.id === dirId)
    const roots = d?.enabled ? excludedPaths(mountRows(this.db, 'zspace', d.connectionId), d) : null
    for (const [key, v] of this.waitingFiles) {
      if (v.dir === dirId && (roots === null || excluded(v.file, roots))) {
        clearTimeout(v.timer)
        this.waitingFiles.delete(key)
      }
    }
  }
  async stopMonitoring() {
    this.monitoring.abort()
    this.clearWaiting()
    await this.tail
  }
  private tail = Promise.resolve()
  private readonly namespace: string
  constructor(
    readonly storage: Storage,
    private dataDir: string,
    private library: Library,
    private enqueue: (type: 'sync' | 'pull', task: SyncTask) => number,
    private quietMs = () => 0,
    private ready?: (id: number, dir: number, state: AsrReadiness) => void,
    private unavailable?: (ids: number[]) => void,
  ) {
    this.db
      .prepare("INSERT OR IGNORE INTO media_settings(key,value) VALUES('transfer_namespace',?)")
      .run(randomUUID())
    this.namespace = String(
      this.db.prepare("SELECT value FROM media_settings WHERE key='transfer_namespace'").pluck().get(),
    )
    this.db
      .prepare('UPDATE storage_directories SET path=? WHERE is_cache=1 AND path<>?')
      .run(join(dataDir, 'nas-cache'), join(dataDir, 'nas-cache'))
  }
  exclusive<T>(fn: () => Promise<T> | T, signal?: AbortSignal) {
    let started = false
    const task = this.tail.then(() => {
      signal?.throwIfAborted()
      started = true
      return fn()
    })
    this.tail = task.then(
      () => {},
      () => {},
    )
    if (!signal) return task
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        if (!started) reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
      if (signal.aborted) cancel()
    })
  }
  private get db(): Store['sqlite'] {
    return this.storage.db
  }
  private get rc() {
    return this.storage.rc
  }
  private dir(id: number): Dir {
    const d = this.db
      .prepare(
        'SELECT id,kind,path,nas_connection_id connectionId,enabled,index_only indexOnly,excluded_subdirs_json excludedSubdirsJson FROM storage_directories WHERE id=?',
      )
      .get(id) as (Omit<Dir, 'excludedSubdirs'> & { excludedSubdirsJson: string | null }) | undefined
    if (!d?.enabled) throw new Error('目录已停用或移除')
    const { excludedSubdirsJson, ...rest } = d
    return { ...rest, excludedSubdirs: parseExcludedSubdirs(excludedSubdirsJson) }
  }
  private record(id: number) {
    const r = this.db
      .prepare(
        'SELECT id,file_size size,fast_fingerprint hash,duration_ms duration FROM recordings WHERE id=?',
      )
      .get(id) as RecordInfo | undefined
    if (!r) throw new Error('录像不存在')
    return r
  }
  private async fs(d: Dir, s: AbortSignal) {
    return d.kind === 'zspace'
      ? (await this.storage.connect(d.connectionId!, d.path, s)).fs
      : d.path.replaceAll('\\', '/')
  }
  async safeReplica(l: Pick<Location, 'directoryId' | 'kind' | 'file'>, signal: AbortSignal, hash: boolean) {
    const dir = this.dir(l.directoryId)
    const file = relPath(l.file)
    if (!file) throw new Error('副本路径为空')
    if (l.kind !== 'cache' && isBlacklisted(file, dir.excludedSubdirs))
      throw new Error('副本位于目录黑名单内，已禁止读取')
    if (dir.kind !== 'zspace') {
      const path = await localPath(dir.path, file)
      const handle = await open(path, 'r')
      try {
        const st = await handle.stat()
        if (!st.isFile()) throw new Error('副本不是普通文件')
        const { dev, ino } = await handle.stat({ bigint: true })
        return {
          identity: 'local:' + (await realpath(path)).toLowerCase(),
          size: st.size,
          mtime: st.mtimeMs,
          fileId: ino ? String(dev) + ':' + ino : null,
          hash: hash ? await fingerprint(path, st.size) : null,
          path,
          fs: null,
          file,
        }
      } finally {
        await handle.close()
      }
    }
    const connected = await this.storage.connect(dir.connectionId!, dir.path, signal)
    const fs = connected.fs
    const item = await this.rc.stat(fs, file, signal)
    if (!item || item.IsDir) throw new Error('远端副本不存在')
    if (!hash) {
      const body = await this.rc.read(fs, file, signal, { start: 0, end: 0 })
      await body.cancel()
    }
    const connection = this.storage.connections().find((c) => c.id === dir.connectionId)!
    const smb = connected.protocol === 'SMB' ? smbMount(connection, dir.path) : undefined
    const root = (smb ? smb.root.replaceAll('\\', '/').toLowerCase() : connection.webdavUrl).replace(/\/+$/, '')
    const full = [smb ? smb.sub : dir.path, file].filter(Boolean).join('/')
    const identity = 'remote:' + root + '/' + full.normalize('NFC').toLowerCase()
    let localIdentity: string | null = null
    let fileId: string | null = null
    if (smb?.root) {
      try {
        const path = await localPath(smb.root, full)
        localIdentity = 'local:' + (await realpath(path)).toLowerCase()
        const st = await lstat(path, { bigint: true })
        fileId = st.ino ? String(st.dev) + ':' + st.ino : null
      } catch (error) {
        if (
          !['ENOENT', 'EACCES', 'EPERM', 'UNKNOWN', 'ENOTDIR', 'ENETUNREACH', 'EIO'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw error
      }
    }
    return {
      identity: localIdentity ?? identity,
      fileId,
      size: item.Size,
      mtime: Date.parse(item.ModTime),
      hash: hash ? await this.hash(fs, file, item.Size, signal) : null,
      path: null,
      fs,
      file,
    }
  }
  async deleteReplica(
    replica: Awaited<ReturnType<Sync['safeReplica']>>,
    trash: (path: string) => Promise<void>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    if (replica.path) await trash(replica.path)
    else await this.rc.call('operations/deletefile', { fs: replica.fs, remote: replica.file }, signal)
  }
  private async hash(fs: string, file: string, size: number, s: AbortSignal) {
    const n = Math.min(1024 * 1024, size),
      hash = createHash('sha256')
    let prev = -1,
      buf = Buffer.alloc(0)
    for (const start of [0, Math.floor((size - n) / 2), size - n]) {
      if (prev !== start && n) {
        const body = await this.rc.read(fs, file, s, { start, end: start + n - 1 })
        buf = Buffer.from(await new Response(body).arrayBuffer())
        if (buf.length !== n) throw new Error('远端文件大小已改变')
        prev = start
      }
      hash.update(buf)
    }
    return hash.update(String(size)).digest('hex')
  }
  private put(id: number, dir: number, file: string, size: number, mtime: number, verified: boolean) {
    const mount = this.dir(dir)
    if (mount.kind !== 'cache') {
      const mounts = mountRows(this.db, mount.kind, mount.connectionId ?? undefined)
      const root = mounts.find((d) => d.id === dir)
      const target = root && owner(mounts, root, file)
      if (target && target.id !== dir) {
        dir = target.id
        file = mount.kind === 'local' && process.platform === 'win32' ? target.file.replaceAll('/', '\\') : target.file
      } else if (root && isBlacklisted(file, root.excludedSubdirs)) {
        return
      }
    }
    this.db
      .prepare(
        `INSERT INTO recording_locations(recording_id,directory_id,relative_path,state,verified_at,observed_size,observed_mtime) VALUES(?,?,?,'present',?,?,?)
     ON CONFLICT(directory_id,relative_path) DO UPDATE SET recording_id=excluded.recording_id,state='present',verified_at=excluded.verified_at,observed_size=excluded.observed_size,observed_mtime=excluded.observed_mtime`,
      )
      .run(id, dir, file, verified ? Date.now() : null, size, mtime)
  }
  private present(dir: number) {
    return this.db
      .prepare(
        "SELECT id,recording_id recordingId,relative_path file,observed_mtime mtime,observed_size size FROM recording_locations WHERE directory_id=? AND state='present'",
      )
      .all(dir) as Pick<Location, 'id' | 'recordingId' | 'file' | 'mtime' | 'size'>[]
  }
  async matchRemote(size: number, hash: string, s: AbortSignal, exclude = 0) {
    const rows = this.db
      .prepare(
        `SELECT r.id,l.id location,d.id dir,l.relative_path file FROM recordings r JOIN recording_locations l ON l.recording_id=r.id JOIN storage_directories d ON d.id=l.directory_id WHERE r.id<>? AND r.fast_fingerprint IS NULL AND r.file_size=? AND d.kind='zspace' AND d.enabled AND l.state='present'`,
      )
      .all(exclude, size) as { id: number; location: number; dir: number; file: string }[]
    for (const row of rows) {
      try {
        const fs = await this.fs(this.dir(row.dir), s)
        if (
          (await this.rc.stat(fs, row.file, s))?.Size === size &&
          (await this.hash(fs, row.file, size, s)) === hash
        ) {
          this.db
            .prepare('UPDATE recording_locations SET verified_at=? WHERE id=?')
            .run(Date.now(), row.location)
          return row.id
        }
      } catch (e) {
        s.throwIfAborted()
        console.warn('比对极空间副本失败', (e as Error).message)
      }
    }
  }
  private async scan(dirId: number, p: (n: number) => void, s: AbortSignal, requested = false) {
    const d = this.storage.dirs().find((d) => d.id === dirId && d.enabled)
    if (!d) throw new Error('极空间目录已停用或移除')
    const roots = excludedPaths(mountRows(this.db, 'zspace', d.connectionId), d)
    const fs = await this.fs(this.dir(dirId), s),
      files = (await this.rc.list(fs, true, s, roots)).filter(
        (e) => !e.IsDir && /\.(mp4|flv|ts|mkv|mov)$/i.test(e.Path) && !excluded(e.Path, roots),
      )
    const prior = new Map(this.present(dirId).map((l) => [l.file, l]))
    let skipped = 0
    const errors: string[] = []
    files.sort((a, b) => Date.parse(b.ModTime) - Date.parse(a.ModTime))
    for (const [i, e] of files.entries()) {
      if (i > 0 && i % 64 === 0) await yieldToMain()
      s.throwIfAborted()
      try {
        const file = relPath(e.Path), key = dirId + '/' + file
        const old = prior.get(file)
        prior.delete(file)
        if (!old || old.mtime !== Date.parse(e.ModTime) || old.size !== e.Size) {
          this.observeNas(d, e)
          if (requested) this.waitingFiles.get(key)!.requested = true
        }
        if (this.waitingFiles.has(key)) await this.checkNas(dirId, file, false, s, fs)
        else await this.indexNas(d, fs, e, old, s)
      } catch (error) {
        s.throwIfAborted()
        skipped++
        if (errors.length < 3) errors.push(e.Path + '：' + (error as Error).message)
      }
      p(Math.floor(((i + 1) * 98) / files.length))
    }
    const missing = [...prior.values()].filter((loc) => !excluded(loc.file, roots))
    if (missing.length) {
      this.db.prepare(`UPDATE recording_locations SET state='missing',verified_at=NULL
        WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(missing.map(({ id }) => id)))
      this.unavailable?.([...new Set(missing.map(({ recordingId }) => recordingId))])
    }
    if (skipped) return '已跳过 ' + skipped + ' 个暂不可索引的文件。' + errors.join('；')
  }
  private observeNas(d: ReturnType<Storage['dirs']>[number], e: Entry) {
    const file = relPath(e.Path),
      key = d.id + '/' + file,
      v = this.waitingFiles.get(key),
      now = Date.now(),
      mtime = Date.parse(e.ModTime)
    if (!v)
      this.waitingFiles.set(key, {
        dir: d.id,
        directory: d.name,
        file,
        mtime,
        bytes: e.Size,
        since: now,
        changed: mtime > 0 && mtime < now ? mtime : now,
      })
    else if (v.bytes !== e.Size || v.mtime !== mtime) Object.assign(v, { mtime, bytes: e.Size, changed: now })
  }
  async checkNas(id: number, file: string, manual: boolean, s = this.monitoring.signal, fs?: string) {
    const key = id + '/' + file,
      v = this.waitingFiles.get(key)
    if (!v) throw new Error('录像已结束驻留')
    const d = this.storage.dirs().find((x) => x.id === id && x.enabled)
    const scanning = !!fs
    if (!d || excluded(file, excludedPaths(mountRows(this.db, 'zspace', d.connectionId), d))) {
      clearTimeout(v.timer)
      this.waitingFiles.delete(key)
      return
    }
    try {
      if (!manual && Date.now() - v.changed < this.quietMs()) return
      fs ??= await this.fs(this.dir(id), s)
      const e = await this.rc.stat(fs, file, s)
      if (!e) {
        this.waitingFiles.delete(key)
        return
      }
      this.observeNas(d, { ...e, Path: file })
      if (!manual && Date.now() - v.changed < this.quietMs()) return
      try {
        const stream = await this.rc.read(fs, file, s)
        await stream.cancel()
      } catch (error) {
        s.throwIfAborted()
        if (manual || scanning) throw new Error('远端录像暂不可读，继续驻留。' + (error as Error).message)
        return
      }
      const old = this.db
        .prepare(
          "SELECT recording_id recordingId,observed_size size,observed_mtime mtime FROM recording_locations WHERE directory_id=? AND relative_path=? AND state='present'",
        )
        .get(id, file) as ReturnType<Sync['present']>[number] | undefined
      const recording = await this.indexNas(d, fs, { ...e, Path: file }, old, s, v.partial, manual)
      const rid = recording ?? old?.recordingId
      if (rid) {
        if (manual && !old) v.partial = rid
        this.ready?.(rid, id, {
          priority: manual || v.changed > v.since ? 2 : 0,
          requested: manual || !!v.requested,
          reread: manual || (!!v.partial && old?.mtime !== Date.parse(e.ModTime)),
          partial: manual,
        })
      }
      if (!manual) this.waitingFiles.delete(key)
    } finally {
      clearTimeout(v.timer)
      if (this.waitingFiles.has(key) && !this.monitoring.signal.aborted)
        v.timer = setTimeout(
          () => {
            void this.exclusive(() => this.checkNas(id, file, false), this.monitoring.signal).catch((e) => {
              if (!this.monitoring.signal.aborted) console.error('极空间驻留监测失败', file, e)
            })
          },
          Math.max(500, Math.min(5000, this.quietMs())),
        )
    }
  }
  private async indexNas(
    d: ReturnType<Storage['dirs']>[number],
    fs: string,
    e: Entry,
    old: ReturnType<Sync['present']>[number] | undefined,
    s: AbortSignal,
    partial?: number,
    manual = false,
  ) {
    const dirId = d.id,
      file = relPath(e.Path),
      mtime = Date.parse(e.ModTime)
    const unchanged = old?.size === e.Size && old.mtime === mtime
    const oldHash = old && this.record(old.recordingId).hash
    if (unchanged && oldHash) return
    const candidate = this.db
      .prepare('SELECT id FROM recordings WHERE file_size=? AND id!=? LIMIT 1')
      .get(e.Size, old?.recordingId ?? 0)
    if (!unchanged || (candidate && old && !oldHash)) {
      const hash = !d.indexOnly || candidate || oldHash ? await this.hash(fs, file, e.Size, s) : null
      const same =
        hash &&
        (this.db.prepare('SELECT id FROM recordings WHERE fast_fingerprint=?').pluck().get(hash) ??
          (await this.matchRemote(e.Size, hash, s, old?.recordingId)))
      const id = this.db.transaction(() => {
        const record = Number(
          same ||
            (unchanged && old?.recordingId) ||
            partial ||
            this.db
              .prepare(
                'INSERT INTO recordings(title,file_size,fast_fingerprint,recorded_at,streamer_name,category) VALUES(?,?,?,?,?,?)',
              )
              .run(
                posix.basename(file, extname(file)),
                e.Size,
                hash,
                mtime,
                d.defaultStreamer,
                d.defaultCategory,
              ).lastInsertRowid,
        )
        if (partial === record)
          this.db
            .prepare('UPDATE recordings SET file_size=?,recorded_at=?,duration_ms=NULL WHERE id=?')
            .run(e.Size, mtime, record)
        if (hash)
          this.db
            .prepare('UPDATE recordings SET fast_fingerprint=? WHERE id=? AND fast_fingerprint IS NULL')
            .run(hash, record)
        this.put(record, dirId, file, e.Size, mtime, !!hash)
        if (unchanged && old && record !== old.recordingId) this.mergePlaceholder(old.recordingId, record)
        return record
      })()
      if (!d.indexOnly && !manual) this.trigger('after_ready', id, dirId)
      return id
    }
  }
  private mergePlaceholder(old: number, id: number) {
    // 索引目录离线期间本地入库的同一原片，在重新扫描确认指纹后合并其历史引用。
    if (this.record(old).hash) return
    if (this.db.prepare('SELECT 1 FROM transcripts WHERE recording_id=? AND is_active').get(id))
      this.db.prepare('UPDATE transcripts SET is_active=0 WHERE recording_id=?').run(old)
    for (const table of [
      'transcripts',
      'transcript_segments',
      'transcript_chunks',
      'highlights',
      'extracted_clips',
      'publish_assets',
      'recording_locations',
    ])
      this.db.prepare('UPDATE ' + table + ' SET recording_id=? WHERE recording_id=?').run(id, old)
    if (this.db.prepare('SELECT 1 FROM transcripts WHERE recording_id=? AND is_active').get(id))
      this.db.prepare("UPDATE recordings SET asr_status='ready' WHERE id=?").run(id)
    this.db.prepare('DELETE FROM recordings WHERE id=?').run(old)
  }
  private cacheDir() {
    const path = join(this.dataDir, 'nas-cache')
    let id = this.db
      .prepare('SELECT id FROM storage_directories WHERE is_cache=1 AND path=?')
      .pluck()
      .get(path)
    if (!id)
      id = this.db
        .prepare("INSERT INTO storage_directories(name,kind,is_cache,path) VALUES('本地缓存','local',1,?)")
        .run(path).lastInsertRowid
    return this.dir(Number(id))
  }
  async cacheBytes() {
    const files = this.db
      .prepare(
        'SELECT d.path,l.relative_path file FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id WHERE d.is_cache=1',
      )
      .all() as { path: string; file: string }[]
    let bytes = 0
    for (const f of files) bytes += (await inspect(join(f.path, relPath(f.file))))?.size ?? 0
    return bytes
  }
  private orderedLocations(id: number) {
    const priorities = this.db.prepare('SELECT id,priority,is_cache isCache,excluded_subdirs_json excludedSubdirsJson FROM storage_directories WHERE enabled').all() as {
      id: number
      priority: number
      isCache: number
      excludedSubdirsJson: string | null
    }[]
    const priority = new Map(priorities.map((d) => [d.id, d.priority]))
    const blacklists = new Map(priorities.map((d) => [d.id, d.isCache ? [] : parseExcludedSubdirs(d.excludedSubdirsJson)]))
    const { readPolicy } = libraryPolicies(this.db)
    const preferred = readPolicy === 'local_first' ? 'local' : readPolicy === 'zspace_first' ? 'zspace' : null
    return this.storage
      .locations(id)
      .filter((l) => l.state === 'present' && priority.has(l.directoryId) && !isBlacklisted(l.file, blacklists.get(l.directoryId)))
      .sort(
        (a, b) =>
          Number(a.kind === 'cache') - Number(b.kind === 'cache') ||
          Number(b.kind === preferred) - Number(a.kind === preferred) ||
          priority.get(b.directoryId)! - priority.get(a.directoryId)! ||
          Number(!!b.verifiedAt) - Number(!!a.verifiedAt) ||
          a.id - b.id,
      )
  }
  async stream(
    id: number,
    locationId: number,
    hydrate: boolean,
    signal = AbortSignal.timeout(12000),
    reportError = false,
  ): Promise<RemoteSource | null> {
    const l = this.orderedLocations(id).find((l) => l.id === locationId && l.kind === 'zspace')
    if (!l) return null
    try {
      const fs = await this.fs(this.dir(l.directoryId), signal)
      const file = relPath(l.file)
      const item = await this.rc.stat(fs, file, signal)
      if (!item || item.IsDir || (l.size !== null && item.Size !== l.size))
        throw new Error('远端录像已移动或仍在写入，请重新扫描目录')
      try {
        const stream = await this.rc.read(fs, file, signal, { start: 0, end: 0 })
        await stream.cancel()
      } catch (error) {
        signal.throwIfAborted()
        if (!reportError) throw error
      }
      const source: RemoteSource = {
        ...(await this.rc.streamAddress(fs, file)),
        file,
        cache: async (folder, cacheSignal = signal) => {
          const name = 'source' + extname(file)
          await this.rc.transfer(fs, file, folder, name, item.Size, null, () => {}, cacheSignal)
          return join(folder, name)
        },
      }
      if (hydrate && !this.record(id).duration)
        await this.library.hydrate(
          id,
          source,
          this.record(id).hash ?? (await this.hash(fs, file, item.Size, signal)),
          signal,
        )
      return source
    } catch (error) {
      if (reportError) throw error
      console.warn('远端副本不可读', l.dirName, (error as Error).message)
      return null
    }
  }
  async asrRemote(id: number, signal: AbortSignal) {
    const errors: string[] = []
    for (const l of this.orderedLocations(id).filter((l) => l.kind === 'zspace')) {
      signal.throwIfAborted()
      try {
        const source = await this.stream(id, l.id, false, signal, true)
        if (source) return source
      } catch (error) {
        signal.throwIfAborted()
        errors.push(l.dirName + '：' + (error as Error).message)
      }
    }
    throw new Error(errors.join('；') || '原片离线，请检查录像目录或极空间连接')
  }
  async direct(id: number, hydrate = true, locationId?: number) {
    for (const l of this.orderedLocations(id).filter(
      (l) => l.kind === 'zspace' && (locationId === undefined || l.id === locationId),
    )) {
      const d = this.storage.dirs().find((d) => d.id === l.directoryId && d.enabled),
        c = d && this.storage.connections().find((c) => c.id === d.connectionId)
      if (!d || !c || c.preferProtocol === 'webdav_only') continue
      const { root, sub } = smbMount(c, d.path)
      if (!root) continue
      try {
        const path = await localPath(root, [sub, l.file].filter(Boolean).join('/')),
          st = await stat(path)
        if (!st.isFile() || st.size !== l.size) continue
        const r = this.record(id)
        const modified = l.mtime !== null && Math.abs(st.mtimeMs - l.mtime) > 1000
        if (modified && !r.hash) continue
        if (modified || (hydrate && !r.duration)) {
          const hash = await fingerprint(path, st.size)
          if (r.hash && r.hash !== hash) continue
          if (hydrate && !r.duration) await this.library.hydrate(id, path, hash, alive)
        }
        await (await open(path, 'r')).close()
        return path
      } catch (e) {
        console.warn('极空间直连副本不可读', l.dirName, (e as Error).message)
      }
    }
    return null
  }
  trigger(event: Rule['trigger'], recording: number, source?: number, asrJob?: number) {
    const locs = this.storage
      .locations(recording)
      .filter((l) => l.state === 'present' && (!source || l.directoryId === source))
    for (const r of this.storage.rules().filter((r) => r.enabled && r.trigger === event)) {
      for (const l of locs.filter(
        (l) =>
          l.directoryId === r.sourceDirId || (r.mode === 'bidirectional' && l.directoryId === r.targetDirId),
      )) {
        const d = this.db
          .prepare('SELECT enabled,index_only idx,excluded_subdirs_json excludedSubdirsJson FROM storage_directories WHERE id=?')
          .get(l.directoryId) as { enabled: number; idx: number; excludedSubdirsJson: string | null }
        if (d.enabled && !d.idx && !isBlacklisted(l.file, parseExcludedSubdirs(d.excludedSubdirsJson)))
          this.enqueue('sync', {
            action: 'rule',
            id: r.id,
            location: l.id,
            recording,
            event,
            afterAsrJob: r.evictLocalAfterVerify ? asrJob : undefined,
          })
      }
    }
  }
  private async copy(
    l: Location,
    target: Dir,
    file: string,
    bw: number | null,
    p: (n: number) => void,
    s: AbortSignal,
  ) {
    const source = this.dir(l.directoryId),
      sf = await this.fs(source, s),
      df = await this.fs(target, s),
      from = relPath(l.file),
      to = relPath(file),
      record = this.record(l.recordingId)
    if (l.kind !== 'cache' && isBlacklisted(from, source.excludedSubdirs))
      throw new Error('源文件位于目录黑名单内，已禁止同步')
    if (target.kind !== 'cache' && isBlacklisted(to, target.excludedSubdirs))
      throw new Error('目标路径位于目录黑名单内，已禁止写入')
    if (target.kind !== 'zspace') {
      await mkdir(target.path, { recursive: true })
      await localPath(target.path, to)
    }
    const local = source.kind !== 'zspace' ? await localPath(source.path, from) : null
    const before = local ? await stat(local) : null
    if (before && (before.size !== record.size || (l.mtime !== null && before.mtimeMs !== l.mtime)))
      throw new Error('本地原片已变化，请重新扫描')
    if (!local) {
      const item = await this.rc.stat(sf, from, s)
      if (!item || item.Size !== record.size || (!record.hash && Date.parse(item.ModTime) !== l.mtime))
        throw new Error('极空间源文件已变化，请重新扫描')
    }
    const hash = local ? await fingerprint(local, record.size) : await this.hash(sf, from, record.size, s)
    if (record.hash && hash !== record.hash) throw new Error('源文件指纹已变化，请重新扫描')
    const verify = async (name: string) => {
      const item = await this.rc.stat(df, name, s)
      if (
        !item ||
        item.IsDir ||
        item.Size !== record.size ||
        (await this.hash(df, name, record.size, s)) !== hash
      )
        throw new Error('目标文件大小或指纹不同，已保留现有文件')
      return item
    }
    let item: Entry
    if (await this.rc.stat(df, to, s)) item = await verify(to)
    else {
      const temp = to + '.' + this.namespace + '-' + record.id + '.lcut-partial'
      try {
        await this.rc.transfer(sf, from, df, temp, record.size, bw, p, s)
        await verify(temp)
        s.throwIfAborted()
        if (await this.rc.stat(df, to, s)) item = await verify(to)
        else {
          await this.rc.call(
            'operations/movefile',
            { srcFs: df, srcRemote: temp, dstFs: df, dstRemote: to, _config: { Immutable: true } },
            s,
          )
          item = await verify(to)
        }
      } finally {
        if (await this.rc.stat(df, temp))
          await this.rc.call('operations/deletefile', { fs: df, remote: temp })
      }
    }
    const dest = target.kind === 'zspace' ? null : await localPath(target.path, to)
    const duplicate = this.db
      .prepare('SELECT id FROM recordings WHERE fast_fingerprint=? AND id<>?')
      .pluck()
      .get(hash, record.id)
    const canonical = duplicate ? Number(duplicate) : record.id
    if (dest && !this.record(canonical).duration) await this.library.hydrate(canonical, dest, hash, s)
    const mtime = dest ? (await stat(dest)).mtimeMs : Date.parse(item.ModTime)
    this.db.transaction(() => {
      if (duplicate) this.mergePlaceholder(record.id, canonical)
      this.db.prepare('UPDATE recordings SET fast_fingerprint=? WHERE id=?').run(hash, canonical)
      this.put(
        canonical,
        target.id,
        dest ? to.replaceAll('/', process.platform === 'win32' ? '\\' : '/') : to,
        record.size,
        mtime,
        true,
      )
      this.db.prepare('UPDATE recording_locations SET verified_at=? WHERE id=?').run(Date.now(), l.id)
    })()
  }
  private async evict(l: Location, s: AbortSignal) {
    const r = this.record(l.recordingId),
      d = this.dir(l.directoryId),
      file = await localPath(d.path, l.file),
      st = await lstat(file)
    if (l.kind === 'zspace' || !r.hash || !st.isFile() || st.size !== r.size || st.mtimeMs !== l.mtime)
      throw new Error('本地原片已变化，无法释放')
    const verified = this.storage
      .locations(r.id)
      .filter((v) => v.kind === 'zspace' && v.state === 'present' && v.verifiedAt !== null)
    if (!verified.length) throw new Error('缺少已验证的极空间副本')
    const digest = createHash('sha256')
    for await (const b of createReadStream(file, { signal: s })) digest.update(b)
    const expected = digest.digest('hex')
    const errors: string[] = []
    for (const v of verified) {
      const remote = relPath(v.file)
      let fs: string
      try {
        fs = await this.fs(this.dir(v.directoryId), s)
        const item = await this.rc.stat(fs, remote, s)
        if (!item || item.Size !== r.size) continue
        const body = await this.rc.read(fs, remote, s),
          hash = createHash('sha256')
        for await (const b of body as unknown as AsyncIterable<Uint8Array>) hash.update(b)
        if (hash.digest('hex') !== expected) continue
      } catch (e) {
        s.throwIfAborted()
        errors.push((e as Error).message)
        continue
      }
      const end = await lstat(file)
      if (st.ino !== end.ino || st.mtimeMs !== end.mtimeMs || st.size !== end.size)
        throw new Error('校验期间文件已变化')
      const staged = file + '.' + randomUUID() + '.lcut-evict'
      this.db.prepare('INSERT INTO eviction_journal VALUES(?,?,?)').run(l.id, file, staged)
      try {
        await rename(file, staged)
        const moved = await lstat(staged)
        if (
          moved.ino !== st.ino ||
          moved.mtimeMs !== st.mtimeMs ||
          (await this.rc.stat(fs, remote, s))?.Size !== r.size ||
          (await this.hash(fs, remote, r.size, s)) !== r.hash
        )
          throw new Error('归档副本不可独立访问，保留本地原片')
        s.throwIfAborted()
        this.db.prepare("UPDATE recording_locations SET state='evicted' WHERE id=?").run(l.id)
        await unlink(staged)
      } finally {
        await this.recover(l.id)
      }
      return
    }
    throw new Error('极空间副本未通过当前校验，已保留本地文件。' + errors.join('；'))
  }
  async recover(location?: number) {
    const rows = this.db
      .prepare('SELECT location_id id,path,staged FROM eviction_journal WHERE (? IS NULL OR location_id=?)')
      .all(location ?? null, location ?? null) as { id: number; path: string; staged: string }[]
    for (const row of rows) {
      if (await inspect(row.staged)) {
        if (!(await inspect(row.path))) {
          await rename(row.staged, row.path)
          this.db.prepare("UPDATE recording_locations SET state='present' WHERE id=?").run(row.id)
        } else {
          const message = '释放恢复时原路径被占用，保留文件：' + row.staged
          if (location) throw new Error(message)
          console.error(message)
          continue
        }
      }
      this.db.prepare('DELETE FROM eviction_journal WHERE location_id=?').run(row.id)
    }
  }
  async run(task: SyncTask, p: (n: number) => void, s: AbortSignal) {
    return this.exclusive(async () => {
      s.throwIfAborted()
      const id = task.id!
      if (task.action === 'scan') return this.scan(id, p, s, task.manual)
      if (task.action === 'clean') {
        const retained: string[] = []
        const rows = this.db
          .prepare(
            "SELECT DISTINCT recording_id id FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id WHERE is_cache=1 AND state='present'",
          )
          .all() as { id: number }[]
        for (const [i, r] of rows.entries()) {
          const locs = this.storage.locations(r.id)
          if (locs.some((l) => l.kind === 'zspace' && l.state === 'present' && l.verifiedAt))
            for (const l of locs.filter((l) => l.kind === 'cache' && l.state === 'present')) {
              try {
                await this.evict(l, s)
              } catch (e) {
                s.throwIfAborted()
                retained.push(l.file + '：' + (e as Error).message)
              }
            }
          p(Math.floor(((i + 1) * 99) / rows.length))
        }
        if (retained.length) throw new Error('已保留未能安全清理的缓存：' + retained.slice(0, 3).join('；'))
        return
      }
      if (task.action === 'rule') {
        const rule = this.storage.rules().find((r) => r.id === id && r.enabled)
        if (task.location && (!rule || task.event !== rule.trigger)) return
        if (!rule) throw new Error('规则已停用或移除')
        const planned: { loc: Location; target: Dir }[] = []
        for (const source of [
          rule.sourceDirId,
          ...(rule.mode === 'bidirectional' ? [rule.targetDirId] : []),
        ]) {
          const d = this.dir(source),
            target = this.dir(source === rule.sourceDirId ? rule.targetDirId : rule.sourceDirId)
          if (task.location && (d.indexOnly || !this.present(source).some((l) => l.id === task.location)))
            continue
          if (!task.location) {
            if (d.kind === 'zspace') {
              if (rule.mode === 'bidirectional')
                await this.rc.call('operations/mkdir', { fs: await this.fs(d, s), remote: '' }, s)
              await this.scan(d.id, () => {}, s)
            } else await this.library.scan(d.id, () => {}, s)
          }
          const rows = this.present(source).filter(
            (l) =>
              (!task.location || (task.location === l.id && task.recording === l.recordingId)) &&
              !isBlacklisted(l.file, d.excludedSubdirs) &&
              !isBlacklisted(rule.preserveSubdirs ? l.file : basename(l.file), target.excludedSubdirs),
          )
          for (const row of rows)
            planned.push({
              loc: this.storage.locations(row.recordingId).find((l) => l.id === row.id)!,
              target,
            })
        }
        for (const [i, { loc, target }] of planned.entries()) {
          const copies = this.storage.locations(loc.recordingId)
          if (
            rule.mode !== 'bidirectional' ||
            !copies.some((l) => l.directoryId === target.id && l.state === 'present')
          ) {
            await this.copy(
              loc,
              target,
              rule.preserveSubdirs ? loc.file : basename(loc.file),
              rule.bwlimitMbps,
              (n) => p(Math.floor(((i + n / 100) * 99) / planned.length)),
              s,
            )
          }
          if (rule.evictLocalAfterVerify && loc.kind === 'local') {
            const transcribed =
              !task.afterAsrJob ||
              this.db.prepare("SELECT 1 FROM jobs WHERE id=? AND status='succeeded'").get(task.afterAsrJob)
            if (transcribed) await this.evict(loc, s)
          }
          p(Math.floor(((i + 1) * 99) / planned.length))
        }
        return
      }
      const allowed = (dir: number) => task.groupId === undefined ||
        !!this.db.prepare('SELECT 1 FROM storage_directories WHERE id=? AND group_id=?').get(dir, task.groupId)
      const locs = this.orderedLocations(id).filter((loc) => allowed(loc.directoryId))
      if (task.action === 'evict') {
        if (task.groupId !== undefined && !locs.some((loc) => loc.kind === 'zspace' && loc.verifiedAt))
          throw new Error('当前分组缺少已验证的极空间副本')
        for (const l of locs.filter((l) => l.kind !== 'zspace')) await this.evict(l, s)
        return
      }
      const pull = task.action === 'pull'
      const sources = locs.filter(
        (l) =>
          (pull ? l.kind === 'zspace' : l.kind !== 'zspace') &&
          this.db.prepare('SELECT 1 FROM storage_directories WHERE id=? AND enabled').get(l.directoryId),
      )
      if (!sources.length) throw new Error('找不到已启用的源副本')
      const target = pull ? this.cacheDir() : this.dir(task.dir!)
      if (!pull && target.kind !== 'zspace') throw new Error('请指定极空间备份目录')
      if (!pull && !allowed(target.id)) throw new Error('备份目标已移出当前分组')
      const errors: string[] = []
      for (const loc of sources) {
        try {
          if (!pull && task.groupId !== undefined) {
            const mounts = mountRows(this.db, 'zspace', target.connectionId ?? undefined)
            const root = mounts.find((mount) => mount.id === target.id)
            const destination = root && owner(mounts, root, loc.file)
            if (destination && !allowed(destination.id)) throw new Error('备份路径由其他分组的子目录管理')
          }
          await this.copy(loc, target, pull ? String(id) + '/' + basename(loc.file) : loc.file, null, p, s)
          return
        } catch (e) {
          s.throwIfAborted()
          errors.push(loc.dirName + '：' + (e as Error).message)
        }
      }
      throw new Error(errors.join('；'))
    }, s)
  }
}
