import { z } from 'zod'
import { publishInputs, type PublishResults } from './publish'
import { asrEngine, denoiseConfig, agentInputs, type AgentResults } from './agent'
import { endpoint } from './endpoint'
import { nasInputs, type NasResults, type SyncStatus } from './nas'
import { libraryScope, managementInputs, recordingFilter, type ManagementResults } from './management'
import { clipInputs, type ClipResults } from './clips'
const id = z.number().int().positive()
const short = z.string().trim().max(500)
const filters = libraryScope.extend({ streamer: short.optional() })
export const hotwordRules = z.string().max(64000).refine(
  (text) => text.split(/\r?\n/).every((line) => !line.trim() || (line.includes('=>') && !!line.split('=>')[0].trim())),
  '纠偏词典每行使用「原词 => 替换词」',
)
export type { Denoise } from './agent'
export type Waveform = { durationMs: number; rms: number[]; peak: number[] }
export const mediaInputs = {
  ...publishInputs,
  ...agentInputs,
  ...nasInputs,
  ...clipInputs,
  ...managementInputs,
  subtitleInit: libraryScope.pick({ groupId: true }).optional(),
  initZspaceSubtitles: z.object({
    groupId: id.optional(),
    directoryId: id.optional(),
    count: z.number().int().positive(),
    order: z.enum(['newest', 'oldest', 'shortest']).optional(),
    engine: asrEngine.optional(),
  }),
  pauseZspaceSubtitles: z.union([id, libraryScope]).optional(),
  retryFailedAsr: z.union([id, libraryScope.extend({ zspaceOnly: z.boolean().optional(), jobId: id.optional(),
    asOf: z.number().int().nonnegative().optional(), throughJobId: z.number().int().nonnegative().optional() })]).optional(),
  asrQueue: libraryScope.extend({ tab: z.enum(['running','pending','waiting','failed','history']),
    offset: z.number().int().nonnegative().default(0) }),
  asrRecordingState: id,
  ignoreAsrFailure: libraryScope.extend({ jobId: id.optional(), asOf: z.number().int().nonnegative(), throughJobId: z.number().int().nonnegative() }),
  waveform: id,
  fillSubtitles: libraryScope.pick({ groupId: true }).optional(),
  readWaiting: z.object({ dir: id, file: z.string().min(1).max(32767) }),
  directories: z.undefined(),
  chooseFolder: z.undefined(),
  chooseSubfolder: z.object({ basePath: z.string().trim().min(1).max(2048) }),
  directorySubdirs: z.object({
    directoryId: id.optional(),
    localPath: z.string().trim().max(2048).optional(),
    connectionId: id.optional(),
    nasPath: z.string().trim().max(2048).optional(),
    subpath: z.string().trim().max(2048).optional(),
  }),
  saveDirectory: z.object({
    id: id.optional(),
    groupId: id.optional(),
    path: short.min(1),
    name: short.min(1),
    defaultStreamer: short,
    defaultCategory: short,
    enabled: z.boolean(),
    autoAsr: z.boolean().optional(), autoHighlights: z.boolean().optional(),
    watchEnabled: z.boolean(),
    excludedSubdirs: z.array(z.string().trim().max(2048)).max(200).optional(),
  }),
  removeDirectory: id,
  scan: id,
  scanLibrary: z.union([id, libraryScope]).optional(),
  recordings: recordingFilter.extend({ offset: z.number().int().nonnegative().optional() }),
  libraryAvailable: z.object({ recordingId: id.optional(), assetId: id.optional(), draftId: id.optional() }),
  libraryVisibleIds: z.array(id),
  libraryIssues: z.undefined(),
  metadata: z.object({
    id,
    title: short.min(1),
    streamerName: short,
    category: short,
    tags: z.array(short).max(100),
  }),
  thumbnail: id,
  asr: z.object({ id, engine: asrEngine.optional(), denoise: denoiseConfig.optional() }),
  transcript: id,
  importSubs: id,
  editCue: z.object({ id, text: z.string().trim().min(1).max(20000) }),
  exportSubs: z.object({ id, format: z.enum(['srt', 'txt']) }),
  search: filters.extend({
    query: short.min(1),
    mode: z.enum(['hybrid', 'keyword', 'semantic']),
    source: z.enum(['all', 'local', 'zspace', 'local_only', 'nas_only', 'synced']).optional(),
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
    hotwords: hotwordRules,
    quietSeconds: z.number().int().min(1).max(3600),
  }).partial(),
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
  recordingId?: number
}
export type AsrQueueItem = {
  jobId: number | null; recordingId: number | null; title: string; location: string | null
  status: 'running' | 'pending' | 'waiting' | 'failed' | 'ignored' | 'succeeded' | 'cancelled'
  error: string | null; progress: number; position: number | null; asOf: number | null; file?: WaitingFile
}
export type AsrQueuePage = {
  counts: Record<'running' | 'pending' | 'waiting' | 'failed' | 'history', number>
  items: AsrQueueItem[]; asOf: number; throughJobId: number; offset: number; limit: number
}
export type AsrRecordingState = { status: string; error: string | null }
type SubtitleCounts = { total: number; ready: number; pending: number; queued: number; failed: number }
export type ZspaceSubtitleState = SubtitleCounts & {
  pausable: number
  directories: (SubtitleCounts & { id: number; name: string; enabled: boolean; pausable: number })[]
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
  zspace: ZspaceSubtitleState
}
export type MediaChannel = keyof typeof mediaInputs
export type Params<K extends MediaChannel> = z.infer<(typeof mediaInputs)[K]>
export type Directory = Required<Omit<Params<'saveDirectory'>, 'groupId'>> & { groupId?: number | null; priority?: number }
export type DirectorySubdir = { name: string; path: string }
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
  folder?: { directoryId: number; directoryName: string; folderPath: string }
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
  initZspaceSubtitles: { queued: { id: number; title: string }[]; remaining: number; jobs: number[] }
  pauseZspaceSubtitles: number
  retryFailedAsr: number[]
  asrQueue: AsrQueuePage
  asrRecordingState: AsrRecordingState
  ignoreAsrFailure: number
  waveform: Waveform
  fillSubtitles: void
  readWaiting: void
  directories: Directory[]
  chooseFolder: string | null
  chooseSubfolder: string | null
  directorySubdirs: DirectorySubdir[]
  saveDirectory: void
  removeDirectory: void
  scan: number
  scanLibrary: number[]
  recordings: Recording[]
  libraryAvailable: boolean
  libraryVisibleIds: number[]
  libraryIssues: { total: number; recordings: { title: string; reason: string }[] }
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
  saveConfig: MediaConfig
  model: ModelStatus
  download: number
  removeModel: void
  rebuild: number
  cancel: void
}
export type MediaCall = <K extends MediaChannel>(channel: K, input: Params<K>) => Promise<MediaResults[K]>
