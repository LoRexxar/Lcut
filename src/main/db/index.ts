import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { getLoadablePath } from 'sqlite-vec'
import * as schema from './schema'

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

export function openDatabase(filename: string, migrationsFolder: string) {
  const sqlite = new Database(filename)
  try {
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('foreign_keys = ON')
    sqlite.loadExtension(getLoadablePath().replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'))
    sqlite.function('lcut_tokens', { deterministic: true }, (value: string) =>
      Array.from(segmenter.segment(value))
        .filter((word) => word.isWordLike)
        .map((word) => word.segment)
        .join(' '),
    )
    const orm = drizzle(sqlite, { schema })
    const rules = new Map<string, string[]>()
    const pathKey = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    sqlite.function('lcut_under_exclusion', { deterministic: true }, (file: string, json: string | null) => {
      if (!json || json === '[]') return 0
      let paths = rules.get(json)
      if (!paths) {
        try {
          const list: unknown = JSON.parse(json)
          paths = Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string').map(pathKey).filter(Boolean) : []
        } catch { paths = [] }
        if (rules.size >= 128) rules.delete(rules.keys().next().value!)
        rules.set(json, paths)
      }
      const key = pathKey(file)
      return +paths.some((path) => key === path || key.startsWith(path + '/'))
    })
    let assets: { available(path: string): boolean; size(path: string): number | null } | undefined
    sqlite.function('lcut_asset_present', (path: string) => +(assets?.available(path) ?? true))
    sqlite.function('lcut_asset_size', (path: string) => assets?.size(path) ?? null)
    migrate(orm, { migrationsFolder })
    return { sqlite, orm, trackAssets: (catalog: typeof assets) => { assets = catalog } }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export type Store = ReturnType<typeof openDatabase>
