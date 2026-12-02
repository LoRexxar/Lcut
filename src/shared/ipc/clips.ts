import { z } from 'zod'

const id = z.number().int().positive()
const interval = z
  .object({
    title: z.string().trim().min(1).max(160),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
  })
  .refine((x) => x.endMs > x.startMs, '出点必须晚于入点')
export const clipInputs = {
  playback: id,
  clips: id,
  favorites: z.undefined(),
  favoriteSave: z.object({ recordingId: id, range: interval }),
  favoriteRename: z.object({ id, title: z.string().trim().min(1).max(160) }),
  favoriteRemove: id,
  extract: z.object({
    recordingId: id,
    ranges: z.array(interval).min(1).max(200),
    mode: z.enum(['lossless', 'accurate']),
    subtitles: z.boolean(),
    directory: z.string().max(2048).optional(),
  }),
  attachClip: z.object({ recordingId: id, clipId: id.optional() }),
  assetAction: z.object({ id, action: z.enum(['reveal', 'open', 'copy', 'remove']) }),
  clipSettings: z.undefined(),
  clipPreference: z.object({ key: z.enum(['directory', 'editor']), reset: z.boolean() }),
}
export type Interval = z.infer<typeof interval>
export type Favorite = Interval & { id: number; recordingId: number; recordingTitle: string }
export type ExtractInput = z.infer<typeof clipInputs.extract>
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
export type ClipSettings = { directory: string; editor: string }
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
  favorites: Favorite[]
  favoriteSave: number
  favoriteRename: void
  favoriteRemove: void
  extract: number[]
  attachClip: boolean
  assetAction: void
  clipSettings: ClipSettings
  clipPreference: ClipSettings
}
