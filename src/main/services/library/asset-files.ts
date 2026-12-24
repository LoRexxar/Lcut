import { watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { Store } from '../../db'

export class AssetFiles {
  private paths = new Map<string, number | null>()
  private watchers = new Map<string, FSWatcher>()
  private pending?: Promise<void>
  private timer?: NodeJS.Timeout
  private sweep?: NodeJS.Timeout
  private stopped = false
  private checkedAt = 0
  private dirty = new Set<string>()

  constructor(private db: Store['sqlite'], private changed: () => void) {}

  private key(path: string) {
    const absolute = resolve(path)
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  }

  available = (path: string) => this.paths.get(this.key(path)) !== null
  size = (path: string) => this.paths.get(this.key(path)) ?? null

  start() {
    this.sweep ??= setInterval(() => this.refresh(true).catch(() => {}), 45_000).unref()
    return this.refresh()
  }

  refresh(force = false) {
    if (this.stopped) return Promise.resolve()
    if (!force && Date.now() - this.checkedAt < 750 && !this.dirty.size) return Promise.resolve()
    return this.pending ??= this.update(force).finally(() => { this.pending = undefined; this.checkedAt = Date.now() })
  }

  private async update(force: boolean) {
    const files = this.db.prepare('SELECT DISTINCT file_path FROM publish_assets').pluck().all() as string[]
    const current = new Set(files.map((path) => this.key(path)))
    const folders = new Set(files.map((path) => dirname(path)))
    for (const [folder, watcher] of this.watchers) if (!folders.has(folder)) {
      watcher.close()
      this.watchers.delete(folder)
    }
    for (const folder of folders) {
      if (this.stopped || this.watchers.has(folder)) continue
      try {
        const watcher = watch(folder, { persistent: false }, () => {
          this.dirty.add(folder)
          clearTimeout(this.timer)
          this.timer = setTimeout(() => this.refresh().catch(() => {}), 180)
        })
        watcher.on('error', () => { watcher.close(); this.watchers.delete(folder) })
        this.watchers.set(folder, watcher)
      } catch { /* 目录下次可用时会重新观察。 */ }
    }
    for (const key of this.paths.keys()) if (!current.has(key)) this.paths.delete(key)
    let changed = false
    const targets = files.filter((path) => force || this.dirty.has(dirname(path)) || !this.paths.has(this.key(path)))
    this.dirty.clear()
    for (let i = 0; i < targets.length && !this.stopped; i += 16) {
      await Promise.all(targets.slice(i, i + 16).map(async (path) => {
        const key = this.key(path)
        try {
          const info = await stat(path)
          const next = info.isFile() ? info.size : null
          changed ||= this.paths.get(key) !== next
          this.paths.set(key, next)
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            changed ||= this.paths.get(key) !== null
            this.paths.set(key, null)
          }
        }
      }))
    }
    if (changed && !this.stopped) this.changed()
  }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    clearInterval(this.sweep)
    for (const watcher of this.watchers.values()) watcher.close()
    await this.pending
  }
}
