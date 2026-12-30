import { z } from 'zod'
import { clipInputs, segmentList, withBounds } from './clips'
import type { PublicEndpoint } from './media'
import { batchPlan, dedupePlan, type BatchPreview, type BatchResult } from './management'
import { endpoint } from './endpoint'
import { copySchema, publishTarget } from './publish'

const id = z.number().int().positive()
const ms = z.number().int().nonnegative()
const title = z.string().trim().min(1).max(160)
const tags = z.array(z.string().trim().min(1).max(80)).max(20)
export const highlightSchema = z
  .strictObject({
    title,
    startMs: ms.optional(),
    endMs: ms.optional(),
    segments: segmentList.optional(),
    reason: z.string().trim().min(1).max(1500),
    score: z.number().min(0).max(100),
    tags,
  })
  .transform((r) => withBounds(r, r.startMs ?? NaN, r.endMs ?? NaN))
  .refine((h) => h.endMs > h.startMs, '高光出点必须晚于入点')
import { platforms } from '../platforms'
export const extractProposal = clipInputs.extract
  .omit({ subtitleReview: true })
  .extend({
    mode: z.enum(['lossless', 'accurate']).default('lossless'),
    subtitles: z.boolean().default(false),
  })
  .strict()
export const pullProposal = z.strictObject({ recordingId: id })
export const publishProposal = z
  .strictObject({
    recordingId: id,
    assetId: id.optional(),
    drafts: z
      .array(
        copySchema.extend({
          platform: z.enum(Object.keys(platforms) as [keyof typeof platforms, ...(keyof typeof platforms)[]]),
          title,
          description: z.string().trim().min(1).max(4000),
          tags,
        }),
      )
      .min(1)
      .max(5),
  })
  .refine((x) => new Set(x.drafts.map((d) => d.platform)).size === x.drafts.length, '平台重复')
export const denoiseConfig = z.object({
  enabled: z.boolean(),
  thresholdDb: z.number().int().min(-60).max(-5),
})
export type Denoise = z.infer<typeof denoiseConfig>
export const asrEngine = z.enum(['offline', 'audio', 'cloud'])
export type AsrEngine = z.infer<typeof asrEngine>
export const asrPriority = z.array(z.object({ engine: asrEngine, enabled: z.boolean() })).length(3)
  .refine((chain) => new Set(chain.map(({ engine }) => engine)).size === 3, '每个转写引擎只能出现一次')
export type AsrPriority = z.infer<typeof asrPriority>
export const refreshEngine = z.enum(['audio', 'cloud'])
export type AsrRefreshCandidate = {
  id: number
  title: string
  engine: string
  durationMs: number | null
  recordedAt: number
  locations: { group: string | null; directory: string }[]
}
export const aiExecutionMode = z.enum(['direct', 'confirm'])
export const revealTarget = z.strictObject({ kind: z.enum(['recording', 'asset', 'extract']), id })
export const operationInputs = {
  scan: z.strictObject({ op: z.literal('scan'), directoryId: id.optional() }),
  asr: z.strictObject({ op: z.literal('asr'), recordingId: id, engine: asrEngine.optional(), denoise: denoiseConfig.optional() }),
  retry: z.strictObject({ op: z.literal('retry_asr'), recordingId: id.optional() }),
  favorite: clipInputs.favoriteSave.extend({ op: z.literal('favorite_save') }).strict(),
  unfavorite: z.strictObject({ op: z.literal('favorite_remove'), id }),
  rename: z.strictObject({ op: z.literal('rename'), recordingId: id, title }),
  priority: z.strictObject({ op: z.literal('priority'), directoryId: id, priority: z.number().int().min(-999999).max(999999) }),
  reveal: revealTarget.extend({ op: z.literal('reveal') }),
  draft: z.strictObject({ op: z.literal('publish_draft'), asset: id, targets: z.array(publishTarget).min(1).max(25) }),
}
export const libraryOperations = z.discriminatedUnion('op', [
  operationInputs.scan, operationInputs.asr, operationInputs.retry, operationInputs.favorite,
  operationInputs.unfavorite, operationInputs.rename, operationInputs.priority, operationInputs.reveal, operationInputs.draft,
])
export type LibraryOperation = z.infer<typeof libraryOperations>
export type Execution = {
  recordingId?: number
  asset?: number
  paths?: { job: number; file: string }[]
  drafts?: number[]
  message?: string
}
export const proposalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('extract'), input: extractProposal }),
  z.object({ kind: z.literal('operation'), input: libraryOperations }),
  z.object({ kind: z.literal('pull'), input: pullProposal }),
  z.object({ kind: z.literal('publish'), input: publishProposal }),
  z.object({ kind: z.literal('batch_manage'), input: batchPlan }),
  z.object({ kind: z.literal('dedupe_cleanup'), input: dedupePlan }),
  z.object({
    kind: z.literal('highlights'),
    input: z.object({ recordingId: id, highlights: z.array(highlightSchema).min(1).max(100) }),
  }),
])
export type Proposal = z.infer<typeof proposalSchema>
export type Card = {
  id: string
  proposal: Proposal
  status: 'pending' | 'confirmed' | 'ignored'
  jobs: number[]
  batchPreview?: BatchPreview
  dedupePreview?: {
    keep: { id: number; file: string; directory: string }
    remove: { id: number; file: string; directory: string }[]
    bytes: number
  }[]
  result?: BatchResult
  execution?: Execution
  snapshot?: string
}
export type Highlight = z.infer<typeof highlightSchema> & { id: number; source: string; status: string; skillName: string | null; skillLabel: string | null }
export type Insights = { summary: string; highlights: Highlight[] }
export type HighlightWork = { kind: '窗口' | '选题' | '候选' | '字幕'; index: number; phase: string;
  round?: number; attempt?: number; since: number }
export type HighlightFailure = Omit<HighlightWork, 'since' | 'attempt'> & { reason: string }
export type HighlightRunStatus = {
  outcome: 'running' | 'partial' | 'failed' | 'complete' | 'empty' | 'cancelled' | 'stale'
  windows: number; scanned: number; windowsProcessed?: number; windowsFailed?: number
  candidates: number; reviewed: number; approved: number; rejected: number; candidatesFailed?: number
  captions: number; requests: number; reused: number; retries?: number; revision: number
  active: HighlightWork[]; failures: HighlightFailure[]; reason?: string
}
export type ResumableHighlightJob = {
  jobId: number
  skill: string
  skillLabel: string
  status: string
  windows: number
  scanned: number
  windowsProcessed: number
  windowsFailed: number
  candidates: number
  reviewed: number
  approved: number
  failures: number
  updatedAt: number
}
export type ChatItem = {
  kind: 'user' | 'assistant' | 'error' | 'tool'
  text: string
  name?: string
  args?: unknown
  result?: string
  card?: Card
}
export type SessionRow = { id: string; title: string }
export type SessionView = SessionRow & { items: ChatItem[]; busy: boolean; partial: string }
export type AgentEvent = { id: string; partial?: string }
const session = z.uuid()
export const engineMode = z.enum(['off', ...asrEngine.options])
const choice = z.object({ provider: z.string().min(1).max(160), id: z.string().min(1).max(500) })
export type ModelChoice = z.infer<typeof choice>
export type AuthSource = 'lcut' | 'oauth' | 'pi_or_env' | 'none'
export type CustomProviderApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages'
export const customProviderModelSchema = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().max(200).optional(),
  vision: z.boolean().default(false),
  reasoning: z.boolean().default(false),
})
export const customProviderInput = z.object({
  id: z.string().trim().regex(/^custom-[a-z0-9-]+$/).max(80).optional(),
  name: z.string().trim().min(1).max(80),
  api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).default('openai-completions'),
  baseUrl: z.string().trim().url().max(500).refine((url) => /^https?:\/\//i.test(url), '接口地址必须以 http:// 或 https:// 开头'),
  key: z.string().trim().max(8192).optional(),
  models: z.array(customProviderModelSchema).min(1).max(50),
})
export type CustomProvider = {
  id: string
  name: string
  api: CustomProviderApi
  baseUrl: string
  hasKey: boolean
  models: { id: string; name: string; vision: boolean; reasoning: boolean }[]
}
export type ResolvedRole = {
  provider: string
  id: string
  name: string
  baseUrl: string
  api: string
  authSource: AuthSource
  thinking: 'off' | 'low' | 'medium' | 'high'
  vision: boolean
  reasoning: boolean
  automatic: boolean
  ready: boolean
  custom: boolean
  issue?: string
}
export type HighlightReviewConfig = { enabled: boolean; model: ModelChoice | null }
export type Catalog = {
  models: (ModelChoice & { name: string; ready: boolean; audio: boolean; vision: boolean; reasoning: boolean })[]
  providers: {
    id: string
    name: string
    ready: boolean
    disabled: boolean
    local: boolean
    oauth: boolean
    signedIn: boolean
    baseUrl?: string
    api?: string
    authSource?: AuthSource
    modelCount?: number
    custom?: boolean
  }[]
  selection: Record<'chat' | 'background' | 'audio', ModelChoice | null>
  thinking: 'off' | 'low' | 'medium' | 'high'
  highlightThinking: 'off' | 'low' | 'medium' | 'high'
  highlightReview: HighlightReviewConfig
  customProviders?: CustomProvider[]
  runtimeError?: string | null
  resolved?: {
    chat: ResolvedRole | null
    background: ResolvedRole | null
    visual: ResolvedRole | null
  }
}
export type ProviderLogin = {
  provider: string
  status: 'working' | 'done' | 'error'
  message: string
  code?: string
  link: boolean
  prompt?: { label: string; secret: boolean; options?: { id: string; label: string }[] }
}
export type ProviderTest = {
  ok: boolean
  model: string
  durationMs: number
  message: string
  baseUrl?: string
  api?: string
  authSource?: AuthSource
  firstOutputMs?: number
}
export type RoleCheckItem = {
  id: 'stream' | 'json' | 'vision'
  label: string
  ok: boolean
  durationMs: number
  firstOutputMs?: number
  detail: string
  suggestion?: string
}
export type RoleTestResult = {
  ok: boolean
  role: 'chat' | 'background'
  provider: string
  model: string
  baseUrl: string
  api: string
  authSource: AuthSource
  thinking: string
  automatic: boolean
  durationMs: number
  checks: RoleCheckItem[]
  fixAction?: 'disable_visual' | 'thinking_off' | 'edit_provider'
}
export const skillName = z.string().trim().min(1).max(128)
export type SkillInfo = {
  name: string
  label: string
  description: string
  source: 'builtin' | 'custom' | 'pi'
  path: string
}
export type SkillCatalog = { selected: string; enabled: string[]; skills: SkillInfo[] }
export const agentInputs = {
  aiCatalog: z.undefined(),
  aiReloadCatalog: z.undefined(),
  setVisualHighlightReview: z.boolean(),
  setHighlightThinking: z.enum(['off', 'low', 'medium', 'high']),
  aiLogin: z.string().min(1).max(160),
  aiLoginState: z.undefined(),
  aiLoginOpen: z.undefined(),
  aiLoginAnswer: z.string().min(1).max(8192),
  aiLoginCancel: z.undefined(),
  aiLogout: z.string().min(1).max(160),
  aiChoose: z.object({
    role: z.enum(['chat', 'background', 'audio']),
    model: choice.nullable(),
    thinking: z.enum(['off', 'low', 'medium', 'high']).optional(),
  }),
  aiProviderKey: z.object({ provider: z.string().min(1).max(160), key: z.string().trim().max(8192) }),
  aiTestProvider: z.string().min(1).max(160),
  aiTestRole: z.enum(['chat', 'background']),
  aiSaveCustomProvider: customProviderInput,
  aiDeleteCustomProvider: z.string().trim().regex(/^custom-[a-z0-9-]+$/).max(80),
  aiDisableProvider: z.object({ provider: z.string().min(1).max(160), disabled: z.boolean() }),
  automation: z.object({
    autoAsr: engineMode,
    defaultAsr: asrEngine.optional(),
    autoSummary: z.boolean().optional(),
  }),
  asrPriority: z.undefined(),
  setAsrPriority: asrPriority,
  setAutoAsr: z.boolean(),
  asrRefreshCandidates: z.object({ groupId: id.optional(), directoryId: id.optional(), targetEngine: refreshEngine }),
  asrRefreshHistory: z.object({ recordingIds: z.array(id).min(1), engine: refreshEngine }),
  aiSettings: z.undefined(),
  aiMode: aiExecutionMode,
  aiReveal: revealTarget,
  aiSaveSettings: z.object({
    chat: endpoint,
    background: endpoint,
    autoAsr: engineMode,
    autoSummary: z.boolean(),
    visualHighlightReview: z.boolean().optional(),
  }),
  aiDrafts: z.undefined(),
  aiList: z.undefined(),
  aiCreate: z.undefined(),
  aiDelete: session,
  aiLoad: session,
  aiSend: z.object({
    id: session,
    text: z.string().trim().min(1).max(32000),
    recordingIds: z.array(id).max(500).optional(),
  }),
  aiAbort: session,
  aiDecide: z.object({ session, card: z.uuid(), confirm: z.boolean() }),
  allHighlights: z.object({
    groupId: id.optional(), skill: skillName.optional(), source: z.enum(['all', 'ai_auto', 'pi_agent']).optional(),
    status: z.enum(['all', 'candidate', 'accepted']).optional(), minScore: z.number().min(0).max(100).optional(),
    keyword: z.string().optional(), sort: z.enum(['newest', 'score', 'recording']).optional(),
    limit: id.max(200).optional(), offset: ms.optional(),
  }).optional(),
  insights: id,
  highlightResumable: z.object({ id, skill: skillName.optional(), skills: z.array(skillName).min(1).optional() }),
  aiSummary: z.union([id, z.object({
    id,
    skill: skillName.optional(),
    skills: z.array(skillName).min(1).optional(),
    mode: z.enum(['auto', 'resume', 'fresh']).optional(),
  })]),
  highlightSkills: z.undefined(),
  setHighlightSkills: z.array(skillName).min(1),
  setHighlightSkill: skillName,
  openHighlightSkills: z.undefined(),
  markHighlight: z.object({ id, status: z.literal('dismissed') }),
}
export type AiSettings = {
  chat: PublicEndpoint
  background: PublicEndpoint
  autoAsr: z.infer<typeof engineMode>
  defaultAsr: AsrEngine
  autoSummary: boolean
  visualHighlightReview: boolean
  executionMode: z.infer<typeof aiExecutionMode>
}
export type HighlightFilter = NonNullable<z.infer<typeof agentInputs.allHighlights>>
export type HighlightFeedItem = Highlight & { recordingId: number; recordingTitle: string; streamerName: string | null;
  recordedAt: number | null; groupName: string | null; syncStatus: string }
export interface AgentResults {
  aiLogin: void
  aiLoginState: ProviderLogin | null
  aiLoginOpen: void
  aiLoginAnswer: void
  aiLoginCancel: void
  aiLogout: void
  aiCatalog: Catalog
  aiReloadCatalog: Catalog
  setVisualHighlightReview: void
  setHighlightThinking: void
  aiChoose: void
  aiProviderKey: void
  aiTestProvider: ProviderTest
  aiTestRole: RoleTestResult
  aiSaveCustomProvider: CustomProvider
  aiDeleteCustomProvider: void
  aiDisableProvider: void
  automation: void
  asrPriority: AsrPriority
  setAsrPriority: void
  setAutoAsr: void
  asrRefreshCandidates: AsrRefreshCandidate[]
  asrRefreshHistory: number[]
  aiDrafts: Card[]
  aiSettings: AiSettings
  aiMode: void
  aiReveal: void
  aiSaveSettings: void
  aiList: SessionRow[]
  aiCreate: SessionRow
  aiDelete: void
  aiLoad: SessionView
  aiSend: void
  aiAbort: void
  aiDecide: Card
  allHighlights: { items: HighlightFeedItem[]; total: number; autoCount: number; acceptedCount: number }
  insights: Insights
  highlightResumable: ResumableHighlightJob[]
  aiSummary: number[]
  highlightSkills: SkillCatalog
  setHighlightSkills: SkillCatalog
  setHighlightSkill: SkillCatalog
  openHighlightSkills: void
  markHighlight: void
}
