import { z } from 'zod'
import { publishInputs, type PublishResults } from './publish'
import { asrEngine, agentInputs, type AgentResults } from './agent'
import { endpoint } from './endpoint'
import { nasInputs, type NasResults, type SyncStatus } from './nas'
import { managementInputs, recordingFilter, type ManagementResults } from './management'
import { clipInputs, type ClipResults } from './clips'
const id = z.number().int().positive()
const short = z.string().trim().max(500)
const filters = z.object({ directoryId: id.optional(), streamer: short.optional() })
export const denoiseConfig = z.object({
  enabled: z.boolean(),
  thresholdDb: z.number().int().min(-60).max(-5),
})
export type Denoise = z.infer<typeof denoiseConfig>
export type Waveform = { durationMs: number; rms: number[]; peak: number[] }
export const mediaInputs = {
  ...publishInputs,
  ...agentInputs,
  ...nasInputs,
  ...clipInputs,
  ...managementInputs,
  subtitleInit: z.undefined(),
  retryFailedAsr: id.optional(),
  waveform: id,
  fillSubtitles: z.undefined(),
  readWaiting: z.object({ dir: id, file: z.string().min(1).max(32767) }),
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
  scanLibrary: id.optional(),
  recordings: recordingFilter.extend({ offset: z.number().int().nonnegative().optional() }),
  metadata: z.object({
    id,
    title: short.min(1),
    streamerName: short,
    category: short,
    tags: z.array(short).max(100),
  }),
  thumbnail: id,
  asr: z.object({ id, engine: asrEngine, denoise: denoiseConfig.optional() }),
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
  setAsrEngine: asrEngine,
  asrModel: z.undefined(),
  testAsr: z.enum(['offline', 'llm', 'cloud']).optional(),
  config: z.undefined(),
  saveConfig: z.object({
    cloud: endpoint,
    audio: z.object({ mode: z.enum(['pi', 'custom']), endpoint }).optional(),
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

export type WaitingFile = {
  dir: number
  directory: string
  file: string
  bytes: number
  since: number
  changed: number
}
export type InitState = {
  total: number
  failed: number
  failedItems: { recordingId: number; title: string; error: string | null }[]
  ready: number
  engine: Params<'automation'>['autoAsr']
  active: { title: string; progress: number } | null
  waiting: WaitingFile[]
  directories: number
}
export type MediaChannel = keyof typeof mediaInputs
export type Params<K extends MediaChannel> = z.infer<(typeof mediaInputs)[K]>
export type Directory = Required<Params<'saveDirectory'>> & { priority?: number }
export type Recording = {
  syncStatus: SyncStatus
  id: number
  title: string
  streamerName: string
  category: string
  tags: string[]
  durationMs: number | null
  size: number | null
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
  audio: { mode: 'pi' | 'custom'; endpoint: PublicEndpoint }
  cloud: PublicEndpoint
  embedding: PublicEndpoint
  hotwords: string
  quietSeconds: number
}
export type ModelStatus = { bundled: boolean; ready: boolean; bytes: number; total: number }
export interface MediaResults
  extends PublishResults,
    AgentResults,
    ClipResults,
    NasResults,
    ManagementResults {
  subtitleInit: InitState
  retryFailedAsr: number[]
  waveform: Waveform
  fillSubtitles: void
  readWaiting: void
  directories: Directory[]
  chooseFolder: string | null
  saveDirectory: void
  removeDirectory: void
  scan: number
  scanLibrary: number[]
  recordings: Recording[]
  metadata: void
  thumbnail: string | null
  asr: number
  transcript: Cue[]
  importSubs: boolean
  exportSubs: boolean
  editCue: void
  search: SearchHit[]
  setAsrEngine: void
  asrModel: { label: string; ready: boolean } | null
  testAsr: { engine: 'offline' | 'llm' | 'cloud'; modelLabel: string; durationMs: number; text: string }
  config: MediaConfig
  saveConfig: void
  model: ModelStatus
  download: number
  removeModel: void
  rebuild: number
  cancel: void
}
export type MediaCall = <K extends MediaChannel>(channel: K, input: Params<K>) => Promise<MediaResults[K]>
