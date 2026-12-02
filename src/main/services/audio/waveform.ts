import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SidecarManager } from '../../sidecars/manager'
import type { Waveform } from '../../../shared/ipc/media'
import { sourceInput, type Source } from '../source'

const rate = 3000
const db = (amplitude: number) => Math.round(Math.max(-90, 20 * Math.log10(amplitude / 32768)) * 10) / 10

export class Waveforms {
  private readonly active = new Map<number, { value: Promise<Waveform>; control: AbortController; users: number }>()
  private readonly folder: string

  constructor(dataDir: string, private readonly tools: SidecarManager) {
    this.folder = join(dataDir, 'waveforms')
  }

  async get(id: number, revision: string, source: () => Promise<{ path: Source; durationMs: number }>, signal?: AbortSignal) {
    signal?.throwIfAborted()
    let active = this.active.get(id)
    if (!active || active.control.signal.aborted) {
      const control = new AbortController()
      const value = this.read(id, revision, source, control.signal).finally(() => {
        if (this.active.get(id)?.value === value) this.active.delete(id)
      })
      active = { value, control, users: 0 }
      this.active.set(id, active)
    }
    active.users++
    let abort: (() => void) | undefined
    try {
      if (!signal) return await active.value
      return await Promise.race([active.value, new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })])
    } finally {
      if (abort) signal?.removeEventListener('abort', abort)
      if (--active.users === 0 && signal?.aborted) active.control.abort(signal.reason)
    }
  }

  private async read(id: number, revision: string, source: () => Promise<{ path: Source; durationMs: number }>, signal: AbortSignal) {
    const file = join(this.folder, id + '.json')
    try {
      const cached = JSON.parse(await readFile(file, 'utf8')) as { revision: string; waveform: Waveform }
      if (cached.revision === revision) return cached.waveform
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const { path, durationMs } = await source()
    if (!(durationMs > 0)) throw new Error('录像时长未知，无法计算波形')
    const count = Math.min(1200, Math.max(400, Math.ceil(durationMs / 500)))
    const sums = new Float64Array(count)
    const peaks = new Float64Array(count)
    const samples = new Uint32Array(count)
    const args = sourceInput(path)
    args.splice(-1, 0, '-i')
    const proc = this.tools.streamFFmpeg(
      [...args, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1'],
      AbortSignal.any([signal, AbortSignal.timeout(60 * 60 * 1000)]),
    )
    let position = 0
    await Promise.all([
      proc.done,
      (async () => {
        let carry: Buffer = Buffer.alloc(0)
        for await (const chunk of proc.stdout) {
          const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk as Buffer
          const end = bytes.length - bytes.length % 2
          for (let i = 0; i < end; i += 2) {
            const value = bytes.readInt16LE(i)
            const bucket = Math.min(count - 1, Math.floor(position++ * count * 1000 / (durationMs * rate)))
            sums[bucket] += value * value
            samples[bucket]++
            peaks[bucket] = Math.max(peaks[bucket], Math.abs(value))
          }
          carry = bytes.subarray(end)
        }
      })(),
    ])
    signal.throwIfAborted()
    if (!position) throw new Error('录像没有可分析的音轨')
    const waveform = {
      durationMs,
      rms: Array.from(sums, (sum, i) => db(Math.sqrt(sum / Math.max(1, samples[i])))),
      peak: Array.from(peaks, db),
    }
    await mkdir(this.folder, { recursive: true })
    await writeFile(file + '.tmp', JSON.stringify({ revision, waveform }))
    await rename(file + '.tmp', file)
    return waveform
  }
}
