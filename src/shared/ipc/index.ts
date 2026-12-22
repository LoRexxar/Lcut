import { z } from 'zod'
import type { BinaryName, encoders } from '../sidecars'
import type { jobs } from '../../main/db/schema'

type StoredJob = typeof jobs.$inferSelect
export type Job = Pick<StoredJob, 'id' | 'type' | 'status' | 'progress' | 'attempts' | 'maxAttempts' |
  'stage' | 'startedAt' | 'createdAt' | 'updatedAt' | 'lastError'> & {
  target: string | null
  recordingId: number | null
  startMs: number | null
  endMs: number | null
  highlightRun?: import('./agent').HighlightRunStatus
  highlightSkill?: string
}
export const jobPageInput = z.object({
  type: z.string().max(40).optional(),
  status: z.enum(['pending','running','waiting','failed','cancelled','succeeded','ignored']).optional(),
  offset: z.number().int().nonnegative().default(0),
})
export type JobPage = { rows: Job[]; counts: Partial<Record<Job['status'], number>>; total: number; matched: number; offset: number; limit: number }
export const proxySchema = z
  .object({
    proxyMode: z.enum(['system', 'custom', 'direct']).default('system'),
    proxyUrl: z
      .union([
        z.literal(''),
        z
          .string()
          .trim()
          .max(512)
          .regex(
            /^(?:https?|socks[45]):\/\/(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):\d{1,5}\/?$/i,
            '请输入带端口的代理地址，例如 http://127.0.0.1:7897',
          )
          .refine((value) => {
            try {
              const port = Number(value.match(/:(\d+)\/?$/)?.[1])
              return port > 0 && port <= 65535 && !!new URL(value).hostname
            } catch {
              return false
            }
          }, '代理主机或端口无效'),
      ])
      .default(''),
  })
  .refine((value) => value.proxyMode !== 'custom' || !!value.proxyUrl, '请填写自定义代理地址')
export type ProxyPreferences = z.infer<typeof proxySchema>
export type Settings = ProxyPreferences & {
  dataDir: string
  nextDataDir: string
  tray: boolean
  autoPlayOnSelect: boolean
  autoCheck: boolean
}
export type UpdateState = {
  currentVersion: string
  status:
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'up-to-date'
    | 'error'
    | 'unsupported'
  latestVersion?: string
  percent?: number
  transferred?: number
  total?: number
  bytesPerSecond?: number
  message?: string
  checkedAt?: number
}
export type BinaryStatus = { name: BinaryName; ready: boolean; detail: string }
export type EncoderStatus = { name: (typeof encoders)[number]; available: boolean | null; detail: string }
export type Overview = {
  database: { path: string; version: string; vector: string; journal: string }
  binaries: BinaryStatus[]
  encoders: EncoderStatus[]
  checkedAt: number
}

export const inputs = {
  overview: z.undefined(),
  settings: z.undefined(),
  'set-proxy': proxySchema,
  'test-update-connection': z.undefined(),
  'set-preferences': z.object({ tray: z.boolean(), autoCheck: z.boolean(), autoPlayOnSelect: z.boolean().optional() }).strict(),
  'select-directory': z.undefined(),
  'check-update': z.undefined(),
  'update-state': z.undefined(),
  'download-update': z.undefined(),
  'install-update': z.undefined(),
  'open-releases': z.undefined(),
  'list-jobs': jobPageInput,
  'job-activity': z.undefined(),
  'open-diagnostics': z.undefined(),
  'renderer-fault': z.enum(['脚本异常', '未处理的异步异常']),
  'enqueue-health': z.undefined(),
  'retry-job': z.number().int().positive(),
} as const

export type Results = {
  overview: Overview
  settings: Settings
  'set-proxy': Settings
  'test-update-connection': { route: string; durationMs: number }
  'set-preferences': Settings
  'select-directory': Settings
  'check-update': UpdateState
  'update-state': UpdateState
  'download-update': UpdateState
  'install-update': void
  'open-releases': void
  'list-jobs': JobPage
  'job-activity': Job[]
  'open-diagnostics': void
  'renderer-fault': void
  'enqueue-health': number
  'retry-job': void
}
export type Channel = keyof typeof inputs
export type Input<C extends Channel> = z.infer<(typeof inputs)[C]>
export interface Desktop {
  media: import('./media').MediaCall
  overview(): Promise<Overview>
  settings(): Promise<Settings>
  preferences(input: Input<'set-preferences'>): Promise<Settings>
  setProxy(input: ProxyPreferences): Promise<Settings>
  testUpdateConnection(): Promise<Results['test-update-connection']>
  selectDirectory(): Promise<Settings>
  updateState(): Promise<UpdateState>
  checkUpdate(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  installUpdate(): Promise<void>
  openReleases(): Promise<void>
  onUpdate(fn: (state: UpdateState) => void): () => void
  listJobs(input: Input<'list-jobs'>): Promise<JobPage>
  jobActivity(): Promise<Job[]>
  openDiagnostics(): Promise<void>
  enqueueHealth(): Promise<number>
  retryJob(id: number): Promise<void>
  onAgent(fn: (event: import('./agent').AgentEvent) => void): () => void
  onRecordings(fn: () => void): () => void
  onJobs(fn: (types: string[]) => void): () => void
}
