import { sep } from 'node:path'
import type { Store } from '../../db'
import { locationPath, slashPath } from './groups'
import { visibleRecording } from './visibility'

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

export function owner(mounts: Mount[], root: Mount, file: string, includeExcluded = false) {
  const full = [clean(root.path), slashPath(file)].filter(Boolean).join('/')
  const next = mounts.find((d) => d.enabled && inside(full, clean(d.path)))
  if (!next) return
  const relative = full.slice(clean(next.path) ? clean(next.path).length + 1 : 0)
  if (includeExcluded || !isBlacklisted(relative, next.excludedSubdirs)) return { id: next.id, file: relative }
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
        // 旧索引也要归到真正拥有该路径的挂载点，其规则决定是否可见。
        const target = owner(active, mount, row.file, true)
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

export type ExclusionImpact = {
  matchedLocations: number
  hiddenRecordings: number
  cancelJobIds: number[]
}

export function lostSourceJobs(db: Db, ids: number[]) {
  if (!ids.length) return []
  return db.prepare(`
    WITH hidden AS (SELECT value id FROM json_each(@ids) WHERE NOT ${visibleRecording('value')})
    SELECT id FROM jobs WHERE status IN ('pending','waiting','running') AND json_valid(payload_json) AND (
      (type='asr' AND asr_recording_id IN hidden) OR
      (type IN ('ai_summary','pull') AND json_extract(payload_json,'$.id') IN hidden) OR
      (type='extract' AND json_extract(payload_json,'$.recordingId') IN hidden
        AND json_extract(payload_json,'$.assetId') IS NULL) OR
      (type='sync' AND (
        json_extract(payload_json,'$.recording') IN hidden OR
        (json_extract(payload_json,'$.action') IN ('backup','evict') AND json_extract(payload_json,'$.id') IN hidden)
      ))
    )`).pluck().all({ ids: JSON.stringify(ids) }) as number[]
}

export function blacklistImpact(db: Db, directoryId: number, rules: readonly string[]): ExclusionImpact {
  if (!rules.length) return { matchedLocations: 0, hiddenRecordings: 0, cancelJobIds: [] }
  const matched = (db.prepare('SELECT id,recording_id recordingId,relative_path file FROM recording_locations WHERE directory_id=?')
    .all(directoryId) as { id: number; recordingId: number; file: string }[]).filter(({ file }) => isBlacklisted(file, rules))
  if (!matched.length) return { matchedLocations: 0, hiddenRecordings: 0, cancelJobIds: [] }
  const ids = [...new Set(matched.map(({ recordingId }) => recordingId))]
  const locations = db.prepare(`SELECT id FROM jobs WHERE type='sync' AND status IN ('pending','waiting','running')
    AND json_valid(payload_json) AND json_extract(payload_json,'$.location') IN (SELECT value FROM json_each(?))`)
    .pluck().all(JSON.stringify(matched.map(({ id }) => id))) as number[]
  const hiddenRecordings = Number(db.prepare(`SELECT count(*) FROM json_each(?) WHERE NOT ${visibleRecording('value')}`)
    .pluck().get(JSON.stringify(ids)))
  return { matchedLocations: matched.length, hiddenRecordings, cancelJobIds: [...new Set([...locations, ...lostSourceJobs(db, ids)])] }
}
