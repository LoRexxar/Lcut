import { randomInt } from 'node:crypto'
import type { Store } from '../../db'
import type { Vault } from '../vault'
import type { Account, LoginState, Platform } from '../../../shared/ipc/publish'
import type { Profile, PlatformUploader } from './uploader'
import type { BiliOptions } from '../../../shared/ipc/publish'
import { credentialKey, NeedsAction } from './adapters/bilibili'

export class Accounts {
  private logins = new Map<number, LoginState>()
  private active = new Map<number, AbortController>()
  private pending = new Set<Promise<unknown>>()
  constructor(
    private db: Store['sqlite'],
    private vault: Pick<Vault, 'set' | 'remove'>,
    private adapter: (platform: Platform) => PlatformUploader<BiliOptions>,
  ) {}
  list() {
    return this.db
      .prepare(
        'SELECT id,nickname,platform,auth_status auth,remote_uid uid,last_checked_at checked FROM publish_accounts ORDER BY id',
      )
      .all() as Account[]
  }
  get(id: number) {
    const a = this.list().find((r) => r.id === id)
    if (!a) throw new Error('发布账号不存在')
    return a
  }
  add(platform: Platform = 'bilibili') {
    const adapter = this.adapter(platform)
    let allocated: number | null = null
    if (adapter.reserve) {
      do {
        allocated = randomInt(1, 2 ** 47)
      } while (
        this.db.prepare('SELECT 1 FROM publish_accounts WHERE id=?').get(allocated) ||
        !adapter.reserve(allocated)
      )
    }
    const id = Number(
      this.db
        .prepare(
          "INSERT INTO publish_accounts(id,platform,nickname,auth_status) VALUES(?,?,'待登录账号','new')",
        )
        .run(allocated, platform).lastInsertRowid,
    )
    if (platform === 'bilibili')
      this.db.prepare('UPDATE publish_accounts SET auth_store_ref=? WHERE id=?').run(credentialKey(id), id)
    return id
  }
  identify(id: number, uid: string) {
    const a = this.get(id)
    if (a.uid && a.uid !== uid) throw new NeedsAction('扫码身份与原账号不符，请使用原账号或新建账号')
    if (
      this.db
        .prepare('SELECT id FROM publish_accounts WHERE platform=? AND remote_uid=? AND id<>?')
        .get(a.platform, uid, id)
    )
      throw new NeedsAction('此平台身份已绑定其他账号')
  }
  storeCredential(id: number, uid: string, raw: string) {
    this.db.transaction(() => {
      this.identify(id, uid)
      this.vault.set(credentialKey(id), raw)
      this.db.prepare('UPDATE publish_accounts SET remote_uid=? WHERE id=?').run(uid, id)
    })()
  }
  private available(id: number) {
    if (
      this.active.has(id) ||
      this.db
        .prepare("SELECT id FROM publish_tasks WHERE account_id=? AND status IN ('queued','uploading')")
        .get(id)
    )
      throw new Error('该账号正在使用，请先完成或取消操作')
  }
  isBusy(id: number) {
    return this.active.has(id)
  }
  private save(id: number, user: Profile) {
    this.identify(id, user.uid)
    this.db
      .prepare(
        "UPDATE publish_accounts SET nickname=?,remote_uid=?,auth_status='valid',last_checked_at=? WHERE id=?",
      )
      .run(user.nickname, user.uid, Date.now(), id)
  }
  status(id: number): LoginState {
    return this.logins.get(id) ?? { state: 'idle' }
  }
  private track<T>(id: number, fn: (s: AbortSignal) => Promise<T>) {
    this.available(id)
    const controller = new AbortController()
    this.active.set(id, controller)
    const p = Promise.resolve()
      .then(() => fn(controller.signal))
      .finally(() => {
        this.active.delete(id)
        this.pending.delete(p)
      })
    this.pending.add(p)
    return p
  }
  login(id: number) {
    const p = this.track(id, async (s) => {
      try {
        const user = await this.adapter(this.get(id).platform).login(id, s, (qr) =>
          this.logins.set(id, { state: 'waiting', qr }),
        )
        this.save(id, user)
        this.logins.set(id, { state: 'ready' })
      } catch (e) {
        this.logins.set(
          id,
          s.aborted
            ? { state: 'idle' }
            : { state: 'failed', message: e instanceof Error ? e.message : '登录失败' },
        )
      }
    })
    this.logins.set(id, { state: 'waiting' })
    void p
  }
  cancelLogin(id: number) {
    if (this.status(id).state === 'waiting') this.active.get(id)?.abort()
  }
  check(id: number) {
    return this.track(id, async (s) => {
      try {
        this.save(id, await this.adapter(this.get(id).platform).checkAuth(id, s))
      } catch (e) {
        this.db
          .prepare('UPDATE publish_accounts SET auth_status=?,last_checked_at=? WHERE id=?')
          .run(e instanceof NeedsAction ? 'expired' : 'unknown', Date.now(), id)
        throw e
      }
    })
  }
  remove(id: number) {
    return this.track(id, async () => {
      const adapter = this.adapter(this.get(id).platform)
      await adapter.clear?.(id)
      this.db.transaction(() => {
        this.vault.remove(credentialKey(id))
        this.db
          .prepare('UPDATE publish_tasks SET account_name=coalesce(account_name,?) WHERE account_id=?')
          .run(this.get(id).nickname, id)
        this.db.prepare('DELETE FROM publish_accounts WHERE id=?').run(id)
      })()
      this.logins.delete(id)
    })
  }
  async stop() {
    for (const c of this.active.values()) c.abort()
    await Promise.allSettled([...this.pending])
  }
}
