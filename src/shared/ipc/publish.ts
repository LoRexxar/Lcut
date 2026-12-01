import { z } from 'zod'
import { lines, type platforms } from '../platforms'
export type Platform = keyof typeof platforms
const platform = z.enum(['bilibili', 'douyin', 'xiaohongshu', 'channels', 'kuaishou'])
const id = z.number().int().positive()
export const biliOptions = z.strictObject({
  tid: id,
  copyright: z.union([z.literal(1), z.literal(2)]),
  source: z.string().trim().max(2000),
  dtime: z.number().int().positive().nullable(),
  line: z.union([z.literal(''), z.enum(lines)]),
  limit: z.number().int().min(1).max(32),
})
export const copySchema = z.strictObject({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000),
  tags: z.array(z.string().trim().min(1).max(80)).max(20),
})
export type Copy = z.infer<typeof copySchema>
export type BiliOptions = z.infer<typeof biliOptions>
export const publishInputs = {
  pubOverview: z.undefined(),
  pubCoverPreview: id,
  pubImport: z.undefined(),
  pubCover: z.object({ asset: id, ms: z.number().int().nonnegative().optional() }),
  pubCreate: z.object({
    reviewed: z.boolean().optional(),
    edit: id.optional(),
    asset: id,
    submit: z.boolean(),
    targets: z
      .array(z.strictObject({ platform, account: id.nullable(), copy: copySchema }))
      .min(1)
      .max(100),
    bili: biliOptions,
  }),
  pubSubmit: z.object({ id, reviewed: z.boolean().default(false) }),
  pubOpen: id,
  pubGenerate: z.object({ asset: id, platforms: z.array(platform).min(1).max(5) }),
  pubAccountAdd: platform.default('bilibili'),
  pubLoginConfirm: z.object({ id, alias: z.string().trim().min(1).max(120) }),
  pubPlugins: z.undefined(),
  pubPlugin: z.object({ platform, clear: z.boolean() }),
  pubVerify: id,
  pubRecord: z.object({ id, remoteId: z.string().trim().min(1).max(300), url: z.string().url().max(4096) }),
  pubAccountRemove: id,
  pubLogin: id,
  pubLoginState: id,
  pubLoginCancel: id,
  pubCheck: id,
}
export type PubAsset = {
  id: number
  source: string
  recordingId: number | null
  clipId: number | null
  title: string
  path: string
  durationMs: number | null
  cover: string | null
}
export type Account = {
  id: number
  nickname: string
  platform: Platform
  auth: string | null
  uid: string | null
  checked: number | null
}
export type Ledger = Copy & {
  bili: BiliOptions
  id: number
  asset: number
  assetTitle: string
  recordingId: number | null
  account: number | null
  nickname: string
  platform: Platform
  title: string
  status: 'draft' | 'queued' | 'uploading' | 'needs_user_action' | 'published' | 'failed'
  error: string | null
  remoteId: string | null
  url: string | null
  published: number | null
  jobId: number | null
  progress: number
}
export type LoginState = { state: 'idle' | 'waiting' | 'ready' | 'failed'; qr?: string; message?: string }
export interface PublishResults {
  pubOverview: { assets: PubAsset[]; accounts: Account[]; tasks: Ledger[]; held: number[] }
  pubCoverPreview: string | null
  pubImport: number | null
  pubCover: string | null
  pubCreate: number[]
  pubSubmit: number
  pubOpen: void
  pubGenerate: (Copy & { platform: Platform })[]
  pubPlugins: Partial<Record<Platform, string>>
  pubPlugin: void
  pubVerify: void
  pubRecord: void
  pubLoginConfirm: void
  pubAccountAdd: number
  pubAccountRemove: void
  pubLogin: void
  pubLoginState: LoginState
  pubLoginCancel: void
  pubCheck: void
}
