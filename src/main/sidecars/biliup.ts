import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify, stripVTControlCharacters } from 'node:util'
import type { IPty } from 'node-pty'

const exec = promisify(execFile)
export type Terminal = (exe: string, args: string[], dir: string) => IPty
const terminal: Terminal = (exe, args, cwd) =>
  require(require.resolve('node-pty').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')).spawn(exe, args, {
    cwd,
    cols: 256,
    rows: 80,
    env: { ...process.env, RUST_LOG: 'info' },
  })
export class Biliup {
  private prepared?: Promise<void>
  private stopSignal = new AbortController()
  private operations = new Set<Promise<unknown>>()
  constructor(
    private exe: string,
    readonly root = join(tmpdir(), 'Lcut-biliup-private'),
    private spawn: Terminal = terminal,
  ) {}
  start() {
    return (this.prepared ??= this.prepare())
  }
  private async prepare() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (process.platform === 'win32') {
      const sid = (
        await exec('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true })
      ).stdout.match(/S-1-[\d-]+/)?.[0]
      if (!sid) throw new Error('无法确定当前 Windows 用户，未释放凭据')
      await exec('icacls.exe', [this.root, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'], {
        windowsHide: true,
      })
    }
    for (const item of await readdir(this.root, { withFileTypes: true })) {
      if (item.isDirectory() && /^op-[0-9a-f-]{36}$/.test(item.name))
        await rm(join(this.root, item.name), { recursive: true, force: true, maxRetries: 4 })
    }
  }
  withFile<T>(
    cookie: string | undefined,
    op: (file: string, dir: string, signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ) {
    const combined = AbortSignal.any([signal, this.stopSignal.signal])
    const task = (async () => {
      await this.start()
      combined.throwIfAborted()
      const dir = join(this.root, 'op-' + randomUUID())
      await mkdir(dir, { mode: 0o700 })
      try {
        const file = join(dir, 'cookies.json')
        if (cookie !== undefined) await writeFile(file, cookie, { mode: 0o600, flag: 'wx' })
        return await op(file, dir, combined)
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
      }
    })()
    this.operations.add(task)
    return task.finally(() => this.operations.delete(task))
  }
  async run(
    file: string,
    dir: string,
    args: string[],
    signal: AbortSignal,
    output?: (tail: string, send: (keys: string) => void) => void,
  ) {
    signal.throwIfAborted()
    const child = this.spawn(this.exe, ['-u', file, '--rust-log', 'info', ...args], dir)
    let raw = '',
      ended = false
    const stop = () => {
      if (ended) return
      if (process.platform === 'win32') {
        void exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(
          () => {
            if (!ended) child.kill()
          },
        )
      } else child.kill()
    }
    const code = await new Promise<number>((resolve) => {
      const data = child.onData((d) => {
        raw = (raw + d).slice(-16384)
        output?.(stripVTControlCharacters(raw), (keys) => child.write(keys))
      })
      child.onExit(({ exitCode }) => {
        ended = true
        signal.removeEventListener('abort', stop)
        data.dispose()
        resolve(exitCode)
      })
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
    })
    signal.throwIfAborted()
    return { code, tail: stripVTControlCharacters(raw) }
  }
  async stop() {
    this.stopSignal.abort()
    await Promise.allSettled([...this.operations])
  }
}
