import { sourceInput, type Source } from '../source'
import type { Segment } from '../../../shared/ipc/clips'
import { denoiseFilter } from '../audio/denoise'
import type { Denoise } from '../../../shared/ipc/media'
import type { AsrEngine } from '../../../shared/ipc/agent'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { independentAudio, type AgentSettings } from '../agent/runtime'
import { z } from 'zod'
import type { SidecarManager } from '../../sidecars/manager'
import type { MediaSettings } from './config'
import type { ModelManager } from './model'
import { correctText, splitSenseVoice, type Line } from './subtitles'

// FFmpeg 输出固定为 16 kHz、单声道、16 位 PCM。按实际样本数还原时间。
function pcmData(wav: Buffer) {
  for (let i = 12; i + 8 <= wav.length; ) {
    const length = wav.readUInt32LE(i + 4)
    if (wav.toString('ascii', i, i + 4) === 'data') return wav.subarray(i + 8, i + 8 + length)
    i += 8 + length + (length % 2)
  }
  throw new Error('音频缺少 PCM 数据')
}
function wavBytes(pcm: Buffer) {
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24)
  header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}
function speech(pcm: Buffer) {
  const regions: { a: number; b: number }[] = []
  let first = -1,
    last = 0
  const finish = () => {
    if (first >= 0) regions.push({ a: Math.max(0, first - 2560), b: Math.min(pcm.length, last + 2560) })
    first = -1
  }
  for (let i = 0; i < pcm.length; i += 640) {
    const end = Math.min(i + 640, pcm.length)
    let energy = 0
    for (let j = i; j + 1 < end; j += 2) energy += pcm.readInt16LE(j) ** 2
    if (energy / Math.max(1, (end - i) / 2) > 100 ** 2) {
      if (first < 0) first = i
      last = end
    } else if (first >= 0 && i - last >= 16000 && (i - first >= 160000 || i - last >= 64000)) finish()
  }
  finish()
  return regions
}
const localResult = z.object({
  text: z.string(),
  emotion: z.string().optional(),
  event: z.string().optional(),
  tokens: z.array(z.string()).optional(),
  timestamps: z.array(z.number()).optional(),
})
export function localLines(result: z.infer<typeof localResult>, startMs: number, endMs: number, keepWords = false): Line[] {
  const metadata = [result.emotion, result.event].flatMap((tag) =>
    tag ? [tag.startsWith('<|') ? tag : '<|' + tag + '|>'] : []).join('')
  const { text, events } = splitSenseVoice(metadata + result.text)
  if (!text && !events) return []
  const { tokens, timestamps } = result
  const fallback = () => [{ startMs, endMs, text, events }]
  if (!tokens?.length || tokens.length !== timestamps?.length) return fallback()
  const spoken = /[\p{L}\p{N}]/u
  const normalized = (value: string) => value.replace(/[\s▁]/g, '')
  if (normalized(tokens.join('')) !== normalized(text)) return fallback()
  const lines: Line[] = []
  let from = -1, last = -1, pause = 180, phrase = ''
  let words: NonNullable<Line['words']> = []
  const finish = (end: number) => {
    const stop = Math.min(end, last + pause)
    const final = words.at(-1)
    if (final) final.endMs = stop
    lines.push({ startMs: from, endMs: stop, text: phrase.trim(), ...(keepWords ? { words } : {}) })
    words = []
    phrase = ''
    from = -1
  }
  for (const [index, token] of tokens.entries()) {
    const time = startMs + Math.round(timestamps[index] * 1000)
    const word = token.replaceAll('▁', ' ')
    if (spoken.test(word) && time >= startMs && time < endMs) {
      if (last > time) return fallback()
      const gap = time - last
      const sentenceEnd = /[。！？!?；;]$/.test(phrase)
      const clauseEnd = /[，、,:：]$/.test(phrase)
      if (from >= 0 && (sentenceEnd || gap >= 950 || (gap >= 330 && (clauseEnd || phrase.length >= 30)))) {
        finish(time)
      }
      if (from < 0) from = time
      if (gap > 0 && gap <= 450) pause = Math.max(140, Math.min(320, gap + 80))
      last = time
      if (keepWords) {
        const prior = words.at(-1)
        if (prior) prior.endMs = Math.min(time, prior.startMs + pause)
        words.push({ startMs: time, endMs: time + pause, text: word })
      }
    } else if (keepWords && words.length) words.at(-1)!.text += word
    phrase += word
  }
  if (from >= 0) finish(endMs)
  if (!lines.length) return fallback()
  lines[0].events = events
  return lines
}
// 每个 24 秒窗口两侧各带 1 秒上下文。SenseVoice 的 token 按绝对时间归属到唯一窗口。
function ownedTokens(result: z.infer<typeof localResult>, origin: number, start: number, end: number) {
  const { tokens, timestamps } = result
  if (!timestamps?.length || tokens?.length !== timestamps.length) return result
  const owned = timestamps
    .map((t, i) => ({ t, word: tokens[i] }))
    .filter(({ t }) => origin + t * 1000 >= start && origin + t * 1000 < end)
  if (!owned.length) return { text: '' }
  if (owned.length === tokens.length) return result
  return {
    ...result,
    text: owned
      .map((x) => x.word)
      .join('')
      .replaceAll('▁', ' ')
      .trim() + (result.text.match(/<\|[^|]*\|>/g) ?? []).join(''),
    tokens: owned.map((x) => x.word),
    timestamps: owned.map((x) => x.t),
  }
}
// 部分云端模型仅返回整段文本。只在两个真实重叠的音频片段之间消除重复前缀。
function appendCloud(out: Line[], line: Line, start: number, end: number) {
  if (line.endMs <= start || line.startMs >= end) return
  let text = line.text.trim()
  const previous = out.at(-1)
  if (previous && line.startMs < start && previous.endMs >= start) {
    for (let n = Math.min(64, previous.text.length, text.length); n >= 1; n--) {
      if (previous.text.endsWith(text.slice(0, n))) {
        text = text.slice(n).trim()
        break
      }
    }
  }
  if (text) out.push({ text, startMs: Math.max(start, line.startMs), endMs: Math.min(end, line.endMs) })
}
const cloudResult = z.object({
  text: z.string(),
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })).optional(),
})
type RemoteAudio = {
  url: string
  authorization: string
  cache: (dir: string, signal?: AbortSignal) => Promise<string>
}

export class Transcriber {
  constructor(
    private dir: string,
    private tools: SidecarManager,
    private model: ModelManager,
    private settings: MediaSettings,
    private request: (url: string, init?: RequestInit) => Promise<Response>,
    private agent?: AgentSettings,
  ) {}
  private async recognize(paths: string[], signal: AbortSignal) {
    const raw = await this.tools.run('sherpa-onnx', [
      '--sense-voice-model=' + join(this.model.folder, 'model.int8.onnx'),
      '--tokens=' + join(this.model.folder, 'tokens.txt'),
      '--sense-voice-language=auto', '--sense-voice-use-itn=true', '--num-threads=2', ...paths,
    ], 300000, signal)
    return [...raw.matchAll(/(?:^|\n)(\{\s*"[^\n]*?\})\s*\r?\n----/g)].map((m) => localResult.parse(JSON.parse(m[1])))
  }
  async calibrate(source: Source, spans: Segment[], signal: AbortSignal) {
    if (!(await this.model.status()).ready) return []
    const root = join(this.dir, 'asr-tmp')
    await mkdir(root, { recursive: true })
    const temp = await mkdtemp(join(root, 'cut-'))
    const input = sourceInput(source)
    try {
      const paths: string[] = []
      for (const [i, span] of spans.entries()) {
        const path = join(temp, i + '.wav')
        await this.tools.run('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(span.startMs / 1000),
          ...input.slice(0, -1), '-i', input.at(-1)!, '-t', String((span.endMs - span.startMs) / 1000),
          '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', path], 30000, signal)
        paths.push(path)
      }
      const results = await this.recognize(paths, signal)
      if (results.length !== spans.length) return []
      return results.map((result, i) => localLines(result, spans[i].startMs, spans[i].endMs, true))
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  async requireReady(engine: AsrEngine) {
    const { cloud, audio } = this.settings.read()
    if (engine === 'offline' && !(await this.model.status()).ready) throw new Error('请先下载离线模型')
    if (engine === 'cloud' && (!cloud.baseUrl || !cloud.model)) throw new Error('请先配置云端转写服务')
    if (engine !== 'audio') return
    if (audio.mode === 'custom') {
      if (!audio.endpoint.baseUrl || !audio.endpoint.model) throw new Error('请先保存独立语音大模型配置')
    } else if (!(await this.agent?.audioSelection())?.ready) {
      throw new Error('请选择有效且已授权的音频模型，或配置独立语音服务')
    }
  }
  async runChain(engines: AsrEngine[], run: (engine: AsrEngine) => Promise<Line[]>, signal: AbortSignal) {
    if (!engines.length) throw new Error('请在设置中启用至少一个语音转写引擎')
    const errors: string[] = []
    const labels = { offline: '内置离线模型 SenseVoice', cloud: '专用云端语音', audio: '大模型语音识别' }
    for (const engine of engines) {
      signal.throwIfAborted()
      try {
        const lines = await run(engine)
        signal.throwIfAborted()
        return { engine, lines, warning: errors.length ? errors.join('；') + '。已回退至' + labels[engine] : undefined }
      } catch (error) {
        signal.throwIfAborted()
        errors.push(labels[engine] + '：' + (error instanceof Error ? error.message : String(error)))
      }
    }
    throw new Error(errors.join('；'))
  }
  runRemote(
    remote: RemoteAudio,
    engine: AsrEngine,
    progress: (n: number) => void,
    signal: AbortSignal,
    onDuration: (duration: number) => void,
    denoise?: Denoise,
  ) {
    return this.withRemoteAudio(remote, signal, (audio, duration) => {
      onDuration(duration)
      return this.run(audio, duration, engine, progress, signal, denoise)
    })
  }
  async withRemoteAudio<T>(remote: RemoteAudio, signal: AbortSignal, run: (file: string, duration: number) => Promise<T>) {
    const root = join(this.dir, 'asr-tmp')
    await mkdir(root, { recursive: true })
    const temp = await mkdtemp(join(root, 'nas-')),
      audio = join(temp, 'audio.flac')
    const extract = (args: string[]) =>
      this.tools.run(
        'ffmpeg',
        ['-nostdin', '-v', 'error', '-y', ...args, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'flac', audio],
        24 * 3600 * 1000,
        signal,
      )
    try {
      try {
        await extract([
          '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
          '-rw_timeout', '60000000',
          '-headers', 'Authorization: ' + remote.authorization + '\r\n', '-i', remote.url,
        ])
      } catch (streamError) {
        signal.throwIfAborted()
        try {
          const cached = await remote.cache(temp, signal)
          await extract(['-i', cached])
          await rm(cached, { force: true })
        } catch (cacheError) {
          signal.throwIfAborted()
          throw new Error('远端流抽音失败：' + this.extractError(streamError, remote.authorization) +
            '；缓存回退失败：' + this.extractError(cacheError))
        }
      }
      const duration = Math.round(
        1000 *
          Number(
            (
              await this.tools.run(
                'ffprobe',
                ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', audio],
                60000,
                signal,
              )
            ).trim(),
          ),
      )
      if (!(duration > 0)) throw new Error('远端录像缺少可识别音轨')
      return await run(audio, duration)
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    }
  }
  private extractError(error: unknown, authorization?: string) {
    const child = error as { stderr?: string; signal?: string; message?: string }
    const detail = child.stderr?.trim() || (child.signal ? 'FFmpeg 读取超时或进程中止' : child.message || String(error))
    const text = authorization ? detail.replaceAll(authorization, '***') : detail
    return /matches no streams|does not contain any stream/i.test(text) ? '录像缺少音轨。' + text : text
  }
  async run(
    file: string,
    duration: number,
    engine: AsrEngine,
    progress: (n: number) => void,
    signal: AbortSignal,
    denoise?: Denoise,
  ) {
    await this.requireReady(engine)
    if (!(duration > 0)) {
      const seconds = await this.tools.run(
        'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
        60_000, signal,
      )
      duration = Math.round(Number(seconds.trim()) * 1000)
      if (!(duration > 0)) throw new Error('无法确定录像时长')
    }
    const config = this.settings.read()
    const independent = config.audio.mode === 'custom' ? config.audio.endpoint : null
    const audioKey = engine === 'audio' && independent ? this.settings.audioKey() : undefined
    const headers = engine === 'cloud' ? this.settings.auth('cloud') : {}
    const tempRoot = join(this.dir, 'asr-tmp')
    await mkdir(tempRoot, { recursive: true })
    const temp = await mkdtemp(join(tempRoot, 'run-')),
      block = join(temp, 'block.wav'),
      out: Line[] = []
    try {
      for (let offset = 0; offset < duration; offset += 24000) {
        signal.throwIfAborted()
        const before = out.length
        const start = Math.max(0, offset - 1000),
          end = Math.min(duration, offset + 24000)
        const readUntil = Math.min(duration, end + 1000)
        await this.tools.run(
          'ffmpeg',
          [
            '-nostdin',
            '-v',
            'error',
            '-y',
            '-ss',
            String(start / 1000),
            '-i',
            file,
            '-t',
            String((readUntil - start) / 1000),
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            ...(denoise?.enabled ? ['-af', denoiseFilter(denoise.thresholdDb)] : []),
            '-c:a',
            'pcm_s16le',
            block,
          ],
          120000,
          signal,
        )
        const pcm = pcmData(await readFile(block)),
          ranges = speech(pcm).filter((r) => start + r.b / 32 > offset && start + r.a / 32 < end)
        const paths: string[] = []
        for (const [i, r] of ranges.entries()) {
          const path = join(temp, 'speech-' + i + '.wav')
          paths.push(path)
          await writeFile(path, wavBytes(pcm.subarray(r.a, r.b)))
        }
        if (paths.length && engine === 'offline') {
          const results = await this.recognize(paths, signal)
          if (results.length !== ranges.length) throw new Error('离线引擎返回的语段数量不匹配')
          results.forEach((res, i) =>
            out.push(
              ...localLines(
                ownedTokens(res, start + ranges[i].a / 32, offset, end),
                start + Math.round(ranges[i].a / 32),
                Math.min(end, start + Math.round(ranges[i].b / 32)),
              ).map((line) => ({ ...line, startMs: Math.max(offset, line.startMs) })),
            ),
          )
        } else if (engine === 'audio') {
          for (const [i, path] of paths.entries()) {
            const wav = await readFile(path)
            if (!independent && !this.agent) throw new Error('pi 语音模型未就绪')
            const text = independent
              ? await independentAudio(
                  independent.baseUrl,
                  independent.model,
                  audioKey,
                  wav,
                  config.hotwords,
                  signal,
                )
              : await this.agent!.transcribe(wav, config.hotwords, signal)
            appendCloud(
              out,
              {
                text,
                startMs: start + Math.round(ranges[i].a / 32),
                endMs: start + Math.round(ranges[i].b / 32),
              },
              offset,
              end,
            )
          }
        } else if (engine === 'cloud') {
          for (const [i, path] of paths.entries()) {
            const data = new FormData()
            data.set(
              'file',
              new Blob([new Uint8Array(await readFile(path))], { type: 'audio/wav' }),
              'speech.wav',
            )
            data.set('model', config.cloud.model)
            data.set('response_format', config.cloud.model === 'whisper-1' ? 'verbose_json' : 'json')
            const response = await this.request(config.cloud.baseUrl + '/audio/transcriptions', {
              method: 'POST',
              body: data,
              headers,
              redirect: 'error',
              signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
            })
            if (!response.ok) throw new Error('云端转写 HTTP ' + response.status)
            const res = cloudResult.parse(await response.json()),
              a = start + Math.round(ranges[i].a / 32),
              b = start + Math.round(ranges[i].b / 32)
            if (res.segments?.length)
              for (const s of res.segments)
                appendCloud(
                  out,
                  {
                    text: s.text.trim(),
                    startMs: Math.max(a, a + Math.round(s.start * 1000)),
                    endMs: Math.min(b, a + Math.round(s.end * 1000)),
                  },
                  offset,
                  end,
                )
            else appendCloud(out, { startMs: a, endMs: b, text: res.text.trim() }, offset, end)
          }
        }
        // 识别窗口可能切在一句话中间，只有窗口交界且语音连续时才接回上一句。
        const previous = out[before - 1],
          following = out[before]
        if (
          previous &&
          following &&
          previous.text &&
          following.text &&
          previous.endMs === offset &&
          following.startMs - offset < (engine === 'offline' ? 320 : 800) &&
          following.endMs - previous.startMs <= (engine === 'offline' ? 12000 : 30000) &&
          !/[。！？!?.；;]$/.test(previous.text)
        ) {
          const space = /[a-z0-9]$/i.test(previous.text) && /^[a-z0-9]/i.test(following.text) ? ' ' : ''
          previous.text += space + following.text
          if (following.events) previous.events = [...new Set([...(previous.events ?? []), ...following.events])]
          previous.endMs = following.endMs
          out.splice(before, 1)
        }
        progress(Math.min(99, Math.round((end * 100) / duration)))
      }
      return out
        .map((c) => ({ ...c, text: correctText(c.text, config.hotwords) }))
        .filter((c) => (c.text || c.events?.length) && c.endMs > c.startMs)
        .sort((a, b) => a.startMs - b.startMs)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
}
