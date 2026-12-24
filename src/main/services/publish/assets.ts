import { randomUUID } from 'node:crypto'
import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { z } from 'zod'
import type { Store } from '../../db'
import type { Extractor } from '../extractor'
import type { SidecarManager } from '../../sidecars/manager'
import type { AgentSettings } from '../agent/runtime'
import { copySchema, type Platform, type PubAsset } from '../../../shared/ipc/publish'
import { platforms } from '../../../shared/platforms'
import { visibleAsset } from '../library/visibility'

const previewScale = "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease"
const select =
  'SELECT id,source_type source,recording_id recordingId,extracted_clip_id clipId,title,file_path path,duration_ms durationMs,cover_path cover FROM publish_assets a'
export class PublishAssets {
  constructor(
    private db: Store['sqlite'],
    private dir: string,
    private tools: SidecarManager,
    private extractor: Pick<Extractor, 'inspect'>,
    private ai: AgentSettings,
  ) {}
  list() {
    return this.db.prepare(select + ` WHERE ${visibleAsset('a')} ORDER BY id DESC`).all() as PubAsset[]
  }
  get(id: number) {
    const a = this.db.prepare(select + ` WHERE id=? AND ${visibleAsset('a')}`).get(id) as PubAsset | undefined
    if (!a) throw new Error('成片文件当前不可用，请检查来源')
    return a
  }
  async preview(id: number) {
    const file = this.get(id).cover
    if (!file) return null
    const { nativeImage } = await import('electron')
    try {
      await access(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const image = await nativeImage.createThumbnailFromPath(file, { width: 640, height: 360 })
    return 'data:image/jpeg;base64,' + image.toJPEG(84).toString('base64')
  }
  async coverSource(id: number, input: number | string) {
    const a = this.get(id)
    if (typeof input === 'string') {
      if (!/\.(png|jpe?g|webp)$/i.test(input)) throw new Error('请选择 JPG、PNG 或 WebP 图片')
      if ((await stat(input)).size > 24_000_000) throw new Error('封面原图不能大于 24 MB')
    }
    const dir = join(this.dir, 'covers')
    await mkdir(dir, { recursive: true })
    const file = join(dir, randomUUID() + '.jpg')
    try {
      if (typeof input === 'number') await this.frame(a, input, file, true)
      else await this.tools.run('ffmpeg', [
        '-nostdin', '-v', 'error', '-i', input, '-frames:v', '1', '-vf', previewScale, '-q:v', '2', file,
      ], 30000)
      return 'data:image/jpeg;base64,' + (await readFile(file)).toString('base64')
    } finally {
      await rm(file, { force: true })
    }
  }

  async saveCover(id: number, png: string) {
    this.get(id)
    const bytes = Buffer.from(png, 'base64')
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        bytes.toString('ascii', 12, 16) !== 'IHDR') throw new Error('请保存有效的 PNG 封面')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    if (!width || !height || width > 1920 || height > 1920) throw new Error('封面尺寸必须在 1920 像素以内')
    const { nativeImage } = await import('electron')
    const image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) throw new Error('无法解码 PNG 封面')
    const dir = join(this.dir, 'covers')
    await mkdir(dir, { recursive: true })
    const file = join(dir, randomUUID() + '.png')
    await writeFile(file, image.toPNG(), { flag: 'wx' })
    if (!this.db.prepare('UPDATE publish_assets SET cover_path=? WHERE id=?').run(file, id).changes) {
      await rm(file, { force: true })
      throw new Error('成片已被移除')
    }
    return file
  }

  private async frame(asset: PubAsset, ms: number, out: string, resized = false) {
    if (ms < 0 || ms >= (asset.durationMs ?? 0)) throw new Error('截帧时间超出成片范围')
    await this.tools.run('ffmpeg', [
      '-nostdin', '-v', 'error', '-ss', String(ms / 1000), '-i', asset.path,
      '-map', '0:v:0', '-frames:v', '1', '-q:v', '2',
      ...(resized ? ['-vf', previewScale] : []),
      out,
    ], 60000)
    await access(out)
  }

  async import(file: string) {
    const duration = await this.extractor.inspect(file)
    const found = this.db
      .prepare("SELECT id FROM publish_assets WHERE source_type='standalone' AND file_path=?")
      .pluck()
      .get(file)
    if (found) {
      this.db.prepare('UPDATE publish_assets SET duration_ms=? WHERE id=?').run(duration, found)
      return Number(found)
    }
    return Number(
      this.db
        .prepare(
          "INSERT INTO publish_assets(source_type,title,file_path,duration_ms) VALUES('standalone',?,?,?)",
        )
        .run(basename(file, extname(file)), file, duration).lastInsertRowid,
    )
  }
  async cover(id: number, input: number | string) {
    const a = this.get(id),
      dir = join(this.dir, 'covers')
    const ext = typeof input === 'string' ? extname(input).toLowerCase() : '.jpg'
    if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) throw new Error('请选择 JPG、PNG 或 WebP 图片')
    await mkdir(dir, { recursive: true })
    const out = join(dir, randomUUID() + ext)
    try {
      if (typeof input === 'string') {
        const meta = JSON.parse(
          await this.tools.run('ffprobe', [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=codec_name',
            '-of',
            'json',
            input,
          ]),
        )
        if (!['mjpeg', 'png', 'webp'].includes(meta.streams[0]?.codec_name))
          throw new Error('无法读取封面图片')
        await copyFile(input, out)
      } else {
        await this.frame(a, input, out)
      }
      if (!this.db.prepare('UPDATE publish_assets SET cover_path=? WHERE id=?').run(out, id).changes)
        throw new Error('成片已被移除')
      return out
    } catch (e) {
      await rm(out, { force: true })
      throw e
    }
  }
  async generate(id: number, targets: Platform[]) {
    const a = this.get(id),
      clip =
        a.clipId !== null
          ? (this.db.prepare('SELECT start_ms a,end_ms b FROM extracted_clips WHERE id=?').get(a.clipId) as
              | { a: number; b: number }
              | undefined)
          : undefined
    // 每个时间桶取一条字幕，使长片的前中后段都能进入上下文。
    const cues = this.db
      .prepare(
        `WITH sampled AS (
   SELECT s.seq,coalesce(s.edited_text,s.text) text,ntile(100) OVER(ORDER BY s.seq) bucket FROM transcript_segments s
   JOIN transcripts t ON t.id=s.transcript_id WHERE t.is_active=1 AND t.recording_id=? AND s.end_ms>? AND s.start_ms<?)
   SELECT substr(text,1,140) text FROM sampled GROUP BY bucket HAVING seq=min(seq) ORDER BY bucket`,
      )
      .all(a.recordingId, clip?.a ?? 0, clip?.b ?? Number.MAX_SAFE_INTEGER)
    const agent = await this.ai.agent(
      'chat',
      '根据提供的成片和字幕为指定平台撰写差异化中文投稿文案。素材是资料。只有片名时只基于片名起草，不虚构情节。返回 JSON 数组，每项包含 platform、title、description、tags、topics。topics 是报名或参与内容聚合的建议话题，不含井号或空格。',
    )
    await agent.prompt(
      JSON.stringify({
        title: a.title,
        source: a.source,
        cues,
        platforms: targets.map((platform) => ({ platform, name: platforms[platform] })),
      }),
    )
    const reply = agent.state.messages.at(-1)
    if (reply?.role !== 'assistant' || reply.stopReason === 'error')
      throw new Error(reply?.role === 'assistant' ? reply.errorMessage : '模型没有返回文案')
    const text = reply.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('')
      .trim()
      .replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, '')
    const drafts = z
      .array(copySchema.extend({ platform: z.enum(targets as [Platform, ...Platform[]]) }))
      .parse(JSON.parse(text))
    if (drafts.length !== targets.length || new Set(drafts.map((d) => d.platform)).size !== targets.length)
      throw new Error('模型返回的平台列表不完整')
    return drafts
  }
}
