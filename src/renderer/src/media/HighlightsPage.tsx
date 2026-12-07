import { useState, useEffect } from 'react'
import type { Job } from '../../../shared/ipc'
import type { AgentResults, HighlightFeedItem, HighlightFilter } from '../../../shared/ipc/agent'
import { RangeSummary } from './RangeSummary'
import { segmentsOf, type Interval, type Playback } from '../../../shared/ipc/clips'
import { Pill, Segments, notify } from '../ui'
import { ClipPlayer, type PlayTarget } from './ClipPlayer'
import { GroupSelect, FeedProgress } from './FeedControls'
import { media, changedJobs, useActions } from './common'

import { useHighlightSkills } from './HighlightSkills'

function Preview({ item, autoplay }: { item: HighlightFeedItem; autoplay: boolean }) {
  const [info, setInfo] = useState<Playback>()
  const [now, setNow] = useState(item.startMs)
  const [target, seek] = useState<PlayTarget>(() => ({ ms: item.startMs, segments: segmentsOf(item), autoplay }))
  useEffect(() => {
    let live = true
    void media('playback', item.recordingId).then((p) => { if (live) setInfo(p) }, (e) => notify(String(e), 'bad'))
    return () => { live = false }
  }, [item.recordingId])
  return info && <ClipPlayer spacePlayback info={info} target={target} now={now} setTime={setNow} seek={(ms) => seek({ ms })}
    clip={item} highlights={[]} ranges={[]} />
}

export function HighlightsPage({ jobs, autoplay, viewClip, viewAssets }: { jobs: Job[]; autoplay: boolean;
  viewClip: (id: number, range: Interval) => void; viewAssets: () => void }) {
  const { catalog } = useHighlightSkills()
  const [filter, setFilter] = useState<HighlightFilter>({})
  const [data, setData] = useState<AgentResults['allHighlights']>({ items: [], total: 0, autoCount: 0, acceptedCount: 0 })
  const [version, refresh] = useState(0)
  const [selected, setSelected] = useState<number[]>([])
  const [preview, setPreview] = useState<{ id: number; visit: number }>()
  const { busy, act, setNotice } = useActions()
  const revision = changedJobs(jobs, ['ai_summary'])
  const offset = filter.offset ?? 0
  const size = 50
  useEffect(() => {
    let live = true
    void media('allHighlights', { ...filter, limit: size }).then((next) => {
      if (!live) return
      if (offset && offset >= next.total) {
        setFilter({ ...filter, offset: Math.max(0, offset - size) })
        return
      }
      setData(next)
      setSelected((ids) => ids.filter((id) => next.items.some((item) => item.id === id)))
    }, (e) => notify(String(e), 'bad'))
    return () => { live = false }
  }, [filter, revision, version])
  function change(next: HighlightFilter) {
    setSelected([])
    setPreview(undefined)
    setFilter({ ...filter, offset: 0, ...next })
  }
  function apply(items: HighlightFeedItem[], action: 'extract' | 'dismissed') {
    void act(async () => {
      if (action === 'dismissed' && !window.confirm('删除所选 ' + items.length + ' 条高光？')) return
      try {
        if (action === 'extract') {
          const groups = new Map<number, HighlightFeedItem[]>()
          for (const item of items) {
            const group = groups.get(item.recordingId)
            if (group) group.push(item)
            else groups.set(item.recordingId, [item])
          }
          for (const [recordingId, ranges] of groups) {
            await media('extract', { recordingId, ranges, mode: 'lossless', subtitles: false })
            setSelected((ids) => ids.filter((id) => !ranges.some((h) => h.id === id)))
          }
          setNotice('已安排 ' + items.length + ' 个无损提取任务，可前往「成片与片段」查看')
        } else {
          for (const item of items) {
            await media('markHighlight', { id: item.id, status: action })
            setSelected((ids) => ids.filter((id) => id !== item.id))
          }
        }
      } finally {
        refresh((n) => n + 1)
      }
    })
  }
  const picked = data.items.filter((h) => selected.includes(h.id))
  return <div className="media-stack">
    <div className="media-row"><div className="tags"><Pill>总高光数 {data.total}</Pill>
      <Pill tone="info">自动生成 {data.autoCount}</Pill></div>
      <button onClick={viewAssets}>查看成片与片段 →</button></div>
    <FeedProgress jobs={jobs} type="ai_summary" />
    <div className="panel media-box feed-toolbar">
      <input aria-label="搜索高光" placeholder="搜索高光、录像或标签" value={filter.keyword ?? ''} onChange={(e) => change({ keyword: e.target.value })} />
      <GroupSelect value={filter.groupId} change={(groupId) => change({ groupId })} />
      <Segments label="高光来源" value={filter.source ?? 'all'} change={(source) => change({ source })}
        choices={[[ 'all','全部'],['ai_auto','自动生成'],['pi_agent','AI 助手']]} />
      <select aria-label="筛选高光策略" value={filter.skill ?? ''} onChange={(e) => change({ skill: e.target.value || undefined })}>
        <option value="">全部策略</option>
        {catalog?.skills.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
      </select>
      <select aria-label="最低评分" value={filter.minScore ?? 0} onChange={(e) => change({ minScore: Number(e.target.value) })}>
        <option value={0}>全部评分</option>{[70,80,90].map((n) => <option value={n} key={n}>≥ {n} 分</option>)}</select>
      <select aria-label="高光排序" value={filter.sort ?? 'newest'} onChange={(e) => change({ sort: e.target.value as HighlightFilter['sort'] })}>
        <option value="newest">最新生成</option><option value="score">评分最高</option><option value="recording">录像时间</option></select>
    </div>
    {!!picked.length && <div className="feed-actions">
      <button className="primary" disabled={busy} onClick={() => apply(picked,'extract')}>批量无损提取所选高光（{picked.length}）</button>
      <button className="danger" disabled={busy} onClick={() => apply(picked,'dismissed')}>批量删除</button></div>}
    {!data.items.length && <p>当前范围内没有高光。</p>}
    {data.items.map((h) => <article key={h.id} className="panel media-box feed-card" onClick={(e) => {
      if (!(e.target as HTMLElement).closest('button,input,select,.clip-player'))
        setPreview((prev) => ({ id: h.id, visit: (prev?.visit ?? 0) + 1 }))
    }}>
      <div className="feed-actions"><input aria-label={'选择' + h.title} type="checkbox" checked={selected.includes(h.id)}
        onChange={(e) => setSelected(e.target.checked ? [...selected,h.id] : selected.filter((id) => id !== h.id))} />
        <h3>{h.title}</h3><Pill tone={h.score >= 90 ? 'good' : h.score >= 80 ? 'info' : 'neutral'}>{h.score} 分</Pill>
        {h.skillLabel && <Pill tone="info">{h.skillLabel}</Pill>}
        <Pill>{h.source === 'ai_auto' ? '自动生成' : 'AI 助手'}</Pill>
      </div>
      <small>{[h.groupName,h.recordingTitle].filter(Boolean).join(' · ')}</small>
      <RangeSummary range={h} />
      {h.reason && <p>{h.reason}</p>}{!!h.tags.length && <div className="tags">{h.tags.map((t,i) => <Pill key={i}>{t}</Pill>)}</div>}
      <div className="feed-actions">
        <button className="sm" onClick={() => setPreview((prev) => ({ id: h.id, visit: (prev?.visit ?? 0) + 1 }))}>播放区间</button>
        <button className="sm" onClick={() => viewClip(h.recordingId, h)}>转到字幕编辑</button>
        <button className="sm" disabled={busy} onClick={() => void act(async () => {
          await media('favoriteSave', { recordingId: h.recordingId, range: h })
          setNotice('已收藏高光片段')
        })}>收藏</button>
        <button className="sm" disabled={busy} onClick={() => apply([h],'extract')}>直接导出</button>
        <button className="sm danger" disabled={busy} onClick={() => apply([h],'dismissed')}>删除高光</button></div>
      {preview?.id === h.id && <Preview key={preview.visit} item={h} autoplay={autoplay} />}
    </article>)}
    {(offset > 0 || data.total > size) && <div className="feed-actions">
      <button disabled={!offset} onClick={() => change({ offset: offset - size })}>上一页</button>
      <small>{offset + 1}–{offset + data.items.length} / {data.total}</small>
      <button disabled={offset + size >= data.total} onClick={() => change({ offset: offset + size })}>下一页</button></div>}
  </div>
}
