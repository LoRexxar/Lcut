import { createHash } from 'node:crypto'
import type { ImageContent } from '@earendil-works/pi-ai'
import type { Store } from '../../db'
import type { HighlightFailure, HighlightRunStatus, HighlightWork } from '../../../shared/ipc/agent'
import { diagnostic, errorKind } from '../diagnostics'
import { ManualJobError } from '../queue'

export type Check = { phase: string; round?: number; parse: (raw: unknown) => unknown }
export type Ask = (instruction: string, input: object, role?: 'background' | 'chat', images?: ImageContent | ImageContent[], check?: Check) => Promise<unknown>
type Unit = Pick<HighlightWork, 'kind' | 'index'>
export class HighlightStageError extends Error {
  constructor(readonly phase: string, readonly reason: string, readonly round?: number) {
    super(phase + '：' + reason)
  }
}
export const highlightKey = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Stored = { identity: string; statusJson: string }
const expiry = 14 * 24 * 60 * 60 * 1000

export class HighlightRun {
  readonly status: HighlightRunStatus
  private phase = '读取字幕和分析素材'
  private active = new Map<string, HighlightWork>()
  private last = new Map<string, string>()
  private requestCount = 0
  private outages = 0

  constructor(private db: Store['sqlite'], readonly jobId: number | undefined, private recordingId: number,
    skill: string, identity: string, private signal: AbortSignal, private stage: (label: string, refresh?: boolean) => void) {
    const saved = jobId ? db.prepare('SELECT identity,status_json statusJson FROM highlight_runs WHERE job_id=?')
      .get(jobId) as Stored | undefined : undefined
    if (saved && saved.identity !== identity) {
      const state = JSON.parse(saved.statusJson) as HighlightRunStatus
      db.prepare('UPDATE highlight_runs SET status_json=?,updated_at=? WHERE job_id=?')
        .run(JSON.stringify({ ...state, outcome: 'stale', active: [], reason: '素材、字幕、策略或模型配置已变化，请从头重新分析。' }), Date.now(), jobId)
      throw new ManualJobError('素材、字幕、策略或模型配置已变化，请从头重新分析。')
    }
    const old = saved && JSON.parse(saved.statusJson) as HighlightRunStatus
    this.status = { outcome: 'running', windows: 0, scanned: 0, candidates: 0, reviewed: 0, approved: 0,
      rejected: 0, captions: 0, requests: old?.requests ?? 0, reused: old?.reused ?? 0, revision: old?.revision ?? 0,
      active: [], failures: [] }
    if (jobId && !saved) db.transaction(() => {
      // 每个策略保留最近三次检查点，运行中任务和重启待恢复任务始终保留。
      db.prepare(`UPDATE highlight_runs SET status_json=json_set(status_json,'$.outcome','stale',
        '$.reason','检查点已超过保留范围，请从头重新分析。','$.active',json('[]')) WHERE job_id IN (
        SELECT r.job_id FROM highlight_runs r JOIN jobs j ON j.id=r.job_id
        WHERE j.status IN ('failed','cancelled') AND json_extract(r.status_json,'$.outcome')<>'stale' AND (r.updated_at<?
          OR (r.recording_id=? AND r.skill=? AND r.job_id NOT IN
            (SELECT job_id FROM highlight_runs WHERE recording_id=? AND skill=? ORDER BY job_id DESC LIMIT 2))))`)
        .run(Date.now() - expiry, recordingId, skill, recordingId, skill)
      db.prepare(`DELETE FROM highlight_steps WHERE job_id IN (SELECT job_id FROM highlight_runs
        WHERE json_extract(status_json,'$.outcome')='stale')`).run()
      db.prepare('INSERT INTO highlight_runs(job_id,recording_id,skill,identity,status_json,updated_at) VALUES(?,?,?,?,?,?)')
        .run(jobId, recordingId, skill, identity, JSON.stringify(this.status), Date.now())
    })()
    this.sync()
  }

  private event(event: string, work: Partial<HighlightWork> = {}, result?: string, elapsedMs?: number, request?: number) {
    if (this.jobId) diagnostic(event, { jobId: this.jobId, recordingId: this.recordingId, type: work.kind,
      index: work.index, phase: work.phase, round: work.round, attempt: work.attempt, result, elapsedMs, request })
  }

  sync(phase?: string) {
    if (this.status.outcome === 'running') this.signal.throwIfAborted()
    if (phase) this.phase = phase
    this.status.active = [...this.active.values()]
    if (this.jobId) this.db.prepare('UPDATE highlight_runs SET status_json=?,updated_at=? WHERE job_id=?')
      .run(JSON.stringify(this.status), Date.now(), this.jobId)
    this.stage(this.phase, true)
  }

  get<T>(key: string): T | undefined {
    if (!this.jobId) return
    const row = this.db.prepare('SELECT value FROM highlight_steps WHERE job_id=? AND key=?').pluck().get(this.jobId, key)
    return row === undefined ? undefined : JSON.parse(String(row)) as T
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

  invalidate(prefix: string) {
    const key = this.last.get(prefix)
    if (this.jobId && key) this.db.prepare('DELETE FROM highlight_steps WHERE job_id=? AND key=?').run(this.jobId, key)
  }

  async work<T>(unit: Unit, phase: string, run: () => Promise<T>) {
    const key = unit.kind + unit.index
    this.signal.throwIfAborted()
    this.active.set(key, { ...unit, phase, since: Date.now() })
    this.sync()
    try { return await run() } finally {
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
      for (let attempt = 1; attempt <= max; attempt++) {
        this.signal.throwIfAborted()
        if (this.outages >= 2) throw new HighlightStageError(phase, '模型连续不可用，暂缓剩余请求', round)
        if (++calls > budget) throw new HighlightStageError(phase, '已达到本阶段的请求上限，可继续未完成部分', round)
        const since = Date.now(), work = { ...unit, phase, round, attempt, since }, lane = unit.kind + unit.index
        this.active.set(lane, work)
        const request = ++this.requestCount
        this.status.requests++
        this.sync()
        this.event('高光模型请求', work, images ? '视觉' : '文本', undefined, request)
        try {
          const raw = await send(attempt === 1 ? instruction : instruction + '\n请严格返回单个指定格式的 JSON 对象。', input, role, images)
          this.signal.throwIfAborted()
          this.outages = 0
          this.event('高光模型响应', work, images ? '视觉' : '文本', Date.now() - since, request)
          const result = check.parse(raw)
          this.put(key, result)
          return result
        } catch (error) {
          const reason = this.signal.aborted ? '取消或退出' : error instanceof HighlightStageError ? error.reason : errorKind(error)
          this.event('高光请求异常', work, reason, Date.now() - since, request)
          this.signal.throwIfAborted()
          const canRetry = reason === '超时' || reason === '模型或网络请求失败' || reason === '响应格式无效'
          if (reason === '权限或登录失败') this.outages = 2
          if (attempt === max && (reason === '超时' || reason === '模型或网络请求失败')) this.outages++
          if (!canRetry || attempt === max) throw new HighlightStageError(phase, reason, round)
          this.event('高光阶段重试', work, reason)
        } finally {
          this.active.delete(lane)
          this.sync()
        }
      }
    }
  }

  failure(unit: Unit, phase: string, error: unknown) {
    this.signal.throwIfAborted()
    const item: HighlightFailure = error instanceof HighlightStageError ? { ...unit, phase: error.phase, reason: error.reason, round: error.round }
      : { ...unit, phase, reason: errorKind(error) }
    this.status.failures.push(item)
    this.event('高光阶段失败', item, item.reason)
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

export function checked<T>(schema: { safeParse(value: unknown): { success: boolean; data?: T } }, phase: string, round?: number): Check {
  return { phase, round, parse(raw) {
    const result = schema.safeParse(raw)
    if (!result.success) throw new HighlightStageError(phase, '响应格式无效', round)
    return result.data
  } }
}
