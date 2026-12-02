import { useEffect, useState } from 'react'
import type { Highlight, Insights } from '../../../shared/ipc/agent'
import { media, useActions } from './common'

import { preciseTime } from './ClipPlayer'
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
  add,
  active,
}: {
  id: number
  state: ReturnType<typeof useInsights>
  jump?: (ms: number) => void
  add?: (h: Highlight) => void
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
            <option value="">默认{catalog ? ' · ' + catalog.skills.find((s) => s.name === catalog.selected)?.label : '高光策略'}</option>
            {catalog?.skills.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
          </select>
          <button
            disabled={busy}
            onClick={() => void act(async () => setNotice('分析任务 #' + (await media('aiSummary', { id, skill: skill || undefined }))))}
          >
            AI 生成摘要与高光
          </button>
        </div>
      </div>
      <p className="ai-summary">{data.summary || '暂无录像摘要。'}</p>
      {data.highlights.map((h) => (
        <article key={h.id}>
          <div className="highlight-heading">
            <b>{h.title}</b>
            <Pill tone="info">{Math.round(h.score)} 分</Pill>
            <Pill>{Number(((h.endMs - h.startMs) / 1000).toFixed(1))} 秒</Pill>
            <small>{h.status === 'accepted' ? '已采纳' : '候选'}</small>
          </div>
          <time>{preciseTime(h.startMs)} – {preciseTime(h.endMs)}</time>
          <p>{h.reason}</p>
          {!!h.tags.length && <div className="tags">{h.tags.map((tag, i) => <Pill key={i}>{tag}</Pill>)}</div>}
          <div className="buttons">
            {jump && <button className="sm" onClick={() => jump(h.startMs)}>跳转高光</button>}
            {add && <button className="sm" onClick={() => add(h)}>加入待提取区间</button>}
            {(['accepted', 'dismissed'] as const)
              .filter((s) => s !== h.status)
              .map((status) => (
                <button
                  key={status}
                  className={status === 'dismissed' ? 'danger sm' : 'sm'}
                  onClick={() =>
                    void act(async () => {
                      await media('markHighlight', { id: h.id, status })
                      refresh()
                    })
                  }
                >
                  {status === 'accepted' ? '采纳' : '删除高光'}
                </button>
              ))}
          </div>
        </article>
      ))}
    </section>
  )
}
