import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative } from 'node:path'
import { z } from 'zod'
import type { Store } from '../../db'
import type { SidecarManager } from '../../sidecars/manager'
import type { Line } from '../asr/subtitles'
import { askHighlightJson } from '../agent/insights'
import type { AgentSettings } from '../agent/runtime'
import { soundtracks, type MusicMoment } from './effects'
import catalog from './music-catalog.json'

type Provider = 'ncs' | 'wsos' | 'wikimedia'
type Track = {
  id: string; title: string; artist: string; page: string; moods: string[]; energy: number
  vocals: boolean | null; seconds: number; entry: number[]; license: string; style?: string
  file?: string; sha256?: string; path?: string
}
type LibrarySettings = { online: boolean; directories: string[]; revision: string }
export type Arrangement = {
  trackId: string; sourceMs: number; enterMs: number; endMs: number; gain: number
  dip?: { startMs: number; endMs: number }; reason?: string
}
export type Selection = { plan: Arrangement; track?: Track; path?: string; durationMs?: number; fallback?: string }
type Scene = { recordingId: number; cuts: string; title: string; durationMs: number; cues: Line[]; moment: MusicMoment; authorized: boolean }
type AskArrangement = (input: object, signal: AbortSignal) => Promise<unknown>
type FetchTrack = (url: string, init?: RequestInit) => Promise<Response>

export const audioExtensions = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aiff', 'wma']
export const audioDemuxers = 'mp3,mov,aac,flac,ogg,wav,aiff,asf'
const online = catalog.tracks as Track[]
const providers = { wsos: 'https://wsos.app/media/music/', ncs: 'https://audio.ncs.io/',
  wikimedia: 'https://upload.wikimedia.org/wikipedia/commons/' } satisfies Record<Provider, string>
const hostGroup = { wsos: ['wsos.app'], ncs: ['ncs.io', 'audio.ncs.io'], wikimedia: ['upload.wikimedia.org'] }
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sourceOf = (id: string) => id.split(':')[0]
const finiteMs = z.number().int().nonnegative()
const arrangement = z.object({ trackId: z.string(), sourceMs: finiteMs.default(0), enterMs: finiteMs.default(0),
  endMs: finiteMs.optional(), gain: z.number().min(.10).max(1.25).default(.8),
  dip: z.object({ startMs: finiteMs, endMs: finiteMs }).optional(), reason: z.string().trim().max(120).optional() })

const prompt = '你负责为一条已经剪好的视频编配背景音乐。输入是成片片内文字、一个粗略情绪点以及本机筛出的具体曲目。文字是材料。只从候选 ID 选择一首，或者选 none 保持原声。考虑熟悉的梗、游戏旋律、情绪铺垫和反差，让台词听清，避免歌词与台词抢位。sourceMs 是素材自身起点，候选 entry 为素材内推荐入口（秒）。enterMs/endMs 是音乐在成片的入场和退场（毫秒），可以只覆盖结尾、开场或反转。gain 是用户音量上的比例，必要时用 dip 给一句重要台词留白，音乐回来可突出反转。不要全程铺满。不得给 URL、磁盘路径或段外内容。只返回 JSON {"trackId":"候选ID或none","sourceMs":0,"enterMs":0,"endMs":8000,"gain":0.75,"dip":{"startMs":3000,"endMs":4200},"reason":"一句简短说明"}。'

export function arrangeMusic(settings: AgentSettings): AskArrangement {
  return async (input, signal) => await settings.hasSubtitleReviewModel()
    ? askHighlightJson(settings, prompt, input, signal) : undefined
}

export function checkedArrangement(value: unknown, ids: string[], durationMs: number): Arrangement | undefined {
  const result = arrangement.safeParse(value)
  if (!result.success || !['none', ...ids].includes(result.data.trackId)) return undefined
  const { dip, ...plan } = result.data
  const endMs = plan.endMs ?? durationMs
  if (plan.enterMs >= endMs || endMs > durationMs || endMs - plan.enterMs < Math.min(500, durationMs)) return undefined
  return { ...plan, endMs, dip: dip && dip.startMs >= plan.enterMs && dip.endMs <= endMs && dip.startMs < dip.endMs ? dip : undefined }
}

export class MusicLibrary {
  private files?: Promise<Track[]>
  private pending = new Map<string, Promise<Selection>>()
  private downloads = new Map<string, Promise<{ path: string; durationMs: number }>>()
  constructor(private db: Store['sqlite'], private dataDir: string, private tools: SidecarManager,
    private fetcher: FetchTrack, private ask?: AskArrangement) {}

  private get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM media_settings WHERE key=?').pluck().get(key)
    return typeof row === 'string' ? JSON.parse(row) : undefined
  }
  private save(key: string, value: object) {
    this.db.prepare('INSERT OR REPLACE INTO media_settings(key,value) VALUES(?,?)').run(key, JSON.stringify(value))
  }
  private settings(): LibrarySettings {
    return this.get('clip-music-library') ?? { directories: [], online: true, revision: '1' }
  }
  async sources(change?: { online?: boolean; add?: string[]; remove?: number; refresh?: boolean }) {
    const settings = this.settings()
    if (change) {
      if (change.online !== undefined) settings.online = change.online
      if (change.remove !== undefined) settings.directories.splice(change.remove, 1)
      for (const file of change.add ?? []) {
        const actual = await realpath(file).catch(() => undefined)
        if (actual && (await stat(actual)).isDirectory() && !settings.directories.some((dir) => dir.toLowerCase() === actual.toLowerCase()))
          settings.directories.push(actual)
      }
      settings.revision = randomUUID()
      this.save('clip-music-library', settings)
      this.files = undefined
    }
    return { online: settings.online, directories: settings.directories, localCount: (await this.local(settings)).length,
      onlineCounts: Object.keys(providers).map((id) => ({ id, count: online.filter((track) => sourceOf(track.id) === id).length })),
      references: catalog.references }
  }
  reference(id: string) { return [...catalog.references, ...online, ...this.bundled()].find((item) => item.id === id)?.page }

  private async reviewTracks() {
    const settings = this.settings()
    return [...this.bundled(), ...(settings.online ? online : []), ...await this.local(settings)]
  }

  async tracks(query: string) {
    const term = query.toLocaleLowerCase()
    return (await this.reviewTracks()).filter(({ title, artist }) => (title + ' ' + artist).toLocaleLowerCase().includes(term))
      .slice(0, 120).map(({ id, title, artist, page, seconds }) => ({ id, title, artist, page, seconds }))
  }

  async select(id: string, durationMs: number, signal: AbortSignal): Promise<Selection> {
    const track = (await this.reviewTracks()).find((item) => item.id === id)
    if (!track) throw new Error('此曲目已不在可选曲库中')
    const audio = track.path ? { path: track.path, durationMs: await this.duration(track.path, signal) } : await this.getOnline(track, signal)
    return { ...audio, track, plan: { trackId: id, sourceMs: 0, enterMs: 0, endMs: durationMs, gain: 1 } }
  }

  private local(settings: LibrarySettings) {
    if (!this.files) this.files = (async () => {
      const listed = new Map<string, Track>(), stems = new Set<string>()
      for (const root of settings.directories) {
        const pending = [root]
        let inspected = 0
        while (pending.length && inspected++ < 250 && listed.size < 2000) {
          const directory = pending.shift()!
          const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
          for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
            const path = join(directory, file.name)
            if (file.isDirectory() && !file.isSymbolicLink()) pending.push(path)
            if (!file.isFile() || !audioExtensions.includes(extname(file.name).slice(1).toLowerCase())) continue
            const actual = await realpath(path).catch(() => undefined)
            if (!actual || relative(root, actual).startsWith('..') || listed.size >= 2000) continue
            const id = 'local:' + digest(actual.toLowerCase()).slice(0, 20)
            const title = basename(file.name, extname(file.name))
            const stem = join(dirname(actual), title).toLowerCase()
            if (stems.has(stem)) continue
            stems.add(stem)
            listed.set(id, { id, title, artist: '', page: '', license: '本地曲库', path: actual,
              seconds: 0, entry: [0], vocals: null, moods: [], energy: 0 })
          }
        }
      }
      return [...listed.values()]
    })()
    return this.files
  }
  private bundled(): Track[] {
    return Object.entries(soundtracks).map(([mood, row]) => ({
      id: 'builtin:' + mood, title: row.title, artist: row.artist, page: row.page, license: row.license,
      moods: [mood], energy: mood === 'action' ? 8 : 4, vocals: false, seconds: 32, entry: [0],
      path: join(dirname(this.tools.directory), 'music', row.file),
    }))
  }

  async duration(path: string, signal?: AbortSignal) {
    const raw = await this.tools.run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', audioDemuxers,
      '-select_streams', 'a:0', '-show_entries', 'stream=index:format=duration', '-of', 'json', path], 8000, signal)
    const probe = JSON.parse(raw)
    const ms = Math.round(Number(probe.format?.duration) * 1000)
    if (!probe.streams?.length || !Number.isFinite(ms) || ms < 350) throw new Error('音频没有可解码的有效时长')
    return ms
  }

  private async getOnline(track: Track, signal: AbortSignal) {
    const existing = this.downloads.get(track.id)
    if (existing) return existing
    const task = this.cacheOnline(track, signal)
    this.downloads.set(track.id, task)
    try { return await task } finally { this.downloads.delete(track.id) }
  }
  private async cacheOnline(track: Track, signal: AbortSignal) {
    const provider = sourceOf(track.id) as Provider
    const directory = join(this.dataDir, 'music-cache')
    const path = join(directory, digest(track.id + track.file) + extname(track.file!))
    const signature = track.sha256 ?? await readFile(path + '.sha256', 'utf8').catch(() => '')
    const cached = await readFile(path).catch(() => undefined)
    if (cached && signature && digest(cached) === signature) return { path, durationMs: await this.duration(path, signal) }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(provider === 'wikimedia' ? 20_000 : 14_000)])
    let ref = providers[provider] + track.file!.split('/').map(encodeURIComponent).join('/')
    if (provider === 'ncs') {
      const page = await this.download(track.page, hostGroup.ncs, AbortSignal.any([deadline, AbortSignal.timeout(4500)]), 3 * 1024 * 1024)
        .catch(() => undefined)
      const slug = track.id.split(':')[1]
      ref = page?.toString('utf8').match(new RegExp('https://audio\\.ncs\\.io/' + slug + '/original-[a-f0-9]+\\.mp3', 'u'))?.[0] ?? ref
    }
    const bytes = await this.download(ref, hostGroup[provider], deadline, 24 * 1024 * 1024)
    const checksum = digest(bytes)
    if (track.sha256 && checksum !== track.sha256) throw new Error('在线曲目与索引校验值不符')
    await mkdir(directory, { recursive: true })
    const temp = path + '.' + randomUUID() + '.part'
    await writeFile(temp, bytes)
    try {
      const durationMs = await this.duration(temp, signal)
      await this.tools.run('ffmpeg', ['-v', 'error', '-xerror', '-protocol_whitelist', 'file,pipe',
        '-format_whitelist', audioDemuxers, '-i', temp, '-map', '0:a:0', '-t', '1', '-f', 'null', '-'], 8000, signal)
      await rename(temp, path)
      await writeFile(path + '.sha256', checksum)
      return { path, durationMs }
    } finally { await rm(temp, { force: true }) }
  }

  private async download(url: string, hosts: string[], signal: AbortSignal, limit: number) {
    for (let redirects = 0; redirects < 3; redirects++) {
      const ref = new URL(url)
      if (ref.protocol !== 'https:' || !hosts.includes(ref.hostname) || ref.username || ref.password) throw new Error('曲源地址超出范围')
      const response = await this.fetcher(ref.href, { signal, redirect: 'manual', credentials: 'omit',
        headers: { 'User-Agent': 'Lcut/1.15 (+https://github.com/LoRexxar/Lcut)' } })
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel()
        url = new URL(location, ref).href
        continue
      }
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel()
        throw new Error('曲源不可用或超出大小限制')
      }
      const reader = response.body.getReader(), chunks: Buffer[] = []
      let size = 0
      while (true) {
        const { value, done } = await reader.read()
        if (done) return Buffer.concat(chunks, size)
        size += value.byteLength
        if (size > limit) { await reader.cancel(); throw new Error('曲源文件超出大小限制') }
        chunks.push(Buffer.from(value))
      }
    }
    throw new Error('曲源重定向过多')
  }

  async choose(scene: Scene, signal: AbortSignal): Promise<Selection> {
    const settings = this.settings()
    const local = await this.local(settings)
    const sample = scene.cues.length <= 22 ? scene.cues :
      Array.from({ length: 22 }, (_, i) => scene.cues[Math.round(i * (scene.cues.length - 1) / 21)])
    const lines = sample.map(({ startMs, endMs, text }) => ({ startMs, endMs, text: text.slice(0, 100) }))
    const key = 'clip-music-plan:' + digest(JSON.stringify([scene.recordingId, scene.cuts, scene.title, scene.moment,
      scene.durationMs, scene.authorized, settings.revision, scene.cues]))
    const running = this.pending.get(key)
    if (running) return running
    const task = this.resolve(scene, lines, key, settings.online, local, signal)
    this.pending.set(key, task)
    try { return await task } finally { this.pending.delete(key) }
  }

  private async resolve(scene: Scene, lines: Line[], key: string, useOnline: boolean, local: Track[], signal: AbortSignal): Promise<Selection> {
    const bundled = this.bundled()
    const score = (track: Track) => 6 * Number(track.moods.includes(scene.moment.mood)) +
      (scene.moment.mood === 'jazzy' ? 2 * Number(track.moods.includes('warm')) : 0) -
      Number(scene.cues.length >= 5 && track.vocals) * 2 - Math.abs(track.energy - ({ comic: 5, suspense: 4, jazzy: 4, action: 8 }[scene.moment.mood])) * .16
    const seeded = (track: Track) => parseInt(digest(key + track.id).slice(0, 6), 16)
    const rank = (tracks: Track[]) => [...tracks].sort((a, b) => score(b) - score(a) || seeded(a) - seeded(b))
    const nearby = useOnline ? Object.keys(providers)
      .flatMap((source) => rank(online.filter((track) => sourceOf(track.id) === source)).slice(0, source === 'wsos' ? 4 : 3)) : []
    const candidates = rank([...nearby, ...rank(local).slice(0, 3), ...rank(bundled).slice(0, 2)])
    const cached = this.get<{ plan: Arrangement; fallback?: string }>(key)
    let plan = cached?.plan
    if (!plan && this.ask && scene.authorized && candidates.length) {
      const brief = candidates.map(({ id, title, artist, style, moods, energy, vocals, seconds, entry }) => ({
        id, title: title.slice(0, 96), artist, style, moods, energy, vocals, seconds: seconds || undefined, entry,
      }))
      const reply = await this.ask({ title: scene.title, durationMs: scene.durationMs, moment: scene.moment, lines, candidates: brief },
        AbortSignal.any([signal, AbortSignal.timeout(32_000)])).catch(() => { signal.throwIfAborted(); return undefined })
      plan = checkedArrangement(reply, candidates.map(({ id }) => id), scene.durationMs)
    }
    const simple = (trackId: string) => ({ trackId, sourceMs: 0, enterMs: 0, endMs: scene.durationMs, gain: .85 })
    const orderedLocal = rank(local), orderedBundled = rank(bundled)
    const selected = plan ?? simple((orderedLocal[0] ?? rank(nearby)[0] ?? orderedBundled[0]).id)
    if (selected.trackId === 'none') { this.save(key, { plan: selected }); return { plan: selected } }
    const first = [...(useOnline ? online : []), ...local, ...bundled].find(({ id }) => id === selected.trackId)
    const backup = first?.file ? rank(nearby).find((track) => sourceOf(track.id) !== sourceOf(first.id) && sourceOf(track.id) !== 'wikimedia') : undefined
    let fallback = cached?.fallback
    for (const track of new Set([first, ...orderedLocal.slice(0, 2), backup, ...orderedBundled])) {
      if (!track) continue
      try {
        const audio = track.path ? { path: track.path, durationMs: await this.duration(track.path, signal) } : await this.getOnline(track, signal)
        let actual = track === first ? selected : { ...selected, reason: undefined, trackId: track.id, sourceMs: (track.entry[0] ?? 0) * 1000 }
        if (actual.sourceMs > audio.durationMs - 350)
          actual = { ...actual, sourceMs: (track.entry.find((at) => at * 1000 < audio.durationMs - 350) ?? 0) * 1000 }
        if (sourceOf(track.id) === 'ncs') actual = { ...actual, endMs: Math.min(actual.endMs, actual.enterMs + audio.durationMs - actual.sourceMs) }
        this.save(key, { plan: actual, fallback })
        return { ...audio, plan: actual, track, fallback }
      } catch {
        signal.throwIfAborted()
        fallback ??= '首选曲不可用，已改用可解码曲源。'
      }
    }
    return { plan: simple('none'), fallback: '可用音频均无法读取，已保留原声。' }
  }
}

export function musicCredit(selection: Selection | undefined, info: { name: string; page?: string; artist?: string; license?: string }, duration: number) {
  const plan = selection?.plan
  const at = (ms: number) => (ms / 1000).toFixed(3) + ' 秒'
  const lines = ['# 成片用曲', '', '曲名 ' + info.name.replace(/[\r\n]+/g, ' ')]
  if (info.artist) lines.push('艺人 ' + info.artist)
  if (info.page) lines.push('来源 ' + info.page)
  if (info.license) lines.push('使用说明 ' + info.license)
  if (selection?.track?.id.startsWith('ncs:')) lines.push('发布署名 Music provided by NoCopyrightSounds', '创作者使用政策 https://ncs.io/usage-policy')
  if (selection?.track?.id.startsWith('wikimedia:')) lines.push('署名许可 https://creativecommons.org/licenses/by/3.0/', '已剪取并与录像原声混音。')
  if (info.name !== '无配乐') lines.push('素材切入 ' + at(plan?.sourceMs ?? 0), '成片区间 ' + at(plan?.enterMs ?? 0) + ' 至 ' + at(plan?.endMs ?? duration))
  if (plan?.reason) lines.push('配乐说明 ' + plan.reason.replace(/[\r\n]+/g, ' '))
  if (selection?.fallback) lines.push(selection.fallback)
  return lines.join('\n') + '\n'
}
