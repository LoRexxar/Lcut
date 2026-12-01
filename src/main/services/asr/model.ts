import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import type { ModelStatus } from '../../../shared/ipc/media'

const repo = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'
const revision = '2365baeacb507f821a0c8120fcee3d484dba7a07'
const sources = ['https://hf-mirror.com', 'https://huggingface.co']
const files = [
  {
    name: 'model.int8.onnx',
    size: 239233841,
    sha: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  },
  {
    name: 'tokens.txt',
    size: 315894,
    sha: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  },
]
const total = files.reduce((n, f) => n + f.size, 0)
async function info(path: string) {
  try {
    return await stat(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
async function hash(path: string) {
  const digest = createHash('sha256')
  for await (const b of createReadStream(path)) digest.update(b)
  return digest.digest('hex')
}

export class ModelManager {
  private readonly localFolder: string
  private useBundled = false
  get folder() {
    return this.useBundled ? this.bundledFolder! : this.localFolder
  }
  private checked = new Map<string, number>()
  private downloading = false
  constructor(
    dataDir: string,
    private request: (url: string, init?: RequestInit) => Promise<Response>,
    private bundledFolder?: string,
  ) {
    this.localFolder = join(dataDir, 'models', 'sensevoice-int8')
  }
  private async valid(f: (typeof files)[number], folder = this.localFolder) {
    const path = join(folder, f.name),
      s = await info(path)
    if (s?.size !== f.size) return false
    if (this.checked.get(path) === s.mtimeMs) return true
    if ((await hash(path)) !== f.sha) return false
    this.checked.set(path, s.mtimeMs)
    return true
  }
  async status(): Promise<ModelStatus> {
    this.useBundled =
      !!this.bundledFolder &&
      (await Promise.all(files.map((f) => this.valid(f, this.bundledFolder)))).every(Boolean)
    if (this.useBundled) return { ready: true, bytes: total, total, bundled: true }
    let bytes = 0,
      ready = true
    for (const f of files) {
      if (await this.valid(f)) bytes += f.size
      else {
        ready = false
        bytes += Math.min(f.size, (await info(join(this.localFolder, f.name + '.part')))?.size ?? 0)
      }
    }
    return { ready, bytes, total, bundled: false }
  }
  async remove() {
    if (this.downloading) throw new Error('请先取消模型下载')
    for (const f of files)
      for (const suffix of ['', '.part']) await rm(join(this.localFolder, f.name + suffix), { force: true })
    this.checked.clear()
  }
  async download(progress: (n: number) => void, signal: AbortSignal) {
    if ((await this.status()).ready) return
    this.downloading = true
    let completed = 0,
      last = -1
    const report = (bytes: number) => {
      const n = Math.min(99, Math.floor(((completed + bytes) * 100) / total))
      if (n !== last) {
        progress(n)
        last = n
      }
    }
    try {
      await mkdir(this.localFolder, { recursive: true })
      for (const f of files) {
        if (!(await this.valid(f))) {
          const dest = join(this.localFolder, f.name),
            part = dest + '.part'
          for (const host of sources) {
            const stalled = new AbortController()
            let timeout: NodeJS.Timeout | undefined
            const heartbeat = () => {
              clearTimeout(timeout)
              timeout = setTimeout(() => stalled.abort(new Error('模型源长时间无响应')), 30000)
            }
            try {
              let offset = (await info(part))?.size ?? 0
              if (offset >= f.size) {
                if (offset === f.size && (await hash(part)) === f.sha) {
                  await rename(part, dest)
                  break
                }
                await truncate(part, 0)
                offset = 0
              }
              heartbeat()
              const res = await this.request(
                host + '/' + repo + '/resolve/' + revision + '/' + f.name + '?download=true&offset=' + offset,
                {
                  headers: offset ? { Range: 'bytes=' + offset + '-' } : {},
                  signal: AbortSignal.any([signal, stalled.signal]),
                },
              )
              if (!res.ok || !res.body) {
                await res.body?.cancel()
                throw new Error('模型服务 HTTP ' + res.status)
              }
              if (
                res.status === 206 &&
                !res.headers.get('content-range')?.startsWith('bytes ' + offset + '-')
              ) {
                await res.body.cancel()
                throw new Error('模型断点位置不匹配')
              }
              if (res.status === 200) offset = 0
              const fd = await open(part, offset ? 'a' : 'w')
              try {
                for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                  signal.throwIfAborted()
                  heartbeat()
                  offset += chunk.length
                  if (offset > f.size) throw new Error('模型文件过大')
                  await fd.writeFile(chunk)
                  report(offset)
                }
              } finally {
                await fd.close()
              }
              if (offset !== f.size) throw new Error('模型下载不完整')
              if ((await hash(part)) !== f.sha) {
                await truncate(part, 0)
                throw new Error('模型 SHA256 校验失败')
              }
              await rename(part, dest)
              break
            } catch (e) {
              signal.throwIfAborted()
              if (host === sources.at(-1)) throw e
            } finally {
              clearTimeout(timeout)
            }
          }
        }
        completed += f.size
        report(0)
      }
    } finally {
      this.downloading = false
    }
  }
}
