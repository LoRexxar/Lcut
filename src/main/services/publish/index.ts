import { access } from 'node:fs/promises'
import type { Store } from '../../db'
import type { Job } from '../../../shared/ipc'
import type { Params } from '../../../shared/ipc/media'
import type { BiliOptions, Ledger, Platform } from '../../../shared/ipc/publish'
import type { PublishAssets } from './assets'
import type { Accounts } from './accounts'
import type { JobQueue } from '../queue'
import { NeedsAction, uploadArgs } from './adapters/bilibili'

import { PluginSettings, uploadPlugin, workUrl } from './adapters/cli-plugin'
import type { PlatformUploader } from './uploader'
export const defaultBili: BiliOptions = {
  tid: 171,
  copyright: 1,
  source: '',
  line: '',
  limit: 3,
  dtime: null,
}
const uncertain = '投稿结果待核对，请到创作中心确认是否已收稿，再决定是否重新提交'
export class Publishing {
  constructor(
    private db: Store['sqlite'],
    readonly assets: PublishAssets,
    readonly accounts: Accounts,
    private adapter: (platform: Platform) => PlatformUploader<BiliOptions>,
    private queue: () => JobQueue,
    private closeHeld: (id: number) => void = () => {},
    readonly plugins = new PluginSettings(db),
  ) {}
  list(id?: number) {
    const rows = this.db
      .prepare(
        `SELECT t.id,t.asset_id asset,a.title assetTitle,a.recording_id recordingId,t.account_id account,coalesce(t.account_name,u.nickname,'') nickname,t.platform,t.title,coalesce(t.description,'') description,t.tags_json tagsJson,t.platform_extra_json extra,t.status,t.error_message error,t.remote_video_id remoteId,t.remote_url url,t.published_at published,t.job_id jobId,coalesce(j.progress,0) progress FROM publish_tasks t JOIN publish_assets a ON a.id=t.asset_id LEFT JOIN publish_accounts u ON u.id=t.account_id LEFT JOIN jobs j ON j.id=t.job_id  ${id === undefined ? '' : 'WHERE t.id=?'} ORDER BY t.id DESC`,
      )
      .all(...(id === undefined ? [] : [id])) as (Ledger & {
      tagsJson: string | null
      extra: string | null
    })[]
    return rows.map(({ tagsJson, extra, ...r }) => ({
      ...r,
      tags: JSON.parse(tagsJson ?? '[]') as string[],
      bili: { ...defaultBili, ...JSON.parse(extra ?? '{}') } as BiliOptions,
    }))
  }
  task(id: number) {
    const t = this.list(id)[0]
    if (!t) throw new Error('发布任务不存在')
    return t
  }
  private set(id: number, state: Ledger['status'], error: string | null = null) {
    this.db.prepare('UPDATE publish_tasks SET status=?,error_message=? WHERE id=?').run(state, error, id)
  }
  create(x: Params<'pubCreate'>) {
    const a = this.assets.get(x.asset),
      seen = new Set<string>()
    return this.db.transaction(() =>
      x.targets.map((t) => {
        const key = t.platform + ':' + t.account
        if (seen.has(key)) throw new Error('发布目标重复')
        seen.add(key)
        const account = t.account === null ? null : this.accounts.get(t.account)
        if (account && account.platform !== t.platform) throw new Error('账号平台不匹配')
        const fields = [
          x.asset,
          t.account,
          account?.nickname ?? null,
          t.platform,
          t.copy.title,
          t.copy.description,
          JSON.stringify(t.copy.tags),
          a.cover,
          JSON.stringify(x.bili),
        ]
        let id: number
        if (x.edit) {
          if (
            x.targets.length !== 1 ||
            !['draft', 'failed', ...(x.reviewed ? ['needs_user_action'] : [])].includes(
              this.task(x.edit).status,
            )
          )
            throw new Error('仅可编辑一条草稿或已失败投稿')
          this.closeHeld(x.edit)
          this.db
            .prepare(
              "UPDATE publish_tasks SET asset_id=?,account_id=?,account_name=?,platform=?,title=?,description=?,tags_json=?,cover_path=?,platform_extra_json=?,status='draft',error_message=NULL,job_id=NULL WHERE id=?",
            )
            .run(...fields, x.edit)
          id = x.edit
        } else
          id = Number(
            this.db
              .prepare(
                'INSERT INTO publish_tasks(asset_id,account_id,account_name,platform,title,description,tags_json,cover_path,platform_extra_json) VALUES(?,?,?,?,?,?,?,?,?)',
              )
              .run(...fields).lastInsertRowid,
          )
        if (x.submit && t.account !== null) this.submit(id)
        return id
      }),
    )()
  }
  submit(id: number, reviewed = false) {
    return this.db.transaction(() => {
      const t = this.task(id)
      const plugin = this.plugins.get(t.platform)
      if (t.status === 'needs_user_action' && !reviewed) throw new NeedsAction(uncertain)
      if (!['draft', 'failed', 'needs_user_action'].includes(t.status)) throw new Error('此任务不可重复提交')
      if (
        !t.account ||
        this.accounts.isBusy(t.account) ||
        (!plugin && this.accounts.get(t.account).auth !== 'valid')
      )
        throw new Error('请先完成目标账号登录与体检')
      if (t.platform === 'bilibili' && !plugin)
        uploadArgs({ ...t, options: t.bili, file: this.assets.get(t.asset).path, cover: null })
      this.closeHeld(id)
      const job = this.queue().enqueue('publish', { id, plugin: plugin ?? null }, 2)
      this.db
        .prepare("UPDATE publish_tasks SET status='queued',job_id=?,error_message=NULL WHERE id=?")
        .run(job, id)
      return job
    })()
  }
  retry(job: number) {
    const row = this.db.prepare('SELECT id FROM publish_tasks WHERE job_id=?').get(job) as
      | { id: number }
      | undefined
    if (row) {
      this.submit(row.id)
      return
    }
    if (this.db.prepare("SELECT id FROM jobs WHERE id=? AND type='publish'").get(job))
      throw new Error('请在作品台账查看当前投稿状态')
    this.queue().retry(job)
  }
  cancel(job: number) {
    this.db
      .prepare(
        "UPDATE publish_tasks SET status='draft',error_message='已取消排队' WHERE job_id=? AND status='queued'",
      )
      .run(job)
  }
  record(id: number, remote: string, url: string) {
    const t = this.task(id)
    if (t.status !== 'needs_user_action') throw new Error('仅可登记待核对作品')
    this.accept(id, t.jobId!, remote, workUrl(t.platform, url))
    this.closeHeld(id)
  }
  private accept(id: number, job: number, remote: string, url: string) {
    this.db.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE publish_tasks SET status='published',remote_video_id=?,remote_url=?,published_at=?,error_message=NULL WHERE id=? AND job_id=? AND status IN ('uploading','needs_user_action')",
        )
        .run(remote, url, Date.now(), id, job)
      if (result.changes) this.queue().completeReviewed(job)
    })()
  }
  recover() {
    this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE publish_tasks SET status='needs_user_action',error_message=? WHERE status='uploading'",
        )
        .run(uncertain)
      this.db
        .prepare(
          "UPDATE jobs SET status='failed',last_error=? WHERE status IN ('running','pending') AND id IN (SELECT job_id FROM publish_tasks WHERE status='needs_user_action')",
        )
        .run(uncertain)
      this.db
        .prepare(
          "UPDATE jobs SET status='succeeded',progress=100 WHERE status IN ('running','pending') AND id IN (SELECT job_id FROM publish_tasks WHERE status='published')",
        )
        .run()
    })()
  }
  async run(job: Job, progress: (n: number) => void, signal: AbortSignal) {
    const { id, plugin = null } = JSON.parse(job.payloadJson),
      t = this.task(id)
    if (t.status === 'published') return
    if (t.jobId !== job.id || t.status !== 'queued') throw new NeedsAction('请在作品台账检查当前任务')
    let sending = false,
      accepted = false
    try {
      if ((this.plugins.get(t.platform) ?? null) !== plugin)
        throw new NeedsAction('上传插件配置已变更，请核对后重新提交')
      if (!t.account || (!plugin && this.accounts.get(t.account).auth !== 'valid'))
        throw new NeedsAction('目标账号需要重新登录')
      const a = this.assets.get(t.asset),
        cover = this.db.prepare('SELECT cover_path FROM publish_tasks WHERE id=?').pluck().get(id) as
          | string
          | null
      await access(a.path)
      if (cover) await access(cover)
      signal.throwIfAborted()
      this.set(id, 'uploading')
      sending = true
      const input = { ...t, options: t.bili, file: a.path, cover }
      const receipt = (remote: string, url: string) => {
        accepted = true
        this.accept(id, job.id, remote, url)
      }
      if (plugin) await uploadPlugin(plugin, t.platform, t.account, input, progress, signal, receipt)
      else await this.adapter(t.platform).upload(t.account, input, progress, signal, receipt, id)
    } catch (e) {
      if (accepted) throw new NeedsAction('平台已收稿，本地清理出错，请检查临时目录')
      const msg = e instanceof Error ? e.message : String(e)
      if (e instanceof NeedsAction || (signal.aborted && sending)) {
        this.set(id, 'needs_user_action', signal.aborted ? uncertain : msg)
        throw new NeedsAction(signal.aborted ? uncertain : msg)
      }
      if (!signal.aborted) this.set(id, job.attempts < job.maxAttempts ? 'queued' : 'failed', msg)
      throw e
    }
  }
}
