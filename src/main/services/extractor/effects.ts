import { writeFile } from 'node:fs/promises'
import type { ExtractInput } from '../../../shared/ipc/clips'
import type { Line } from '../asr/subtitles'

export type MusicMix = Omit<NonNullable<ExtractInput['music']>, 'track'> & { path: string }

// 原创八小节循环。和弦、音符及音色由本地合成。
export async function writeBuiltinMusic(path: string) {
  const rate = 24_000, beat = .64, notes = [
    [48, 55, 60, 64, 67, 64, 60, 55],
    [45, 52, 57, 60, 64, 60, 57, 52],
    [41, 48, 53, 57, 60, 57, 53, 48],
    [43, 50, 55, 59, 62, 59, 55, 50],
    [48, 55, 60, 64, 72, 67, 64, 55],
    [45, 52, 57, 60, 69, 64, 60, 52],
    [41, 48, 53, 57, 65, 60, 57, 48],
    [43, 50, 55, 59, 67, 62, 59, 50],
  ].flat(), step = Math.round(rate * beat / 2)
  const length = step * notes.length
  const pcm = new Float32Array(length)
  for (const [i, note] of notes.entries()) {
    const freq = 440 * 2 ** ((note - 69) / 12)
    for (let k = 0; k < step * 3; k++) {
      const t = k / rate, phase = 2 * Math.PI * freq * t
      const envelope = Math.min(1, t / .025) * Math.exp(-5 * t) * Math.min(1, (step * 3 - k) / (rate * .05))
      pcm[(i * step + k) % length] += (Math.sin(phase) + .18 * Math.sin(phase * 2)) * envelope * (i % 8 === 0 ? .36 : .19)
    }
  }
  const wav = Buffer.alloc(44 + length * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(length * 2, 40)
  for (let i = 0; i < length; i++) wav.writeInt16LE(Math.round(pcm[i] * 32767), 44 + i * 2)
  await writeFile(path, wav)
}

const assTime = (ms: number) => {
  const cs = Math.round(ms / 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return Math.floor(cs / 360000) + ':' + pad(Math.floor(cs / 6000) % 60) + ':' +
    pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100)
}

export function subtitleAss(cues: Line[], style: NonNullable<ExtractInput['burn']>) {
  const border = style === 'box' ? '3,5' : '1,3'
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: 中文字幕,Microsoft YaHei,38,&H00FFFFFF,&H00FFFFFF,&H48000000,&H70000000,-1,0,0,0,100,100,0,0,${border},0,2,72,72,43,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  const events = cues.flatMap(({ startMs, endMs, text }) => {
    const safe = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replaceAll('\\', '＼').replaceAll('{', '｛').replaceAll('}', '｝').trim()
    if (!safe || endMs - startMs < 20) return []
    const chunks: string[] = []
    let page = '', width = 0
    for (const piece of safe.match(/[A-Za-z0-9]+|./gu) ?? []) {
      const columns = /^[\x20-\x7e]+$/.test(piece) ? piece.length * .55 : 1
      if (width > 0 && width + columns > 46) {
        chunks.push(page.trim())
        page = ''
        width = 0
      }
      page += piece
      width += columns
    }
    if (page.trim()) chunks.push(page.trim())
    return chunks.map((chunk, index) => {
      // 旧字幕缺乏词时标时，仅在该字幕的显示区间内分页。
      const start = startMs + (endMs - startMs) * index / chunks.length
      const end = startMs + (endMs - startMs) * (index + 1) / chunks.length
      return 'Dialogue: 0,' + assTime(start) + ',' + assTime(end) + ',中文字幕,,0,0,0,,' + chunk
    })
  })
  return header + events.join('\n') + '\n'
}

export function musicFilters(track: number, seconds: number, mix: MusicMix, original: boolean) {
  const fade = Math.min(1.2, seconds / 3)
  const envelope = mix.fade ? ',afade=t=in:d=' + fade + ',afade=t=out:st=' + (seconds - fade) + ':d=' + fade : ''
  const filters = [`[${track}:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${seconds},asetpts=PTS-STARTPTS,volume=${mix.volume}${envelope}[${original ? 'music' : 'outa'}]`]
  if (original && mix.duck) {
    filters.push('[a]asplit[original][side]',
      '[music][side]sidechaincompress=threshold=0.035:ratio=5:attack=30:release=340[duck]',
      '[original][duck]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.98:level=0:latency=1[outa]')
  } else if (original) {
    filters.push('[a][music]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.98:level=0:latency=1[outa]')
  }
  return filters
}
