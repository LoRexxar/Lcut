import { z } from 'zod'
const id = z.number().int().positive(),
  str = z.string().trim().max(2048),
  name = str.min(1).max(160)
const strategy = z.enum(['smb_first', 'webdav_only', 'smb_only'])
const connectionDraft = z.object({
  id: id.optional(),
  name,
  smbHost: str,
  smbShare: str,
  webdavUrl: z.union([
    z.literal(''),
    z.url({ protocol: /^https?$/ }).refine((s) => {
      const u = new URL(s)
      return !u.username && !u.password && !u.search && !u.hash
    }, '地址不能含凭据或查询参数'),
  ]),
  preferProtocol: strategy,
  credentials: z.object({ user: str, password: z.string().max(4096).optional() }).optional(),
  clearPassword: z.boolean().optional(),
})
export const nasInputs = {
  nasOverview: z.undefined(),
  nasDirs: z.undefined(),
  nasConnections: z.undefined(),
  nasSave: connectionDraft,
  nasTestDraft: connectionDraft.extend({ name: str }),
  nasDiscoverShares: connectionDraft.extend({ name: str }),
  nasBrowse: z.object({ connectionId: id, path: str }),
  nasDelete: id,
  nasTest: id,
  nasDirSave: z.object({
    id: id.optional(),
    groupId: id.optional(),
    connectionId: id,
    name,
    path: str,
    defaultStreamer: str,
    defaultCategory: str,
    indexOnly: z.boolean(),
    enabled: z.boolean(),
    autoAsr: z.boolean().optional(), autoHighlights: z.boolean().optional(),
    excludedSubdirs: z.array(z.string().trim().max(2048)).max(200).optional(),
  }),
  nasDirsMount: z.array(z.object({
    connectionId: id, name, path: str, defaultStreamer: str, defaultCategory: str, groupId: id.optional(),
    indexOnly: z.boolean(), enabled: z.boolean(), autoAsr: z.boolean().optional(), autoHighlights: z.boolean().optional(),
    excludedSubdirs: z.array(z.string().trim().max(2048)).max(200).optional(),
  })).min(1).max(500),
  nasDirDelete: id,
  nasScan: id,
  ruleSave: z.object({
    id: id.optional(),
    name,
    sourceDirId: id,
    targetDirId: id,
    mode: z.enum(['upload_backup', 'pull_local', 'bidirectional']),
    trigger: z.enum(['manual', 'after_ready', 'after_asr']),
    preserveSubdirs: z.boolean(),
    evictLocalAfterVerify: z.boolean(),
    bwlimitMbps: z.number().positive().max(1000000).nullable(),
    enabled: z.boolean(),
  }),
  ruleDelete: id,
  ruleRun: id,
  locations: id,
  backup: z.object({ id, dir: id }),
  pull: id,
  evict: id,
  cacheClean: z.undefined(),
}
export type NasInput<K extends keyof typeof nasInputs> = z.infer<(typeof nasInputs)[K]>
export function smbServerRoot(c: Pick<NasInput<'nasSave'>, 'smbHost' | 'smbShare'>) {
  return !!c.smbHost && !c.smbShare && !/^(?:[a-z]:|[\\/])/i.test(c.smbHost)
}
export type Connection = Required<Omit<NasInput<'nasSave'>, 'credentials' | 'clearPassword'>> & {
  username: string
  hasCredentials: boolean
}
export type NasDiagnostic = { protocol: 'SMB' | 'WebDAV'; ok: boolean; message: string; folders?: NasFolder[] }
export type NasFolder = { name: string; path: string }
export type NasDir = Required<Omit<NasInput<'nasDirSave'>, 'groupId'>> & { groupId?: number | null; priority?: number }
export type Rule = Required<NasInput<'ruleSave'>>
export type Location = {
  id: number
  recordingId: number
  directoryId: number
  dirName: string
  kind: 'local' | 'zspace' | 'cache'
  file: string
  state: string
  verifiedAt: number | null
  size: number | null
  mtime: number | null
}
export type NasOverview = {
  connections: Connection[]
  directories: NasDir[]
  rules: Rule[]
  cacheBytes: number
}
export interface NasResults {
  nasOverview: NasOverview
  nasDirs: NasDir[]
  nasSave: number
  nasDelete: void
  nasTest: string
  nasTestDraft: NasDiagnostic[]
  nasDiscoverShares: NasFolder[]
  nasBrowse: NasFolder[]
  nasConnections: Connection[]
  nasDirSave: void
  nasDirsMount: void
  nasDirDelete: void
  nasScan: number
  ruleSave: void
  ruleDelete: void
  ruleRun: number
  locations: Location[]
  backup: number
  pull: number
  evict: number
  cacheClean: number
}
export type SyncStatus = 'local_only' | 'synced' | 'nas_only'
