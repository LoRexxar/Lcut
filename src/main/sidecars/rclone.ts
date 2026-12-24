import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { join } from 'node:path'

export type Entry = { Path: string; Size: number; ModTime: string; IsDir: boolean }
type Daemon = { url: string; authorization: string; child: ChildProcess; closed: Promise<void> }
export class Rclone {
  private starting?: Promise<Daemon>
  private remotes = new Map<string, Promise<string>>()
  private stopping = false
  constructor(private binDir: string) {}
  private async launch(): Promise<Daemon> {
    const user = randomBytes(16).toString('hex'),
      password = randomBytes(32).toString('hex')
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('RCLONE_')),
    )
    const child = spawn(
      join(this.binDir, 'rclone.exe'),
      [
        'rcd',
        '--config=',
        '--rc-addr',
        '127.0.0.1:0',
        '--rc-serve',
        '--contimeout',
        '10s',
        '--timeout',
        '60s',
        '--low-level-retries',
        '3',
        '--retries',
        '3',
        '--partial-suffix',
        '.lcut-partial',
      ],
      {
        windowsHide: true,
        env: { ...env, RCLONE_RC_USER: user, RCLONE_RC_PASS: password },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => {
        this.starting = undefined
        this.remotes.clear()
        resolve()
      }),
    )
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('rclone 启动超时'))
      }, 10000)
      child.once('error', reject)
      child.once('close', () => {
        clearTimeout(timer)
        reject(new Error('rclone 已退出'))
      })
      createInterface({ input: child.stderr }).on('line', (line) => {
        const address = line.match(/Serving remote control on (http:\/\/127\.0\.0\.1:\d+)/)
        if (address) {
          clearTimeout(timer)
          resolve(address[1])
        }
      })
    })
    return {
      child,
      closed,
      url,
      authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64'),
    }
  }
  private session() {
    if (this.stopping) throw new Error('同步引擎正在退出')
    return (this.starting ??= this.launch())
  }
  async call<T>(method: string, params: object = {}, signal?: AbortSignal): Promise<T> {
    return this.request<T>(await this.session(), method, params, signal)
  }
  private async request<T>(d: Daemon, method: string, params: object, signal?: AbortSignal): Promise<T> {
    const response = await fetch(d.url + '/' + method, {
      method: 'POST',
      headers: { Authorization: d.authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
    })
    const json = await response.json()
    if (!response.ok)
      throw new Error(
        method === 'config/create' ? '无法初始化极空间协议' : String(json.error || response.statusText),
      )
    return json as T
  }
  async remote(type: 'smb' | 'webdav', params: Record<string, string>) {
    await this.session()
    const key = createHash('sha256')
      .update(JSON.stringify([type, params]))
      .digest('hex')
    let result = this.remotes.get(key)
    if (!result) {
      const name = 'nas' + randomBytes(12).toString('hex')
      result = this.call('config/create', {
        name,
        type,
        parameters: params,
        opt: { obscure: true, nonInteractive: true },
      })
        .then(() => name + ':')
        .catch((e) => {
          this.remotes.delete(key)
          throw e
        })
      this.remotes.set(key, result)
    }
    return result
  }
  async list(fs: string, recursive: boolean, signal?: AbortSignal, excludeDirs?: string[]) {
    const excludeRules = recursive && excludeDirs?.length
      ? excludeDirs
          .map((dir) => dir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, ''))
          .filter(Boolean)
          .map((dir) => '/' + dir.replace(/[\\*?[\]{}]/g, '\\$&') + '/**')
      : []
    return (
      await this.call<{ list: Entry[] }>(
        'operations/list',
        {
          fs,
          remote: '',
          opt: { recurse: recursive, filesOnly: recursive, noMimeType: true },
          ...(excludeRules.length ? { _filter: { IgnoreCase: true, ExcludeRule: excludeRules } } : {}),
        },
        signal,
      )
    ).list
  }
  async stat(fs: string, remote: string, signal?: AbortSignal) {
    return (
      await this.call<{ item: Entry | null }>(
        'operations/stat',
        { fs, remote, opt: { noMimeType: true } },
        signal,
      )
    ).item
  }
  async streamAddress(fs: string, file: string) {
    const d = await this.session()
    const url =
      d.url + '/[' + encodeURIComponent(fs) + ']/' + file.split('/').map(encodeURIComponent).join('/')
    return { url, authorization: d.authorization }
  }
  async read(fs: string, file: string, signal: AbortSignal, range?: { start: number; end: number }) {
    const { url, authorization } = await this.streamAddress(fs, file)
    const headers: Record<string, string> = { Authorization: authorization }
    if (range) headers.Range = 'bytes=' + range.start + '-' + range.end
    const response = await fetch(url, { headers, signal })
    if (!response.ok || (range && response.status !== 206)) {
      await response.body?.cancel()
      throw new Error('无法校验远端文件，HTTP ' + response.status)
    }
    return response.body!
  }
  async transfer(
    srcFs: string,
    srcRemote: string,
    dstFs: string,
    dstRemote: string,
    bytes: number,
    mbps: number | null,
    progress: (p: number) => void,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    const daemon = await this.session()
    const { jobid } = await this.request<{ jobid: number }>(daemon, 'operations/copyfile', {
      srcFs,
      srcRemote,
      dstFs,
      dstRemote,
      _async: true,
      ...(mbps && { _config: { BwLimitFile: Math.max(1, Math.floor(mbps * 125000)) + 'B' } }),
    })
    let finished = false
    try {
      for (;;) {
        signal.throwIfAborted()
        const result = await this.request<{ finished: boolean; success: boolean; error: string }>(
          daemon,
          'job/status',
          { jobid },
          signal,
        )
        if (result.finished) {
          finished = true
          if (!result.success) throw new Error(result.error)
          return
        }
        const stats = await this.request<{ bytes: number }>(
          daemon,
          'core/stats',
          { group: 'job/' + jobid },
          signal,
        )
        progress(Math.max(0, Math.min(98, Math.floor((stats.bytes * 98) / Math.max(1, bytes)))))
        await wait(250, undefined, { signal })
      }
    } catch (e) {
      if (!finished && daemon.child.exitCode === null && daemon.child.signalCode === null) {
        await this.request(daemon, 'job/stop', { jobid })
        const timeout = AbortSignal.timeout(35000)
        while (
          !(await this.request<{ finished: boolean }>(daemon, 'job/status', { jobid }, timeout)).finished
        )
          await wait(100, undefined, { signal: timeout })
      }
      throw e
    }
  }
  async stop() {
    this.stopping = true
    if (!this.starting) return
    const d = await this.starting.catch(() => null)
    if (!d) return
    const timer = setTimeout(() => {
      if (d.child.pid && d.child.exitCode === null && d.child.signalCode === null)
        execFile('taskkill.exe', ['/pid', String(d.child.pid), '/t', '/f'], { windowsHide: true }, () => {})
    }, 2500)
    try {
      await fetch(d.url + '/core/quit', {
        method: 'POST',
        headers: { Authorization: d.authorization },
        signal: AbortSignal.timeout(1500),
      }).catch(() => {})
      await d.closed
    } finally {
      clearTimeout(timer)
    }
  }
}
