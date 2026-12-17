import type { ImageContent } from '@earendil-works/pi-ai'
import type { Segment } from '../../../shared/ipc/clips'
import type { SidecarManager } from '../../sidecars/manager'
import { sourceInput, type Source } from '../source'

export function contactSheetTimes(segments: readonly Segment[]) {
  const total = segments.reduce((ms, part) => ms + part.endMs - part.startMs, 0)
  if (total <= 0) return []
  return Array.from({ length: 9 }, (_, i) => {
    // 在拼接后的有效时长上均匀采样，各子段自然按时长获得采样位。
    let offset = Math.floor(total * (i + .5) / 9)
    for (const part of segments) {
      const length = part.endMs - part.startMs
      if (offset < length) return part.startMs + offset
      offset -= length
    }
    return segments.at(-1)!.endMs - 1
  })
}

const maxBytes = 180_000

export async function makeContactSheet(tools: SidecarManager, source: Source | null, segments: readonly Segment[],
  signal?: AbortSignal): Promise<{ image: ImageContent; times: number[] } | null> {
  const times = contactSheetTimes(segments)
  if (!source || !times.length) return null
  try {
    const deadline = AbortSignal.timeout(12_000)
    const request = signal ? AbortSignal.any([signal, deadline]) : deadline
    const input = sourceInput(source)
    const frameInputs = times.flatMap((ms) => [
      '-ss', String(ms / 1000), '-threads', '1', ...input.slice(0, -1), '-i', input.at(-1)!,
    ])
    const tiles = times.map((_, i) => `[${i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1[t${i}]`)
    const stack = times.map((_, i) => `[t${i}]`).join('') + 'xstack=inputs=9:grid=3x3:shortest=1[grid]'
    for (const quality of ['10', '23']) {
      const { stdout, done } = tools.streamFFmpeg([
        ...frameInputs, '-filter_complex_threads', '1', '-filter_complex', [...tiles, stack].join(';'),
        '-map', '[grid]', '-frames:v', '1', '-c:v', 'mjpeg', '-threads', '1', '-q:v', quality, '-f', 'image2pipe', 'pipe:1',
      ], request)
      const [bytes] = await Promise.all([(async () => {
        const chunks: Buffer[] = []
        for await (const chunk of stdout) chunks.push(chunk as Buffer)
        return Buffer.concat(chunks)
      })(), done])
      if (bytes.length > maxBytes) continue
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return null
      return { image: { type: 'image', data: bytes.toString('base64'), mimeType: 'image/jpeg' }, times }
    }
  } catch {
    return null
  }
  return null
}
