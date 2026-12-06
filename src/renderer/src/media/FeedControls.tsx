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

export function FeedProgress({ jobs, type }: { jobs: Job[]; type: 'extract' | 'ai_summary' }) {
  const active = jobs.filter((j) => j.type === type && (j.status === 'running' || j.status === 'pending'))
  if (!active.length) return null
  const running = active.filter((j) => j.status === 'running')
  return <div className="panel media-box feed-progress" role="status">
    <b>{type === 'extract' ? '片段提取' : '自动高光'}</b>
    <small>执行中 {running.length} · 排队 {active.length - running.length}</small>
    <progress max={100} value={active.reduce((n, j) => n + j.progress, 0) / active.length} />
  </div>
}
