import { z } from 'zod'

const id = z.number().int().positive()
export type Segment = { startMs: number; endMs: number }
type Segmented = Segment & { segments?: Segment[] }
export const segmentsOf = (range: Segmented): Segment[] =>
  range.segments?.length ? range.segments : [{ startMs: range.startMs, endMs: range.endMs }]
export const activeDuration = (range: Segmented) =>
  segmentsOf(range).reduce((sum, part) => sum + part.endMs - part.startMs, 0)
export const segmentList = z.array(z.object({
  startMs: z.number().int().nonnegative(), endMs: z.number().int().positive(),
})).max(12).refine((parts) => parts.every((s, i) => s.endMs > s.startMs && (!i || s.startMs >= parts[i - 1].endMs)),
  '子段必须按时间升序排列且互不重叠')
export function withBounds<T extends { segments?: Segment[] }>(range: T, startMs: number, endMs: number) {
  const parts = range.segments
  return { ...range, startMs: parts?.[0]?.startMs ?? startMs, endMs: parts?.at(-1)?.endMs ?? endMs }
}
export function storedSegments<T extends { segmentsJson: string | null }>(row: T) {
  const { segmentsJson, ...rest } = row
  return segmentsJson ? { ...rest, segments: JSON.parse(segmentsJson) as Segment[] } : rest
}
export const segmentJson = (range: Segmented) => range.segments && range.segments.length > 1
  ? JSON.stringify(range.segments.map(({ startMs, endMs }) => ({ startMs, endMs }))) : null
const interval = z
  .object({
    segments: segmentList.optional(),
    title: z.string().trim().min(1).max(160),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
  })
  .transform((r) => withBounds(r, r.startMs, r.endMs))
  .refine((x) => x.endMs > x.startMs, '出点必须晚于入点')
const mix = z.object({
  track: z.union([id, z.literal('auto')]),
  smart: z.boolean().optional(),
  volume: z.number().min(0).max(1),
  fade: z.boolean(),
  duck: z.boolean(),
})
const burn = z.enum(['outline', 'box'])
export const clipInputs = {
  playback: id,
  clips: id,
  allClips: z.object({ groupId: id.optional(), recordingId: id.optional(),
    source: z.enum(['all', 'extracted_clip', 'external_refined']).optional(), keyword: z.string().optional() }).optional(),
  assetPlayback: id,
  favorites: z.undefined(),
  favoriteSave: z.object({ recordingId: id, range: interval }),
  favoriteRename: z.object({ id, title: z.string().trim().min(1).max(160) }),
  favoriteRemove: id,
  extract: z.object({
    recordingId: id,
    ranges: z.array(interval).min(1).max(200),
    mode: z.enum(['lossless', 'accurate']),
    subtitles: z.boolean(),
    burn: burn.optional(),
    subtitleReview: z.boolean().optional(),
    music: mix.optional(),
    directory: z.string().max(2048).optional(),
  }),
  attachClip: z.object({ recordingId: id, clipId: id.optional() }),
  assetAction: z.object({ id, action: z.enum(['reveal', 'open', 'copy', 'remove']) }),
  clipSettings: z.undefined(),
  clipMusic: z.enum(['builtin', 'file', 'comic', 'suspense', 'jazzy', 'action']),
  clipMusicSources: z.discriminatedUnion('action', [z.object({ action: z.enum(['add', 'refresh']) }),
    z.object({ action: z.literal('online'), value: z.boolean() }), z.object({ action: z.literal('remove'), index: z.number().int().nonnegative() })]).optional(),
  clipMusicReference: z.string().max(48),
  clipAutoPolish: z.boolean(),
  clipSubtitleDraft: z.object({ recordingId: id, range: interval, polish: z.boolean().default(false) }),
  clipMixPreview: z.object({ recordingId: id, range: interval, music: mix, subtitleReview: z.boolean().optional() }),
  clipPreference: z.object({ key: z.enum(['directory', 'editor']), reset: z.boolean() }),
}
export type Interval = z.infer<typeof interval>
export type Favorite = Interval & { id: number; recordingId: number; recordingTitle: string }
export type ExtractInput = z.infer<typeof clipInputs.extract>
export type ClipMusic = { id: number; name: string; url: string }
export type ClipMusicSources = { online: boolean; directories: string[]; localCount: number;
  onlineCounts: { id: string; count: number }[]; references: { id: string; title: string; artist: string }[] }
export type Asset = {
  id: number
  clipId: number | null
  title: string
  path: string
  durationMs: number
  source: 'extracted_clip' | 'external_refined'
  mode: string | null
  startMs: number | null
  endMs: number | null
}
export type ClipFilter = NonNullable<z.infer<typeof clipInputs.allClips>>
export type LibraryAsset = Omit<Asset, 'source'> & {
  source: Asset['source'] | 'standalone'
  recordingId: number | null
  recordingTitle: string | null
  groupName: string | null
  fileSize: number | null
  createdAt: number
  exists: boolean
}
export type ClipSettings = { directory: string; editor: string; autoPolish: boolean }
export type ClipCaptionDraft = { state: 'original' | 'local' | 'reviewed' | 'unavailable'; original: (Segment & { text: string })[];
  cues: (Segment & { text: string })[]; corrections?: number }
export type Playback = {
  nasOnly: boolean
  title: string
  durationMs: number
  videoCodec: string
  audioCodec: string | null
  url: string | null
  remux: boolean
}
export interface ClipResults {
  playback: Playback
  clips: Asset[]
  allClips: LibraryAsset[]
  assetPlayback: string
  favorites: Favorite[]
  favoriteSave: number
  favoriteRename: void
  favoriteRemove: void
  extract: number[]
  attachClip: boolean
  assetAction: void
  clipSettings: ClipSettings
  clipMusic: ClipMusic | null
  clipMusicSources: ClipMusicSources
  clipMusicReference: void
  clipAutoPolish: ClipSettings
  clipSubtitleDraft: ClipCaptionDraft
  clipMixPreview: { audio: string; name: string; startMs: number }
  clipPreference: ClipSettings
}
