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
        <label className="skill-default">默认高光策略
          <select disabled={busy} value={catalog.selected}
            onChange={(e) => void act(async () => setCatalog(await media('setHighlightSkill', e.target.value)))}>
            {catalog.skills.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
          </select>
          <small>用于自动摘要及未指定策略的手动分析。</small>
        </label>
        <ul className="skill-list">
          {catalog.skills.map((s) => <li key={s.name}>
            <div><b>{s.label}</b><small>{s.description}</small></div>
            <Pill tone={s.source === 'custom' ? 'info' : 'neutral'}>{sourceName[s.source]}</Pill>
          </li>)}
        </ul>
      </>}
    </section>
  )
}
