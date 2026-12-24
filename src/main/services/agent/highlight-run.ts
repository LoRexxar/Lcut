import { createHash } from 'node:crypto'
import type { ImageContent } from '@earendil-works/pi-ai'
import type { Store } from '../../db'
import type { HighlightFailure, HighlightRunStatus, HighlightWork } from '../../../shared/ipc/agent'
import { diagnostic, errorKind, type DiagnosticUsage } from '../diagnostics'
import { ManualJobError } from '../queue'

export type HighlightErrorCode =
  | 'empty_response'
  | 'truncated_json'
  | 'json_parse_error'
  | 'schema_error'
  | 'time_out_of_bounds'
  | 'subtitle_mismatch'
  | 'duration_out_of_bounds'
  | 'invalid_reference'
  | 'timeout_no_output'
  | 'timeout_total'
  | 'network_error'
  | 'auth_error'
  | 'cancelled'
  | 'budget_exceeded'
  | 'stage_error'

export type HighlightCallMeta = {
  model?: string
  thinking?: string
  firstOutputMs?: number
  elapsedMs?: number
  stopReason?: string
  usage?: DiagnosticUsage
}

export type HighlightErrorMeta = HighlightCallMeta & {
  code?: HighlightErrorCode
  fieldPath?: string
  retryHint?: string
}

export type AskOptions = {
  phase?: string
  onMeta?: (meta: HighlightCallMeta) => void
}

export type Check = { phase: string; round?: number; parse: (raw: unknown) => unknown }
export type Ask = (
  instruction: string,
  input: object,
  role?: 'background' | 'chat',
  images?: ImageContent | ImageContent[],
  check?: Check,
  options?: AskOptions,
) => Promise<unknown>
type Unit = Pick<HighlightWork, 'kind' | 'index'>

export class HighlightStageError extends Error {
  constructor(
    readonly phase: string,
    readonly reason: string,
    readonly round?: number,
    readonly meta?: HighlightErrorMeta,
  ) {
    super(phase + '：' + reason)
  }
}

export const STAGE_TIMEOUTS: Record<string, { hardMs: number; idleMs: number }> = {
  分窗侦察: { hardMs: 75_000, idleMs: 50_000 },
  分窗修复: { hardMs: 65_000, idleMs: 45_000 },
  原句核证: { hardMs: 65_000, idleMs: 45_000 },
  续段复核: { hardMs: 65_000, idleMs: 45_000 },
  剪辑提案与查证: { hardMs: 80_000, idleMs: 50_000 },
  选题归并: { hardMs: 105_000, idleMs: 65_000 },
  独立文本审阅: { hardMs: 90_000, idleMs: 55_000 },
  独立视觉审阅: { hardMs: 120_000, idleMs: 75_000 },
  观众盲审: { hardMs: 120_000, idleMs: 75_000 },
}

export function stageTimeout(phase?: string, hasImages = false) {
  if (phase && STAGE_TIMEOUTS[phase]) return STAGE_TIMEOUTS[phase]
  return hasImages ? { hardMs: 120_000, idleMs: 75_000 } : { hardMs: 75_000, idleMs: 50_000 }
}

export type ParsedModelJson =
  | { ok: true; value: unknown }
  | { ok: false; code: 'empty_response' | 'truncated_json' | 'json_parse_error'; reason: string; retryHint: string }

function scanTopLevelObjects(source: string) {
  const objects: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0 && start >= 0) {
        objects.push(source.slice(start, i + 1))
        start = -1
      }
    }
  }
  return { objects, unclosed: depth > 0 || (inString && start >= 0) }
}

export function parseModelJson(text: string, stopReason?: string): ParsedModelJson {
  const trimmed = text.trim()
  if (!trimmed) {
    return {
      ok: false,
      code: 'empty_response',
      reason: '响应格式无效',
      retryHint: '上一轮模型返回空内容。请直接输出单个指定格式的 JSON 对象，不要留空。',
    }
  }
  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim()).filter(Boolean)
  const candidate = fenceMatches.length === 1 ? fenceMatches[0] : trimmed
  try {
    const parsed = JSON.parse(candidate) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed }
    return {
      ok: false,
      code: 'json_parse_error',
      reason: '响应格式无效',
      retryHint: '上一轮返回的顶层不是 JSON 对象。请只返回单个 JSON 对象（以 { 开头、} 结尾）。',
    }
  } catch {
    // Fall through to balanced object scan
  }
  const { objects, unclosed } = scanTopLevelObjects(candidate)
  if (objects.length > 1) {
    return {
      ok: false,
      code: 'json_parse_error',
      reason: '响应格式无效',
      retryHint: '上一轮输出了多个相邻的 JSON 对象。请合并并只输出单个完整 JSON 对象，不要附加额外对象。',
    }
  }
  if (unclosed || stopReason === 'length') {
    return {
      ok: false,
      code: 'truncated_json',
      reason: '响应格式无效',
      retryHint: '上一轮 JSON 输出被截断未闭合。请精简摘要和理由，确保输出完整闭合的单个 JSON 对象。',
    }
  }
  if (objects.length === 1) {
    try {
      const parsed = JSON.parse(objects[0]) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed }
    } catch {
      // Fall through to json_parse_error
    }
  }
  return {
    ok: false,
    code: 'json_parse_error',
    reason: '响应格式无效',
    retryHint: '上一轮 JSON 语法无法解析。请不要夹杂注释、尾逗号或多余说明，只返回单个合法 JSON 对象。',
  }
}

export const highlightKey = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Stored = { identity: string; statusJson: string }
const expiry = 14 * 24 * 60 * 60 * 1000

function classifyErrorCode(reason: string, error: unknown): HighlightErrorCode {
  if (error instanceof HighlightStageError && error.meta?.code) return error.meta.code
  if (reason === '取消或退出' || reason === '取消') return 'cancelled'
  if (reason === '超时') return 'timeout_total'
  if (reason === '权限或登录失败') return 'auth_error'
  if (reason === '模型或网络请求失败') return 'network_error'
  if (reason === '响应格式无效') return 'schema_error'
  return 'stage_error'
}

export class HighlightRun {
  readonly status: HighlightRunStatus
  private phase = '读取字幕和分析素材'
  private active = new Map<string, HighlightWork>()
  private last = new Map<string, string>()
  private requestCount = 0
  private outages = 0

  constructor(
    private db: Store['sqlite'],
    readonly jobId: number | undefined,
    private recordingId: number,
    skill: string,
    identity: string,
    private signal: AbortSignal,
    private stage: (label: string, refresh?: boolean) => void,
    options?: { fresh?: boolean },
  ) {
    const saved = jobId
      ? (db.prepare('SELECT identity,status_json statusJson FROM highlight_runs WHERE job_id=?').get(jobId) as Stored | undefined)
      : undefined
    if (saved && saved.identity !== identity) {
      const state = JSON.parse(saved.statusJson) as HighlightRunStatus
      db.prepare('UPDATE highlight_runs SET status_json=?,updated_at=? WHERE job_id=?')
        .run(
          JSON.stringify({ ...state, outcome: 'stale', active: [], reason: '素材、字幕、策略或模型配置已变化，请从头重新分析。' }),
          Date.now(),
          jobId,
        )
      throw new ManualJobError('素材、字幕、策略或模型配置已变化，请从头重新分析。')
    }
    const old = saved && (JSON.parse(saved.statusJson) as HighlightRunStatus)
    this.status = {
      outcome: 'running',
      windows: 0,
      scanned: 0,
      windowsProcessed: 0,
      windowsFailed: 0,
      candidates: 0,
      reviewed: 0,
      approved: 0,
      rejected: 0,
      candidatesFailed: 0,
      captions: 0,
      requests: old?.requests ?? 0,
      reused: old?.reused ?? 0,
      retries: old?.retries ?? 0,
      revision: old?.revision ?? 0,
      active: [],
      failures: [],
    }
    if (jobId && !saved) {
      let inherited = 0
      db.transaction(() => {
        // 新任务若未强制重跑且存在指纹完全一致的未完成检查点，先查出源任务，插入 highlight_runs 后再继承已验证步骤。
        const donor = !options?.fresh
          ? (db.prepare(`SELECT r.job_id jobId FROM highlight_runs r JOIN jobs j ON j.id=r.job_id
              WHERE r.recording_id=? AND r.skill=? AND r.identity=? AND r.job_id<>?
                AND j.status IN ('failed','cancelled')
                AND json_extract(r.status_json,'$.outcome') NOT IN ('stale','complete','empty')
                AND EXISTS(SELECT 1 FROM highlight_steps s WHERE s.job_id=r.job_id)
              ORDER BY r.job_id DESC LIMIT 1`).pluck().get(recordingId, skill, identity, jobId) as number | undefined)
          : undefined
        db.prepare('INSERT INTO highlight_runs(job_id,recording_id,skill,identity,status_json,updated_at) VALUES(?,?,?,?,?,?)')
          .run(jobId, recordingId, skill, identity, JSON.stringify(this.status), Date.now())
        if (donor !== undefined) {
          inherited = db.prepare(`INSERT OR IGNORE INTO highlight_steps(job_id,key,value)
            SELECT ?,key,value FROM highlight_steps WHERE job_id=?`).run(jobId, donor).changes
        }
        // 每个策略保留最近三次检查点，运行中任务和重启待恢复任务始终保留。
        db.prepare(`UPDATE highlight_runs SET status_json=json_set(status_json,'$.outcome','stale',
          '$.reason','检查点已超过保留范围，请从头重新分析。','$.active',json('[]')) WHERE job_id IN (
          SELECT r.job_id FROM highlight_runs r JOIN jobs j ON j.id=r.job_id
          WHERE j.status IN ('failed','cancelled') AND json_extract(r.status_json,'$.outcome')<>'stale' AND (r.updated_at<?
            OR (r.recording_id=? AND r.skill=? AND r.job_id NOT IN
              (SELECT job_id FROM highlight_runs WHERE recording_id=? AND skill=? ORDER BY job_id DESC LIMIT 3))))`)
          .run(Date.now() - expiry, recordingId, skill, recordingId, skill)
        db.prepare(`DELETE FROM highlight_steps WHERE job_id IN (SELECT job_id FROM highlight_runs
          WHERE json_extract(status_json,'$.outcome')='stale')`).run()
      })()
      if (inherited > 0) this.event('高光检查点继承', { phase: '初始化' }, String(inherited))
    }
    this.sync()
  }

  private event(
    event: string,
    work: Partial<HighlightWork> = {},
    result?: string,
    elapsedMs?: number,
    request?: number,
    meta?: HighlightErrorMeta,
  ) {
    if (!this.jobId) return
    diagnostic(event, {
      jobId: this.jobId,
      recordingId: this.recordingId,
      type: work.kind,
      index: work.index,
      phase: work.phase,
      round: work.round,
      attempt: work.attempt,
      result,
      elapsedMs,
      firstOutputMs: meta?.firstOutputMs,
      request,
      model: meta?.model,
      thinking: meta?.thinking,
      stopReason: meta?.stopReason,
      errorCode: meta?.code,
      fieldPath: meta?.fieldPath,
      usage: meta?.usage,
    })
  }

  sync(phase?: string) {
    if (this.status.outcome === 'running') this.signal.throwIfAborted()
    if (phase) this.phase = phase
    this.status.active = [...this.active.values()]
    if (this.jobId)
      this.db.prepare('UPDATE highlight_runs SET status_json=?,updated_at=? WHERE job_id=?')
        .run(JSON.stringify(this.status), Date.now(), this.jobId)
    this.stage(this.phase, true)
  }

  get<T>(key: string): T | undefined {
    if (!this.jobId) return
    const row = this.db.prepare('SELECT value FROM highlight_steps WHERE job_id=? AND key=?').pluck().get(this.jobId, key)
    return row === undefined ? undefined : (JSON.parse(String(row)) as T)
  }

  put(key: string, value: unknown) {
    this.signal.throwIfAborted()
    if (!this.jobId) return
    const data = JSON.stringify(value)
    if (data.length > 650_000) throw new HighlightStageError('保存检查点', '数据超出本地检查点上限')
    this.db.prepare('INSERT OR REPLACE INTO highlight_steps(job_id,key,value) VALUES(?,?,?)').run(this.jobId, key, data)
  }

  markReuse(unit: Unit, phase: string) {
    this.status.reused++
    this.event('高光检查点复用', { ...unit, phase })
  }

  note(event: string, unit: Unit, phase: string, result: string, meta?: HighlightErrorMeta) {
    this.event(event, { ...unit, phase }, result, undefined, undefined, meta)
  }

  invalidate(prefix: string) {
    const key = this.last.get(prefix)
    if (this.jobId && key) this.db.prepare('DELETE FROM highlight_steps WHERE job_id=? AND key=?').run(this.jobId, key)
  }

  async work<T>(unit: Unit, phase: string, run: () => Promise<T>) {
    const key = unit.kind + unit.index
    this.signal.throwIfAborted()
    this.active.set(key, { ...unit, phase, since: Date.now() })
    this.sync()
    try {
      return await run()
    } finally {
      this.active.delete(key)
      this.sync()
    }
  }

  ask(unit: Unit, prefix: string, send: Ask, budget: number): Ask {
    let calls = 0
    return async (instruction, input, role, images, check) => {
      if (!check) throw new Error('高光请求缺少阶段校验')
      const { phase, round } = check
      const key = prefix + ':' + phase + ':' + highlightKey([instruction, input, role])
      this.last.set(prefix, key)
      const stored = this.get<unknown>(key)
      if (stored !== undefined) {
        this.markReuse(unit, phase)
        return stored
      }
      const max = 2
      let lastHint: string | undefined
      for (let attempt = 1; attempt <= max; attempt++) {
        this.signal.throwIfAborted()
        if (this.outages >= 3)
          throw new HighlightStageError(phase, '模型连续不可用，暂缓剩余请求', round, { code: 'network_error' })
        if (++calls > budget)
          throw new HighlightStageError(phase, '已达到本阶段的请求上限，可继续未完成部分', round, { code: 'budget_exceeded' })
        const since = Date.now(), work = { ...unit, phase, round, attempt, since }, lane = unit.kind + unit.index
        this.active.set(lane, work)
        const request = ++this.requestCount
        this.status.requests++
        this.sync()
        this.event('高光模型请求', work, images ? '视觉' : '文本', undefined, request)
        let callMeta: HighlightCallMeta | undefined
        try {
          const promptText = attempt === 1
            ? instruction
            : instruction + '\n' + (lastHint || '请严格返回单个指定格式的 JSON 对象。')
          const raw = await send(promptText, input, role, images, undefined, {
            phase,
            onMeta: (meta) => { callMeta = meta },
          })
          this.signal.throwIfAborted()
          this.outages = 0
          this.event('高光模型响应', work, images ? '视觉' : '文本', Date.now() - since, request, callMeta)
          const result = check.parse(raw)
          this.put(key, result)
          return result
        } catch (error) {
          const reason = this.signal.aborted
            ? '取消或退出'
            : error instanceof HighlightStageError
              ? error.reason
              : errorKind(error)
          const errMeta: HighlightErrorMeta = {
            ...callMeta,
            ...(error instanceof HighlightStageError ? error.meta : undefined),
            code: classifyErrorCode(reason, error),
          }
          this.event('高光请求异常', work, reason, Date.now() - since, request, errMeta)
          this.signal.throwIfAborted()
          const canRetry =
            reason === '超时' ||
            reason === '模型或网络请求失败' ||
            reason === '响应格式无效' ||
            reason === '候选校验未通过' ||
            reason === '选题编号无效'
          if (reason === '权限或登录失败') this.outages = 3
          if (attempt === max && (reason === '超时' || reason === '模型或网络请求失败')) this.outages++
          if (!canRetry || attempt === max) throw new HighlightStageError(phase, reason, round, errMeta)
          lastHint = errMeta.retryHint
          this.status.retries = (this.status.retries ?? 0) + 1
          this.event('高光阶段重试', work, reason, undefined, request, errMeta)
        } finally {
          this.active.delete(lane)
          this.sync()
        }
      }
    }
  }

  failure(unit: Unit, phase: string, error: unknown) {
    this.signal.throwIfAborted()
    const item: HighlightFailure = error instanceof HighlightStageError
      ? { ...unit, phase: error.phase, reason: error.reason, round: error.round }
      : { ...unit, phase, reason: errorKind(error) }
    this.status.failures.push(item)
    const meta = error instanceof HighlightStageError ? error.meta : undefined
    this.event('高光阶段失败', item, item.reason, undefined, undefined, meta)
    this.sync()
  }

  finish(outcome: HighlightRunStatus['outcome'], reason: string) {
    this.status.outcome = outcome
    this.status.reason = reason
    this.active.clear()
    this.sync(reason)
    this.event('高光任务结局', {}, outcome)
    if (this.jobId && (outcome === 'complete' || outcome === 'empty' || outcome === 'stale')) {
      this.db.prepare('DELETE FROM highlight_steps WHERE job_id=?').run(this.jobId)
    }
  }
}

type ZodLikeIssue = { path?: (string | number | symbol)[]; code?: string; message?: string }
type ZodLikeSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error?: { issues?: ZodLikeIssue[] } }
}

function classifyIssueCode(issues: ZodLikeIssue[]): HighlightErrorCode {
  const joined = issues.map((i) => i.message ?? '').join(' ')
  if (/时间|越界|入点|出点|升序|重叠/.test(joined)) return 'time_out_of_bounds'
  if (/字幕|原句|不匹配/.test(joined)) return 'subtitle_mismatch'
  if (/时长|超限/.test(joined)) return 'duration_out_of_bounds'
  if (/编号|引用|clues|clip/.test(joined)) return 'invalid_reference'
  return 'schema_error'
}

export function formatIssuePaths(issues: ZodLikeIssue[]) {
  const paths = [...new Set(issues.map((i) => (i.path?.length ? i.path.map(String).join('.') : '$')))]
  return paths.slice(0, 3).join(', ') || '$'
}

export function checked<T>(
  schema: ZodLikeSchema<T>,
  phase: string,
  round?: number,
  options?: { hint?: (issues: ZodLikeIssue[]) => string | undefined },
): Check {
  return {
    phase,
    round,
    parse(raw) {
      const result = schema.safeParse(raw)
      if (!result.success) {
        const issues = result.error?.issues ?? []
        const fieldPath = formatIssuePaths(issues)
        const code = classifyIssueCode(issues)
        const customHint = options?.hint?.(issues)
        const retryHint =
          customHint ||
          `上一轮字段 ${fieldPath} 校验未通过（${code}）。请修正对应字段的类型、范围或必填项，仅返回单个合法 JSON 对象。`
        throw new HighlightStageError(phase, '响应格式无效', round, { code, fieldPath, retryHint })
      }
      return result.data
    },
  }
}
