import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { batchPlan, dedupePlan, duplicateQuery, recordingQuery, type DuplicateGroup, type DuplicateQuery } from '../../../shared/ipc/management'
import type { LibraryManagement } from '../library/management'
import { mediaInputs, type MediaResults, type Params } from '../../../shared/ipc/media'
import { defaultBili } from '../publish'
import {
  extractProposal,
  operationInputs as ops,
  type Execution,
  type LibraryOperation,
  type AiSettings,
  publishProposal,
  pullProposal,
  proposalSchema,
  skillName,
  type Card,
  type Proposal,
} from '../../../shared/ipc/agent'
import type { Extractor } from '../extractor'
import type { SubtitleSearch } from '../search'
import type { Storage } from '../sync/storage'
import type { JobQueue } from '../queue'
import { candidates, type RecordingInsights } from './insights'
import { sourceStatus, visibleAsset, visibleRecording } from '../library/visibility'

const id = z.number().int().positive(),
  ms = z.number().int().nonnegative()
function tool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (args: z.output<S>, signal?: AbortSignal) => unknown,
): AgentTool {
  return {
    name: 'lcut_' + name,
    label: description,
    description,
    parameters: z.toJSONSchema(schema, { io: 'input', target: 'draft-7' }),
    async execute(_id, raw, signal) {
      signal?.throwIfAborted()
      const result = await run(schema.parse(raw), signal)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
    },
  }
}

type OperationName = 'scanLibrary' | 'asr' | 'retryFailedAsr' | 'favoriteSave' | 'favoriteRemove' | 'favorites' | 'transcript' | 'aiReveal' | 'pubCreate' | 'setDirectoryPriority' | 'aiSettings' | 'locations'
type Operations = { [K in OperationName]: (input: Params<K>) => MediaResults[K] | Promise<MediaResults[K]> }

export class AgentTools {
  constructor(
    readonly insights: RecordingInsights,
    private search: Pick<SubtitleSearch, 'find'>,
    private storage: Pick<Storage, 'locations'>,
    private extractor: Pick<Extractor, 'plan'>,
    private queue: () => JobQueue,
    private pull: (id: number) => number,
    private management: LibraryManagement,
    private methods: () => Operations,
  ) {}
  selection(ids: number[]) {
    return ids.length ? this.management.preview(ids).recordings : []
  }
  private validate(proposal: Proposal) {
    if (proposal.kind === 'batch_manage' || proposal.kind === 'dedupe_cleanup' || proposal.kind === 'operation') return
    const record = this.insights.recording(proposal.input.recordingId)
    if (proposal.kind === 'pull' && record.syncStatus !== 'nas_only')
      throw new Error('此录像当前并非仅存于极空间')
    if (
      proposal.kind === 'extract' &&
      record.durationMs &&
      proposal.input.ranges.some((r) => r.endMs > record.durationMs!)
    )
      throw new Error('片段超出录像时长')
    if (
      proposal.kind === 'publish' &&
      proposal.input.assetId &&
      !this.insights.db
        .prepare('SELECT 1 FROM publish_assets WHERE id=? AND recording_id=?')
        .get(proposal.input.assetId, record.id)
    )
      throw new Error('成片与录像不匹配')
  }
  definitions(userText = '', session = '', mode: AiSettings['executionMode'] = 'confirm') {
    const insights = this.insights
    const scans: { scope: DuplicateQuery; groups: DuplicateGroup[] }[] = []
    const propose = (proposal: Proposal) => {
      this.validate(proposal)
      return { id: randomUUID(), proposal, status: 'pending', jobs: [] } satisfies Card
    }
    const finish = async (card: Card) => {
      const p = card.proposal
      const physical = p.kind === 'dedupe_cleanup' ||
        (p.kind === 'batch_manage' && ['delete', 'evict'].includes(p.input.action.type))
      return mode === 'direct' && !physical ? this.decide(session, card, true) : card
    }
    const action = (input: LibraryOperation) => finish(propose({ kind: 'operation', input }))
    const extract = (input: Params<'extract'>) => {
      if (input.directory && !userText.replaceAll('\\', '/').toLowerCase().includes(input.directory.replaceAll('\\', '/').toLowerCase()))
        throw new Error('自定义导出目录必须由用户在本轮明确指定')
      return finish(propose({ kind: 'extract', input }))
    }
    return [
      tool('read_skill', '按名称读取已发现的高光技能 SKILL.md 全文，作为选片方法资料', z.strictObject({ name: skillName }),
        async ({ name }) => {
          const { content, source } = await insights.skills.read(name)
          return { name, source, content }
        }),
      tool('get_audio_peaks', '读取录像中显著的音频能量爆点，每项含绝对毫秒和峰值、均方根分贝。无可用音频时返回空列表',
        z.strictObject({ recordingId: id }),
        ({ recordingId }, signal) => insights.audioPeaks(recordingId, signal)),
      tool('scan_library', '扫描指定启用目录或全部启用的本地和极空间录像目录', z.strictObject({ directoryId: id.optional() }),
        (input) => action({ op: 'scan', ...input })),
      tool('run_asr', '转写指定录像，可选引擎和降噪；或重试单条或全部失败项', z.union([ops.asr, ops.retry]), action),
      tool('extract_clips', '按毫秒时间区间或字幕首尾 ID 提取片段。导出目录默认使用应用设置；只可使用用户指定的自定义路径',
        extractProposal.extend({
          ranges: extractProposal.shape.ranges.optional(),
          cues: z.array(z.strictObject({ firstCueId: id, lastCueId: id, title: z.string().trim().max(160).optional() })).max(200).optional(),
        }).refine((x) => !!x.ranges?.length !== !!x.cues?.length, '请选择时间区间或字幕区间'),
        async ({ cues, ranges, ...input }) => {
          if (ranges) return extract({ ...input, ranges })
          const transcript = await this.methods().transcript(input.recordingId)
          const byId = new Map(transcript.map((cue) => [cue.id, cue]))
          return extract({
            ...input,
            ranges: cues!.map(({ firstCueId, lastCueId, title }) => {
              const first = byId.get(firstCueId), last = byId.get(lastCueId)
              if (!first || !last || first.startMs > last.startMs) throw new Error('字幕不属于当前录像或起止顺序无效')
              return { startMs: first.startMs, endMs: last.endMs, title: title || first.text.slice(0, 160) }
            }),
          })
        }),
      tool('manage_favorites', '列出、收藏、移除收藏记录或导出已收藏片段',
        z.union([
          ops.favorite, ops.unfavorite,
          z.strictObject({ op: z.literal('list'), recordingId: id }),
          z.strictObject({ op: z.literal('export'), id, subtitles: z.boolean().default(false) }),
        ]),
        async (input) => {
          if (input.op === 'favorite_save' || input.op === 'favorite_remove') return action(input)
          const favorites = await this.methods().favorites(undefined)
          if (input.op === 'list') return favorites.filter((favorite) => favorite.recordingId === input.recordingId)
          const favorite = favorites.find((f) => f.id === input.id)
          if (!favorite) throw new Error('收藏片段不存在')
          const { recordingId, title, startMs, endMs } = favorite
          return extract({ recordingId, ranges: [{ title, startMs, endMs }], mode: 'lossless', subtitles: input.subtitles })
        }),
      tool('manage_files', '重命名录像标题、调整目录优先级、打开本地文件位置、批量设置元数据、备份、拉取或确认后冷释放',
        z.union([ops.rename, ops.priority, ops.reveal, z.strictObject({ op: z.literal('batch'), plan: batchPlan })]),
        async (input) => {
          if (input.op !== 'batch') return action(input)
          if (input.plan.action.type === 'delete') throw new Error('删除操作请使用带快照的清理草案工具')
          const batchPreview = this.management.preview(input.plan.recordingIds, input.plan.groupId)
          if (!batchPreview.total) throw new Error('所选录像不存在')
          return finish({ ...propose({ kind: 'batch_manage', input: input.plan }), batchPreview })
        }),
      tool('create_publish_draft', '按目标平台和可选账号创建本地投稿草稿。支持标题、简介、标签、话题和定时；此工具不会向平台投稿',
        ops.draft, action),
      tool(
        'query_recordings',
        '按目录、存储状态、主播、分类、转写状态、关键词、时间和排序查询录像，最多 200 条',
        recordingQuery,
        ({ limit, ...filter }) => this.management.query(filter, limit),
      ),
      tool(
        'scan_duplicates',
        '只读扫描重复副本。可按分组、目录、同一文件夹和重复类型筛选，返回副本 ID、格式、大小与验证时间',
        duplicateQuery.extend({ limit: z.number().int().min(1).max(200).default(50) }),
        async ({ limit, ...scope }, signal) => {
          const data = await this.management.duplicates(signal ?? AbortSignal.timeout(180000), scope)
          const groups = data.slice(0, limit)
          scans.push({ scope, groups })
          const counts = { exact: 0, format_variant: 0, suspected: 0 }
          for (const group of data) counts[group.kind]++
          return {
            total: data.length,
            counts,
            groups: groups.map(({ id: groupId, ...group }) => ({ groupId, ...group })),
          }
        },
      ),
      tool(
        'propose_batch_manage',
        '提请用户确认批量治理。只有用户明确要求删除时才可生成删除草案',
        batchPlan,
        (input) => {
          if (
            input.action.type === 'delete' &&
            (!/删除|移除|移入回收站/.test(userText) ||
              /不要.{0,12}(?:删|移除)|禁止删|不删除|仅检查/.test(userText))
          )
            throw new Error('只有用户在此轮明确要求删除时才可生成删除草案')
          const batchPreview = this.management.preview(input.recordingIds, input.groupId)
          if (!batchPreview.total) throw new Error('所选录像不存在')
          return finish({
            ...propose({ kind: 'batch_manage', input }),
            batchPreview,
            snapshot:
              input.action.type === 'delete' ? batchPreview.snapshot : undefined,
          } satisfies Card)
        },
      ),
      tool(
        'propose_dedupe_cleanup',
        '当用户明确要求清理或去重时，用本轮扫描返回的副本 ID 生成需人工确认的草案。沿用扫描分组、目录及同一文件夹范围，每组明确保留副本',
        dedupePlan,
        (input) => {
          if (!/清理|删除|移除|去重/.test(userText) ||
              /(?:不要|禁止|无需|暂不|先不|不必|只分析|仅分析|只读).{0,12}(?:删|移除|清理|去重)|不删除|(?:仅|只)检查(?:重复|副本|录像|$)/.test(userText))
            throw new Error('先向用户展示只读去重建议')
          const matchesScan = input.groups.every((item) => scans.some(({ scope, groups }) =>
            scope.groupId === input.groupId && scope.directoryId === input.directoryId &&
            !!scope.sameDirectoryOnly === !!input.sameDirectoryOnly && groups.some((group) =>
              group.kind === item.kind && group.copies.some((copy) => copy.id === item.keepLocationId) &&
              item.deleteLocationIds.every((id) => group.copies.some((copy) => copy.id === id)),
            ),
          ))
          if (!matchesScan) throw new Error('请先在本轮扫描范围内核对要保留和清理的副本')
          return {
            ...propose({ kind: 'dedupe_cleanup', input }),
            dedupePreview: this.management.describeDedupe(input),
            snapshot: this.management.snapshot(
              input.groups.flatMap((g) => [g.keepLocationId, ...g.deleteLocationIds]),
              true,
            ),
          } satisfies Card
        },
      ),
      tool(
        'search_subtitles',
        '跨录像检索字幕，支持本地、极空间、双端同步等来源范围，from 和 until 为 Unix 毫秒时间',
        mediaInputs.search.strict(),
        async (q, signal) => (await this.search.find(q, signal)).slice(0, 12),
      ),
      tool(
        'read_transcript_window',
        '读取录像时间窗字幕，单位毫秒，最多三百句',
        z.strictObject({ recordingId: id, startMs: ms, endMs: ms }).refine((x) => x.endMs > x.startMs),
        async (x) => {
          if (!insights.db.prepare(`SELECT 1 WHERE ${visibleRecording('?')}`).get(x.recordingId)) throw new Error('录像当前没有可用来源')
          return insights.window(x.recordingId, x.startMs, x.endMs)
        },
      ),
      tool(
        'get_library_status',
        '查询录像库或指定录像、高光、成片与存储位置',
        z.strictObject({ recordingId: id.optional() }),
        async ({ recordingId: r }) => {
          const db = insights.db
          if (!r)
            return {
              counts: db
                .prepare(`SELECT ${sourceStatus('r.id')} status,count(*) count FROM recordings r WHERE ${visibleRecording('r.id')} GROUP BY status`)
                .all(),
              groups: this.management.groups(),
              directories: this.management.directories(),
              recent: db
                .prepare(
                  `SELECT id,title,streamer_name streamer FROM recordings r WHERE ${visibleRecording('r.id')} ORDER BY recorded_at DESC LIMIT 30`,
                )
                .all(),
            }
          if (!db.prepare(`SELECT 1 WHERE ${visibleRecording('?')}`).get(r)) throw new Error('录像当前没有可用来源')
          return {
            recording: insights.recording(r),
            ...(await insights.get(r)),
            locations: (await this.methods().locations(r))
              .map(({ directoryId, dirName, file, kind, state, verifiedAt }) => ({
                directoryId,
                dirName,
                file,
                kind,
                state,
                verifiedAt,
              })),
            assets: db
              .prepare(`SELECT id,title,duration_ms durationMs FROM publish_assets a WHERE recording_id=? AND ${visibleAsset('a')}`)
              .all(r),
          }
        },
      ),
      tool(
        'save_highlights',
        '按字幕推荐高光，每条有效时长 20 秒至 5 分钟。可用 1–8 个有序 segments 跳过冷场，保留同一事件的铺垫与结果。评分 0 至 100',
        z.strictObject({ recordingId: id, highlights: candidates.min(1) }),
        (input) => finish(propose({ kind: 'highlights', input: { ...input, highlights: insights.prepareRecommendations(input.recordingId, input.highlights) } })),
      ),
      tool('propose_extract_clips', '生成需用户确认的片段提取草案，默认无损', extractProposal, extract,
      ),
      tool('propose_nas_pull', '生成需用户确认的极空间拉回草案', pullProposal, (input) =>
        finish(propose({ kind: 'pull', input })),
      ),
      tool('propose_publish_drafts', '按所选平台生成差异化文案草案，供用户保存', publishProposal, (input) =>
        finish(propose({ kind: 'publish', input })),
      ),
    ]
  }
  drafts(): Card[] {
    const rows = this.insights.db
      .prepare('SELECT card,draft FROM agent_decisions WHERE draft IS NOT NULL ORDER BY rowid DESC')
      .all() as { card: string; draft: string }[]
    return rows.map((r) => ({
      id: r.card,
      proposal: { kind: 'publish', input: publishProposal.parse(JSON.parse(r.draft)) },
      status: 'confirmed',
      jobs: [],
    }))
  }
  private async execute(op: LibraryOperation): Promise<{ jobs?: number[]; execution: Execution }> {
    const m = this.methods()
    switch (op.op) {
      case 'scan': return { jobs: await m.scanLibrary(op.directoryId), execution: { message: '已加入目录扫描' } }
      case 'asr': {
        return { jobs: [await m.asr({ id: op.recordingId, engine: op.engine, denoise: op.denoise })], execution: { recordingId: op.recordingId, message: '已加入字幕转写' } }
      }
      case 'retry_asr':
        return { jobs: await m.retryFailedAsr(op.recordingId), execution: { recordingId: op.recordingId, message: '已处理失败转写请求' } }
      case 'favorite_save':
        return { execution: { recordingId: op.recordingId, message: '已保存收藏 #' + await m.favoriteSave({ recordingId: op.recordingId, range: op.range }) } }
      case 'favorite_remove':
        await m.favoriteRemove(op.id)
        return { execution: { message: '已移除收藏记录 #' + op.id } }
      case 'rename':
        if (!this.insights.db.prepare('UPDATE recordings SET title=? WHERE id=?').run(op.title, op.recordingId).changes)
          throw new Error('录像不存在')
        return { execution: { recordingId: op.recordingId, message: '已更新录像标题' } }
      case 'priority':
        await m.setDirectoryPriority({ id: op.directoryId, priority: op.priority })
        return { execution: { message: '已更新目录优先级' } }
      case 'reveal':
        await m.aiReveal({ kind: op.kind, id: op.id })
        return { execution: { message: '已在资源管理器中打开文件位置' } }
      case 'publish_draft':
        return { execution: {
          asset: op.asset,
          drafts: await m.pubCreate({ asset: op.asset, targets: op.targets, submit: false, bili: defaultBili }),
          message: '已创建发布草稿',
        } }
    }
  }
  decision(session: string, card: Card): Card {
    const row = this.insights.db
      .prepare('SELECT status,jobs,result FROM agent_decisions WHERE session=? AND card=?')
      .get(session, card.id) as { status: Card['status']; jobs: string; result: string | null } | undefined
    if (!row) return card
    const stored = row.result ? JSON.parse(row.result) as NonNullable<Card['result']> | { execution: Execution } : undefined
    const result = stored && !('execution' in stored) ? stored : undefined
    const execution = stored && 'execution' in stored ? stored.execution : card.execution
    return { ...card, status: row.status, jobs: [...JSON.parse(row.jobs), ...(result?.jobs ?? [])], result, execution }
  }
  async decide(session: string, card: Card, confirm: boolean) {
    const current = this.decision(session, card)
    if (current.status !== 'pending') return current
    const p = proposalSchema.parse(card.proposal)
    if (confirm) this.validate(p)
    const jobs = confirm && p.kind === 'extract' ? await this.extractor.plan(p.input) : null
    const performed = confirm && p.kind === 'operation' ? await this.execute(p.input) : undefined
    return this.insights.db.transaction(() => {
      const prior = this.decision(session, card)
      if (prior.status !== 'pending') return prior
      if (confirm) this.validate(p)
      if (confirm && p.kind === 'highlights')
        this.insights.write(p.input.recordingId, 'pi_agent', p.input.highlights)
      const ids =
        confirm && (p.kind === 'batch_manage' || p.kind === 'dedupe_cleanup')
          ? [
              this.queue().enqueue(
                'library_manage',
                { session, card: card.id, proposal: p, snapshot: card.snapshot },
                1,
              ),
            ]
          : jobs
            ? this.queue().enqueueBatch('extract', jobs, 1)
            : confirm && p.kind === 'pull'
              ? [this.pull(p.input.recordingId)]
              : performed?.jobs ?? []
      const execution = performed?.execution ?? (jobs && p.kind === 'extract' ? {
        recordingId: p.input.recordingId,
        paths: jobs.map((job, i) => ({ job: ids[i], file: job.file })),
        message: '已加入片段导出',
      } : undefined)
      const result: Card = { ...card, status: confirm ? 'confirmed' : 'ignored', jobs: ids, execution }
      this.insights.db
        .prepare('INSERT INTO agent_decisions(card,session,status,jobs,draft,result) VALUES(?,?,?,?,?,?)')
        .run(
          card.id,
          session,
          result.status,
          JSON.stringify(ids),
          confirm && p.kind === 'publish' ? JSON.stringify(p.input) : null,
          execution ? JSON.stringify({ execution }) : null,
        )
      return result
    })()
  }
}
