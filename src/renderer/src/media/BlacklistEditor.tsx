import { Ban, Folder, FolderOpen, Plus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { DirectorySubdir } from '../../../shared/ipc/media'
import { Pill } from '../ui'
import { media } from './common'

function cleanRelative(input: string) {
  const trimmed = input.trim()
  if (/^[a-z]:/i.test(trimmed) || /^[\\/]/.test(trimmed))
    throw new Error('请填写相对路径，不要包含盘符或前导斜杠')
  const normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) throw new Error('请输入要屏蔽的子目录相对路径')
  if (
    normalized
      .split('/')
      .some(
        (p) =>
          !p ||
          p === '.' ||
          p === '..' ||
          /[<>:"|?*\x00-\x1f]|[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    throw new Error('子目录路径包含无效字符或上级目录引用')
  return normalized
}

function coveredByAncestor(path: string, list: string[]) {
  const target = path.toLowerCase()
  return list.find((item) => {
    const root = item.toLowerCase()
    return target !== root && target.startsWith(root + '/')
  })
}

export function BlacklistEditor({
  kind,
  directoryId,
  localPath,
  connectionId,
  nasPath,
  value,
  onChange,
  disabled = false,
}: {
  kind: 'local' | 'zspace'
  directoryId?: number
  localPath?: string
  connectionId?: number
  nasPath?: string
  value: string[]
  onChange: (next: string[]) => void
  disabled?: boolean
}) {
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [subpath, setSubpath] = useState('')
  const [folders, setFolders] = useState<DirectorySubdir[]>()
  const [browseError, setBrowseError] = useState('')

  const canBrowse = kind === 'local' ? !!(directoryId || localPath?.trim()) : !!(directoryId || connectionId)
  const rootKey = kind === 'local' ? `${directoryId ?? ''}|${localPath ?? ''}` : `${directoryId ?? ''}|${connectionId ?? ''}|${nasPath ?? ''}`

  useEffect(() => {
    setSubpath('')
    setFolders(undefined)
    setBrowseError('')
  }, [rootKey])

  useEffect(() => {
    if (!browsing || !canBrowse) return
    let live = true
    setFolders(undefined)
    setBrowseError('')
    void media('directorySubdirs', {
      directoryId,
      localPath: directoryId ? undefined : localPath,
      connectionId: directoryId ? undefined : connectionId,
      nasPath: directoryId ? undefined : nasPath,
      subpath: subpath || undefined,
    }).then(
      (rows) => {
        if (live) setFolders(rows)
      },
      (err) => {
        if (live) setBrowseError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => {
      live = false
    }
  }, [browsing, canBrowse, directoryId, localPath, connectionId, nasPath, subpath])

  const add = (raw: string) => {
    setError('')
    try {
      const normalized = cleanRelative(raw)
      if (value.some((item) => item.toLowerCase() === normalized.toLowerCase())) {
        setInput('')
        return
      }
      const next = [...value, normalized].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
      onChange(next)
      setInput('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const remove = (target: string) => {
    setError('')
    onChange(value.filter((item) => item.toLowerCase() !== target.toLowerCase()))
  }

  const pickLocalSubfolder = async () => {
    if (!localPath?.trim()) return
    setError('')
    try {
      const rel = await media('chooseSubfolder', { basePath: localPath })
      if (rel) add(rel)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const segments = subpath ? subpath.split('/') : []

  return (
    <fieldset className="wide blacklist-editor" disabled={disabled}>
      <legend>子目录黑名单</legend>
      <div className="media-row">
        <div className="inline">
          <Pill tone={value.length ? 'warn' : 'neutral'}>
            {value.length ? `已屏蔽 ${value.length} 个子目录` : '未设置黑名单'}
          </Pill>
        </div>
        <div className="buttons">
          <button
            type="button"
            disabled={disabled || !canBrowse}
            onClick={() => {
              setError('')
              setBrowsing((open) => !open)
            }}
          >
            <Folder size={14} />
            {browsing ? '收起子目录浏览' : '浏览子目录'}
          </button>
          {kind === 'local' && (
            <button
              type="button"
              disabled={disabled || !localPath?.trim()}
              onClick={() => void pickLocalSubfolder()}
            >
              <FolderOpen size={14} />
              选择子文件夹
            </button>
          )}
        </div>
      </div>

      <small>
        黑名单内的子目录不会被扫描、监听、读取、转写、分析高光或同步；仅在 Lcut 中屏蔽并移除库记录，不会删除磁盘或极空间上的原文件。
      </small>

      <div className="blacklist-add-row">
        <input
          type="text"
          aria-label="添加黑名单子目录相对路径"
          placeholder="输入相对路径，如 废片 或 备份/旧录像"
          value={input}
          onChange={(e) => {
            setError('')
            setInput(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add(input)
            }
          }}
        />
        <button type="button" disabled={disabled || !input.trim()} onClick={() => add(input)}>
          <Plus size={14} />
          添加
        </button>
      </div>
      {error && <small className="form-error">{error}</small>}

      {value.length > 0 && (
        <div className="blacklist-tags" aria-label="已屏蔽子目录列表">
          {value.map((item) => (
            <span className="blacklist-chip" key={item}>
              <Ban size={12} />
              <code>{item}</code>
              <button
                type="button"
                className="icon sm ghost"
                aria-label={'移出黑名单 ' + item}
                title={'移出黑名单 ' + item}
                onClick={() => remove(item)}
              >
                <X size={13} />
              </button>
            </span>
          ))}
        </div>
      )}

      {browsing && (
        <div className="nas-browser blacklist-browser" aria-label="浏览可屏蔽的子目录">
          <div className="buttons" aria-label="当前浏览路径">
            <button type="button" className="sm" disabled={!subpath} onClick={() => setSubpath('')}>
              根目录
            </button>
            {segments.map((segment, index) => (
              <button
                type="button"
                className="sm"
                key={index}
                disabled={index === segments.length - 1}
                onClick={() => setSubpath(segments.slice(0, index + 1).join('/'))}
              >
                {segment}
              </button>
            ))}
          </div>
          {browseError ? (
            <p className="form-error">{browseError}</p>
          ) : folders ? (
            folders.length ? (
              <div className="nas-folders">
                {folders.map((folder) => {
                  const direct = value.some((item) => item.toLowerCase() === folder.path.toLowerCase())
                  const ancestor = coveredByAncestor(folder.path, value)
                  return (
                    <div className="media-row" key={folder.path}>
                      <button type="button" className="sm" onClick={() => setSubpath(folder.path)}>
                        {folder.name} ›
                      </button>
                      {ancestor ? (
                        <small>已由上级 {ancestor} 屏蔽</small>
                      ) : (
                        <button
                          type="button"
                          className={direct ? 'sm danger' : 'sm'}
                          onClick={() => (direct ? remove(folder.path) : add(folder.path))}
                        >
                          {direct ? '移出黑名单' : '加入黑名单'}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <small>此位置下没有子文件夹</small>
            )
          ) : (
            <small>正在读取子文件夹…</small>
          )}
        </div>
      )}
    </fieldset>
  )
}
