import { createHash } from 'node:crypto'
import { basename, extname, join, posix } from 'node:path'
import { rm } from 'node:fs/promises'
import type { Store } from '../../db'
import { visibleLocation, visibleRecording } from './visibility'
import type { Sync, SyncTask } from '../sync'
import type { Library } from './index'
import type { AsrEngine } from '../../../shared/ipc/agent'
import type {
  BatchPlan,
  BatchResult,
  BatchPreview,
  DirectoryPriority,
  DuplicateCopy,
  DuplicateGroup,
  DuplicateQuery,
  DedupePlan,
  LibraryPolicies,
  LibraryGroup,
  RecordingSelection,
} from '../../../shared/ipc/management'
import type { Params } from '../../../shared/ipc/media'
import type { Subtitles } from '../asr/subtitles'
import { libraryPolicies } from './policies'
import { directoryGroup, folders, parseGroupSkills, slashPath } from './groups'
import { parseExcludedSubdirs } from './mounts'

type Copy = DuplicateCopy & { hash: string | null; duration: number | null; enabled: number }
type RecordRow = {
  id: number
  title: string
  streamerName: string
  category: string
  size: number | null
  asrStatus: RecordingSelection['asrStatus']
  syncStatus: RecordingSelection['syncStatus']
  tags: string | null
  thumb: string | null
}
const summary = (total: number): BatchResult => ({
  total,
  succeeded: 0,
  skipped: 0,
  failed: 0,
  freedBytes: 0,
  jobs: [],
  errors: [],
})
const fail = (result: BatchResult, id: number, error: unknown, count = 1) => {
  result.failed += count
  result.errors.push({ id, message: error instanceof Error ? error.message : String(error) })
}
const normalize = (value: string) =>
  value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\p{P}\p{Z}\s]+/gu, '')
const base = (c: DuplicateCopy) => normalize(basename(c.file.replaceAll('\\', '/'), extname(c.file)))
const folderPath = (c: DuplicateCopy) => posix.dirname(posix.normalize(slashPath(c.file))).replace(/^\.$/, '')
const folderKey = (c: DuplicateCopy) => c.directoryId + '/' + folderPath(c)
const fileStem = (c: DuplicateCopy) => posix.basename(slashPath(c.file), extname(c.file)).toLowerCase()
const sameTitle = (a: Copy, b: Copy) => normalize(a.title) !== '' && normalize(a.title) === normalize(b.title)
const durationKnown = (copy: Copy) => (copy.duration ?? 0) > 0
const durationClose = (a: Copy, b: Copy) => Math.abs(a.duration! - b.duration!) <= 5000
function formatVariant(a: Copy, b: Copy, sameDirectoryOnly = false) {
  if (!a.format || !b.format || a.format === b.format) return false
  if (sameDirectoryOnly) return fileStem(a) === fileStem(b)
  return (
    (base(a) !== '' && base(a) === base(b)) ||
    (sameTitle(a, b) && (!durationKnown(a) || !durationKnown(b) || durationClose(a, b)))
  )
}
function suspected(a: Copy, b: Copy, sameDirectoryOnly = false) {
  return (
    a.recordingId !== b.recordingId &&
    !formatVariant(a, b, sameDirectoryOnly) &&
    sameTitle(a, b) && durationKnown(a) && durationKnown(b) && durationClose(a, b)
  )
}

const sameFile = (a: Replica, b: Replica) =>
  a.identity === b.identity || (a.fileId !== null && a.fileId === b.fileId)
type Replica = Awaited<ReturnType<Sync['safeReplica']>>
const matchesGroup = (kind: DuplicateGroup['kind'], a: Copy, b: Copy, sameDirectoryOnly?: boolean) =>
  kind === 'format_variant' ? formatVariant(a, b, sameDirectoryOnly) : suspected(a, b, sameDirectoryOnly)

function bucketBy<T>(copies: Copy[], keyOf: (copy: Copy) => T) {
  const buckets = new Map<T, Copy[]>()
  for (const copy of copies) {
    const key = keyOf(copy)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(copy)
    else buckets.set(key, [copy])
  }
  return buckets
}

export class LibraryManagement {
  constructor(
    private db: Store['sqlite'],
    private library: Library,
    private sync: Sync,
    private dataDir: string,
    private tasks: {
      asr: (id: number, engine?: AsrEngine) => number
      summarySkills: () => Promise<string[]>
      summary: (id: number, name: string) => number
      sync: (type: 'sync' | 'pull', task: SyncTask) => number
    },
    private trash: (path: string) => Promise<void>,
    private changed: () => void,
    private subtitles?: Pick<Subtitles, 'save' | 'list'>,
  ) {}

  groups(): LibraryGroup[] {
    return (this.db.prepare(`
      SELECT g.id,g.name,count(DISTINCT CASE WHEN d.auto_highlights THEN d.id END) highlightDirCount,g.highlight_skill highlightSkill,
        count(DISTINCT d.id) directoryCount,count(DISTINCT l.recording_id) recordingCount
      FROM library_groups g LEFT JOIN storage_directories d ON d.group_id=g.id AND NOT d.is_cache
      LEFT JOIN recording_locations l ON l.directory_id=d.id AND ${visibleLocation('l', 'd')}
      GROUP BY g.id ORDER BY g.sort_order,g.id
    `).all() as LibraryGroup[]).map((group) => {
      const highlightSkills = parseGroupSkills(group.highlightSkill)
      return { ...group, highlightSkills, highlightSkill: highlightSkills?.[0] ?? null, autoHighlights: group.highlightDirCount > 0 }
    })
  }
  saveGroup({ id, name, autoHighlights, highlightSkill, highlightSkills }: Params<'saveLibraryGroup'>) {
    const stored = highlightSkills === undefined ? highlightSkill : highlightSkills && JSON.stringify([...new Set(highlightSkills)])
    const title = name?.trim()
    if (title === '' || (id === undefined && !title)) throw new Error('请填写分组名称')
    return this.db.transaction(() => {
      if (title && (this.db.prepare('SELECT id,name FROM library_groups').all() as { id: number; name: string }[])
        .some((group) => group.id !== id && group.name.normalize().toLowerCase() === title.normalize().toLowerCase()))
        throw new Error('分组名称已存在')
      if (id === undefined) return Number(this.db.prepare(`
        INSERT INTO library_groups(name,sort_order,auto_highlights,highlight_skill)
        SELECT ?,coalesce(max(sort_order),-1)+1,?,? FROM library_groups
      `).run(title, Number(autoHighlights ?? false), stored ?? null).lastInsertRowid)
      if (!this.db.prepare(`UPDATE library_groups SET name=coalesce(?,name),auto_highlights=coalesce(?,auto_highlights),
        highlight_skill=CASE WHEN ? THEN ? ELSE highlight_skill END WHERE id=?`)
        .run(title ?? null, autoHighlights === undefined ? null : Number(autoHighlights),
          Number(stored !== undefined), stored ?? null, id).changes)
        throw new Error('录像分组已移除')
      if (autoHighlights !== undefined) this.db.prepare('UPDATE storage_directories SET auto_highlights=? WHERE group_id=? AND NOT is_cache').run(+autoHighlights, id)
      return id
    })()
  }
  deleteGroup(id: number) {
    this.db.transaction(() => {
      const groups = this.groups()
      if (!groups.some((group) => group.id === id)) throw new Error('录像分组已移除')
      const fallback = groups.find((group) => group.id !== id)
      if (!fallback) throw new Error('请至少保留一个录像分组')
      this.db.prepare('UPDATE storage_directories SET group_id=? WHERE group_id=?').run(fallback.id, id)
      this.db.prepare('DELETE FROM library_groups WHERE id=?').run(id)
    })()
  }
  folders({ groupId, directoryId }: Params<'libraryFolders'>) {
    return folders(this.db, groupId, directoryId)
  }
  assignDirectory({ directoryId, groupId }: Params<'assignDirectoryGroup'>) {
    if (!this.db.prepare('UPDATE storage_directories SET group_id=? WHERE id=? AND NOT is_cache')
      .run(directoryGroup(this.db, groupId), directoryId).changes) throw new Error('录像目录已移除')
    this.changed()
  }
  directories(): DirectoryPriority[] {
    return (
      this.db
        .prepare(
          `SELECT d.id,d.name,d.path,d.kind,d.priority,d.enabled,d.auto_asr autoAsr,d.auto_highlights autoHighlights,d.excluded_subdirs_json excludedSubdirsJson,d.group_id groupId,g.name groupName,
          (SELECT count(DISTINCT l.recording_id) FROM recording_locations l WHERE l.directory_id=d.id AND ${visibleLocation('l', 'd')}) recordingCount
          FROM storage_directories d LEFT JOIN library_groups g ON g.id=d.group_id
          WHERE NOT d.is_cache ORDER BY d.priority DESC,d.id`,
        )
        .all() as (Omit<DirectoryPriority, 'excludedSubdirs'> & { excludedSubdirsJson: string | null })[]
    ).map(({ excludedSubdirsJson, ...row }) => ({
      ...row,
      enabled: !!row.enabled,
      autoHighlights: !!row.autoHighlights,
      autoAsr: !!row.autoAsr,
      excludedSubdirs: parseExcludedSubdirs(excludedSubdirsJson),
    }))
  }
  priority(id: number, priority: number) {
    if (
      !this.db
        .prepare('UPDATE storage_directories SET priority=? WHERE id=? AND NOT is_cache')
        .run(priority, id).changes
    )
      throw new Error('可排序目录不存在')
  }
  policies() {
    return libraryPolicies(this.db)
  }
  setPolicies(value: LibraryPolicies) {
    this.db
      .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('library_policies',?)")
      .run(JSON.stringify(value))
  }
  query(filter: Params<'recordings'>, limit: number) {
    return this.library.list(filter, limit)
  }
  select(filter: Params<'librarySelect'>) {
    return this.query(filter, -1).map(
      ({ id, title, size, streamerName, category, asrStatus, syncStatus }) => ({
        id,
        title,
        size,
        streamerName,
        category,
        asrStatus,
        syncStatus,
      }),
    )
  }
  private record(id: number) {
    return this.db
      .prepare(
        `SELECT id,title,coalesce(streamer_name,'') streamerName,coalesce(category,'') category,file_size size,
      asr_status asrStatus,sync_status syncStatus,tags_json tags,thumb_path thumb FROM recordings r WHERE id=? AND ${visibleRecording('r.id')}`,
      )
      .get(id) as RecordRow | undefined
  }
  private copies(recordingId?: number, groupId?: number, directoryId?: number): Copy[] {
    return (
      this.db
        .prepare(
          `SELECT l.id,l.recording_id recordingId,r.title,l.directory_id directoryId,d.name directory,
      CASE WHEN d.is_cache THEN 'cache' ELSE d.kind END kind,d.priority,l.relative_path file,
      coalesce(l.observed_size,r.file_size) size,l.verified_at verifiedAt,l.observed_mtime mtime,r.fast_fingerprint hash,r.duration_ms duration,d.enabled
      FROM recording_locations l JOIN recordings r ON r.id=l.recording_id JOIN storage_directories d ON d.id=l.directory_id
      WHERE ${visibleLocation('l', 'd')} AND (@recording IS NULL OR l.recording_id=@recording)
        AND (@group IS NULL OR d.group_id=@group) AND (@dir IS NULL OR l.directory_id=@dir) ORDER BY l.id`,
        )
        .all({ recording: recordingId ?? null, group: groupId ?? null, dir: directoryId ?? null }) as Omit<Copy, 'format'>[]
    ).map((l) => ({ ...l, format: extname(l.file).slice(1).toLowerCase() }))
  }
  preview(ids: number[], groupId?: number): BatchPreview {
    const result: BatchPreview = {
      snapshot: this.snapshot(ids, false, groupId),
      total: 0,
      local: 0,
      zspace: 0,
      localBytes: 0,
      zspaceBytes: 0,
      recordings: [],
    }
    for (const id of new Set(ids)) {
      const row = this.record(id)
      if (!row) continue
      const copies = this.copies(id, groupId)
      if (groupId !== undefined && !copies.length) continue
      const { tags: _tags, thumb: _thumb, ...record } = row
      result.total++
      result.recordings.push(record)
      for (const l of copies) {
        if (l.kind === 'zspace') {
          result.zspace++
          result.zspaceBytes += l.size ?? 0
        } else {
          result.local++
          result.localBytes += l.size ?? 0
        }
      }
    }
    return result
  }
  private execute<T>(fn: () => Promise<T>, signal: AbortSignal, locked: boolean) {
    return locked ? fn() : this.sync.exclusive(fn, signal)
  }
  snapshot(ids: number[], locations = false, groupId?: number) {
    const list = [...new Set(ids)].sort((a, b) => a - b)
    const set = new Set(list)
    const rows = locations
      ? this.copies()
          .filter((c) => set.has(c.id))
          .map((c) => [c.id, c.recordingId, c.directoryId, c.file, c.size, c.mtime, c.hash])
      : list.map((id) => [
          this.record(id),
          this.copies(id, groupId).map((c) => [c.id, c.directoryId, c.file, c.size, c.mtime]),
        ])
    return createHash('sha256').update(JSON.stringify(groupId === undefined ? rows : [groupId, rows])).digest('hex')
  }
  async runApproved(
    proposal: { kind: 'batch_manage'; input: BatchPlan } | { kind: 'dedupe_cleanup'; input: DedupePlan },
    snapshot: string | undefined,
    signal: AbortSignal,
  ) {
    if (proposal.kind === 'batch_manage' && proposal.input.action.type !== 'delete')
      return this.batch(proposal.input, signal)
    return this.sync.exclusive(async () => {
      const dedupe = proposal.kind === 'dedupe_cleanup'
      const ids = dedupe
        ? proposal.input.groups.flatMap((g) => [g.keepLocationId, ...g.deleteLocationIds])
        : proposal.input.recordingIds
      const total = dedupe
        ? proposal.input.groups.reduce((n, g) => n + g.deleteLocationIds.length, 0)
        : new Set(ids).size
      if (!snapshot || this.snapshot(ids, dedupe, dedupe ? undefined : proposal.input.groupId) !== snapshot) {
        const result = summary(total)
        fail(result, ids[0], new Error('草案中的录像或副本已变化，请重新生成草案'), total)
        return result
      }
      return dedupe ? this.cleanup(proposal.input, signal, true) : this.batch(proposal.input, signal, true)
    }, signal)
  }
  async batch(plan: BatchPlan, signal: AbortSignal, locked = false): Promise<BatchResult> {
    const ids = [...new Set(plan.recordingIds)]
    const result = summary(ids.length)
    const action = plan.action
    const groupId = plan.groupId
    if (action.type === 'delete') {
      try {
        return await this.execute(
          async () => {
            for (const id of ids) {
              signal.throwIfAborted()
              const row = this.record(id)
              const copies = this.copies(id, groupId)
              if (!row || (groupId !== undefined && !copies.length)) {
                result.skipped++
                continue
              }
              try {
                this.checkIdle(id)
                if (action.mode === 'files') {
                  const failedBefore = result.errors.length
                  for (const copy of copies) {
                    try {
                      const checked = await this.verify(copy, signal, false)
                      await this.sync.deleteReplica(checked, this.trash, signal)
                      this.dropCopy(copy.id)
                      result.freedBytes += checked.size
                    } catch (error) {
                      signal.throwIfAborted()
                      result.errors.push({
                        id,
                        message: copy.directory + ' / ' + copy.file + '：' + (error as Error).message,
                      })
                    }
                  }
                  if (result.errors.length > failedBefore) {
                    result.failed++
                    continue
                  }
                }
                const deleted = this.db.transaction(() => {
                  if (groupId !== undefined) {
                    this.db.prepare(`DELETE FROM recording_locations WHERE recording_id=?
                      AND directory_id IN (SELECT id FROM storage_directories WHERE group_id=?)`).run(id, groupId)
                    if (this.db.prepare('SELECT 1 FROM recording_locations WHERE recording_id=?').get(id)) return false
                  }
                  this.db.prepare('DELETE FROM recordings WHERE id=?').run(id)
                  return true
                })()
                result.succeeded++
                if (deleted && action.mode === 'files') await this.removeThumb(row.thumb, result, id)
              } catch (error) {
                signal.throwIfAborted()
                fail(result, id, error)
              }
            }
            return result
          },
          signal,
          locked,
        )
      } finally {
        this.changed()
      }
    }
    const summarySkills = action.type === 'summary' ? await this.tasks.summarySkills() : []
    return this.db.transaction(() => {
      for (const id of ids) {
        signal.throwIfAborted()
        const row = this.record(id)
        if (!row || (groupId !== undefined && !this.copies(id, groupId).length)) {
          result.skipped++
          continue
        }
        try {
          const job = this.db.transaction(() => this.apply(row, action, summarySkills, groupId))()
          if (job === false) {
            result.skipped++
            continue
          }
          if (Array.isArray(job)) result.jobs.push(...job)
          else if (typeof job === 'number') result.jobs.push(job)
          result.succeeded++
        } catch (error) {
          fail(result, id, error)
        }
      }
      this.changed()
      return result
    })()
  }
  private apply(row: RecordRow, action: Exclude<BatchPlan['action'], { type: 'delete' }>, summarySkills: string[], groupId?: number) {
    const id = row.id
    if (action.type === 'metadata') {
      const stored = JSON.parse(row.tags ?? '[]') as string[]
      const add = [...(action.addTags ?? []), ...(action.tags?.mode === 'append' ? action.tags.values : [])]
      const remove = new Set([
        ...(action.removeTags ?? []),
        ...(action.tags?.mode === 'remove' ? action.tags.values : []),
      ])
      const initial = action.tags?.mode === 'replace' ? action.tags.values : stored
      const tags = [...new Set([...initial, ...add])].filter((t) => !remove.has(t))
      this.db
        .prepare('UPDATE recordings SET streamer_name=?,category=?,tags_json=? WHERE id=?')
        .run(
          action.streamerName || row.streamerName,
          action.category || row.category,
          JSON.stringify(tags),
          id,
        )
      return
    }
    const hasText = () =>
      !!this.db.prepare('SELECT 1 FROM transcripts WHERE recording_id=? AND is_active').get(id)
    if (action.type === 'asr') return !action.force && hasText() ? false : this.tasks.asr(id, action.engine)
    if (action.type === 'summary') return hasText() ? summarySkills.map((name) => this.tasks.summary(id, name)) : false
    if (action.type === 'pull')
      return row.syncStatus === 'nas_only' ? this.tasks.sync('pull', { action: 'pull', id, groupId }) : false
    const copies = this.copies(id, groupId)
    if (action.type === 'evict')
      return row.syncStatus === 'synced' && copies.some((l) => l.kind === 'zspace' && l.verifiedAt)
        ? this.tasks.sync('sync', { action: 'evict', id, groupId })
        : false
    if (!this.directories().some((d) => d.id === action.directoryId && d.kind === 'zspace' && d.enabled &&
      (groupId === undefined || d.groupId === groupId)))
      throw new Error('备份目标已停用或移除')
    if (
      copies.some((l) => l.directoryId === action.directoryId) ||
      !copies.some((l) => l.kind !== 'zspace' && l.enabled)
    )
      return false
    return this.tasks.sync('sync', { action: 'backup', id, dir: action.directoryId, groupId })
  }

  private checkIdle(id: number) {
    if (
      this.db
        .prepare(
          `SELECT 1 FROM jobs WHERE status IN ('pending','running') AND (
      (type IN ('asr','ai_summary','pull') AND json_extract(payload_json,'$.id')=?) OR
      (type='extract' AND json_extract(payload_json,'$.recordingId')=?) OR
      (type='sync' AND (json_extract(payload_json,'$.recording')=? OR
      (json_extract(payload_json,'$.action') IN ('backup','evict') AND json_extract(payload_json,'$.id')=?)))
    )`,
        )
        .get(id, id, id, id)
    )
      throw new Error('该录像有未完成的任务，请先等待或取消任务')
  }
  private async verify(copy: Copy, signal: AbortSignal, hash: boolean) {
    const checked = await this.sync.safeReplica(copy, signal, hash)
    if (
      (copy.size !== null && checked.size !== copy.size) ||
      (copy.mtime !== null && Math.abs(checked.mtime - copy.mtime) > (copy.kind === 'zspace' ? 1000 : 0))
    )
      throw new Error('文件已变化，请重新扫描后核对')
    if (hash && copy.hash && copy.hash !== checked.hash) throw new Error('文件指纹与库记录不一致')
    return checked
  }
  private dropCopy(id: number) {
    this.db.prepare('DELETE FROM recording_locations WHERE id=?').run(id)
  }
  private async removeThumb(thumb: string | null, result: BatchResult, id: number) {
    if (!thumb || this.db.prepare('SELECT 1 FROM recordings WHERE thumb_path=?').get(thumb)) return
    try {
      await rm(join(this.dataDir, 'thumbs', basename(thumb)), { force: true })
    } catch (error) {
      result.errors.push({ id, message: '缩略图清理失败：' + (error as Error).message })
    }
  }

  async duplicates(signal: AbortSignal, { groupId, directoryId, sameDirectoryOnly = false, kind }: DuplicateQuery = {}) {
    const copies = this.copies(undefined, groupId, directoryId)
    const buckets = sameDirectoryOnly ? bucketBy(copies, folderKey).values() : [copies]
    const groups: DuplicateGroup[] = []
    const { dedupePolicy } = this.policies()
    for (const bucket of buckets) {
      signal.throwIfAborted()
      if (bucket.length < 2) continue
      const add = (type: DuplicateGroup['kind'], sets: Copy[][]) => {
        for (const set of sets) groups.push(this.group(type, set, dedupePolicy))
      }
      if (!kind || kind !== 'format_variant') await this.readDuplicateHashes(bucket, signal, kind === 'suspected')
      if (!kind || kind === 'exact') add('exact', this.exactGroups(bucket))
      if (kind === 'exact') continue
      const variants = sameDirectoryOnly
        ? [...bucketBy(bucket.filter((copy) => copy.format), fileStem).values()]
            .filter((set) => new Set(set.map((copy) => copy.format)).size > 1)
        : this.variantGroups(bucket)
      if (!kind || kind === 'format_variant') add('format_variant', variants)
      if (!kind || kind === 'suspected') {
        const variantsIds = new Set(variants.flatMap((set) => set.map((copy) => copy.id)))
        add('suspected', this.suspectedGroups(bucket.filter((copy) => !variantsIds.has(copy.id)), sameDirectoryOnly))
      }
    }
    return groups
  }
  private async readDuplicateHashes(copies: Copy[], signal: AbortSignal, suspectedOnly: boolean) {
    const sizes = bucketBy(copies.filter((copy) => copy.size !== null), (copy) => copy.size)
    const buckets = suspectedOnly
      ? [...sizes.values()].flatMap((set) => [...bucketBy(set, (copy) => normalize(copy.title)).values()])
      : sizes.values()
    for (const items of buckets) {
      if (new Set(items.map((c) => c.recordingId)).size < 2) continue
      for (const c of items) {
        signal.throwIfAborted()
        if (c.hash || !c.enabled) continue
        try {
          c.hash = (await this.verify(c, signal, true)).hash
        } catch {
          signal.throwIfAborted()
        }
      }
    }
  }
  private exactGroups(copies: Copy[]) {
    const hashes = new Map<string, Copy[]>()
    const ids = bucketBy(copies, (copy) => copy.recordingId)
    for (const c of copies) {
      if (!c.hash) continue
      const key = c.size + ':' + c.hash
      const group = hashes.get(key) ?? []
      group.push(c)
      hashes.set(key, group)
    }
    const exact: Copy[][] = []
    const claimed = new Set<number>()
    for (const group of [...hashes.values(), ...ids.values()]) {
      const list = group.filter((c) => !claimed.has(c.id))
      const more = [...new Set(list.flatMap((c) => ids.get(c.recordingId) ?? []))].filter(
        (c) => !claimed.has(c.id),
      )
      if (more.length < 2) continue
      for (const c of more) claimed.add(c.id)
      exact.push(more)
    }
    return exact
  }
  private variantGroups(copies: Copy[]) {
    const candidates = bucketBy(copies.filter((copy) => normalize(copy.title)), (copy) => normalize(copy.title))
    const names = bucketBy(copies.filter((copy) => base(copy)), base)
    const variants: Copy[][] = []
    const variantIds = new Set<number>()
    for (const first of copies) {
      if (variantIds.has(first.id)) continue
      const peers = new Set([...(names.get(base(first)) ?? []), ...(candidates.get(normalize(first.title)) ?? [])])
      const other = [...peers].find((copy) => !variantIds.has(copy.id) && formatVariant(first, copy))
      if (!other) continue
      const group = [first, other]
      const related = new Set([...peers, ...(names.get(base(other)) ?? []), ...(candidates.get(normalize(other.title)) ?? [])])
      for (const copy of related) {
        if (group.includes(copy) || variantIds.has(copy.id) || !copy.format) continue
        // 改换保留项后，仍需对每个拟清理的不同后缀副本通过独立复核。
        if (group.every((peer) => peer.format === copy.format || formatVariant(peer, copy))) group.push(copy)
      }
      for (const copy of group) variantIds.add(copy.id)
      variants.push(group)
    }
    return variants
  }
  private suspectedGroups(copies: Copy[], sameDirectoryOnly: boolean) {
    const potential: Copy[][] = []
    const candidates = bucketBy(copies.filter((copy) => normalize(copy.title)), (copy) => normalize(copy.title))
    for (let rest of candidates.values()) {
      while (rest.length > 1) {
        const [first, ...tail] = rest
        const matches: Copy[] = []
        for (const c of tail) {
          if (
            [first, ...matches].every(
              (peer) => (!peer.hash || !c.hash || c.hash !== peer.hash) && suspected(peer, c, sameDirectoryOnly),
            )
          )
            matches.push(c)
        }
        if (matches.length) potential.push([first, ...matches])
        const used = new Set(matches)
        rest = tail.filter((c) => !used.has(c))
      }
    }
    return potential
  }
  private group(kind: DuplicateGroup['kind'], copies: Copy[], dedupePolicy: LibraryPolicies['dedupePolicy']): DuplicateGroup {
    const preferred =
      dedupePolicy === 'prefer_zspace' ? 'zspace' : dedupePolicy === 'prefer_local' ? 'local' : null
    const ordered = [...copies].sort(
      (a, b) =>
        Number(b.kind === preferred) - Number(a.kind === preferred) ||
        b.priority - a.priority ||
        Number(!!b.verifiedAt) - Number(!!a.verifiedAt) ||
        Number(b.format === 'mp4') - Number(a.format === 'mp4') ||
        (b.size ?? 0) - (a.size ?? 0) ||
        (b.mtime ?? 0) - (a.mtime ?? 0) ||
        a.id - b.id,
    )
    const [keep, ...remove] = ordered
    const sameDirectory = remove.every((copy) => folderKey(copy) === folderKey(keep))
    return {
      id:
        kind +
        ':' +
        copies
          .map((c) => c.id)
          .sort((a, b) => a - b)
          .join(','),
      kind,
      sameDirectory,
      ...(sameDirectory && { directoryName: keep.directory, folderPath: folderPath(keep) }),
      copies: ordered.map(({ enabled: _enabled, hash: _hash, duration: _duration, ...copy }) => copy),
      keepLocationId: keep.id,
      estimatedBytes: remove.reduce((sum, c) => sum + (c.size ?? 0), 0),
    }
  }
  private validatePlan(plan: DedupePlan) {
    const indexed = new Map(this.copies(undefined, plan.groupId, plan.directoryId).map((c) => [c.id, c]))
    const keepIds = new Set(plan.groups.map((g) => g.keepLocationId))
    const deleting = new Set<number>()
    for (const group of plan.groups) {
      const keep = indexed.get(group.keepLocationId)
      if ((plan.groupId !== undefined || plan.directoryId !== undefined || plan.sameDirectoryOnly) &&
        (!keep || group.deleteLocationIds.some((id) => !indexed.has(id))))
        throw new Error('副本已移出检查范围或失效，请重新扫描')
      for (const id of group.deleteLocationIds) {
        if (plan.sameDirectoryOnly && folderKey(keep!) !== folderKey(indexed.get(id)!))
          throw new Error('待清理副本与保留副本不在同一文件夹')
        if (keepIds.has(id) || deleting.has(id)) throw new Error('同一副本不能同时保留和删除，也不能重复删除')
        deleting.add(id)
      }
    }
    return indexed
  }
  describeDedupe(plan: DedupePlan) {
    const indexed = this.validatePlan(plan)
    return plan.groups.map((item) => {
      const keep = indexed.get(item.keepLocationId)
      if (!keep) throw new Error('保留副本已失效，请重新扫描')
      const remove = item.deleteLocationIds.map((id) => {
        const target = indexed.get(id)
        if (!target) throw new Error('待删副本已失效，请重新扫描')
        if (item.kind !== 'exact' && !matchesGroup(item.kind, keep, target, plan.sameDirectoryOnly))
          throw new Error('待清理副本不属于所选的重复分组')
        if (item.kind === 'exact' && keep.recordingId !== target.recordingId && keep.size !== target.size)
          throw new Error('副本大小不一致')
        return target
      })
      return {
        keep: { file: keep.file, directory: keep.directory, id: keep.id },
        remove: remove.map((c) => ({ file: c.file, directory: c.directory, id: c.id })),
        bytes: remove.reduce((n, c) => n + (c.size ?? 0), 0),
      }
    })
  }
  async cleanup(plan: DedupePlan, signal: AbortSignal, locked = false): Promise<BatchResult> {
    const result = summary(plan.groups.reduce((n, item) => n + item.deleteLocationIds.length, 0))
    try {
      return await this.execute(
        async () => {
          let indexed: Map<number, Copy>
          try {
            indexed = this.validatePlan(plan)
          } catch (error) {
            fail(result, plan.groups[0].keepLocationId, error, result.total)
            return result
          }
          for (const group of plan.groups) {
            signal.throwIfAborted()
            const keep = indexed.get(group.keepLocationId)
            if (!keep) {
              fail(
                result,
                group.keepLocationId,
                new Error('保留副本已失效，请重新扫描'),
                group.deleteLocationIds.length,
              )
              continue
            }
            const targets = group.deleteLocationIds.flatMap((id) =>
              indexed.has(id) ? [indexed.get(id)!] : [],
            )
            result.skipped += group.deleteLocationIds.length - targets.length
            if (!targets.length) continue
            const exact = group.kind === 'exact'
            const mergeRecords = exact || group.kind === 'format_variant'
            let retention: Replica
            const prepared: { target: Copy; replica: Awaited<ReturnType<Sync['safeReplica']>> }[] = []
            try {
              for (const id of new Set([keep.recordingId, ...targets.map((t) => t.recordingId)]))
                this.checkIdle(id)
              retention = await this.verify(keep, signal, exact)
              for (const target of targets) {
                const replica = await this.verify(target, signal, exact)
                if (
                  sameFile(replica, retention) || prepared.some((p) => sameFile(p.replica, replica))
                )
                  throw new Error('目录配置指向同一个物理文件，已保留全部副本')
                if (
                  (exact && (replica.size !== retention.size || replica.hash !== retention.hash)) ||
                  (!exact && !matchesGroup(group.kind, keep, target, plan.sameDirectoryOnly))
                )
                  throw new Error('待删副本与保留副本的分组校验失败')
                prepared.push({ target, replica })
              }
            } catch (error) {
              signal.throwIfAborted()
              fail(result, keep.id, error, targets.length)
              continue
            }
            for (const [index, { target, replica }] of prepared.entries()) {
              signal.throwIfAborted()
              let retained: Replica
              try {
                retained = await this.verify(keep, signal, false)
                if (retained.identity !== retention.identity || retained.fileId !== retention.fileId)
                  throw new Error('保留副本的文件身份已变化，请重新扫描')
              } catch (error) {
                signal.throwIfAborted()
                fail(result, keep.id, error, prepared.length - index)
                break
              }
              try {
                const current = await this.verify(target, signal, false)
                if (current.identity !== replica.identity || current.fileId !== replica.fileId || sameFile(current, retained))
                  throw new Error('副本路径或文件身份已变化，请重新扫描')
                await this.sync.deleteReplica(current, this.trash, signal)
                const mergedThumb = this.db.transaction(() => {
                  this.dropCopy(target.id)
                  if (
                    mergeRecords &&
                    target.recordingId !== keep.recordingId &&
                    !this.copies(target.recordingId).length
                  )
                    return this.merge(target.recordingId, keep.recordingId)
                  return null
                })()
                result.succeeded++
                result.freedBytes += replica.size
                await this.removeThumb(mergedThumb, result, target.id)
              } catch (error) {
                signal.throwIfAborted()
                fail(result, target.id, error)
              }
            }
          }
          return result
        },
        signal,
        locked,
      )
    } finally {
      this.changed()
    }
  }
  private merge(from: number, to: number) {
    const thumb = this.record(from)?.thumb ?? null
    const original = this.subtitles?.list(to) ?? []
    const alternate = this.subtitles?.list(from) ?? []
    const keeper = this.db
      .prepare('SELECT id FROM transcripts WHERE recording_id=? AND is_active LIMIT 1')
      .pluck()
      .get(to)
    if (keeper) this.db.prepare('UPDATE transcripts SET is_active=0 WHERE recording_id=?').run(from)
    for (const table of [
      'transcripts',
      'transcript_segments',
      'transcript_chunks',
      'highlights',
      'extracted_clips',
      'publish_assets',
      'recording_locations',
    ])
      this.db.prepare('UPDATE ' + table + ' SET recording_id=? WHERE recording_id=?').run(to, from)
    this.db
      .prepare(
        `UPDATE recordings SET
      summary_md=coalesce(summary_md,(SELECT summary_md FROM recordings WHERE id=?)),
      thumb_path=coalesce(thumb_path,?),
      asr_status=CASE WHEN EXISTS(SELECT 1 FROM transcripts WHERE recording_id=? AND is_active) THEN 'ready' ELSE asr_status END
      WHERE id=?`,
      )
      .run(from, thumb, to, to)
    if (original.length && alternate.length && this.subtitles) {
      const cues = new Map(original.map((c) => [c.startMs + ':' + c.endMs + ':' + c.text, c]))
      for (const cue of alternate) cues.set(cue.startMs + ':' + cue.endMs + ':' + cue.text, cue)
      if (cues.size > original.length)
        this.subtitles.save(
          to,
          'merged',
          [...cues.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs),
        )
    }
    this.db.prepare('DELETE FROM recordings WHERE id=?').run(from)
    return thumb
  }
}
