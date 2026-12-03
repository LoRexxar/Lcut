import { sep } from 'node:path'
import type { Store } from '../../db'
import { locationPath, slashPath } from './groups'

type Db = Store['sqlite']
type Mount = { id: number; path: string; enabled: boolean }
const clean = (path: string) => slashPath(path).replace(/\/+$/, '')
// 与 SQLite NOCASE 一致，只折叠 ASCII 大小写。
const pathKey = (path: string) => slashPath(path).replace(/[A-Z]/g, (letter) => letter.toLowerCase())
const inside = (path: string, root: string) => !root || path.toLowerCase().startsWith(root.toLowerCase() + '/')
export const relativeMount = (path: string, root: string) => inside(clean(path), clean(root))

export function mountRows(db: Db, kind: 'local' | 'zspace', connection?: number) {
  return db.prepare(`
    SELECT id,path,enabled FROM storage_directories WHERE kind=? AND NOT is_cache AND nas_connection_id IS ?
    ORDER BY length(path) DESC,id
  `).all(kind, connection ?? null) as Mount[]
}

export function excludedPaths(mounts: Mount[], root: Mount) {
  const base = clean(root.path)
  return mounts.filter((d) => d.id !== root.id && d.enabled && inside(clean(d.path), base))
    .map((d) => clean(d.path).slice(base ? base.length + 1 : 0).toLowerCase())
}

export function excluded(path: string, roots: string[]) {
  const value = clean(path).toLowerCase()
  return roots.some((root) => value === root || value.startsWith(root + '/'))
}

export function owner(mounts: Mount[], root: Mount, file: string) {
  const full = [clean(root.path), slashPath(file)].filter(Boolean).join('/')
  const next = mounts.find((d) => d.enabled && inside(full, clean(d.path)))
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
