import { z } from 'zod'
import { clipInputs } from './clips'
import type { PublicEndpoint } from './media'
import { batchPlan, dedupePlan, type BatchPreview, type BatchResult } from './management'
import { endpoint } from './endpoint'

const id = z.number().int().positive()
const ms = z.number().int().nonnegative()
const title = z.string().trim().min(1).max(160)
const tags = z.array(z.string().trim().min(1).max(80)).max(20)
export const highlightSchema = z
  .strictObject({
    title,
    startMs: ms,
    endMs: ms,
    reason: z.string().trim().min(1).max(1500),
    score: z.number().min(0).max(100),
    tags,
  })
  .refine((h) => h.endMs > h.startMs, '高光出点必须晚于入点')
import { platforms } from '../platforms'
export const extractProposal = clipInputs.extract
  .omit({ directory: true })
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
        z.strictObject({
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
export const proposalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('extract'), input: extractProposal }),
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
  snapshot?: string
}
export type Highlight = z.infer<typeof highlightSchema> & { id: number; source: string; status: string }
export type Insights = { summary: string; highlights: Highlight[] }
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
export const asrEngine = z.enum(['offline', 'audio', 'cloud'])
export type AsrEngine = z.infer<typeof asrEngine>
export const engineMode = z.enum(['off', ...asrEngine.options])
const choice = z.object({ provider: z.string().min(1).max(160), id: z.string().min(1).max(500) })
export type ModelChoice = z.infer<typeof choice>
export type Catalog = {
  models: (ModelChoice & { name: string; ready: boolean; audio: boolean; reasoning: boolean })[]
  providers: { id: string; name: string; ready: boolean; local: boolean; oauth: boolean; signedIn: boolean }[]
  selection: Record<'chat' | 'background' | 'audio', ModelChoice | null>
  thinking: 'off' | 'low' | 'medium' | 'high'
}
export type ProviderLogin = {
  provider: string
  status: 'working' | 'done' | 'error'
  message: string
  code?: string
  link: boolean
  prompt?: { label: string; secret: boolean; options?: { id: string; label: string }[] }
}
export const agentInputs = {
  aiCatalog: z.undefined(),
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
  automation: z.object({
    autoAsr: engineMode,
    defaultAsr: asrEngine.optional(),
    autoSummary: z.boolean().optional(),
  }),
  aiSettings: z.undefined(),
  aiSaveSettings: z.object({
    chat: endpoint,
    background: endpoint,
    autoAsr: engineMode,
    autoSummary: z.boolean(),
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
  insights: id,
  aiSummary: id,
  markHighlight: z.object({ id, status: z.enum(['accepted', 'dismissed']) }),
}
export type AiSettings = {
  chat: PublicEndpoint
  background: PublicEndpoint
  autoAsr: z.infer<typeof engineMode>
  defaultAsr: AsrEngine
  autoSummary: boolean
}
export interface AgentResults {
  aiLogin: void
  aiLoginState: ProviderLogin | null
  aiLoginOpen: void
  aiLoginAnswer: void
  aiLoginCancel: void
  aiLogout: void
  aiCatalog: Catalog
  aiChoose: void
  aiProviderKey: void
  automation: void
  aiDrafts: Card[]
  aiSettings: AiSettings
  aiSaveSettings: void
  aiList: SessionRow[]
  aiCreate: SessionRow
  aiDelete: void
  aiLoad: SessionView
  aiSend: void
  aiAbort: void
  aiDecide: Card
  insights: Insights
  aiSummary: number
  markHighlight: void
}
