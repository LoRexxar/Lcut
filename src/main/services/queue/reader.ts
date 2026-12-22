import type { Store } from '../../db'
import type { Input, Job, JobPage } from '../../../shared/ipc'
import { taskError } from '../diagnostics'

const json = (key: string) => `json_extract(CASE WHEN json_valid(j.payload_json) THEN j.payload_json ELSE '{}' END,'$.${key}')`
const target = json('id'), action = json('action')
const recording = `CASE WHEN j.type='extract' THEN ${json('recordingId')}
  WHEN j.type IN ('asr','ai_summary','pull') OR (j.type='sync' AND ${action} IN ('backup','evict')) THEN ${target} END`
const project = `SELECT j.id,j.type,j.status,j.progress,j.attempts,j.max_attempts maxAttempts,
  j.last_error lastError,j.stage,j.started_at startedAt,j.created_at createdAt,j.updated_at updatedAt,
  r.id recordingId,case when j.type='extract' then ${json('startMs')} end startMs,
  case when j.type='extract' then ${json('endMs')} end endMs,
  CASE j.type WHEN 'sync' THEN CASE ${action}
    WHEN 'scan' THEN '极空间扫描 · ' || coalesce(d.name,'目录已移除')
    WHEN 'rule' THEN '同步规则 · ' || coalesce(rule.name,'规则已移除')
    WHEN 'evict' THEN '释放本地空间 · ' || coalesce(r.title,'录像已移除')
    WHEN 'clean' THEN '清理本地缓存'
    ELSE '备份 · ' || coalesce(r.title,'录像已移除') END
  WHEN 'scan' THEN coalesce(d.name,'目录已移除')
  WHEN 'publish' THEN coalesce(p.title,'投稿已移除') || coalesce(' · ' || p.platform,'')
  WHEN 'extract' THEN coalesce(${json('title')} || ' · ','') || coalesce(r.title,'录像已移除')
  ELSE r.title END target, CASE WHEN j.type='ai_summary' THEN ${json('skill')} END skill,
  run.status_json highlightStatus
  FROM jobs j
  LEFT JOIN recordings r ON r.id=${recording}
  LEFT JOIN storage_directories d ON (j.type='scan' OR (j.type='sync' AND ${action}='scan')) AND d.id=${target}
  LEFT JOIN sync_rules rule ON j.type='sync' AND ${action}='rule' AND rule.id=${target}
  LEFT JOIN publish_tasks p ON j.type='publish' AND p.id=${target}
  LEFT JOIN highlight_runs run ON j.type='ai_summary' AND run.job_id=j.id`

export class JobReader {
  constructor(private db: Store['sqlite']) {}

  private rows(query: string, names: ReadonlyMap<string, string>, ...params: (number | string | null)[]) {
    const rows = this.db.prepare(query).all(...params) as (Job & { skill: string | null; highlightStatus: string | null })[]
    return rows.map(({ skill, highlightStatus, ...job }): Job => ({
      ...job,
      target: skill ? [job.target, names.get(skill) ?? skill].filter(Boolean).join(' · ') : job.target,
      lastError: taskError(job.lastError),
      highlightRun: highlightStatus ? JSON.parse(highlightStatus) : undefined,
      highlightSkill: skill ?? undefined,
    }))
  }

  page({ type, status, offset }: Input<'list-jobs'>, names: ReadonlyMap<string, string>): JobPage {
    const groups = this.db.prepare("SELECT status,count(*) n FROM jobs WHERE type<>'asr' AND (? IS NULL OR type=?) GROUP BY status")
      .all(type ?? null, type ?? null) as { status: Job['status']; n: number }[]
    const counts = Object.fromEntries(groups.map(({ status, n }) => [status, n]))
    const total = groups.reduce((sum, row) => sum + row.n, 0), matched = status ? counts[status] ?? 0 : total, limit = 35
    offset = Math.min(offset, Math.max(0, Math.floor((matched - 1) / limit) * limit))
    const rows = this.rows(project + ` JOIN (
      SELECT id FROM jobs WHERE type<>'asr' AND (? IS NULL OR type=?) AND (? IS NULL OR status=?)
      ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,id DESC LIMIT ? OFFSET ?) page ON page.id=j.id
      ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,j.id DESC`,
      names, type ?? null, type ?? null, status ?? null, status ?? null, limit, offset)
    return { rows, counts, total, matched, offset, limit }
  }

  activity(names: ReadonlyMap<string, string>) {
    const latest = ['asr','scan','extract','sync','pull','library_manage','publish'].flatMap((type) =>
      ['succeeded','failed','cancelled'].map((status) =>
        `SELECT max(id) FROM jobs WHERE type='${type}' AND status='${status}'`)).join(' UNION ')
    return this.rows(project + ` JOIN (
      SELECT id FROM jobs WHERE status='running'
      UNION SELECT id FROM (SELECT id FROM jobs WHERE type='extract' AND status='pending' ORDER BY id DESC LIMIT 60)
      UNION SELECT id FROM (SELECT id FROM jobs WHERE type='ai_summary' AND status='pending' ORDER BY id DESC LIMIT 30)
      UNION SELECT id FROM (SELECT id FROM jobs WHERE type='ai_summary' AND status IN ('failed','succeeded','cancelled') ORDER BY id DESC LIMIT 24)
      UNION ${latest}
      ) sample ON sample.id=j.id ORDER BY j.id DESC`, names)
  }
}
