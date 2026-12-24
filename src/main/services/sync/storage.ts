import type { Store } from '../../db'
import type { Vault } from '../vault'
import { smbServerRoot, type Connection, type NasDir, type Rule, type Location, type NasInput, type NasDiagnostic } from '../../../shared/ipc/nas'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { realpath, lstat } from 'node:fs/promises'
import type { Rclone } from '../../sidecars/rclone'
import { directoryGroup } from '../library/groups'
import { normalizeExcludedSubdirs, parseExcludedSubdirs, reconcileMounts } from '../library/mounts'

export function relPath(input: string) {
  const path = input.replaceAll('\\', '/').replace(/\/$/, '')
  if (!input) return ''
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
export function smbRoot(c: Pick<Connection, 'smbHost' | 'smbShare'>) {
  if (/^[a-z]:$/i.test(c.smbShare)) return c.smbShare + '\\'
  if (/^[a-z]:$/i.test(c.smbHost)) return join(c.smbHost + '\\', relPath(c.smbShare))
  if (win32.isAbsolute(c.smbShare)) return c.smbShare
  if (win32.isAbsolute(c.smbHost)) return join(c.smbHost, relPath(c.smbShare))
  return c.smbHost && c.smbShare ? '\\\\' + c.smbHost + '\\' + relPath(c.smbShare).replaceAll('/', '\\') : ''
}
export function smbMount(c: Connection, path: string) {
  if (!smbServerRoot(c)) return { root: smbRoot(c), sub: path }
  const [share, ...rest] = relPath(path).split('/')
  return { root: smbRoot({ ...c, smbShare: share }), sub: rest.join('/') }
}
export class Storage {
  constructor(
    readonly db: Store['sqlite'],
    private vault: Pick<Vault, 'set' | 'get' | 'remove'>,
    readonly rc: Rclone,
  ) {}
  private credentials(id?: number): { user: string; password: string } {
    const raw = id === undefined ? undefined : this.vault.get('nas.' + id)
    return raw ? JSON.parse(raw) : { user: '', password: '' }
  }
  private mergeCredentials(c: NasInput<'nasTestDraft'>) {
    const current = this.credentials(c.id)
    return {
      user: c.credentials?.user ?? current.user,
      password: c.clearPassword ? '' : c.credentials?.password || current.password,
    }
  }
  private connectionRows() {
    return this.db
      .prepare(
        `SELECT id,name,coalesce(smb_host,'') smbHost,coalesce(smb_share,'') smbShare,coalesce(webdav_url,'') webdavUrl,prefer_protocol preferProtocol,credential_ref IS NOT NULL hasCredentials FROM nas_connections ORDER BY id`,
      )
      .all() as Connection[]
  }
  connections(): Connection[] {
    return this.connectionRows().map((c) => {
      const cred = this.credentials(c.id)
      return { ...c, username: cred.user, hasCredentials: !!cred.password }
    })
  }
  saveConnection(c: NasInput<'nasSave'>) {
    const before = c.id && this.connectionRows().find((x) => x.id === c.id)
    if (c.id && !before) throw new Error('实例不存在')
    const root = smbRoot(c) || smbServerRoot(c)
    if (
      (c.preferProtocol === 'smb_only' && !root) ||
      (c.preferProtocol === 'webdav_only' && !c.webdavUrl) ||
      (!root && !c.webdavUrl)
    )
      throw new Error('请配置策略所需的 SMB 或 WebDAV 地址')
    if (c.id && c.preferProtocol !== 'webdav_only' && smbServerRoot(c) &&
      this.dirs().some((d) => d.connectionId === c.id && !d.path))
      throw new Error('此实例已挂载根目录，请先为该目录指定 SMB 共享名')
    return this.db.transaction(() => {
      const id =
        c.id ??
        Number(this.db.prepare('INSERT INTO nas_connections(name) VALUES(?)').run(c.name).lastInsertRowid)
      const key = 'nas.' + id
      const changed =
        before &&
        [before.smbHost, before.smbShare, before.webdavUrl].join('\n') !==
          [c.smbHost, c.smbShare, c.webdavUrl].join('\n')
      const cred = this.mergeCredentials(c)
      const has = !!(cred.user || cred.password)
      if (c.credentials || c.clearPassword) {
        if (has) this.vault.set(key, JSON.stringify(cred))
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
          `SELECT id,name,nas_connection_id connectionId,path,coalesce(default_streamer,'') defaultStreamer,coalesce(default_category,'') defaultCategory,index_only indexOnly,enabled,auto_asr autoAsr,auto_highlights autoHighlights,priority,group_id groupId,excluded_subdirs_json excludedSubdirsJson FROM storage_directories WHERE kind='zspace' ORDER BY priority DESC,id`,
        )
        .all() as (Omit<NasDir, 'excludedSubdirs'> & { excludedSubdirsJson: string | null })[]
    ).map(({ excludedSubdirsJson, ...d }) => ({
      ...d,
      indexOnly: !!d.indexOnly,
      enabled: !!d.enabled,
      autoHighlights: !!d.autoHighlights,
      autoAsr: !!d.autoAsr,
      excludedSubdirs: parseExcludedSubdirs(excludedSubdirsJson),
    }))
  }
  saveDir(
    d: NasInput<'nasDirSave'>,
    onAutoAsrDisabled?: () => void,
    onHighlightsDisabled?: () => void,
    onBlacklistUpdated?: (id: number, excludedSubdirs: string[]) => void,
  ) {
    const path = relPath(d.path)
    const dirs = this.dirs()
    const old = dirs.find((x) => x.id === d.id)
    const group = directoryGroup(this.db, d.groupId ?? old?.groupId ?? undefined)
    const autoHighlights = d.autoHighlights ?? old?.autoHighlights ?? false
    const autoAsr = d.autoAsr ?? old?.autoAsr ?? false
    const excludedSubdirs =
      d.excludedSubdirs !== undefined
        ? normalizeExcludedSubdirs(d.excludedSubdirs)
        : (old?.excludedSubdirs ?? [])
    const excludedJson = JSON.stringify(excludedSubdirs)
    const args = [d.name, d.connectionId, path, d.defaultStreamer, d.defaultCategory, +d.indexOnly, +d.enabled, group, +autoAsr, +autoHighlights, excludedJson]
    const c = this.connectionRows().find((x) => x.id === d.connectionId)
    if (!c) throw new Error('极空间实例不存在')
    if (c.preferProtocol !== 'webdav_only' && smbServerRoot(c) && !path)
      throw new Error('请先选择一个 SMB 共享根或其子目录')
    if (
      dirs.some(
        (x) =>
          x.connectionId === d.connectionId && x.path.toLowerCase() === path.toLowerCase() && x.id !== d.id,
      )
    )
      throw new Error('此目录已挂载')
    return this.db.transaction(() => {
      if (!d.id) {
        const id = Number(
          this.db
            .prepare(
              "INSERT INTO storage_directories(name,nas_connection_id,path,default_streamer,default_category,index_only,enabled,group_id,auto_asr,auto_highlights,excluded_subdirs_json,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,'zspace')",
            )
            .run(...args).lastInsertRowid,
        )
        reconcileMounts(this.db, 'zspace', d.connectionId)
        onBlacklistUpdated?.(id, excludedSubdirs)
        return id
      } else {
        if (!old) throw new Error('极空间目录不存在')
        if (old.path !== path || old.connectionId !== d.connectionId) {
          reconcileMounts(this.db, 'zspace', old.connectionId, old.id)
          this.db.prepare('DELETE FROM recording_locations WHERE directory_id=?').run(d.id)
        }
        this.db
          .prepare(
            'UPDATE storage_directories SET name=?,nas_connection_id=?,path=?,default_streamer=?,default_category=?,index_only=?,enabled=?,group_id=?,auto_asr=?,auto_highlights=?,excluded_subdirs_json=? WHERE id=?',
          )
          .run(...args, d.id)
        reconcileMounts(this.db, 'zspace', d.connectionId)
        onBlacklistUpdated?.(d.id, excludedSubdirs)
        if (old.autoHighlights && (!autoHighlights || !d.enabled)) onHighlightsDisabled?.()
        if (old.autoAsr && !autoAsr) onAutoAsrDisabled?.()
        return d.id
      }
    })()
  }
  deleteDir(id: number) {
    const dir = this.dirs().find((d) => d.id === id)
    if (!dir) throw new Error('极空间目录不存在')
    this.db.transaction(() => {
      reconcileMounts(this.db, 'zspace', dir.connectionId, id)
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
  private async open(
    c: Pick<Connection, 'smbHost' | 'smbShare' | 'webdavUrl'>,
    protocol: NasDiagnostic['protocol'],
    cred: { user: string; password: string },
    path: string,
    signal?: AbortSignal,
  ) {
    const config = { user: cred.user, pass: cred.password }
    let fs: string
    if (protocol === 'WebDAV') {
      fs = await this.rc.remote('webdav', { url: c.webdavUrl, vendor: 'other', ...config })
    } else {
      const root = smbRoot(c)
      const unc = /^\\\\([^\\]+)\\(.+)$/.exec(win32.normalize(root))
      const useRemote = smbServerRoot(c) || (unc && (config.user || config.pass ||
        (!win32.isAbsolute(c.smbHost) && !win32.isAbsolute(c.smbShare))))
      const address = smbServerRoot(c) ? c.smbHost : unc?.[1]
      const endpoint = address && /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(address)
      const network: Record<string, string> = {
        host: (endpoint?.[1] ?? address ?? '').replace(/^\[|\]$/g, ''),
        port: endpoint?.[2] ?? '445',
      }
      fs =
        useRemote
          ? (await this.rc.remote('smb', { ...network, ...config })) + (unc?.[2].replaceAll('\\', '/') ?? '')
          : root.replaceAll('\\', '/')
    }
    if (path) fs += (/[:/]$/.test(fs) ? '' : '/') + path
    return { fs, listing: await this.rc.list(fs, false, signal) }
  }

  private configured(c: Pick<Connection, 'smbHost' | 'smbShare' | 'webdavUrl'>): NasDiagnostic['protocol'][] {
    const protocols: NasDiagnostic['protocol'][] = []
    if (smbRoot(c) || smbServerRoot(c)) protocols.push('SMB')
    if (c.webdavUrl) protocols.push('WebDAV')
    return protocols
  }

  async testDraft(c: NasInput<'nasTestDraft'>): Promise<NasDiagnostic[]> {
    const protocols = this.configured(c)
    if (!protocols.length) throw new Error('请填写 SMB 主机、映射盘或 WebDAV 地址')
    const cred = this.mergeCredentials(c)
    return Promise.all(
      protocols.map(async (protocol) => {
        try {
          const { listing } = await this.open(c, protocol, cred, '', AbortSignal.timeout(15_000))
          const folders = protocol === 'SMB' && !c.smbShare ? this.folders('', listing) : undefined
          return { protocol, ok: true, message: folders ? '连通，发现 ' + folders.length + ' 个目录' : '连通，目录可读', folders }
        } catch (error) {
          const message = (error as Error).message
          return {
            protocol,
            ok: false,
            message: /401|unauthori[sz]ed|logon.failure|access.denied/i.test(message)
              ? '账号或密码错误（' + message + '）'
              : /aborted|timeout/i.test(message)
                ? '连接超时，请核对地址和网络（' + message + '）'
                : message,
          }
        }
      }),
    )
  }

  private async openSaved(id: number, path: string, signal?: AbortSignal, connect = false) {
    const c = this.connectionRows().find((x) => x.id === id)
    if (!c) throw new Error('极空间实例不存在')
    const cred = this.credentials(id)
    const diagnostics: string[] = []
    for (const protocol of this.configured(c)) {
      if (
        (c.preferProtocol === 'smb_only' && protocol !== 'SMB') ||
        (c.preferProtocol === 'webdav_only' && protocol !== 'WebDAV')
      )
        continue
      signal?.throwIfAborted()
      try {
        const root = connect ? (protocol === 'SMB' && smbServerRoot(c) ? path.split('/')[0] : '') : path
        const remainder = connect ? (root ? path.split('/').slice(1).join('/') : path) : ''
        const opened = await this.open(c, protocol, cred, root, signal)
        const fs = remainder ? opened.fs + (/[:/]$/.test(opened.fs) ? '' : '/') + remainder : opened.fs
        return { ...opened, fs, protocol }
      } catch (error) {
        signal?.throwIfAborted()
        diagnostics.push(protocol + '：' + (error as Error).message)
      }
    }
    throw new Error(diagnostics.join('；') || '尚未配置可用协议')
  }

  async connect(id: number, sub: string, signal?: AbortSignal) {
    const { fs, protocol } = await this.openSaved(id, relPath(sub), signal, true)
    return { fs, protocol }
  }

  async browse(id: number, path: string) {
    const directory = relPath(path)
    const { listing } = await this.openSaved(id, directory, AbortSignal.timeout(15_000))
    return this.folders(directory, listing)
  }

  async discoverShares(c: NasInput<'nasDiscoverShares'>) {
    const root = { ...c, smbShare: !c.smbHost || win32.isAbsolute(c.smbShare) || /^[a-z]:$/i.test(c.smbShare) ? c.smbShare : '' }
    if (!this.configured(root).includes('SMB')) throw new Error('请填写 SMB 主机、完整 UNC 路径或映射盘')
    const { listing } = await this.open(root, 'SMB', this.mergeCredentials(c), '', AbortSignal.timeout(15_000))
    return this.folders('', listing)
  }

  private folders(directory: string, listing: Awaited<ReturnType<Rclone['list']>>) {
    return listing
      .filter((entry) => entry.IsDir)
      .map((entry) => ({
        name: entry.Path,
        path: relPath([directory, entry.Path].filter(Boolean).join('/')),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  }
}
