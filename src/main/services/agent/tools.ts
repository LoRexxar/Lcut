import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { batchPlan, dedupePlan, recordingQuery } from '../../../shared/ipc/management'
import type { LibraryManagement } from '../library/management'
import { mediaInputs } from '../../../shared/ipc/media'
import {
  extractProposal,
  publishProposal,
  pullProposal,
  proposalSchema,
  type Card,
  type Proposal,
} from '../../../shared/ipc/agent'
import type { Extractor } from '../extractor'
import type { SubtitleSearch } from '../search'
import type { Storage } from '../sync/storage'
import type { JobQueue } from '../queue'
import { candidates, type RecordingInsights } from './insights'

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

export class AgentTools {
  constructor(
    readonly insights: RecordingInsights,
    private search: Pick<SubtitleSearch, 'find'>,
    private storage: Pick<Storage, 'locations'>,
    private extractor: Pick<Extractor, 'plan'>,
    private queue: () => JobQueue,
    private pull: (id: number) => number,
    private management: LibraryManagement,
  ) {}
  selection(ids: number[]) {
    return ids.length ? this.management.preview(ids).recordings : []
  }
  private validate(proposal: Proposal) {
    if (proposal.kind === 'batch_manage' || proposal.kind === 'dedupe_cleanup') return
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
  definitions(userText = '') {
    const insights = this.insights
    const propose = (proposal: Proposal) => {
      this.validate(proposal)
      return { id: randomUUID(), proposal, status: 'pending', jobs: [] } satisfies Card
    }
    return [
      tool(
        'query_recordings',
        '按目录、存储状态、主播、分类、转写状态、关键词、时间和排序查询录像，最多 200 条',
        recordingQuery,
        ({ limit, ...filter }) => this.management.query(filter, limit),
      ),
      tool(
        'scan_duplicates',
        '只读扫描全库精确和疑似重复副本，返回保留建议和预计释放空间',
        z.strictObject({}),
        (_, signal) => this.management.duplicates(signal ?? AbortSignal.timeout(180000)),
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
          const batchPreview = this.management.preview(input.recordingIds)
          if (!batchPreview.total) throw new Error('所选录像不存在')
          return {
            ...propose({ kind: 'batch_manage', input }),
            batchPreview,
            snapshot:
              input.action.type === 'delete' ? this.management.snapshot(input.recordingIds) : undefined,
          } satisfies Card
        },
      ),
      tool(
        'propose_dedupe_cleanup',
        '用去重扫描提供的副本 ID 生成需人工确认的清理草案，每组必须明确保留副本',
        dedupePlan,
        (input) => {
          if (!/清理|删除|移除/.test(userText) || /不要.*(?:删|清理)|禁止删|不删除|仅检查/.test(userText))
            throw new Error('先向用户展示只读去重建议')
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
        '跨录像检索字幕，from 和 until 为 Unix 毫秒时间',
        mediaInputs.search.strict(),
        async (q, signal) => (await this.search.find(q, signal)).slice(0, 12),
      ),
      tool(
        'read_transcript_window',
        '读取录像时间窗字幕，单位毫秒，最多三百句',
        z.strictObject({ recordingId: id, startMs: ms, endMs: ms }).refine((x) => x.endMs > x.startMs),
        (x) => insights.window(x.recordingId, x.startMs, x.endMs),
      ),
      tool(
        'get_library_status',
        '查询录像库或指定录像、高光、成片与存储位置',
        z.strictObject({ recordingId: id.optional() }),
        ({ recordingId: r }) => {
          const db = insights.db
          if (!r)
            return {
              counts: db
                .prepare('SELECT sync_status status,count(*) count FROM recordings GROUP BY sync_status')
                .all(),
              directories: db
                .prepare('SELECT id,name,kind FROM storage_directories WHERE is_cache=0 ORDER BY id')
                .all(),
              recent: db
                .prepare(
                  'SELECT id,title,streamer_name streamer FROM recordings ORDER BY recorded_at DESC LIMIT 30',
                )
                .all(),
            }
          return {
            recording: insights.recording(r),
            ...insights.get(r),
            locations: this.storage
              .locations(r)
              .map(({ directoryId, dirName, file, kind, state, verifiedAt }) => ({
                directoryId,
                dirName,
                file,
                kind,
                state,
                verifiedAt,
              })),
            assets: db
              .prepare('SELECT id,title,duration_ms durationMs FROM publish_assets WHERE recording_id=?')
              .all(r),
          }
        },
      ),
      tool(
        'save_highlights',
        '生成高光草案，用户确认后保存，评分 0 至 100',
        z.strictObject({ recordingId: id, highlights: candidates.min(1) }),
        (input) => propose({ kind: 'highlights', input }),
      ),
      tool('propose_extract_clips', '生成需用户确认的片段提取草案，默认无损', extractProposal, (input) =>
        propose({ kind: 'extract', input }),
      ),
      tool('propose_nas_pull', '生成需用户确认的极空间拉回草案', pullProposal, (input) =>
        propose({ kind: 'pull', input }),
      ),
      tool('propose_publish_drafts', '按所选平台生成差异化文案草案，供用户保存', publishProposal, (input) =>
        propose({ kind: 'publish', input }),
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
  decision(session: string, card: Card): Card {
    const row = this.insights.db
      .prepare('SELECT status,jobs,result FROM agent_decisions WHERE session=? AND card=?')
      .get(session, card.id) as { status: Card['status']; jobs: string; result: string | null } | undefined
    if (!row) return card
    const result = row.result ? (JSON.parse(row.result) as Card['result']) : undefined
    return { ...card, status: row.status, jobs: [...JSON.parse(row.jobs), ...(result?.jobs ?? [])], result }
  }
  async decide(session: string, card: Card, confirm: boolean) {
    const current = this.decision(session, card)
    if (current.status !== 'pending') return current
    const p = proposalSchema.parse(card.proposal)
    if (confirm) this.validate(p)
    const jobs = confirm && p.kind === 'extract' ? await this.extractor.plan(p.input) : null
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
              : []
      const result: Card = { ...card, status: confirm ? 'confirmed' : 'ignored', jobs: ids }
      this.insights.db
        .prepare('INSERT INTO agent_decisions(card,session,status,jobs,draft) VALUES(?,?,?,?,?)')
        .run(
          card.id,
          session,
          result.status,
          JSON.stringify(ids),
          confirm && p.kind === 'publish' ? JSON.stringify(p.input) : null,
        )
      return result
    })()
  }
}
