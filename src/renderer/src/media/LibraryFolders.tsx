import { Ban, ChevronDown, ChevronRight, Folder, FolderTree, HardDrive, Database, PanelLeftClose } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import type { LibraryFolder } from '../../../shared/ipc/management'

export type FolderSelection = { directoryId?: number; folderPath?: string }
const key = (id: number, path: string) => id + '/' + path.toLowerCase()

export function LibraryFolders({ folders, selection, choose, collapse, subtotal, onBlacklist }: {
  folders: LibraryFolder[]
  selection: FolderSelection
  choose: (selection: FolderSelection) => void
  collapse: () => void
  subtotal: boolean
  onBlacklist?: (folder: LibraryFolder) => void
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const children = useMemo(() => {
    const groups = new Map<string, LibraryFolder[]>()
    for (const node of folders) {
      const parent = node.folderPath === '' ? '' : key(node.directoryId, node.folderPath.split('/').slice(0, -1).join('/'))
      const siblings = groups.get(parent) ?? []
      siblings.push(node)
      groups.set(parent, siblings)
    }
    for (const [parent, nodes] of groups) {
      if (parent) nodes.sort((a, b) => a.folderPath.localeCompare(b.folderPath, 'zh-CN', { numeric: true }))
    }
    return groups
  }, [folders])
  function entries(parent: string, depth = 0): ReactNode {
    return children.get(parent)?.map((node) => {
      const id = key(node.directoryId, node.folderPath)
      const nested = children.has(id)
      const open = expanded[id] ?? (depth === 0 || (selection.directoryId === node.directoryId &&
        !!selection.folderPath?.toLowerCase().startsWith(node.folderPath.toLowerCase() + '/')))
      const active = selection.directoryId === node.directoryId &&
        (selection.folderPath ?? '').toLowerCase() === node.folderPath.toLowerCase()
      const name = node.folderPath.split('/').at(-1) || node.directoryName
      const Icon = depth ? Folder : node.kind === 'local' ? HardDrive : Database
      return <li key={id}>
        <div className="library-folder-row" style={{ paddingInlineStart: 6 + Math.min(depth, 6) * 10 }}>
          {nested ? <button type="button" className="sm library-folder-expand" aria-expanded={open}
            aria-label={(open ? '收起 ' : '展开 ') + name} onClick={() => setExpanded((v) => ({ ...v, [id]: !open }))}>
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button> : <span className="library-folder-expand" />}
          <button type="button" className="sm library-folder-pick" aria-pressed={active} title={name}
            onClick={() => choose({ directoryId: node.directoryId, folderPath: node.folderPath })}>
            <Icon size={14} /><span>{name}</span>
            <span className="library-folder-count">{subtotal ? node.totalCount : node.directCount}</span>
          </button>
          {depth > 0 && onBlacklist && (
            <button
              type="button"
              className="icon sm ghost library-folder-block"
              title={'屏蔽子目录 ' + node.folderPath}
              aria-label={'将子目录 ' + node.folderPath + ' 加入黑名单'}
              onClick={(e) => {
                e.stopPropagation()
                onBlacklist(node)
              }}
            >
              <Ban size={13} />
            </button>
          )}
        </div>
        {nested && open && <ul>{entries(id, depth + 1)}</ul>}
      </li>
    })
  }
  return <nav className="library-folders panel" aria-label="文件夹导航">
    <header><h3><FolderTree size={16} /> 文件夹</h3>
      <button type="button" className="icon sm ghost" aria-label="折叠文件夹导航" onClick={collapse}><PanelLeftClose size={16} /></button>
    </header>
    <button type="button" className="library-folder-all" aria-pressed={selection.directoryId === undefined}
      onClick={() => choose({})}>全部文件夹</button>
    <ul>{entries('')}</ul>
  </nav>
}
