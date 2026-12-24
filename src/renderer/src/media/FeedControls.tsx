import { useEffect, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { LibraryGroup } from '../../../shared/ipc/management'
import { notify } from '../ui'
import { media } from './common'

export function GroupSelect({ value, change }: { value?: number; change: (id?: number) => void }) {
  const [groups, setGroups] = useState<LibraryGroup[]>([])
  useEffect(() => {
    void media('libraryGroups', undefined).then(setGroups, (error) => notify(String(error), 'bad'))
  }, [])
  return <select aria-label="录像分组" value={value ?? ''} onChange={(e) => change(Number(e.target.value) || undefined)}>
    <option value="">全部录像分组</option>
    {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
  </select>
}

export function JobPhase({ job }: { job: Job }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (job.status !== 'running' || !job.startedAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [job.status, job.startedAt])
  const end = job.status === 'running' ? now : job.updatedAt
  const seconds = job.startedAt && end ? Math.max(0, Math.floor((end - job.startedAt) / 1000)) : null
  const run = job.highlightRun
  const winProcessed = run ? (run.windowsProcessed ?? run.scanned) : 0
  const winFailed = run ? (run.windowsFailed ?? run.failures.filter((item) => item.kind === '窗口').length) : 0
  const candFailed = run ? (run.candidatesFailed ?? run.failures.filter((item) => item.kind === '候选').length) : 0
  const retries = run?.retries ?? 0
  return <div className="job-phase">
    <small>{job.stage ?? (job.status === 'running' ? '正在执行' : '等待调度')}
      {seconds !== null && ` · ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`}</small>
    {run && <>
      <small>
        窗口 已处理 {winProcessed}/{run.windows}（通过 {run.scanned}{winFailed > 0 ? '，待修复 ' + winFailed : ''}）
        {' · '}候选 已审 {run.reviewed}/{run.candidates}（通过 {run.approved}
        {run.rejected > 0 ? '，淘汰 ' + run.rejected : ''}
        {candFailed > 0 ? '，待修复 ' + candFailed : ''}）
        {run.failures.length > 0 && winFailed === 0 && candFailed === 0 && ' · 待修复 ' + run.failures.length}
        {' · 模型请求 ' + run.requests}
        {retries > 0 && ' · 重试 ' + retries}
        {run.captions > 0 && ' · 已精校 ' + run.captions}
        {run.reused > 0 && ' · 复用 ' + run.reused}
      </small>
      {job.status === 'running' && run.active.map((work) => <small key={work.kind + work.index}>
        {work.kind} {work.index}{work.kind === '候选' ? '/' + run.candidates : work.kind === '窗口' ? '/' + run.windows : ''}
        {' · ' + work.phase}{work.round ? ' · 第 ' + work.round + ' 轮' : ''}
        {work.attempt && work.attempt > 1 ? ` · 第 ${work.attempt}/2 次尝试` : ''}
        {' · ' + (work.attempt ? '等待模型 ' : '用时 ') + Math.max(0, Math.floor((now - work.since) / 1000)) + ' 秒'}
      </small>)}
      {!!run.failures.length && <details className="highlight-failures">
        <summary>待修复阶段（{run.failures.length}）</summary>
        {run.failures.map((item, index) => <small key={index}>{item.kind} {item.index} · {item.phase}
          {item.round ? ' · 第 ' + item.round + ' 轮' : ''} · {item.reason}</small>)}
      </details>}
    </>}
  </div>
}

export const refreshHighlights = (jobs: Job[]) => jobs.filter((job) => job.type === 'ai_summary' &&
  (job.highlightRun?.revision || job.status === 'succeeded')).map((job) => job.id + ':' + (job.highlightRun?.revision ?? 0)).join('|')

export const highlightJobLabel = (job: Job) => job.status === 'pending' || job.status === 'running' ? undefined :
  job.highlightRun?.outcome === 'partial' ? '部分未完成' : job.highlightRun?.outcome === 'empty' ? '完整评估 · 零条入选' :
    job.highlightRun?.outcome === 'stale' ? '需重新分析' : undefined

export function highlightRetryLabel(job: Job) {
  return job.highlightRun && job.highlightRun.outcome !== 'stale' ? '继续未完成部分' : '从头重新分析'
}

export function FeedProgress({ jobs, type, compact }: { jobs: Job[]; type: 'extract' | 'ai_summary'; compact?: boolean }) {
  const active = jobs.filter((j) => j.type === type && (j.status === 'running' || j.status === 'pending'))
  const running = active.filter((j) => j.status === 'running')
  const seen = new Set<string>()
  const latest = type === 'ai_summary' ? jobs.filter((j) => {
    const key = j.recordingId + ':' + (j.highlightSkill ?? '')
    if (j.type !== type || seen.has(key)) return false
    seen.add(key)
    return j.status !== 'running' && j.status !== 'pending'
  }).slice(0, 4) : []
  if (!active.length && !latest.length) return null
  return <div className={'panel media-box feed-progress' + (compact ? ' is-compact' : '')} role="status">
    {(!compact || !running.length) && <b>{type === 'extract' ? '片段提取' : 'AI 高光'}</b>}
    {running.map((job) => <div key={job.id} className="media-stack">
      <div className="media-row"><b>{compact && type === 'ai_summary' ? 'AI 高光 · ' : ''}{job.target || '任务 #' + job.id}</b>
        <button onClick={() => void media('cancel', job.id).catch((error) => notify(String(error), 'bad'))}>取消</button></div>
      <JobPhase job={job} />
      <progress max={100} value={job.progress} />
    </div>)}
    {active.length > running.length && <small>另有任务等待调度，可在任务中心查看。</small>}
    {latest.length > 0 && <details className="highlight-recent" open={!compact && !active.length}>
      <summary>最近高光分析</summary>
      {latest.map((job) => <div key={job.id} className="media-stack">
        <b>{job.target ?? '任务 #' + job.id}</b>
        <JobPhase job={job} />
        {['failed','cancelled'].includes(job.status) && <div className="buttons">
          {!job.highlightRun && <small>{job.lastError || '该任务没有可恢复的检查点。'}</small>}
          <button className="sm" onClick={() => void window.lcut.retryJob(job.id).catch((e) => notify(String(e), 'bad'))}>
            {highlightRetryLabel(job)}
          </button>
          {job.highlightRun && job.highlightRun.outcome !== 'stale' && job.recordingId !== null &&
            <button className="sm ghost" onClick={() => void media('aiSummary', { id: job.recordingId!, skill: job.highlightSkill, mode: 'fresh' })
              .catch((e) => notify(String(e), 'bad'))}>从头重新分析</button>}
        </div>}
      </div>)}
    </details>}
  </div>
}
