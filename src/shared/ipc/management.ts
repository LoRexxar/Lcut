import { z } from 'zod'
import type { Recording } from './media'

const id = z.number().int().positive()
const label = z.string().trim().max(500)
const idList = z.array(id).min(1).max(100000)
const tagList = z.array(label.min(1)).max(100)
export const libraryScope = z.object({ groupId: id.optional(), directoryId: id.optional() })
export const recordingFilter = z.object({
  ...libraryScope.shape,
  folderPath: z.string().max(4096).optional(),
  includeSubfolders: z.boolean().optional(),
  streamer: label.optional(),
  category: label.optional(),
  storage: z.enum(['local_only', 'synced', 'nas_only']).optional(),
  status: label.optional(),
  keyword: label.optional(),
  from: z.number().int().optional(),
  until: z.number().int().optional(),
  sort: z.enum(['newest', 'oldest', 'largest', 'title']).optional(),
})
export const recordingQuery = recordingFilter
  .extend({ limit: z.number().int().min(1).max(200).default(50) })
  .strict()
export const batchAction = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('metadata'),
      streamerName: label.optional(),
      category: label.optional(),
      tags: z.object({ mode: z.enum(['append', 'replace', 'remove']), values: tagList }).optional(),
      addTags: tagList.optional(),
      removeTags: tagList.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('asr'),
      engine: z.enum(['offline', 'audio', 'cloud']).optional(),
      force: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal('summary') }).strict(),
  z.object({ type: z.literal('backup'), directoryId: id }).strict(),
  z.object({ type: z.literal('pull') }).strict(),
  z.object({ type: z.literal('evict') }).strict(),
  z.object({ type: z.literal('delete'), mode: z.enum(['records', 'files']) }).strict(),
])
export const batchPlan = z.object({ recordingIds: idList, action: batchAction, groupId: id.optional() }).strict()
const duplicateKind = z.enum(['exact', 'format_variant', 'suspected'])
const dedupeScope = libraryScope.extend({ sameDirectoryOnly: z.boolean().optional() })
export const duplicateQuery = dedupeScope.extend({ kind: duplicateKind.optional() }).strict()
const cleanupGroup = z
  .object({
    kind: duplicateKind,
    keepLocationId: id,
    deleteLocationIds: idList,
  })
  .strict()
export const dedupePlan = dedupeScope.extend({ groups: z.array(cleanupGroup).min(1).max(10000) }).strict()
const dedupePolicy = z.enum(['priority', 'prefer_zspace', 'prefer_local'])
const readPolicy = z.enum(['priority', 'local_first', 'zspace_first'])
export const policySchema = z.object({ dedupePolicy, readPolicy }).strict()
export const managementInputs = {
  libraryGroups: z.undefined(),
  libraryCount: z.undefined(),
  saveLibraryGroup: z.object({
    id: id.optional(), name: label.min(1).max(80).optional(),
    highlightSkills: z.array(label.min(1).max(128)).min(1).nullable().optional(),
    autoHighlights: z.boolean().optional(), highlightSkill: label.min(1).max(128).nullable().optional(),
  }).refine((group) => group.id !== undefined || group.name !== undefined, '请填写分组名称'),
  deleteLibraryGroup: id,
  libraryFolders: libraryScope,
  assignDirectoryGroup: z.object({ directoryId: id, groupId: id }),
  directoryPriorities: z.undefined(),
  setDirectoryPriority: z.object({ id, priority: z.number().int().min(-1000000).max(1000000) }),
  setDirectoryAutoHighlights: z.object({ id, autoHighlights: z.boolean() }),
  setDirectoryAutoAsr: z.object({ id, autoAsr: z.boolean() }),
  setDirectoryExcludedSubdirs: z.object({
    id,
    excludedSubdirs: z.array(z.string().trim().max(2048)).max(200),
  }),
  libraryPolicies: z.undefined(),
  setLibraryPolicies: policySchema,
  librarySelect: recordingFilter,
  libraryBatchPreview: z.union([idList, z.object({ recordingIds: idList, groupId: id.optional() })]),
  libraryBatch: batchPlan.extend({
    snapshot: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
  libraryDuplicates: duplicateQuery.optional(),
  libraryDedupe: dedupePlan,
}
export type DirectoryPriority = {
  id: number
  name: string
  path: string
  kind: 'local' | 'zspace'
  priority: number
  enabled: boolean
  autoHighlights: boolean
  autoAsr: boolean
  excludedSubdirs: string[]
  groupId: number | null
  groupName: string | null
  recordingCount: number
}
export type LibraryGroup = {
  id: number; name: string; directoryCount: number; recordingCount: number
  highlightDirCount: number; autoHighlights: boolean; highlightSkill: string | null; highlightSkills: string[] | null
}
export type LibraryFolder = {
  directoryId: number
  directoryName: string
  kind: 'local' | 'zspace'
  folderPath: string
  directCount: number
  totalCount: number
}
export type LibraryPolicies = z.infer<typeof policySchema>
export type RecordingSelection = Pick<
  Recording,
  'id' | 'title' | 'size' | 'category' | 'streamerName' | 'asrStatus' | 'syncStatus'
>
export type BatchAction = z.infer<typeof batchAction>
export type BatchPlan = z.infer<typeof batchPlan>
export type DedupePlan = z.infer<typeof dedupePlan>
export type DuplicateQuery = z.infer<typeof duplicateQuery>
export type BatchResult = {
  total: number
  succeeded: number
  skipped: number
  failed: number
  freedBytes: number
  jobs: number[]
  errors: { id: number; message: string }[]
}
export type DuplicateCopy = {
  id: number
  recordingId: number
  title: string
  directoryId: number
  directory: string
  kind: 'local' | 'zspace' | 'cache'
  priority: number
  file: string
  format: string
  size: number | null
  verifiedAt: number | null
  mtime: number | null
}
export type DuplicateGroup = {
  id: string
  kind: 'exact' | 'suspected' | 'format_variant'
  sameDirectory: boolean
  directoryName?: string
  folderPath?: string
  copies: DuplicateCopy[]
  keepLocationId: number
  estimatedBytes: number
}
export type BatchPreview = {
  snapshot: string
  total: number
  local: number
  zspace: number
  localBytes: number
  zspaceBytes: number
  recordings: RecordingSelection[]
}
export interface ManagementResults {
  libraryGroups: LibraryGroup[]
  libraryCount: number
  saveLibraryGroup: number
  assignDirectoryGroup: void
  deleteLibraryGroup: void
  libraryFolders: LibraryFolder[]
  directoryPriorities: DirectoryPriority[]
  setDirectoryPriority: void
  setDirectoryAutoHighlights: void
  setDirectoryAutoAsr: void
  setDirectoryExcludedSubdirs: { excludedSubdirs: string[]; removedRecordings: number; cancelledJobs: number }
  libraryPolicies: LibraryPolicies
  setLibraryPolicies: void
  librarySelect: RecordingSelection[]
  libraryBatchPreview: BatchPreview
  libraryBatch: BatchResult
  libraryDuplicates: DuplicateGroup[]
  libraryDedupe: BatchResult
}
