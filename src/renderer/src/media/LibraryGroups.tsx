import { useState } from 'react'
import type { LibraryGroup } from '../../../shared/ipc/management'
import { Drawer } from '../ui'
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

export function GroupManager({ groups, create, refresh, close }: {
  groups: LibraryGroup[]
  create: boolean
  refresh: (created?: number, deleted?: number) => void
  close: () => void
}) {
  const [draft, edit] = useState<{ id?: number; name: string } | undefined>(create ? { name: '' } : undefined)
  const { busy, act } = useActions()
  return <Drawer title="录像分组管理" close={close}>
    <div className="media-stack">
      {groups.map((group) => <div className="media-row" key={group.id}>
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
      </div>)}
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
    </div>
  </Drawer>
}
