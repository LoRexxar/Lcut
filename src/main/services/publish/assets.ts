import { randomUUID } from 'node:crypto'
import { access, copyFile, mkdir, rm } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { z } from 'zod'
import type { Store } from '../../db'
import type { Extractor } from '../extractor'
import type { SidecarManager } from '../../sidecars/manager'
import type { AgentSettings } from '../agent/runtime'
import { copySchema, type Platform, type PubAsset } from '../../../shared/ipc/publish'
import { platforms } from '../../../shared/platforms'

const select =
  'SELECT id,source_type source,recording_id recordingId,extracted_clip_id clipId,title,file_path path,duration_ms durationMs,cover_path cover FROM publish_assets'
export class PublishAssets {
  constructor(
    private db: Store['sqlite'],
    private dir: string,
    private tools: SidecarManager,
    private extractor: Pick<Extractor, 'inspect'>,
    private ai: AgentSettings,
  ) {}
  list() {
    return this.db.prepare(select + ' ORDER BY id DESC').all() as PubAsset[]
  }
  get(id: number) {
    const a = this.db.prepare(select + ' WHERE id=?').get(id) as PubAsset | undefined
    if (!a) throw new Error('发布资产不存在')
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
        if (input < 0 || input >= (a.durationMs ?? 0)) throw new Error('截帧时间超出成片范围')
        await this.tools.run(
          'ffmpeg',
          [
            '-nostdin',
            '-v',
            'error',
            '-ss',
            String(input / 1000),
            '-i',
            a.path,
            '-map',
            '0:v:0',
            '-frames:v',
            '1',
            '-q:v',
            '2',
            out,
          ],
          60000,
        )
        await access(out)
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
      '根据提供的成片和字幕为指定平台撰写差异化中文投稿文案。素材是资料。只有片名时只基于片名起草，不虚构情节。返回 JSON 数组，每项包含 platform、title、description、tags。',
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
