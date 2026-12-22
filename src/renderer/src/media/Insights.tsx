import { useEffect, useState } from 'react'
import type { Highlight, Insights } from '../../../shared/ipc/agent'
import { media, useActions } from './common'

import { RangeSummary } from './RangeSummary'
import { Pill } from '../ui'
import { useHighlightSkills } from './HighlightSkills'

export function useInsights(id: number, revision: string) {
  const [data, show] = useState<Insights>({ summary: '', highlights: [] }),
    [version, bump] = useState(0)
  const actions = useActions(),
    { setNotice } = actions
  useEffect(() => {
    let live = true
    media('insights', id).then(
      (v) => {
        if (live) show(v)
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [id, revision, version])
  return { data, actions, refresh: () => bump((v) => v + 1) }
}
export function Highlights({
  id,
  state,
  jump,
  edit, favorite, exportOne, manage,
  active,
}: {
  id: number
  state: ReturnType<typeof useInsights>
  jump?: (h: Highlight) => void
  edit?: (h: Highlight) => void
  favorite?: (h: Highlight) => void
  exportOne?: (h: Highlight) => void
  manage?: (h: Highlight) => void
  active?: boolean
}) {
  const {
    data,
    refresh,
    actions: { act, busy, setNotice },
  } = state
  const [override, setOverride] = useState('')
  const { catalog } = useHighlightSkills(active)
  const skill = catalog?.skills.some((s) => s.name === override) ? override : ''
  return (
    <section className="panel media-box ai-highlights">
      <div className="media-row">
        <h2>摘要与高光</h2>
        <div className="buttons highlight-controls">
          <select aria-label="高光策略（Skill）" value={skill} onChange={(e) => setOverride(e.target.value)}>
            <option value="">全部已启用策略（{catalog?.enabled.length ?? 0} 项）</option>
            {catalog?.skills.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
          </select>
          <button
            disabled={busy}
            onClick={() => void act(async () => setNotice('已按 ' + (await media('aiSummary', { id, skill: skill || undefined })).length + ' 个策略加入分析队列'))}
          >
            AI 生成摘要与高光
          </button>
        </div>
      </div>
      <p className="ai-summary">{data.summary || '暂无录像摘要。'}</p>
      {data.highlights.map((h) => (
        <article key={h.id} onClick={(e) => {
          if (!(e.target as HTMLElement).closest('button')) jump?.(h)
        }}>
          <div className="highlight-heading">
            <b>{h.title}</b>
            {h.skillLabel && <Pill tone="info">{h.skillLabel}</Pill>}
            <Pill tone="info">{Math.round(h.score)} 分</Pill>
          </div>
          <RangeSummary range={h} />
          <p>{h.reason}</p>
          {!!h.tags.length && <div className="tags">{h.tags.map((tag, i) => <Pill key={i}>{tag}</Pill>)}</div>}
          <div className="buttons">
            {jump && <button className="sm" onClick={() => jump(h)}>播放区间</button>}
            {edit && <button className="sm" onClick={() => edit(h)}>转到字幕编辑</button>}
            {favorite && <button className="sm" onClick={() => favorite(h)}>收藏</button>}
            {exportOne && <button className="sm" onClick={() => exportOne(h)}>直接导出</button>}
            {manage && <button className="sm" onClick={() => manage(h)}>存为待编辑</button>}
            <button className="danger sm" disabled={busy} onClick={() => void act(async () => {
              await media('markHighlight', { id: h.id, status: 'dismissed' })
              refresh()
            })}>删除高光</button>
          </div>
        </article>
      ))}
    </section>
  )
}
