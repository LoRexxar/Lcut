import { sep } from 'node:path'
import type { Store } from '../../db'
import { locationPath, slashPath } from './groups'

type Db = Store['sqlite']
export type Mount = { id: number; path: string; enabled: boolean; excludedSubdirs?: string[] }
const clean = (path: string) => slashPath(path).replace(/\/+$/, '')
// 与 SQLite NOCASE 一致，只折叠 ASCII 大小写。
const pathKey = (path: string) => slashPath(path).replace(/[A-Z]/g, (letter) => letter.toLowerCase())
const inside = (path: string, root: string) => !root || path.toLowerCase().startsWith(root.toLowerCase() + '/')
export const relativeMount = (path: string, root: string) => inside(clean(path), clean(root))

export function normalizeSubdir(input: string) {
  const trimmed = input.trim()
  if (/^[a-z]:/i.test(trimmed) || /^[\\/]/.test(trimmed))
    throw new Error('子目录黑名单请填写相对路径，不要包含盘符或前导斜杠')
  const normalized = slashPath(trimmed).replace(/\/+$/, '')
  if (!normalized) throw new Error('子目录路径不能为空')
  if (
    normalized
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
    throw new Error('子目录路径包含无效字符或上级目录引用：' + trimmed)
  return normalized
}

export function normalizeExcludedSubdirs(list: readonly string[] | undefined): string[] {
  if (!list?.length) return []
  const unique = new Map<string, string>()
  for (const raw of list) {
    const value = raw.trim()
    if (!value) continue
    const normalized = normalizeSubdir(value)
    const key = normalized.toLowerCase()
    if (!unique.has(key)) unique.set(key, normalized)
  }
  return [...unique.values()].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
}

export function parseExcludedSubdirs(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const unique = new Map<string, string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const normalized = clean(item.trim())
      if (!normalized) continue
      const key = normalized.toLowerCase()
      if (!unique.has(key)) unique.set(key, normalized)
    }
    return [...unique.values()]
  } catch {
    return []
  }
}

export function isBlacklisted(path: string, excludedSubdirs?: readonly string[]) {
  if (!excludedSubdirs?.length) return false
  const value = clean(path).toLowerCase()
  if (!value) return false
  return excludedSubdirs.some((entry) => {
    const root = clean(entry).toLowerCase()
    return !!root && (value === root || value.startsWith(root + '/'))
  })
}

export function mountRows(db: Db, kind: 'local' | 'zspace', connection?: number) {
  const rows = db.prepare(`
    SELECT id,path,enabled,excluded_subdirs_json excludedSubdirsJson FROM storage_directories
    WHERE kind=? AND NOT is_cache AND nas_connection_id IS ?
    ORDER BY length(path) DESC,id
  `).all(kind, connection ?? null) as { id: number; path: string; enabled: number; excludedSubdirsJson: string | null }[]
  return rows.map(({ excludedSubdirsJson, enabled, ...row }) => ({
    ...row,
    enabled: !!enabled,
    excludedSubdirs: parseExcludedSubdirs(excludedSubdirsJson),
  }))
}

export function excludedPaths(mounts: Mount[], root: Mount) {
  const base = clean(root.path)
  const childMounts = mounts
    .filter((d) => d.id !== root.id && d.enabled && inside(clean(d.path), base))
    .map((d) => clean(d.path).slice(base ? base.length + 1 : 0).toLowerCase())
  const blacklisted = (root.excludedSubdirs ?? [])
    .map((entry) => clean(entry).toLowerCase())
    .filter(Boolean)
  return [...new Set([...childMounts, ...blacklisted])]
}

export function excluded(path: string, roots: string[]) {
  const value = clean(path).toLowerCase()
  return roots.some((root) => value === root || value.startsWith(root + '/'))
}

export function owner(mounts: Mount[], root: Mount, file: string) {
  const full = [clean(root.path), slashPath(file)].filter(Boolean).join('/')
  const next = mounts.find((d) => {
    if (!d.enabled || !inside(full, clean(d.path))) return false
    const targetFile = full.slice(clean(d.path) ? clean(d.path).length + 1 : 0)
    return !isBlacklisted(targetFile, d.excludedSubdirs)
  })
  if (next) return { id: next.id, file: full.slice(clean(next.path) ? clean(next.path).length + 1 : 0) }
}

// 迁移目录归属时复用录像及其副本元数据。已在目标目录登记的同一路径只保留一条。
export function reconcileMounts(db: Db, kind: 'local' | 'zspace', connection?: number, removed?: number) {
  const mounts = mountRows(db, kind, connection)
  const active = mounts.filter((d) => d.id !== removed)
  type Location = { id: number; file: string; state: string; key: string }
  const rows = db.prepare(`SELECT id,relative_path file,state,lower(${locationPath('recording_locations')}) key
    FROM recording_locations WHERE directory_id=? ORDER BY relative_path`)
  const destinations = new Map<number, Map<string, Location>>()
  function locations(id: number) {
    const cached = destinations.get(id)
    if (cached) return cached
    const paths = new Map<string, Location>()
    for (const row of rows.all(id) as Location[]) {
      if (!paths.has(row.key)) paths.set(row.key, row)
    }
    destinations.set(id, paths)
    return paths
  }
  const move = db.prepare('UPDATE recording_locations SET directory_id=?,relative_path=? WHERE id=?')
  const drop = db.prepare('DELETE FROM recording_locations WHERE id=?')
  db.transaction(() => {
    for (const mount of mounts) {
      if (mount.enabled && mount.id !== removed && !excludedPaths(active, mount).length) continue
      for (const row of rows.all(mount.id) as Location[]) {
        const target = owner(active, mount, row.file)
        if (!target || target.id === mount.id) continue
        const paths = locations(target.id)
        const key = pathKey(target.file)
        const previous = paths.get(key)
        const file = kind === 'local' ? target.file.replaceAll('/', sep) : target.file
        if (previous && (previous.state === 'present' || row.state !== 'present')) {
          drop.run(row.id)
        } else {
          if (previous) drop.run(previous.id)
          move.run(target.id, file, row.id)
          paths.set(key, { ...row, file, key })
        }
        if (destinations.get(mount.id)?.get(row.key)?.id === row.id) destinations.get(mount.id)?.delete(row.key)
      }
    }
  })()
}

export type PurgeResult = {
  removedLocations: number
  removedRecordings: number
  cancelJobIds: number[]
  thumbs: string[]
}

// 将目录黑名单命中项从索引库中彻底清除（仅删除库记录与待办任务，不删除磁盘/远端文件）。
export function purgeBlacklistedDirectory(db: Db, directoryId: number, excludedSubdirs: readonly string[]): PurgeResult {
  if (!excludedSubdirs.length) return { removedLocations: 0, removedRecordings: 0, cancelJobIds: [], thumbs: [] }
  return db.transaction(() => {
    const locs = db
      .prepare('SELECT id, recording_id recordingId, relative_path file FROM recording_locations WHERE directory_id=?')
      .all(directoryId) as { id: number; recordingId: number; file: string }[]
    const matched = locs.filter((loc) => isBlacklisted(loc.file, excludedSubdirs))
    if (!matched.length) return { removedLocations: 0, removedRecordings: 0, cancelJobIds: [], thumbs: [] }

    const locationIds = matched.map((loc) => loc.id)
    const affectedRecordingIds = [...new Set(matched.map((loc) => loc.recordingId))]

    db.prepare('DELETE FROM recording_locations WHERE id IN (SELECT value FROM json_each(?))').run(
      JSON.stringify(locationIds),
    )

    const cancelIds = new Set<number>()
    const locJobs = db
      .prepare(
        `SELECT id FROM jobs WHERE type='sync' AND status IN ('pending','waiting','running')
         AND json_valid(payload_json)
         AND json_extract(payload_json,'$.location') IN (SELECT value FROM json_each(?))`,
      )
      .pluck()
      .all(JSON.stringify(locationIds)) as number[]
    for (const id of locJobs) cancelIds.add(id)

    const hasRealLocation = db.prepare(
      `SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
       WHERE l.recording_id=? AND NOT d.is_cache LIMIT 1`,
    )
    const orphanedIds = affectedRecordingIds.filter((recId) => !hasRealLocation.get(recId))
    const candidateThumbs = new Set<string>()

    if (orphanedIds.length) {
      const idsJson = JSON.stringify(orphanedIds)
      const recJobs = db
        .prepare(
          `SELECT id FROM jobs WHERE status IN ('pending','waiting','running') AND json_valid(payload_json) AND (
            (type='asr' AND asr_recording_id IN (SELECT value FROM json_each(@ids))) OR
            (type IN ('ai_summary','pull') AND json_extract(payload_json,'$.id') IN (SELECT value FROM json_each(@ids))) OR
            (type='extract' AND json_extract(payload_json,'$.recordingId') IN (SELECT value FROM json_each(@ids))) OR
            (type='sync' AND (
              json_extract(payload_json,'$.recording') IN (SELECT value FROM json_each(@ids)) OR
              (json_extract(payload_json,'$.action') IN ('backup','evict') AND json_extract(payload_json,'$.id') IN (SELECT value FROM json_each(@ids)))
            ))
          )`,
        )
        .pluck()
        .all({ ids: idsJson }) as number[]
      for (const id of recJobs) cancelIds.add(id)

      const thumbRows = db
        .prepare('SELECT thumb_path FROM recordings WHERE thumb_path IS NOT NULL AND id IN (SELECT value FROM json_each(?))')
        .pluck()
        .all(idsJson) as string[]
      for (const thumb of thumbRows) candidateThumbs.add(thumb)

      // 显式删除字幕段与语块以确保 FTS5/sqlite-vec 删除触发器可靠执行，再清理缓存副本与孤立录像。
      db.prepare('DELETE FROM transcript_segments WHERE recording_id IN (SELECT value FROM json_each(?))').run(idsJson)
      db.prepare('DELETE FROM transcript_chunks WHERE recording_id IN (SELECT value FROM json_each(?))').run(idsJson)
      db.prepare('DELETE FROM recording_locations WHERE recording_id IN (SELECT value FROM json_each(?))').run(idsJson)
      db.prepare('DELETE FROM recordings WHERE id IN (SELECT value FROM json_each(?))').run(idsJson)
    }

    const thumbs = [...candidateThumbs].filter(
      (thumb) => !db.prepare('SELECT 1 FROM recordings WHERE thumb_path=? LIMIT 1').get(thumb),
    )

    return {
      removedLocations: matched.length,
      removedRecordings: orphanedIds.length,
      cancelJobIds: [...cancelIds],
      thumbs,
    }
  })()
}
