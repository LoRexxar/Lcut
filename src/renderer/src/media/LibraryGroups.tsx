import { useEffect, useState } from 'react'
import type { DirectoryPriority, LibraryGroup } from '../../../shared/ipc/management'
import type { SkillCatalog } from '../../../shared/ipc/agent'
import type { Params } from '../../../shared/ipc/media'
import { Drawer, Pill } from '../ui'
import { media, useActions } from './common'

export function GroupField({ groups, value, change }: {
  groups: LibraryGroup[]
  value?: number
  change: (id: number) => void
}) {
  return <label>所属分组
    <select value={value ?? groups[0]?.id ?? ''} onChange={(event) => change(Number(event.target.value))}>
      {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
    </select>
  </label>
}

export function GroupHighlights({ group, catalog, busy, change }: {
  group: LibraryGroup; catalog?: SkillCatalog; busy: boolean
  change: (input: Params<'saveLibraryGroup'>) => void
}) {
  return <div className="media-form group-highlights">
    <label className="inline">
      <input type="checkbox" checked={group.directoryCount > 0 && group.highlightDirCount === group.directoryCount} disabled={busy || !group.directoryCount}
        ref={(el) => { if (el) el.indeterminate = group.highlightDirCount > 0 && group.highlightDirCount < group.directoryCount }}
        onChange={(e) => change({ id: group.id, autoHighlights: e.target.checked })} />
      新视频字幕完成后自动生成 AI 高光
    </label>
    <small>已开启 {group.highlightDirCount} / {group.directoryCount} 个目录，可在「设置 → AI 与自动化」逐目录调整。</small>
    {catalog && <>
      <label>高光策略
        <select value={group.highlightSkills ? 'custom' : 'global'} disabled={busy} onChange={(e) =>
          change({ id: group.id, highlightSkills: e.target.value === 'global' ? null : catalog.enabled })}>
          <option value="global">跟随全局已启用策略</option>
          <option value="custom">自定义该分组策略（可多选）</option>
        </select>
      </label>
      {group.highlightSkills && <div className="group-skill-options">
        {[...new Set([...catalog.skills.map((s) => s.name), ...group.highlightSkills])].map((name) => {
          const names = group.highlightSkills!
          const checked = names.includes(name)
          return <label className="inline" key={name}>
            <input type="checkbox" checked={checked} disabled={busy || (checked && names.length === 1)}
              onChange={() => change({ id: group.id, highlightSkills: checked ? names.filter((n) => n !== name) : [...names, name] })} />
            {catalog.skills.find((s) => s.name === name)?.label ?? name + '（不可用）'}
          </label>
        })}
      </div>}
    </>}
  </div>
}

export function GroupManager({ groups, create, refresh, close }: {
  groups: LibraryGroup[]
  create: boolean
  refresh: (created?: number, deleted?: number) => void
  close: () => void
}) {
  const [draft, edit] = useState<{ id?: number; name: string } | undefined>(create ? { name: '' } : undefined)
  const [directories, setDirectories] = useState<DirectoryPriority[]>()
  const [catalog, setCatalog] = useState<SkillCatalog>()
  const { busy, act } = useActions()
  useEffect(() => {
    if (create) return
    void act(async () => {
      const [dirs, skills] = await Promise.all([media('directoryPriorities', undefined), media('highlightSkills', undefined)])
      setDirectories(dirs)
      setCatalog(skills)
    })
  }, [create, groups])
  return <Drawer title="录像分组管理" close={close}>
    <div className="media-stack">
      {!create && groups.map((group) => <section className="group-settings media-stack" key={group.id}>
        <div className="media-row">
          <div><b>{group.name}</b><small>{group.directoryCount} 个目录 · {group.recordingCount} 条录像</small></div>
          <div className="buttons">
          <button type="button" disabled={busy} onClick={() => edit({ id: group.id, name: group.name })}>重命名</button>
          <button type="button" disabled={busy || groups.length === 1} onClick={() => void act(async () => {
            const target = groups.find((item) => item.id !== group.id)
            if (!target || !window.confirm('删除「' + group.name + '」并将目录移到「' + target.name + '」？')) return
            await media('deleteLibraryGroup', group.id)
            edit(undefined)
            refresh(undefined, group.id)
          })}>删除分组</button>
          </div>
        </div>
        <GroupHighlights group={group} catalog={catalog} busy={busy} change={(input) => void act(async () => {
          await media('saveLibraryGroup', input)
          refresh()
        })} />
      </section>)}
      {draft ? <form className="media-form" onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          const id = await media('saveLibraryGroup', draft)
          refresh(draft.id ? undefined : id)
          edit(undefined)
          if (create) close()
        })
      }}>
        <label>分组名称
          <input required maxLength={80} autoFocus value={draft.name}
            onChange={(event) => edit({ ...draft, name: event.target.value })} />
        </label>
        <div className="buttons">
          <button className="primary" disabled={!draft.name.trim() || busy}>保存分组</button>
          <button type="button" onClick={() => edit(undefined)}>取消</button>
        </div>
      </form> : <button type="button" onClick={() => edit({ name: '' })}>新建分组</button>}
      {!create && <section className="media-stack">
        <h3>目录分组分配</h3>
        {directories?.length === 0 && <p>暂无本地或极空间录像目录。</p>}
        {directories?.map((dir) => <div className="media-row group-directory" key={dir.id}>
          <div>
            <div className="dir-title"><b>{dir.name}</b><Pill tone={dir.kind === 'zspace' ? 'info' : 'neutral'}>{dir.kind === 'zspace' ? '极空间' : '本地'}</Pill></div>
            <small title={dir.path}>{dir.path || '根目录'} · {dir.recordingCount} 条录像</small>
          </div>
          <select aria-label={dir.name + ' 所属分组'} value={dir.groupId ?? ''} disabled={busy} onChange={(e) => {
            const groupId = Number(e.target.value)
            void act(async () => {
              await media('assignDirectoryGroup', { directoryId: dir.id, groupId })
              setDirectories((rows) => rows?.map((row) => row.id === dir.id ? { ...row, groupId } : row))
              refresh()
            })
          }}>
            {dir.groupId === null && <option value="" disabled>未分组</option>}
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </div>)}
      </section>}
    </div>
  </Drawer>
}
