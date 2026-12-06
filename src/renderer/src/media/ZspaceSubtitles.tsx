import { useState } from 'react'
import { Database, Layers3, Pause } from 'lucide-react'
import type { Params, ZspaceSubtitleState } from '../../../shared/ipc/media'
import { media, useActions } from './common'

export function ZspaceSubtitles({ data, refresh, groupId }: {
  data: ZspaceSubtitleState; refresh: () => Promise<void>; groupId?: number
}) {
  const [directoryId, setDirectory] = useState<number>()
  const [size, setSize] = useState('5')
  const [manual, setManual] = useState('5')
  const [order, setOrder] = useState<NonNullable<Params<'initZspaceSubtitles'>['order']>>('newest')
  const [message, setMessage] = useState('')
  const { busy, act } = useActions()
  const directory = data.directories.find((item) => item.id === directoryId)
  const scope = directory ?? data
  const count = size === 'all' ? scope.pending : size === 'manual' ? Number(manual) : Number(size)
  const valid = Number.isInteger(count) && count > 0 && (size !== 'manual' || count <= 200)

  const [error, setError] = useState('')
  const initialize = () => void act(async () => {
    setError('')
    try {
      const outcome = await media('initZspaceSubtitles', { directoryId: directory?.id, groupId, count, order })
      setMessage('本批已入队 ' + outcome.queued.length + ' 场 · 剩余待初始化 ' + outcome.remaining + ' 场')
    } catch (cause) {
      setError(String(cause))
      return
    }
    await refresh()
  })

  return <section className="nas-subtitle-init" aria-label="极空间字幕逐步初始化">
    <div className="nas-init-overview">
      <div>
        <h3><Database size={15} /> 极空间字幕逐步初始化</h3>
        <small>已转写 {scope.ready} / {scope.total} 场 · 排队 / 转写中 {scope.queued} 场 · 待初始化 {scope.pending} 场{scope.failed > 0 && ` · 失败 ${scope.failed} 场`}</small>
      </div>
      <progress aria-label="极空间字幕初始化进度" value={scope.ready} max={scope.total || 1} />
    </div>
    <div className="nas-init-toolbar">
      <select aria-label="极空间初始化目录" value={directory?.id ?? ''} disabled={busy}
        onChange={(event) => { setDirectory(Number(event.target.value) || undefined); setMessage(''); setError('') }}>
        <option value="">全部极空间目录</option>
        {data.directories.map((dir) => <option value={dir.id} key={dir.id} disabled={!dir.enabled && !dir.pausable}>
          {dir.name}{dir.enabled ? '' : '（已停用）'}
        </option>)}
      </select>
      <select aria-label="每批场数" value={size} onChange={(event) => setSize(event.target.value)}>
        {[3, 5, 10, 20].map((n) => <option value={n} key={n}>每批 {n} 场</option>)}
        <option value="all">全部剩余</option>
        <option value="manual">手动场数</option>
      </select>
      {size === 'manual' && <input aria-label="手动初始化场数" type="number" min={1} max={200} step={1}
        value={manual} onChange={(event) => setManual(event.target.value)} />}
      <select aria-label="极空间初始化顺序" value={order}
        onChange={(event) => setOrder(event.target.value as typeof order)}>
        <option value="newest">目录与最新优先</option>
        <option value="oldest">最早优先</option>
        <option value="shortest">时长最短优先</option>
      </select>
      <button className="primary" disabled={busy || !valid || !scope.pending}
        onClick={initialize}><Layers3 size={14} /> 初始化下一批</button>
      {scope.failed > 0 && <button className="primary" disabled={busy} onClick={() => void act(async () => {
        const jobs = await media('retryFailedAsr', { groupId, directoryId: directory?.id, zspaceOnly: true })
        setMessage('已重新安排 ' + jobs.length + ' 场转写')
        await refresh()
      })}>一键重试失败项（{scope.failed}）</button>}
      {(scope.queued > 0 || scope.pausable > 0) && <button disabled={busy || !scope.pausable}
        onClick={() => void act(async () => {
          const paused = await media('pauseZspaceSubtitles', { directoryId: directory?.id, groupId })
          setMessage('已暂停 ' + paused + ' 场未开始的任务')
          await refresh()
        })}><Pause size={14} /> 暂停待排队项</button>}
    </div>
    {error && <div className="retry-banner" role="alert">{error}<button disabled={busy || !valid} onClick={initialize}>重试</button></div>}
    <small className="nas-init-note" role="status">{message || '暂停只影响从此处排入且尚未开始的任务。'}</small>
  </section>
}
