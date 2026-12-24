import type { Store } from '../../db'
import type { LibraryFolder } from '../../../shared/ipc/management'
import { visibleLocation } from './visibility'

type Db = Store['sqlite']
const feedGroups = `FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
  JOIN library_groups g ON g.id=d.group_id WHERE l.recording_id=r.id AND ${visibleLocation('l', 'd')}`
export const feedGroupFilter = `EXISTS(SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
  WHERE l.recording_id=r.id AND ${visibleLocation('l', 'd')} AND (@group IS NULL OR d.group_id=@group))`
export const feedGroupName = `(SELECT group_concat(name,'、') FROM
  (SELECT DISTINCT g.name ${feedGroups} AND (@group IS NULL OR g.id=@group) ORDER BY g.name))`

export function directoryGroup(db: Db, requested?: number) {
  const group = requested === undefined
    ? db.prepare('SELECT id FROM library_groups ORDER BY sort_order,id LIMIT 1').pluck().get()
    : db.prepare('SELECT id FROM library_groups WHERE id=?').pluck().get(requested)
  if (group === undefined) throw new Error('录像分组不存在')
  return Number(group)
}

export function parseGroupSkills(value: string | null) {
  if (value === null) return null
  return value.startsWith('[') ? JSON.parse(value) as string[] : [value]
}

export const highlightLocations = `FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
  LEFT JOIN library_groups g ON g.id=d.group_id
  WHERE ${visibleLocation('l', 'd')} AND d.auto_highlights`

export function autoHighlightSkills<T extends string[] | null>(db: Db, recordingId: number, fallbackEnabled: T): string[] | T {
  const value = db.prepare(`
    SELECT g.highlight_skill ${highlightLocations} AND l.recording_id=?
    ORDER BY d.priority DESC,g.sort_order,d.id LIMIT 1
  `).pluck().get(recordingId) as string | null | undefined
  return value === undefined ? [] : parseGroupSkills(value) ?? fallbackEnabled
}

export const slashPath = (value: string) => value.replaceAll('\\', '/')
export const locationPath = (alias: string) => `replace(${alias}.relative_path,char(92),'/')`

export function folders(db: Db, groupId?: number, directoryId?: number) {
  const rows = db.prepare(`
    SELECT d.id directoryId,d.name directoryName,d.kind,l.relative_path relativePath,l.recording_id recordingId
    FROM storage_directories d
    LEFT JOIN recording_locations l ON l.directory_id=d.id AND ${visibleLocation('l', 'd')}
    WHERE d.enabled AND NOT d.is_cache AND (@group IS NULL OR d.group_id=@group)
      AND (@dir IS NULL OR d.id=@dir)
    ORDER BY d.priority DESC,d.id
  `).all({ group: groupId ?? null, dir: directoryId ?? null }) as
    (Omit<LibraryFolder, 'folderPath' | 'directCount' | 'totalCount'> & {
      relativePath: string | null; recordingId: number | null
    })[]
  const nodes = new Map<string, LibraryFolder & { direct: Set<number>; total: Set<number> }>()
  for (const { relativePath, recordingId, ...directory } of rows) {
    const segments = relativePath === null ? [] : slashPath(relativePath).split('/').slice(0, -1)
    for (let depth = 0; depth <= segments.length; depth++) {
      const folderPath = segments.slice(0, depth).join('/')
      const key = directory.directoryId + '/' + folderPath.toLowerCase()
      let node = nodes.get(key)
      if (!node) {
        node = { ...directory, folderPath, directCount: 0, totalCount: 0, direct: new Set(), total: new Set() }
        nodes.set(key, node)
      }
      if (recordingId !== null) {
        node.total.add(recordingId)
        if (depth === segments.length) node.direct.add(recordingId)
      }
    }
  }
  return [...nodes.values()].map(({ direct, total, ...node }) =>
    ({ ...node, directCount: direct.size, totalCount: total.size }))
}
