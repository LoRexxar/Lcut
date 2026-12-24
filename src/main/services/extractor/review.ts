import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import type { Store } from '../../db'
import { activeDuration, segmentsOf, withBounds, type Interval, type ManagedClip, type ReviewedMusic, type SavedCaptions } from '../../../shared/ipc/clips'
import type { Params } from '../../../shared/ipc/media'
import type { Source } from '../source'
import { parseSubtitles } from '../asr/subtitles'
import { Extractor, type LockedMusic } from './index'
import { visibleAsset, visibleDraft, visibleRecording } from '../library/visibility'

type DraftRow = Omit<ManagedClip, 'music' | 'range' | 'hasCaptions'> & {
  rangeJson: string; captionJson: string | null; musicJson: string | null
}
const rows = `SELECT d.id,d.recording_id recordingId,d.asset_id assetId,r.title recordingTitle,
  d.range_json rangeJson,d.caption_json captionJson,d.music_json musicJson,d.updated_at updatedAt
  FROM clip_drafts d LEFT JOIN recordings r ON r.id=d.recording_id`

export class ClipReview {
  private pending = new Map<number, { choice: string; music?: LockedMusic }>()

  constructor(private db: Store['sqlite'], private extractor: Extractor, private source: (id: number) => Promise<Source | null>) {}

  private row(id: number) {
    const row = this.db.prepare(rows + ` WHERE d.id=? AND ${visibleDraft('d')}`).get(id) as DraftRow | undefined
    if (!row) throw new Error('审阅素材当前不可用，恢复文件或取消排除后可继续编辑')
    return { ...row, range: JSON.parse(row.rangeJson) as Interval,
      captions: row.captionJson ? JSON.parse(row.captionJson) as SavedCaptions : null,
      music: row.musicJson ? JSON.parse(row.musicJson) as LockedMusic : undefined }
  }

  private musicCard(music?: LockedMusic): ReviewedMusic | null {
    if (!music) return null
    const { mix, name, artist, page, trackId, selection } = music
    const plan = mix.arrangement!
    return { trackId, name, artist, page, trackMs: mix.trackMs!, sourceMs: plan.sourceMs, enterMs: plan.enterMs,
      endMs: plan.endMs, volume: mix.volume, fadeInMs: mix.fadeInMs ?? 500, fadeOutMs: mix.fadeOutMs ?? 600,
      duck: mix.duck, reason: plan.reason, notice: selection?.fallback }
  }

  private card(row: DraftRow): ManagedClip {
    const { id, recordingId, assetId, recordingTitle, updatedAt, rangeJson, captionJson, musicJson } = row
    return { id, recordingId, assetId, recordingTitle, updatedAt, range: JSON.parse(rangeJson), hasCaptions: !!captionJson,
      music: this.musicCard(musicJson ? JSON.parse(musicJson) : undefined) }
  }

  list(recordingId?: number) {
    return (this.db.prepare(rows + ` WHERE (? IS NULL OR d.recording_id=?) AND ${visibleDraft('d')} ORDER BY d.updated_at DESC,d.id DESC`)
      .all(recordingId ?? null, recordingId ?? null) as DraftRow[]).map((row) => this.card(row))
  }

  async create(input: Params<'clipDraftSave'>) {
    let recordingId: number | null, assetId: number | null = null, range: Interval
    if ('favoriteId' in input) {
      const favorite = this.extractor.favorites().find(({ id }) => id === input.favoriteId)
      if (!favorite) throw new Error('收藏不存在')
      const { startMs, endMs, title, segments } = favorite
      recordingId = favorite.recordingId
      range = { startMs, endMs, title, segments }
    } else if ('assetId' in input) {
      const asset = this.db.prepare(`SELECT a.recording_id recordingId,a.duration_ms durationMs,a.title,a.source_type source,
        c.segments_json segments FROM publish_assets a LEFT JOIN extracted_clips c ON c.id=a.extracted_clip_id WHERE a.id=? AND ${visibleAsset('a')}`)
        .get(input.assetId) as { recordingId: number | null; durationMs: number; title: string; source: string; segments: string | null } | undefined
      if (!asset) throw new Error('成片不存在')
      recordingId = asset.recordingId
      if (asset.source === 'extracted_clip' && asset.segments && recordingId && await this.source(recordingId))
        range = withBounds({ title: asset.title, segments: JSON.parse(asset.segments) }, 0, asset.durationMs)
      else {
        assetId = input.assetId
        range = { title: asset.title, startMs: 0, endMs: asset.durationMs }
      }
    } else {
      recordingId = input.recordingId
      if (!this.db.prepare(`SELECT 1 WHERE ${visibleRecording('?')}`).get(recordingId))
        throw new Error('原片没有可用来源，请检查目录和排除规则')
      range = input.range
    }
    const duration = assetId ? this.extractor.playbackAsset(assetId)?.durationMs : this.extractor.recording(recordingId!).durationMs
    if (!duration || range.endMs > duration || activeDuration(range) <= 0) throw new Error('片段区间超出可编辑素材')
    const rangeJson = JSON.stringify({ ...range, segments: segmentsOf(range) })
    const existing = this.db.prepare('SELECT id FROM clip_drafts WHERE recording_id IS ? AND asset_id IS ? AND range_json=?')
      .pluck().get(recordingId, assetId, rangeJson)
    const id = Number(existing ?? this.db.prepare('INSERT INTO clip_drafts(recording_id,asset_id,range_json) VALUES(?,?,?)')
      .run(recordingId, assetId, rangeJson).lastInsertRowid)
    return this.card(this.row(id))
  }

  get(id: number) { return this.card(this.row(id)) }

  async captions(id: number, polish = false) {
    const row = this.row(id)
    if (row.assetId) {
      const asset = this.extractor.playbackAsset(row.assetId)
      let baseline: SavedCaptions['cues'] = []
      if (asset) {
        const file = asset.path.slice(0, -extname(asset.path).length) + '.srt'
        const size = await stat(file).catch(() => undefined)
        if (size && size.size < 4 * 1024 * 1024) {
          baseline = await readFile(file, 'utf8').then(parseSubtitles).catch(() => [])
          baseline = baseline.filter((line) => line.endMs <= activeDuration(row.range))
        }
      }
      return { baseline, original: baseline, saved: row.captions, state: 'original' as const }
    }
    const result = await this.extractor.captionDraft(row.recordingId!, row.range, polish, AbortSignal.timeout(90_000), true)
    return { original: result.original, baseline: result.cues, state: result.state, saved: row.captions }
  }

  saveCaptions(id: number, captions: SavedCaptions) {
    const row = this.row(id)
    const duration = activeDuration(row.range)
    const cues = [...captions.cues].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
    if (cues.some((line) => line.endMs > duration || line.endMs <= line.startMs))
      throw new Error('请让每条字幕的起止时间位于成片范围内')
    let at = 0
    const boundaries = segmentsOf(row.range).slice(0, -1).map((part) => at += part.endMs - part.startMs)
    if (cues.some((line) => boundaries.some((bound) => line.startMs < bound && line.endMs > bound)))
      throw new Error('一条字幕不能跨越跳剪点，请先拆分')
    if (captions.burn && !cues.length) throw new Error('没有可烧录的字幕')
    this.db.prepare('UPDATE clip_drafts SET caption_json=?,updated_at=? WHERE id=?')
      .run(JSON.stringify({ ...captions, cues }), Date.now(), id)
    return this.get(id)
  }

  savedCaptions(id: number) {
    const { captions } = this.row(id)
    if (!captions?.cues.length) throw new Error('请先保存至少一条字幕')
    return captions.cues
  }

  async pickMusic(id: number, track: string | number) {
    const row = this.row(id)
    const cues = track === 'auto' ? row.captions?.cues ?? (await this.captions(id)).baseline : []
    const result = await this.extractor.prepareReviewMusic(id, row.range, cues, track, AbortSignal.timeout(55_000))
    const choice = randomUUID()
    this.pending.delete(id)
    this.pending.set(id, { choice, music: result })
    if (this.pending.size > 20) this.pending.delete(this.pending.keys().next().value!)
    return { choice, music: this.musicCard(result) }
  }

  private async selected({ id, choice, options }: Params<'clipDraftSaveMusic'>) {
    const row = this.row(id)
    if (choice === 'none') return
    const pending = this.pending.get(id)
    if (choice !== 'saved' && pending?.choice !== choice) throw new Error('本次选曲已变化，请重新选择')
    const music = choice === 'saved' ? row.music : pending?.music
    if (!music) return
    await this.extractor.checkLockedMusic(music)
    const { sourceMs, enterMs, endMs, volume, duck, fadeInMs, fadeOutMs } = options
    if (sourceMs >= music.mix.trackMs! || enterMs >= endMs || endMs > activeDuration(row.range))
      throw new Error('音乐起点或成片入退场超出可用时长')
    const plan = { ...music.mix.arrangement!, sourceMs, enterMs, endMs }
    if (plan.dip && (plan.dip.startMs < enterMs || plan.dip.endMs > endMs)) plan.dip = undefined
    return { ...music, selection: music.selection && { ...music.selection, plan },
      mix: { ...music.mix, arrangement: plan, volume, duck, fadeInMs, fadeOutMs } }
  }

  async saveMusic(input: Params<'clipDraftSaveMusic'>) {
    const music = await this.selected(input)
    this.db.prepare('UPDATE clip_drafts SET music_json=?,updated_at=? WHERE id=?')
      .run(music ? JSON.stringify(music) : null, Date.now(), input.id)
    this.pending.delete(input.id)
    return this.get(input.id)
  }

  async preview(input: Params<'clipDraftMixPreview'>) {
    const row = this.row(input.id)
    const source = row.assetId ? this.extractor.playbackAsset(row.assetId)?.path : await this.source(row.recordingId!)
    if (!source) throw new Error('待编辑片段的素材已离线')
    const saved = await this.selected(input)
    return this.extractor.renderMixPreview(source, row.range, saved?.mix ?? { volume: 0, duck: false, fade: false },
      saved?.name ?? '原声', input.atMs, AbortSignal.timeout(45_000))
  }

  async export({ id, mode, directory }: Params<'clipDraftExport'>) {
    const row = this.row(id)
    if (row.music) await this.extractor.checkLockedMusic(row.music)
    const [job] = await this.extractor.planJobs(row.recordingId, { mode, directory, ranges: [row.range],
      subtitles: !!row.captions?.srt, burn: row.captions?.burn ? row.captions.style : undefined },
    { assetId: row.assetId ?? undefined, draftId: id, lockedCues: row.captions?.cues ?? [], lockedMusic: row.music })
    return job
  }
}
