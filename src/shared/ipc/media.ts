import { z } from 'zod'
import { nasInputs, type NasResults, type SyncStatus } from './nas'
import { clipInputs, type ClipResults } from './clips'
const id = z.number().int().positive()
const short = z.string().trim().max(500)
const endpoint = z.object({
  baseUrl: z.union([
    z.literal(''),
    z.url({ protocol: /^https?$/ }).refine((value) => {
      const url = new URL(value)
      return !url.username && !url.password && !url.search && !url.hash
    }, '服务地址不能包含密钥、查询参数或片段'),
  ]),
  model: short,
  key: z.string().max(4096).optional(),
})
const filters = z.object({ directoryId: id.optional(), streamer: short.optional() })
export const mediaInputs = {
  ...nasInputs,
  ...clipInputs,
  directories: z.undefined(),
  chooseFolder: z.undefined(),
  saveDirectory: z.object({
    id: id.optional(),
    path: short.min(1),
    name: short.min(1),
    defaultStreamer: short,
    defaultCategory: short,
    enabled: z.boolean(),
    watchEnabled: z.boolean(),
  }),
  removeDirectory: id,
  scan: id,
  recordings: filters.extend({
    storage: z.enum(['local_only', 'synced', 'nas_only']).optional(),
    keyword: short.optional(),
    status: short.optional(),
    offset: z.number().int().nonnegative().optional(),
  }),
  metadata: z.object({
    id,
    title: short.min(1),
    streamerName: short,
    category: short,
    tags: z.array(short).max(100),
  }),
  thumbnail: id,
  asr: z.object({ id, engine: z.enum(['offline', 'cloud']) }),
  transcript: id,
  importSubs: id,
  editCue: z.object({ id, text: z.string().trim().min(1).max(20000) }),
  exportSubs: z.object({ id, format: z.enum(['srt', 'txt']) }),
  search: filters.extend({
    query: short.min(1),
    mode: z.enum(['hybrid', 'keyword', 'semantic']),
    from: z.number().optional(),
    until: z.number().optional(),
  }),
  config: z.undefined(),
  saveConfig: z.object({
    cloud: endpoint,
    embedding: endpoint,
    hotwords: z.string().max(64000),
    quietSeconds: z.number().int().min(1).max(3600),
  }),
  model: z.undefined(),
  download: z.undefined(),
  removeModel: z.undefined(),
  rebuild: z.undefined(),
  cancel: id,
}

export type MediaChannel = keyof typeof mediaInputs
export type Params<K extends MediaChannel> = z.infer<(typeof mediaInputs)[K]>
export type Directory = Required<Params<'saveDirectory'>>
export type Recording = {
  syncStatus: SyncStatus
  id: number
  title: string
  streamerName: string
  category: string
  tags: string[]
  durationMs: number
  format: string
  asrStatus: string
  recordedAt: number
  hasThumb: boolean
}
export type Cue = { id: number; seq: number; startMs: number; endMs: number; text: string }
export type SearchHit = {
  syncStatus: SyncStatus
  cue: Cue
  recordingId: number
  title: string
  streamer: string
  online: boolean
  context: Cue[]
  sources: string[]
  terms: string[]
  score: number
}
export type PublicEndpoint = { baseUrl: string; model: string; hasKey: boolean }
export type MediaConfig = {
  cloud: PublicEndpoint
  embedding: PublicEndpoint
  hotwords: string
  quietSeconds: number
}
export type ModelStatus = { ready: boolean; bytes: number; total: number }
export interface MediaResults extends ClipResults, NasResults {
  directories: Directory[]
  chooseFolder: string | null
  saveDirectory: void
  removeDirectory: void
  scan: number
  recordings: Recording[]
  metadata: void
  thumbnail: string | null
  asr: number
  transcript: Cue[]
  importSubs: boolean
  exportSubs: boolean
  editCue: void
  search: SearchHit[]
  config: MediaConfig
  saveConfig: void
  model: ModelStatus
  download: number
  removeModel: void
  rebuild: number
  cancel: void
}
export type MediaCall = <K extends MediaChannel>(channel: K, input: Params<K>) => Promise<MediaResults[K]>
