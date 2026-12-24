import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

export type DiagnosticUsage = {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  totalTokens?: number
}

export type DiagnosticDetails = {
  jobId?: number
  recordingId?: number
  clipId?: number
  targetId?: number
  phase?: string
  result?: string
  elapsedMs?: number
  firstOutputMs?: number
  type?: string
  attempt?: number
  index?: number
  round?: number
  request?: number
  model?: string
  thinking?: string
  stopReason?: string
  errorCode?: string
  fieldPath?: string
  usage?: DiagnosticUsage
}
let current: Diagnostics | undefined
export const diagnostic = (event: string, details: DiagnosticDetails = {}) => current?.record(event, details)

export function errorKind(error: unknown) {
  const value = String(error)
  if (/timeout|timed out|超时/i.test(value)) return '超时'
  if (/abort|cancel|取消/i.test(value)) return '取消'
  if (/离线|ENOENT|not found|不存在/i.test(value)) return '文件或资源不可用'
  if (/权限|EACCES|EPERM|unauthorized|forbidden|HTTP 40[13]/i.test(value)) return '权限或登录失败'
  if (/FFmpeg|ffprobe|encoder|编码/i.test(value)) return '媒体处理失败'
  if (/请求|model|模型|HTTP |fetch|network/i.test(value)) return '模型或网络请求失败'
  if (/无效|格式|invalid|parse/i.test(value)) return '数据格式错误'
  return '执行失败，请按任务编号核对该阶段'
}

export function taskError(value: string | null) {
  return value?.replace(/\b(?:https?|smb|file):\/\/[^\s"'<>]+/gi, '[链接]')
    .replace(/(?:[A-Z]:[\\/]|\\\\)[^\r\n"'<>]+/gi, '[路径]')
    .replace(/\b(?:authorization|cookie|token|api[-_ ]?key|password)\s*[:=].*/gi, '[认证信息]')
    .slice(0, 320) ?? null
}

export class Diagnostics {
  private pending: string[] = []
  private timer?: NodeJS.Timeout
  private writing?: Promise<void>
  private bytes?: number
  private dropped = 0

  constructor(readonly directory: string, private version: string, private limit = 1024 * 1024) {}

  install() { current = this }

  record(event: string, details: DiagnosticDetails) {
    if (this.pending.length >= 256) { this.dropped++; return }
    this.pending.push(JSON.stringify({ time: new Date().toISOString(), version: this.version, event, ...details }) + '\n')
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, 300)
    this.timer.unref()
  }

  async flush(): Promise<void> {
    if (this.writing) await this.writing
    if (!this.pending.length) return
    const chunk = this.pending.splice(0).join('') + (this.dropped ? JSON.stringify({
      time: new Date().toISOString(), version: this.version, event: '日志限流', dropped: this.dropped,
    }) + '\n' : '')
    this.dropped = 0
    this.writing = (async () => {
      await mkdir(this.directory, { recursive: true })
      const active = join(this.directory, '诊断.jsonl'), previous = join(this.directory, '诊断-上一卷.jsonl')
      this.bytes ??= await stat(active).then((s) => s.size, () => 0)
      const size = Buffer.byteLength(chunk)
      if (this.bytes && this.bytes + size > this.limit) {
        await rename(active, previous)
        this.bytes = 0
      }
      await appendFile(active, chunk)
      this.bytes += size
    })().catch(() => { this.bytes = undefined })
    await this.writing
  }
}
