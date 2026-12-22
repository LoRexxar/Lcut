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
  return <small>{job.stage ?? (job.status === 'running' ? '正在执行' : '等待调度')}
    {seconds !== null && ` · ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`}</small>
}

export function FeedProgress({ jobs, type }: { jobs: Job[]; type: 'extract' | 'ai_summary' }) {
  const active = jobs.filter((j) => j.type === type && (j.status === 'running' || j.status === 'pending'))
  if (!active.length) return null
  const running = active.filter((j) => j.status === 'running')
  return <div className="panel media-box feed-progress" role="status">
    <b>{type === 'extract' ? '片段提取' : 'AI 高光'}</b>
    {running.map((job) => <div key={job.id} className="media-stack">
      <div className="media-row"><b>{job.target || '任务 #' + job.id}</b>
        <button onClick={() => void media('cancel', job.id).catch((error) => notify(String(error), 'bad'))}>取消</button></div>
      <JobPhase job={job} />
      <progress max={100} value={job.progress} />
    </div>)}
    {active.length > running.length && <small>另有任务等待调度，可在任务中心查看。</small>}
  </div>
}
