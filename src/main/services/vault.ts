import { safeStorage } from 'electron'
import { eq } from 'drizzle-orm'
import type { Store } from '../db'
import { vaultEntries } from '../db/schema'

export class Vault {
  constructor(private db: Store['orm']) {}

  set(key: string, value: string) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭证加密不可用')
    const ciphertext = safeStorage.encryptString(value)
    this.db
      .insert(vaultEntries)
      .values({ key, ciphertext })
      .onConflictDoUpdate({ target: vaultEntries.key, set: { ciphertext } })
      .run()
  }

  get(key: string) {
    const row = this.db.select().from(vaultEntries).where(eq(vaultEntries.key, key)).get()
    return row && safeStorage.decryptString(row.ciphertext)
  }

  remove(key: string) {
    this.db.delete(vaultEntries).where(eq(vaultEntries.key, key)).run()
  }
}
