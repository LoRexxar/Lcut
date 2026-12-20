import { and, asc, count, desc, eq, getTableColumns, notInArray, sql } from 'drizzle-orm'
import type { Store } from '../../db'
import { jobs, recordings } from '../../db/schema'
import { asrOrder, asrRecording } from './asr-order'

type Job = typeof jobs.$inferSelect
type Handler = {
  concurrency: number
  run: (job: Job, progress: (percent: number) => void, signal: AbortSignal) => Promise<void | string>
}

export class ManualJobError extends Error {}
export class WaitForRecording extends Error {
  constructor(readonly until: number) { super('等待录制结束') }
}

export class JobQueue {
  private readonly active = new Map<number, Promise<void>>()
  private readonly controllers = new Map<number, AbortController>()
  private readonly stopSignal = new AbortController()
  private started = false
  private recovered = false
  private schedulePending = false
  private notice?: NodeJS.Timeout
  private wake?: NodeJS.Timeout

  constructor(
    private db: Store['orm'],
    private handlers: Record<string, Handler>,
    private changed: () => void,
  ) {}

  start() {
    if (this.started) return
    this.recover()
    this.started = true
    this.notify()
  }

  recover() {
    if (this.recovered) return
    // 中断的旧尝试若已有同一录像的后续请求，恢复后只执行后续请求。
    this.db.run(sql`UPDATE jobs AS prior SET status='cancelled',resume_at=NULL,updated_at=${Date.now()}
      WHERE prior.type='asr' AND prior.status IN ('pending','waiting','running') AND EXISTS (
        SELECT 1 FROM jobs newer WHERE newer.type='asr' AND newer.id>prior.id
          AND newer.status IN ('pending','waiting','running')
          AND ${sql.raw(asrRecording('newer'))}=${sql.raw(asrRecording('prior'))})`)
    // 被进程中断的尝试不消耗失败重试预算。
    this.db
      .update(jobs)
      .set({
        status: 'pending',
        progress: 0,
        attempts: sql`max(0, attempts - 1)`,
        resumeAt: null,
        updatedAt: Date.now(),
      })
      .where(eq(jobs.status, 'running'))
      .run()
    this.recovered = true
  }

  list() {
    const running = this.db.select().from(jobs).where(eq(jobs.status, 'running')).all()
    const pending = this.db.select().from(jobs).where(sql`${jobs.status} IN ('pending','waiting')`)
      .orderBy(desc(jobs.id)).limit(Math.max(0, 300 - running.length)).all()
    const history = this.db.select().from(jobs).where(notInArray(jobs.status, ['running', 'pending', 'waiting']))
      .orderBy(desc(jobs.id)).limit(Math.max(0, 300 - running.length - pending.length)).all()
    return [...running, ...pending, ...history].sort((a, b) => b.id - a.id)
  }

  enqueue(type: string, payload: unknown = {}, maxAttempts = 3, priority = 0) {
    return this.enqueueBatch(type, [payload], maxAttempts, priority)[0]
  }

  enqueueBatch(type: string, payloads: unknown[], maxAttempts = 3, priority = 0) {
    if (!Object.hasOwn(this.handlers, type)) throw new Error('未注册此任务类型')
    if (!payloads.length) return []
    const encoded = JSON.stringify(payloads.map((payload) => JSON.stringify(payload)))
    const rows = this.db.all<{ id: number }>(sql`
      INSERT INTO jobs(type,payload_json,max_attempts,priority)
      SELECT ${type},value,${maxAttempts},${priority} FROM json_each(${encoded})
      RETURNING id
    `)
    this.notify()
    return rows.map((row) => row.id).sort((a, b) => a - b)
  }

  retry(id: number) {
    const result = this.db
      .update(jobs)
      .set({
        status: 'pending',
        attempts: 0,
        progress: 0,
        lastError: null,
        resumeAt: null,
        updatedAt: Date.now(),
      })
      .where(and(eq(jobs.id, id), eq(jobs.status, 'failed')))
      .run()
    if (!result.changes) throw new Error('只能重试失败的任务')
    this.notify()
  }

  cancel(id: number) {
    const controller = this.controllers.get(id)
    if (controller) controller.abort()
    else {
      this.db
        .update(jobs)
        .set({ status: 'cancelled', resumeAt: null, updatedAt: Date.now() })
        .where(and(eq(jobs.id, id), sql`${jobs.status} IN ('pending','waiting')`))
        .run()
      this.notify()
    }
  }

  cancelPending(ids: number[]) {
    if (!ids.length) return []
    const rows = this.db.update(jobs).set({ status: 'cancelled', resumeAt: null, updatedAt: Date.now() })
      .where(and(sql`${jobs.status} IN ('pending','waiting')`, sql`${jobs.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`))
      .returning({ id: jobs.id }).all()
    if (rows.length) this.notify()
    return rows.map(({ id }) => id)
  }

  notify() {
    this.broadcast()
    this.schedule()
  }

  private broadcast() {
    if (this.stopSignal.signal.aborted) return
    this.notice ??= setTimeout(() => {
      this.notice = undefined
      this.changed()
    }, 120)
  }

  private schedule() {
    if (!this.started || this.schedulePending || this.stopSignal.signal.aborted) return
    this.schedulePending = true
    setImmediate(() => {
      this.schedulePending = false
      if (!this.stopSignal.signal.aborted) this.dispatch()
    })
  }

  private dispatch() {
    clearTimeout(this.wake)
    const now = Date.now()
    for (const [type, handler] of Object.entries(this.handlers)) {
      const filter = and(eq(jobs.type, type), type === 'asr'
        ? sql`(${jobs.status}='pending' OR (${jobs.status}='waiting' AND ${jobs.resumeAt}<=${now}))`
        : eq(jobs.status, 'pending'))
      const running = this.db.select({ n: count() }).from(jobs)
        .where(and(eq(jobs.type, type), eq(jobs.status, 'running'))).get()!
      const free = handler.concurrency - running.n
      if (free <= 0 || !this.db.select({ id: jobs.id }).from(jobs).where(filter).get()) continue
      const query = this.db.select(getTableColumns(jobs)).from(jobs)
      const pending = (type === 'asr'
        ? query.leftJoin(recordings, sql`${recordings.id}=${sql.raw(asrRecording('jobs'))}`)
        : query)
        .where(
          and(
            filter,
            type === 'sync'
              ? sql`NOT EXISTS (SELECT 1 FROM jobs AS dependency WHERE dependency.id=json_extract(${jobs.payloadJson}, '$.afterAsrJob') AND dependency.status IN ('pending','running','waiting'))`
              : undefined,
            type === 'asr' ? sql`json_valid(${jobs.payloadJson})` : undefined,
          ),
        )
        .orderBy(...(type === 'asr' ? [sql.raw(asrOrder('jobs', 'recordings'))] : [desc(jobs.priority), asc(jobs.id)]))
        .limit(free)
        .all()
      for (const job of pending) {
        const attempts = job.attempts + 1
        this.controllers.set(job.id, new AbortController())
        this.update(job.id, { status: 'running', attempts, progress: 0, ...(type === 'asr' && { resumeAt: null, lastError: null }) })
        const task = Promise.resolve()
          .then(() => this.execute({ ...job, attempts, status: 'running' }, handler))
          .finally(() => {
            this.active.delete(job.id)
            this.controllers.delete(job.id)
            this.schedule()
          })
        this.active.set(job.id, task)
      }
    }
    const next = this.db.get<{ time: number | null }>(sql`SELECT min(resume_at) time FROM jobs WHERE type='asr' AND status='waiting' AND resume_at>${now}`)?.time
    if (next) this.wake = setTimeout(() => this.schedule(), Math.max(10, next - Date.now()))
  }

  private update(id: number, fields: Partial<Job>) {
    this.db
      .update(jobs)
      .set({ ...fields, updatedAt: Date.now() })
      .where(eq(jobs.id, id))
      .run()
    this.broadcast()
  }

  private async execute(job: Job, handler: Handler) {
    const controller = this.controllers.get(job.id)!
    const signal = AbortSignal.any([controller.signal, this.stopSignal.signal])
    let percent = 0
    let warning: void | string
    try {
      signal.throwIfAborted()
      warning = await handler.run(job, (progress) => {
        const next = Math.floor(progress)
        if (next === percent) return
        percent = next
        this.update(job.id, { progress: percent })
      }, signal)
      // 平台回执已持久化后，迟到的取消不能覆盖成功状态。
      if (job.type !== 'publish') signal.throwIfAborted()
    } catch (error) {
      if (controller.signal.aborted) {
        this.update(job.id, { status: 'cancelled', progress: 0, lastError: null })
      } else if (signal.aborted) {
        this.update(job.id, { status: 'pending', attempts: job.attempts - 1, progress: 0 })
      } else if (error instanceof WaitForRecording && job.type === 'asr') {
        this.update(job.id, { status: 'waiting', attempts: job.attempts - 1, progress: 0,
          lastError: null, resumeAt: Math.max(Date.now() + 250, error.until) })
      } else {
        this.update(job.id, {
          status: !(error instanceof ManualJobError) && job.attempts < job.maxAttempts ? 'pending' : 'failed',
          lastError: error instanceof Error ? error.message : String(error),
          progress: 0,
        })
      }
      return
    }
    this.update(job.id, { status: 'succeeded', progress: 100, lastError: warning || null })
  }

  completeReviewed(id: number) {
    const result = this.db
      .update(jobs)
      .set({ status: 'succeeded', progress: 100, lastError: null, updatedAt: Date.now() })
      .where(and(eq(jobs.id, id), eq(jobs.type, 'publish'), eq(jobs.status, 'failed')))
      .run()
    if (result.changes) this.notify()
  }

  async stop() {
    this.stopSignal.abort()
    clearTimeout(this.notice)
    clearTimeout(this.wake)
    await Promise.all(this.active.values())
  }
}
