import { denoiseFilter } from './audio/denoise'
import { sourceExtension, sourceInput, type Source as MediaSource } from './source'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'
import type { AddressInfo } from 'node:net'
import type { SidecarManager } from '../sidecars/manager'

type Source = { path: MediaSource; audioCodec: string | null; durationMs: number }
export const nativeContainer = (path: MediaSource) => ['.mp4', '.mov'].includes(sourceExtension(path))

function byteRange(value: string, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!m || (!m[1] && !m[2])) return
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
  if (start <= end && start < size) return { start, end }
}

export class MediaServer {
  private readonly token = randomBytes(32).toString('hex')
  private readonly pending = new Set<Promise<void>>()
  private readonly http = createServer((req, res) => {
    const task = this.serve(req, res)
      .catch((e) => {
        if (res.destroyed) return
        if (res.headersSent) res.destroy()
        else {
          res.writeHead(500)
          res.end('无法读取媒体')
        }
        console.error('播放代理', e.message)
      })
      .finally(() => this.pending.delete(task))
    this.pending.add(task)
  })

  constructor(
    private tools: SidecarManager,
    private source: (id: number) => Promise<Source | null>,
    private asset?: (id: number) => Source | undefined,
    private music?: (id: number) => string | undefined,
  ) {}
  async start() {
    await new Promise<void>((resolve, reject) => {
      this.http.once('error', reject)
      this.http.listen(0, '127.0.0.1', () => {
        this.http.off('error', reject)
        resolve()
      })
    })
  }
  url(id: number, kind: 'assets' | 'recordings' | 'music' = 'recordings') {
    return (
      'http://127.0.0.1:' +
      (this.http.address() as AddressInfo).port +
      '/' + kind + '/' +
      id +
      '?token=' +
      this.token
    )
  }
  private async serve(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, 'http://127.0.0.1')
    res.setHeader('Cache-Control', 'private, no-store')
    if (url.searchParams.get('token') !== this.token) {
      res.writeHead(403).end()
      return
    }
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    const track = /^\/music\/(\d+)$/.exec(url.pathname)
    if (track) {
      const path = this.music?.(Number(track[1]))
      if (!path) { res.writeHead(404).end(); return }
      const mime = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
        '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg' }
      const type = mime[extname(path).toLowerCase() as keyof typeof mime] ?? 'application/octet-stream'
      await this.localFile(path, type, req, res)
      return
    }
    const match = /^\/(recordings|assets)\/(\d+)$/.exec(url.pathname)
    const src = match && (match[1] === 'assets' ? this.asset?.(Number(match[2])) : await this.source(Number(match[2])))
    if (!src) {
      res.writeHead(404).end()
      return
    }
    if (res.destroyed) return
    const noise = url.searchParams.get('denoise')
    const threshold = Number(noise)
    if (noise !== null && (!Number.isInteger(threshold) || threshold < -60 || threshold > -5)) {
      res.writeHead(400).end()
      return
    }
    if (noise === null && nativeContainer(src.path) && typeof src.path !== 'string') {
      const controller = new AbortController()
      res.once('close', () => controller.abort())
      const remote = await fetch(src.path.url, {
        method: req.method,
        signal: controller.signal,
        headers: {
          Authorization: src.path.authorization,
          ...(req.headers.range && { Range: req.headers.range }),
        },
      })
      for (const header of ['content-length', 'content-range', 'accept-ranges']) {
        const value = remote.headers.get(header)
        if (value) res.setHeader(header, value)
      }
      res.setHeader('Content-Type', sourceExtension(src.path) === '.mov' ? 'video/quicktime' : 'video/mp4')
      res.writeHead(remote.status)
      if (remote.body) await pipeline(Readable.fromWeb(remote.body as NodeReadableStream), res)
      else res.end()
      return
    }
    if (noise === null && typeof src.path === 'string' && nativeContainer(src.path)) {
      await this.localFile(src.path, extname(src.path).toLowerCase() === '.mov' ? 'video/quicktime' : 'video/mp4', req, res)
      return
    }
    const start = Number(url.searchParams.get('start') ?? 0)
    if (!Number.isFinite(start) || start < 0 || start * 1000 >= src.durationMs) {
      res.writeHead(400).end()
      return
    }
    res.setHeader('Content-Type', 'video/mp4')
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    const copyAudio =
      noise === null &&
      src.audioCodec &&
      ['aac', 'mp3', 'opus'].includes(src.audioCodec) &&
      url.searchParams.get('audio') !== 'aac'
    const proc = this.tools.streamFFmpeg(
      [
        ...(start > 0 ? ['-ss', String(start)] : []),
        ...sourceInput(src.path).slice(0, -1),
        '-i',
        sourceInput(src.path).at(-1)!,
        '-copyts',
        '-start_at_zero',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c:v',
        'copy',
        '-c:a',
        copyAudio ? 'copy' : 'aac',
        ...(noise !== null ? ['-af', denoiseFilter(threshold)] : []),
        ...(copyAudio && src.audioCodec === 'aac' && sourceExtension(src.path) === '.ts'
          ? ['-bsf:a', 'aac_adtstoasc']
          : []),
        '-avoid_negative_ts',
        'disabled',
        '-use_editlist',
        '0',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof+frag_discont+delay_moov',
        '-frag_duration',
        '1000000',
        '-f',
        'mp4',
        'pipe:1',
      ],
      controller.signal,
    )
    proc.stdout.pipe(res, { end: false })
    await proc.done
    res.end()
  }
  private async localFile(path: string, type: string, req: IncomingMessage, res: ServerResponse) {
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      const range = req.headers.range ? byteRange(req.headers.range, size) : undefined
      if (req.headers.range && !range) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end()
        return
      }
      const headers = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Content-Length': range ? range.end - range.start + 1 : size,
        ...(range && { 'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + size }),
      }
      res.writeHead(range ? 206 : 200, headers)
      if (req.method === 'HEAD' || !size) res.end()
      else await pipeline(file.createReadStream({ ...range, autoClose: false }), res)
    } finally {
      await file.close()
    }
  }
  async stop() {
    if (!this.http.listening) return
    const ended = new Promise<void>((resolve) => this.http.close(() => resolve()))
    this.http.closeAllConnections()
    await ended
    await Promise.all(this.pending)
  }
}
