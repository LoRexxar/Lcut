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
    migrate(orm, { migrationsFolder })
    return { sqlite, orm }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export type Store = ReturnType<typeof openDatabase>
