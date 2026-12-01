import type { Store } from '../../db'
import type { LibraryPolicies } from '../../../shared/ipc/management'

export function libraryPolicies(db: Store['sqlite']): LibraryPolicies {
  const row = db.prepare("SELECT value FROM media_settings WHERE key='library_policies'").pluck().get() as
    | string
    | undefined
  return row ? JSON.parse(row) : { dedupePolicy: 'priority', readPolicy: 'priority' }
}
