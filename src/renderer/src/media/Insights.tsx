import { useEffect, useState } from 'react'
import type { Highlight, Insights, ResumableHighlightJob } from '../../../shared/ipc/agent'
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
  const [resumePrompt, setResumePrompt] = useState<ResumableHighlightJob[] | null>(null)
  const { catalog } = useHighlightSkills(active)
  const skill = catalog?.skills.some((s) => s.name === override) ? override : ''
  useEffect(() => { setResumePrompt(null) }, [id, skill])

  const submit = (mode: 'auto' | 'resume' | 'fresh') =>
    void act(async () => {
      const jobs = await media('aiSummary', { id, skill: skill || undefined, mode })
      setResumePrompt(null)
      setNotice(
        mode === 'resume'
          ? '已恢复并排队 ' + jobs.length + ' 个未完成高光任务'
          : '已按 ' + jobs.length + ' 个策略加入分析队列',
      )
    })

  const startAnalyze = () =>
    void act(async () => {
      const resumable = await media('highlightResumable', { id, skill: skill || undefined }).catch(() => [])
      if (resumable.length) {
        setResumePrompt(resumable)
        return
      }
      const jobs = await media('aiSummary', { id, skill: skill || undefined, mode: 'fresh' })
      setNotice('已按 ' + jobs.length + ' 个策略加入分析队列')
    })

  return (
    <section className="panel media-box ai-highlights">
      <div className="media-row">
        <h2>摘要与高光</h2>
        <div className="buttons highlight-controls">
          <select aria-label="高光策略（Skill）" value={skill} onChange={(e) => setOverride(e.target.value)}>
            <option value="">全部已启用策略（{catalog?.enabled.length ?? 0} 项）</option>
            {catalog?.skills.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
          </select>
          <button disabled={busy} onClick={startAnalyze}>
            分析摘要与高光
          </button>
        </div>
      </div>
      {resumePrompt && resumePrompt.length > 0 && (
        <div className="panel media-box media-stack" role="alert">
          <b>检测到配置与字幕完全一致的未完成高光任务</b>
          <small>
            {resumePrompt.map((item) =>
              `${item.skillLabel}（#${item.jobId} · 已通过 ${item.scanned}/${item.windows} 窗${item.approved > 0 ? ` · 已过审 ${item.approved} 条` : ''}）`
            ).join('；')}
            。优先续跑可复用已保存进度并保留原有高光。
          </small>
          <div className="buttons">
            <button className="primary sm" disabled={busy} onClick={() => submit('resume')}>
              继续未完成部分（推荐）
            </button>
            <button className="sm" disabled={busy} onClick={() => submit('fresh')}>
              忽略检查点从头分析
            </button>
            <button className="sm ghost" disabled={busy} onClick={() => setResumePrompt(null)}>
              取消
            </button>
          </div>
        </div>
      )}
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
