import { useEffect, useState } from 'react'
import type { Highlight, Insights } from '../../../shared/ipc/agent'
import { media, useActions } from './common'

import { preciseTime } from './ClipPlayer'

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
}: {
  id: number
  state: ReturnType<typeof useInsights>
  jump?: (ms: number) => void
  add?: (h: Highlight) => void
}) {
  const {
    data,
    refresh,
    actions: { act, busy, setNotice },
  } = state
  return (
    <section className="panel media-box ai-highlights">
      <div className="media-row">
        <h2>摘要与高光</h2>
        <button
          disabled={busy}
          onClick={() => void act(async () => setNotice('分析任务 #' + (await media('aiSummary', id))))}
        >
          AI 生成摘要与高光
        </button>
      </div>
      <p className="ai-summary">{data.summary || '暂无录像摘要。'}</p>
      {data.highlights.map((h) => (
        <article key={h.id}>
          <b>{h.title}</b> ·{' '}
          <time>
            {preciseTime(h.startMs)} – {preciseTime(h.endMs)}
          </time>
          <p>{h.reason}</p>
          <small>
            {h.score} 分 · {h.status === 'accepted' ? '已采纳' : '候选'} {h.tags.join(' · ')}
          </small>
          <div className="buttons">
            {jump && <button onClick={() => jump(h.startMs)}>跳转高光</button>}
            {add && <button onClick={() => add(h)}>加入待提取区间</button>}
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
