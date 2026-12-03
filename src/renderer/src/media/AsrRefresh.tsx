import { useEffect, useState } from 'react'
import { Drawer, Pill } from '../ui'
import type { AsrEngine, AsrRefreshCandidate } from '../../../shared/ipc/agent'
import type { LibraryGroup } from '../../../shared/ipc/management'
import { media, time, useActions } from './common'

export const asrLabels = { offline: '内置离线模型 SenseVoice', audio: '大模型语音识别', cloud: '专用云端语音' }
const subtitleLabel = (engine: string) => engine === 'sensevoice' ? asrLabels.offline :
  engine === 'imported' ? '导入字幕' : engine === 'merged' ? '合并字幕' : asrLabels[engine as AsrEngine] ?? engine
const pageSize = 50

export function AsrRefresh({ close, initialGroup, initialEngine = 'audio' }: {
  close: () => void; initialGroup?: number; initialEngine?: 'audio' | 'cloud'
}) {
  const [engine, setEngine] = useState(initialEngine)
  const [groupId, setGroup] = useState(initialGroup)
  const [groups, setGroups] = useState<LibraryGroup[]>([])
  const [rows, setRows] = useState<AsrRefreshCandidate[]>()
  const [selected, select] = useState(new Set<number>())
  const [page, setPage] = useState(0)
  const [error, setError] = useState('')
  const { act, busy, setNotice } = useActions()
  useEffect(() => {
    let live = true
    void media('libraryGroups', undefined).then((groups) => { if (live) setGroups(groups) },
      (error) => { if (live) setNotice(String(error)) })
    return () => { live = false }
  }, [])
  useEffect(() => {
    let live = true
    void media('asrRefreshCandidates', { groupId, targetEngine: engine }).then(
      (rows) => { if (live) setRows(rows) },
      (error) => { if (live) setError(String(error)) },
    )
    return () => { live = false }
  }, [groupId, engine])
  const resetSelection = () => { setRows(undefined); select(new Set()); setPage(0); setError('') }
  const selectNewest = (count?: number) => select(new Set(rows?.slice(0, count ?? rows.length).map(({ id }) => id)))

  return <Drawer title="刷新历史字幕" close={close}>
    <div className="media-stack">
      <div className="media-form">
        <label>目标引擎
          <select value={engine} disabled={busy} onChange={(e) => {
            resetSelection()
            setEngine(e.target.value as typeof engine)
          }}>
            <option value="audio">{asrLabels.audio}</option>
            <option value="cloud">{asrLabels.cloud}</option>
          </select>
        </label>
        <label>录像分组
          <select value={groupId ?? ''} disabled={busy} onChange={(e) => {
            resetSelection()
            setGroup(Number(e.target.value) || undefined)
          }}>
            <option value="">全部录像库</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : !rows ? <p role="status">正在读取可刷新的录像…</p>
        : <small>{rows.length} 场可刷新 · 已选 {selected.size} 场。成功后会激活新版本，失败时保留原字幕。</small>}
      {!!rows?.length && <>
        <div className="buttons">
          <button disabled={busy} onClick={() => selectNewest()}>全选</button>
          <button disabled={busy} onClick={() => selectNewest(5)}>选最新 5 场</button>
          <button disabled={busy} onClick={() => selectNewest(10)}>选最新 10 场</button>
          <button disabled={busy || !selected.size} onClick={() => select(new Set())}>清空</button>
        </div>
        <button className="primary" disabled={busy || !selected.size} onClick={() => void act(async () => {
          const jobs = await media('asrRefreshHistory', { recordingIds: [...selected], engine })
          setNotice(jobs.length ? '已安排刷新 ' + jobs.length + ' 场' : '所选录像已无可刷新项')
          close()
        })}>使用所选引擎刷新（{selected.size} 场）</button>
        {rows.slice(page * pageSize, (page + 1) * pageSize).map((row) => <label className="media-row" key={row.id}>
          <input type="checkbox" checked={selected.has(row.id)} disabled={busy} onChange={(e) => {
            const next = new Set(selected)
            if (e.target.checked) next.add(row.id)
            else next.delete(row.id)
            select(next)
          }} />
          <div className="asr-refresh-recording">
            <b>{row.title}</b>
            <small>{row.locations.map(({ group, directory }) => [group, directory].filter(Boolean).join(' / ')).join(' · ')}</small>
            <small>{new Date(row.recordedAt).toLocaleString('zh-CN')} · {row.durationMs ? time(row.durationMs) : '时长待探测'}</small>
          </div>
          <Pill>{subtitleLabel(row.engine)}</Pill>
        </label>)}
        {rows.length > pageSize && <div className="buttons">
          <button disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
          <small>{page + 1} / {Math.ceil(rows.length / pageSize)}</small>
          <button disabled={(page + 1) * pageSize >= rows.length} onClick={() => setPage(page + 1)}>下一页</button>
        </div>}
      </>}
      {rows?.length === 0 && <p>当前分组没有可用此引擎刷新的历史字幕。</p>}
    </div>
  </Drawer>
}
