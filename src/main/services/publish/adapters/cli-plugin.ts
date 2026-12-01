import { spawn, execFile } from 'node:child_process'
import { extname, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Store } from '../../../db'
import type { BiliOptions, Platform } from '../../../../shared/ipc/publish'
import type { UploadInput } from '../uploader'
import { NeedsAction } from './bilibili'

const hosts: Record<Platform, string[]> = {
  bilibili: ['bilibili.com', 'b23.tv'],
  douyin: ['douyin.com'],
  xiaohongshu: ['xiaohongshu.com', 'xhslink.com'],
  channels: ['channels.weixin.qq.com', 'weixin.qq.com'],
  kuaishou: ['kuaishou.com'],
}
export function workUrl(platform: Platform, value: string) {
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !hosts[platform].some((h) => url.hostname === h || url.hostname.endsWith('.' + h))
  )
    throw new Error('作品链接须属于目标平台并使用 HTTPS')
  return url.href
}
const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('progress'), percent: z.number().min(0).max(100) }),
  z.object({ type: z.literal('needs_user_action'), message: z.string().trim().min(1).max(2000) }),
  z.object({
    type: z.literal('published'),
    remoteId: z.string().trim().min(1).max(300),
    url: z.string().max(4096).url(),
  }),
])
export class PluginSettings {
  constructor(private db: Store['sqlite']) {}
  get(p: Platform) {
    return this.db
      .prepare('SELECT value FROM media_settings WHERE key=?')
      .pluck()
      .get('upload-plugin.' + p) as string | undefined
  }
  set(p: Platform, file: string | null) {
    const key = 'upload-plugin.' + p
    if (!file) {
      this.db.prepare('DELETE FROM media_settings WHERE key=?').run(key)
      return
    }
    if (!isAbsolute(file) || extname(file).toLowerCase() !== '.exe') throw new Error('请选择可执行文件 exe')
    this.db.prepare('INSERT OR REPLACE INTO media_settings(key,value) VALUES(?,?)').run(key, file)
  }
}
export async function uploadPlugin(
  exe: string,
  platform: Platform,
  accountId: number,
  input: UploadInput<BiliOptions>,
  progress: (n: number) => void,
  signal: AbortSignal,
  accepted: (id: string, url: string) => void,
) {
  signal.throwIfAborted()
  const child = spawn(exe, [], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let buffer = '',
    received = false,
    problem: Error | undefined,
    exitTimer: ReturnType<typeof setTimeout> | undefined,
    killing = false
  function terminate() {
    if (killing || !child.pid || child.exitCode !== null || child.signalCode !== null) return
    killing = true
    if (process.platform === 'win32')
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (e) => {
        if (e && child.exitCode === null) child.kill()
      })
    else child.kill('SIGKILL')
  }
  function stop(message: string) {
    problem = new NeedsAction(message)
    terminate()
  }
  function line(text: string) {
    if (received || problem || !text.trim()) return
    const result = event.parse(JSON.parse(text))
    if (result.type === 'progress') {
      progress(Math.floor(Math.min(99, result.percent)))
      return
    }
    if (result.type === 'needs_user_action') {
      stop(result.message)
      return
    }
    accepted(result.remoteId, workUrl(platform, result.url))
    received = true
    exitTimer = setTimeout(terminate, 3000)
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (data: string) => {
    buffer += data
    try {
      let n: number
      while ((n = buffer.indexOf('\n')) >= 0) {
        if (n > 65536) throw Error()
        line(buffer.slice(0, n))
        buffer = buffer.slice(n + 1)
      }
      if (buffer.length > 65536) throw Error()
    } catch {
      buffer = ''
      stop('插件输出不符合投稿协议，请先核对是否已发布')
    }
  })
  child.stdin.on('error', () => {
    if (!received) stop('插件输入流已关闭，请核对投稿状态')
  })
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', () => resolve())
  })
  signal.addEventListener('abort', terminate, { once: true })
  try {
    if (signal.aborted) terminate()
    child.stdin.end(
      JSON.stringify({
        platform,
        accountId,
        file: input.file,
        cover: input.cover,
        title: input.title,
        description: input.description,
        tags: input.tags,
        extra: platform === 'bilibili' ? input.options : {},
      }) + '\n',
    )
    await done
    if (received) return
    signal.throwIfAborted()
    if (problem) throw problem
    throw new NeedsAction('插件结束时没有有效发布回执，请先核对创作者后台')
  } finally {
    clearTimeout(exitTimer)
    signal.removeEventListener('abort', terminate)
  }
}
