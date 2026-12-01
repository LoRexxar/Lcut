import type { Store } from '../../db'
import type { Vault } from '../vault'
import type { Connection, NasDir, Rule, Location, NasInput } from '../../../shared/ipc/nas'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { realpath, lstat } from 'node:fs/promises'
import type { Rclone } from '../../sidecars/rclone'

export function relPath(input: string) {
  const path = input.replaceAll('\\', '/').replace(/\/$/, '')
  if (!path && !input.startsWith('/')) return ''
  if (
    path
      .split('/')
      .some(
        (p) =>
          !p ||
          p === '.' ||
          p === '..' ||
          /[<>:"|?*\x00-\x1f]|[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    throw new Error('请填写有效的相对路径')
  return path
}
export async function localPath(root: string, file: string) {
  const nominal = resolve(root, ...relPath(file).split('/')),
    base = await realpath(root)
  let parent = nominal
  for (;;) {
    try {
      const actual = await realpath(parent),
        r = relative(base, actual)
      if (r === '..' || r.startsWith('..' + win32.sep) || r.startsWith('../') || isAbsolute(r))
        throw new Error('路径超出配置目录')
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === resolve(root)) throw e
      // 失效的链接也不能成为传输目的地。
      if (
        await lstat(parent).catch((err) => {
          if (err.code !== 'ENOENT') throw err
          return undefined
        })
      )
        throw new Error('目录包含失效链接')
      parent = resolve(parent, '..')
    }
  }
  return nominal
}
export function smbRoot(c: Connection) {
  if (/^[a-z]:$/i.test(c.smbShare)) return c.smbShare + '\\'
  if (/^[a-z]:$/i.test(c.smbHost)) return join(c.smbHost + '\\', relPath(c.smbShare))
  if (win32.isAbsolute(c.smbShare)) return c.smbShare
  if (win32.isAbsolute(c.smbHost)) return join(c.smbHost, relPath(c.smbShare))
  return c.smbHost && c.smbShare ? '\\\\' + c.smbHost + '\\' + relPath(c.smbShare).replaceAll('/', '\\') : ''
}
export class Storage {
  constructor(
    readonly db: Store['sqlite'],
    private vault: Pick<Vault, 'set' | 'get' | 'remove'>,
    readonly rc: Rclone,
  ) {}
  connections(): Connection[] {
    return (
      this.db
        .prepare(
          `SELECT id,name,coalesce(smb_host,'') smbHost,coalesce(smb_share,'') smbShare,coalesce(webdav_url,'') webdavUrl,prefer_protocol preferProtocol,credential_ref IS NOT NULL hasCredentials FROM nas_connections ORDER BY id`,
        )
        .all() as Connection[]
    ).map((c) => ({ ...c, hasCredentials: !!c.hasCredentials }))
  }
  saveConnection(c: NasInput<'nasSave'>) {
    const before = c.id && this.connections().find((x) => x.id === c.id)
    if (c.id && !before) throw new Error('实例不存在')
    const root = smbRoot({ ...c, id: c.id ?? 0, hasCredentials: false })
    if (
      (c.preferProtocol === 'smb_only' && !root) ||
      (c.preferProtocol === 'webdav_only' && !c.webdavUrl) ||
      (!root && !c.webdavUrl)
    )
      throw new Error('请配置策略所需的 SMB 或 WebDAV 地址')
    return this.db.transaction(() => {
      const id =
        c.id ??
        Number(this.db.prepare('INSERT INTO nas_connections(name) VALUES(?)').run(c.name).lastInsertRowid)
      const key = 'nas.' + id
      const changed =
        before &&
        [before.smbHost, before.smbShare, before.webdavUrl].join('\n') !==
          [c.smbHost, c.smbShare, c.webdavUrl].join('\n')
      let has = !!before && before.hasCredentials
      if (c.credentials || changed) {
        has = !!(c.credentials?.user || c.credentials?.password)
        if (has) this.vault.set(key, JSON.stringify(c.credentials))
        else this.vault.remove(key)
      }
      if (changed)
        this.db
          .prepare(
            "UPDATE recording_locations SET state='missing',verified_at=NULL WHERE directory_id IN (SELECT id FROM storage_directories WHERE nas_connection_id=?)",
          )
          .run(id)
      this.db
        .prepare(
          'UPDATE nas_connections SET name=?,smb_host=?,smb_share=?,webdav_url=?,prefer_protocol=?,credential_ref=? WHERE id=?',
        )
        .run(c.name, c.smbHost, c.smbShare, c.webdavUrl, c.preferProtocol, has ? key : null, id)
      return id
    })()
  }
  deleteConnection(id: number) {
    this.db.transaction(() => {
      for (const d of this.dirs().filter((d) => d.connectionId === id)) this.deleteDir(d.id)
      this.db.prepare('DELETE FROM nas_connections WHERE id=?').run(id)
      this.vault.remove('nas.' + id)
    })()
  }
  dirs(): NasDir[] {
    return (
      this.db
        .prepare(
          `SELECT id,name,nas_connection_id connectionId,path,coalesce(default_streamer,'') defaultStreamer,coalesce(default_category,'') defaultCategory,index_only indexOnly,enabled FROM storage_directories WHERE kind='zspace' ORDER BY id`,
        )
        .all() as NasDir[]
    ).map((d) => ({ ...d, indexOnly: !!d.indexOnly, enabled: !!d.enabled }))
  }
  saveDir(d: NasInput<'nasDirSave'>) {
    const path = relPath(d.path),
      args = [d.name, d.connectionId, path, d.defaultStreamer, d.defaultCategory, +d.indexOnly, +d.enabled]
    if (
      this.dirs().some(
        (x) =>
          x.connectionId === d.connectionId && x.path.toLowerCase() === path.toLowerCase() && x.id !== d.id,
      )
    )
      throw new Error('此目录已挂载')
    return this.db.transaction(() => {
      if (!d.id)
        return Number(
          this.db
            .prepare(
              "INSERT INTO storage_directories(name,nas_connection_id,path,default_streamer,default_category,index_only,enabled,kind) VALUES(?,?,?,?,?,?,?,'zspace')",
            )
            .run(...args).lastInsertRowid,
        )
      else {
        const old = this.dirs().find((x) => x.id === d.id)
        if (!old) throw new Error('极空间目录不存在')
        if (old.path !== path || old.connectionId !== d.connectionId)
          this.db.prepare('DELETE FROM recording_locations WHERE directory_id=?').run(d.id)
        this.db
          .prepare(
            'UPDATE storage_directories SET name=?,nas_connection_id=?,path=?,default_streamer=?,default_category=?,index_only=?,enabled=? WHERE id=?',
          )
          .run(...args, d.id)
        return d.id
      }
    })()
  }
  deleteDir(id: number) {
    if (!this.dirs().some((d) => d.id === id)) throw new Error('极空间目录不存在')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM sync_rules WHERE source_dir_id=? OR target_dir_id=?').run(id, id)
      this.db.prepare('DELETE FROM recording_locations WHERE directory_id=?').run(id)
      this.db.prepare('DELETE FROM storage_directories WHERE id=?').run(id)
    })()
  }
  rules(): Rule[] {
    return (
      this.db
        .prepare(
          'SELECT id,name,source_dir_id sourceDirId,target_dir_id targetDirId,mode,trigger,preserve_subdirs preserveSubdirs,evict_local_after_verify evictLocalAfterVerify,bwlimit_mbps bwlimitMbps,enabled FROM sync_rules ORDER BY id',
        )
        .all() as Rule[]
    ).map((r) => ({
      ...r,
      enabled: !!r.enabled,
      preserveSubdirs: !!r.preserveSubdirs,
      evictLocalAfterVerify: !!r.evictLocalAfterVerify,
    }))
  }
  saveRule(r: NasInput<'ruleSave'>) {
    const kind = (id: number) =>
      this.db.prepare('SELECT kind FROM storage_directories WHERE id=? AND NOT is_cache').pluck().get(id)
    const a = kind(r.sourceDirId),
      b = kind(r.targetDirId)
    if (
      !((a === 'local' && b === 'zspace') || (a === 'zspace' && b === 'local')) ||
      (r.mode === 'upload_backup' && a !== 'local') ||
      (r.mode === 'pull_local' && a !== 'zspace')
    )
      throw new Error('同步方向与目录类型不符')
    if (r.evictLocalAfterVerify && r.mode !== 'upload_backup') throw new Error('归档后释放仅用于单向备份规则')
    const args = [
      r.name,
      r.sourceDirId,
      r.targetDirId,
      r.mode,
      r.trigger,
      +r.preserveSubdirs,
      +r.evictLocalAfterVerify,
      r.bwlimitMbps,
      +r.enabled,
    ]
    if (r.id)
      this.db
        .prepare(
          'UPDATE sync_rules SET name=?,source_dir_id=?,target_dir_id=?,mode=?,trigger=?,preserve_subdirs=?,evict_local_after_verify=?,bwlimit_mbps=?,enabled=? WHERE id=?',
        )
        .run(...args, r.id)
    else
      this.db
        .prepare(
          'INSERT INTO sync_rules(name,source_dir_id,target_dir_id,mode,trigger,preserve_subdirs,evict_local_after_verify,bwlimit_mbps,enabled) VALUES(?,?,?,?,?,?,?,?,?)',
        )
        .run(...args)
  }
  locations(id: number) {
    return this.db
      .prepare(
        "SELECT l.id,recording_id recordingId,directory_id directoryId,d.name dirName,CASE WHEN d.is_cache THEN 'cache' ELSE d.kind END kind,l.relative_path file,l.state,verified_at verifiedAt,observed_size size,observed_mtime mtime FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id WHERE l.recording_id=? ORDER BY l.id",
      )
      .all(id) as Location[]
  }
  async connect(id: number, sub: string, signal?: AbortSignal) {
    const c = this.connections().find((x) => x.id === id)
    if (!c) throw new Error('极空间实例不存在')
    const cred = JSON.parse(this.vault.get('nas.' + id) || '{}') as { user?: string; password?: string }
    const config = { user: cred.user ?? '', pass: cred.password ?? '' }
    const root = smbRoot(c),
      errors: string[] = []
    for (const protocol of c.preferProtocol === 'webdav_only'
      ? ['WebDAV']
      : c.preferProtocol === 'smb_only'
        ? ['SMB']
        : ['SMB', 'WebDAV']) {
      signal?.throwIfAborted()
      try {
        let fs: string
        if (protocol === 'WebDAV') {
          if (!c.webdavUrl) continue
          fs = await this.rc.remote('webdav', { url: c.webdavUrl, vendor: 'other', ...config })
        } else {
          if (!root) continue
          const unc = /^\\\\([^\\]+)\\(.+)$/.exec(root)
          fs =
            unc &&
            (config.user || config.pass || (!win32.isAbsolute(c.smbHost) && !win32.isAbsolute(c.smbShare)))
              ? (await this.rc.remote('smb', { host: unc[1], ...config })) + unc[2].replaceAll('\\', '/')
              : root.replaceAll('\\', '/')
        }
        const item = await this.rc.stat(fs, '', signal)
        if (!item?.IsDir) throw new Error('目录不存在')
        await this.rc.list(fs, false, signal)
        return { fs: sub ? fs + (/[:/]$/.test(fs) ? '' : '/') + relPath(sub) : fs, protocol }
      } catch (e) {
        signal?.throwIfAborted()
        errors.push(protocol + '：' + (e as Error).message)
      }
    }
    throw new Error(errors.join('；') || '尚未配置可用协议')
  }
}
