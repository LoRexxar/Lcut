import { z } from 'zod'
import type { BinaryName, encoders } from '../sidecars'
import type { jobs } from '../../main/db/schema'

export type Job = typeof jobs.$inferSelect
export type Settings = {
  dataDir: string
  nextDataDir: string
  tray: boolean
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
  'set-preferences': z.object({ tray: z.boolean(), autoCheck: z.boolean() }).strict(),
  'select-directory': z.undefined(),
  'check-update': z.undefined(),
  'update-state': z.undefined(),
  'download-update': z.undefined(),
  'install-update': z.undefined(),
  'open-releases': z.undefined(),
  'list-jobs': z.undefined(),
  'enqueue-health': z.undefined(),
  'retry-job': z.number().int().positive(),
} as const

export type Results = {
  overview: Overview
  settings: Settings
  'set-preferences': Settings
  'select-directory': Settings
  'check-update': UpdateState
  'update-state': UpdateState
  'download-update': UpdateState
  'install-update': void
  'open-releases': void
  'list-jobs': Job[]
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
  selectDirectory(): Promise<Settings>
  updateState(): Promise<UpdateState>
  checkUpdate(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  installUpdate(): Promise<void>
  openReleases(): Promise<void>
  onUpdate(fn: (state: UpdateState) => void): () => void
  listJobs(): Promise<Job[]>
  enqueueHealth(): Promise<number>
  retryJob(id: number): Promise<void>
  onAgent(fn: (event: import('./agent').AgentEvent) => void): () => void
  onJobs(fn: (jobs: Job[]) => void): () => void
}
