import { useEffect, useState } from 'react'
import type { SkillCatalog } from '../../../shared/ipc/agent'
import { Pill, notify } from '../ui'
import { media, useActions } from './common'

export function useHighlightSkills(active = true) {
  const [catalog, setCatalog] = useState<SkillCatalog>()
  useEffect(() => {
    if (!active) return
    let live = true
    media('highlightSkills', undefined).then(
      (value) => { if (live) setCatalog(value) },
      (error) => { if (live) notify(String(error), 'bad') },
    )
    return () => { live = false }
  }, [active])
  return { catalog, setCatalog }
}

const sourceName = { builtin: '内置', custom: '自定义', pi: '本机 pi' }

export function HighlightSkillPreferences() {
  const { catalog, setCatalog } = useHighlightSkills()
  const { act, busy, setNotice } = useActions()
  const save = (names: string[]) => void act(async () => setCatalog(await media('setHighlightSkills', names)))
  return (
    <section className="panel media-box media-stack highlight-skills" aria-labelledby="highlight-skill-title">
      <div className="media-row">
        <h2 id="highlight-skill-title">AI 高光策略与技能库</h2>
        <div className="buttons">
          <button className="sm" onClick={() => void act(() => media('openHighlightSkills', undefined))}>打开自定义 Skill 目录</button>
          <button className="sm" disabled={busy} onClick={() => void act(async () => {
            setCatalog(await media('highlightSkills', undefined))
            setNotice('技能列表已刷新')
          })}>刷新技能列表</button>
        </div>
      </div>
      {catalog && <>
        <div className="feed-actions">
          <Pill tone="info">已启用 {catalog.enabled.length} / {catalog.skills.length} 个策略</Pill>
          <button className="sm" disabled={busy} onClick={() => save([...new Set([...catalog.enabled,
            ...catalog.skills.filter((s) => s.source === 'builtin').map((s) => s.name)])])}>
            全选内置策略
          </button>
        </div>
        <p>新视频自动生成或手动默认分析时，每个已勾选策略依次生成一次。不同策略的结果分别保留，并在列表中显示策略标签。</p>
        <ul className="skill-list">
          {catalog.skills.map((s) => <li key={s.name}>
            <div><b>{s.label}</b><small>{s.description}</small></div>
            <Pill tone={s.source === 'custom' ? 'info' : 'neutral'}>{sourceName[s.source]}</Pill>
            <label className="inline"><input type="checkbox" aria-label={'启用' + s.label}
              checked={catalog.enabled.includes(s.name)}
              disabled={busy || (catalog.enabled.length === 1 && catalog.enabled[0] === s.name)}
              onChange={(e) => save(e.target.checked ? [...catalog.enabled, s.name] : catalog.enabled.filter((n) => n !== s.name))} />启用</label>
          </li>)}
        </ul>
      </>}
    </section>
  )
}
