import { and, asc, count, desc, eq, sql } from 'drizzle-orm'
import type { Store } from '../../db'
import { jobs } from '../../db/schema'

type Job = typeof jobs.$inferSelect
type Handler = {
  concurrency: number
  run: (job: Job, progress: (percent: number) => void, signal: AbortSignal) => Promise<void | string>
}

export class ManualJobError extends Error {}

export class JobQueue {
  private readonly active = new Map<number, Promise<void>>()
  private readonly controllers = new Map<number, AbortController>()
  private readonly stopSignal = new AbortController()
  private started = false

  constructor(
    private db: Store['orm'],
    private handlers: Record<string, Handler>,
    private changed: () => void,
  ) {}

  start() {
    if (this.started) return
    this.started = true
    // 被进程中断的尝试不消耗失败重试预算。
    this.db
      .update(jobs)
      .set({
        status: 'pending',
        progress: 0,
        attempts: sql`max(0, attempts - 1)`,
        updatedAt: Date.now(),
      })
      .where(eq(jobs.status, 'running'))
      .run()
    this.schedule()
  }

  list() {
    return this.db.select().from(jobs).orderBy(desc(jobs.id)).all()
  }

  enqueue(type: string, payload: unknown = {}, maxAttempts = 3, priority = 0) {
    return this.enqueueBatch(type, [payload], maxAttempts, priority)[0]
  }

  enqueueBatch(type: string, payloads: unknown[], maxAttempts = 3, priority = 0) {
    if (!Object.hasOwn(this.handlers, type)) throw new Error('未注册此任务类型')
    const rows = this.db
      .insert(jobs)
      .values(
        payloads.map((payload) => ({
          type,
          payloadJson: JSON.stringify(payload),
          maxAttempts,
          priority,
        })),
      )
      .returning({ id: jobs.id })
      .all()
    const notify = () => {
      this.changed()
      this.schedule()
    }
    // 投稿在外层事务中同时写台账和队列，事务提交后再调度。
    if (type === 'publish' || type === 'library_manage' || type === 'asr') queueMicrotask(notify)
    else notify()
    return rows.map((row) => row.id)
  }

  retry(id: number) {
    const result = this.db
      .update(jobs)
      .set({
        status: 'pending',
        attempts: 0,
        progress: 0,
        lastError: null,
        updatedAt: Date.now(),
      })
      .where(and(eq(jobs.id, id), eq(jobs.status, 'failed')))
      .run()
    if (!result.changes) throw new Error('只能重试失败的任务')
    this.changed()
    this.schedule()
  }

  cancel(id: number) {
    const controller = this.controllers.get(id)
    if (controller) controller.abort()
    else {
      this.db
        .update(jobs)
        .set({ status: 'cancelled', updatedAt: Date.now() })
        .where(and(eq(jobs.id, id), eq(jobs.status, 'pending')))
        .run()
      this.changed()
    }
  }

  cancelPending(ids: number[]) {
    if (!ids.length) return []
    const rows = this.db.update(jobs).set({ status: 'cancelled', updatedAt: Date.now() })
      .where(and(eq(jobs.status, 'pending'), sql`${jobs.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`))
      .returning({ id: jobs.id }).all()
    if (rows.length) queueMicrotask(this.changed)
    return rows.map(({ id }) => id)
  }

  private schedule() {
    if (!this.started || this.stopSignal.signal.aborted) return
    for (const [type, handler] of Object.entries(this.handlers)) {
      const running = this.db
        .select({ n: count() })
        .from(jobs)
        .where(and(eq(jobs.type, type), eq(jobs.status, 'running')))
        .get()!
      const free = handler.concurrency - running.n
      if (free <= 0) continue
      const pending = this.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.type, type),
            eq(jobs.status, 'pending'),
            type === 'sync'
              ? sql`NOT EXISTS (SELECT 1 FROM jobs AS dependency WHERE dependency.id=json_extract(${jobs.payloadJson}, '$.afterAsrJob') AND dependency.status IN ('pending','running'))`
              : undefined,
          ),
        )
        .orderBy(
          ...(type === 'asr'
            ? [
                // 本批的手选顺序持久化为入队顺序，重启后同样适用。
                sql`CASE WHEN json_type(${jobs.payloadJson}, '$.zspaceInit')='integer' THEN 1 ELSE 0 END DESC`,
                sql`CASE WHEN json_type(${jobs.payloadJson}, '$.zspaceInit')='integer' THEN ${jobs.id} END ASC`,
                sql`coalesce((SELECT max(d.priority) FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
                  WHERE l.recording_id=json_extract(${jobs.payloadJson}, '$.id') AND l.state='present' AND d.enabled AND NOT d.is_cache),0) DESC`,
                sql`CASE WHEN json_extract(${jobs.payloadJson}, '$.automatic')=1 THEN 0 ELSE ${jobs.priority} END DESC`,
                sql`(SELECT recorded_at FROM recordings WHERE id=json_extract(${jobs.payloadJson}, '$.id')) DESC`,
                sql`json_extract(${jobs.payloadJson}, '$.id') DESC`,
              ]
            : [desc(jobs.priority)]),
          asc(jobs.id),
        )
        .limit(free)
        .all()
      for (const job of pending) {
        const attempts = job.attempts + 1
        this.controllers.set(job.id, new AbortController())
        this.update(job.id, { status: 'running', attempts, progress: 0 })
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
  }

  private update(id: number, fields: Partial<Job>) {
    this.db
      .update(jobs)
      .set({ ...fields, updatedAt: Date.now() })
      .where(eq(jobs.id, id))
      .run()
    this.changed()
  }

  private async execute(job: Job, handler: Handler) {
    const controller = this.controllers.get(job.id)!
    const signal = AbortSignal.any([controller.signal, this.stopSignal.signal])
    let warning: void | string
    try {
      signal.throwIfAborted()
      warning = await handler.run(job, (progress) => this.update(job.id, { progress }), signal)
      // 平台回执已持久化后，迟到的取消不能覆盖成功状态。
      if (job.type !== 'publish') signal.throwIfAborted()
    } catch (error) {
      if (controller.signal.aborted) {
        this.update(job.id, { status: 'cancelled', progress: 0, lastError: null })
      } else if (signal.aborted) {
        this.update(job.id, { status: 'pending', attempts: job.attempts - 1, progress: 0 })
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
    if (result.changes) queueMicrotask(this.changed)
  }

  async stop() {
    this.stopSignal.abort()
    await Promise.all(this.active.values())
  }
}
