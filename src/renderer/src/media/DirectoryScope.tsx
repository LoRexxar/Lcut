import { useEffect, useState } from 'react'
import { Pill } from '../ui'
import { media, useActions } from './common'
import type { DirectoryPriority } from '../../../shared/ipc/management'

export function DirectoryScope({ field }: { field: 'autoAsr' | 'autoHighlights' }) {
  const highlights = field === 'autoHighlights'
  const title = highlights ? '自动生成高光目录范围' : '自动转写目录范围'
  const label = highlights ? '自动生成 AI 高光' : '自动转写'
  const [rows, setRows] = useState<DirectoryPriority[]>()
  const [saved, setSaved] = useState(true)
  const { act, busy } = useActions()
  const refresh = async () => setRows(await media('directoryPriorities', undefined))
  useEffect(() => { void act(refresh) }, [])

  const save = (changes: { id: number; enabled: boolean }[]) => void act(async () => {
    setSaved(false)
    try {
      for (const { id, enabled } of changes) {
        if (highlights) await media('setDirectoryAutoHighlights', { id, autoHighlights: enabled })
        else await media('setDirectoryAutoAsr', { id, autoAsr: enabled })
      }
      setSaved(true)
    } finally {
      await refresh()
    }
  })
  const apply = (mode: 'all' | 'local' | 'none') => {
    const changes = (rows ?? []).flatMap((dir) => {
      const enabled = mode === 'all' || (mode === 'local' && dir.kind === 'local')
      return enabled === dir[field] ? [] : [{ id: dir.id, enabled }]
    })
    save(changes.sort((a, b) => Number(b.enabled) - Number(a.enabled)))
  }
  return (
    <section className="panel media-box media-stack directory-scope-panel" aria-label={title}>
      <div className="media-row">
        <h2>{title}</h2>
        {rows && <Pill tone="info">已开启 {rows.filter((dir) => dir[field]).length} / {rows.length} 个目录</Pill>}
      </div>
      <small>{highlights ? '仅下方勾选的指定目录在新视频字幕完成后会自动生成 AI 高光；未勾选的目录仍可在录像详情或片段提取中随时手动生成。' : '全局开启自动转写后，仅下方勾选的目录在新增录像时会自动转写。其他目录仍可随时手动转写或按需初始化。'}</small>
      {!!rows?.length && <div className="buttons">
        <button disabled={busy} onClick={() => apply('all')}>全部开启</button>
        <button disabled={busy} onClick={() => apply('local')}>仅本地目录</button>
        <button disabled={busy} onClick={() => apply('none')}>全部关闭</button>
        <span role="status">{busy ? '正在保存…' : saved ? '已自动保存' : ''}</span>
      </div>}
      {rows?.length === 0 && <small>请先在录像目录管理中挂载目录。</small>}
      {rows?.map((dir) => <div className="media-row" key={dir.id}>
        <div>
          <div className="dir-title"><b>{dir.name}</b>
          <Pill tone={dir.kind === 'local' ? 'neutral' : 'info'}>{dir.kind === 'local' ? '本地' : '极空间'}</Pill></div>
          <small>{dir.groupName ?? '未分组'} · {dir.path || '根目录'}{dir.enabled ? ' · 已启用' : ' · 已停用'}</small>
        </div>
        <label className="inline">
          <input type="checkbox" aria-label={dir.name + ' ' + label} checked={dir[field]} disabled={busy}
            onChange={(e) => save([{ id: dir.id, enabled: e.target.checked }])} />
          {label}
        </label>
      </div>)}
    </section>
  )
}
