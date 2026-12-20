import { useEffect, useRef, useState } from 'react'
import { ListChecks, RefreshCw } from 'lucide-react'
import type { AsrQueuePage, Params } from '../../../shared/ipc/media'
import type { LibraryGroup } from '../../../shared/ipc/management'
import { Pill, Segments } from '../ui'
import { media, useActions } from './common'

const tabs = [
  ['running','转写中'], ['pending','排队中'], ['waiting','等待录制结束'], ['failed','失败待处理'], ['history','转写历史'],
] as const
const states = { running: '转写中', pending: '排队中', waiting: '等待录制结束', failed: '转写失败',
  ignored: '已忽略', succeeded: '已完成', cancelled: '已取消' }

export function AsrQueue({ fixed, close }: { fixed?: { id?: number; name?: string }; close?: () => void }) {
  const [groups, setGroups] = useState<LibraryGroup[]>([])
  const [group, setGroup] = useState<number>()
  const [tab, setTab] = useState<Params<'asrQueue'>['tab']>('running')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState<AsrQueuePage>()
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState<{ asOf: number; throughJobId: number; count: number }>()
  const { busy, act, setNotice } = useActions()
  const update = useRef<() => void>(() => {})
  const groupId = fixed ? fixed.id : group
  const scope = fixed?.name ?? groups.find(({ id }) => id === groupId)?.name ?? '全部录像库'

  useEffect(() => {
    if (!fixed) void media('libraryGroups', undefined).then(setGroups, (reason) => setError(String(reason)))
  }, [!!fixed])
  useEffect(() => {
    let live = true, sequence = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      const next = ++sequence
      void media('asrQueue', { groupId, tab, offset }).then((page) => {
        if (live && sequence === next) { setData(page); setError('') }
      }, (reason) => {
        if (live && sequence === next) setError(String(reason))
      })
    }
    const changes = () => {
      timer ??= setTimeout(() => { timer = undefined; refresh() }, 140)
    }
    update.current = refresh
    refresh()
    const offJobs = window.lcut.onJobs(changes), offRecordings = window.lcut.onRecordings(changes)
    return () => { live = false; clearTimeout(timer); offJobs(); offRecordings() }
  }, [groupId, tab, offset])

  function retry(jobId?: number) {
    if (!data) return
    void act(async () => {
      const ids = await media('retryFailedAsr', { groupId, jobId, asOf: data.asOf, throughJobId: data.throughJobId })
      setNotice(ids.length ? '已重新安排 ' + ids.length + ' 场转写' : '当前范围没有待重试项')
      update.current()
    })
  }
  function ignore(snapshot: { asOf: number; throughJobId: number }, jobId?: number) {
    void act(async () => {
      const count = await media('ignoreAsrFailure', { groupId, jobId, asOf: snapshot.asOf, throughJobId: snapshot.throughJobId })
      setConfirm(undefined)
      setNotice(count ? '已忽略 ' + count + ' 条失败记录' : '该范围内的失败状态已更新')
      update.current()
    })
  }
  const total = data?.counts[tab] ?? 0
  return <section className="panel media-box media-stack asr-queue">
    <header className="media-row">
      <div><h2><ListChecks size={17} /> 转写队列</h2><small>{scope}</small></div>
      <div className="buttons">
        {!fixed && <select aria-label="队列录像分组" value={group ?? ''} onChange={(e) => {
          setGroup(Number(e.target.value) || undefined); setOffset(0); setConfirm(undefined); setData(undefined)
        }}><option value="">全部录像库</option>{groups.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}</select>}
        <button type="button" onClick={() => update.current()}><RefreshCw size={14} />刷新队列</button>
        {close && <button onClick={close}>返回字幕搜索</button>}
      </div>
    </header>
    <Segments label="转写队列状态" value={tab} change={(value) => {
      if (value === tab) return
      setTab(value); setOffset(0); setConfirm(undefined); setData(undefined)
    }} choices={tabs.map(([key, label]) => [key, label + (data && (key !== 'history' || tab === 'history') ? ' ' + data.counts[key] : '')])} />
    {tab === 'pending' && <small>顺位按实际调度计算。尚未排入队列的录像可通过字幕管理扫描补齐。</small>}
    {tab === 'waiting' && <small>等待文件可读且稳定后自动继续。手动立即识别会读取当前内容。</small>}
    {tab === 'failed' && total > 0 && <div className="buttons">
      <button disabled={busy} onClick={() => retry()}>重试当前范围</button>
      <button disabled={busy} onClick={() => data && setConfirm({ asOf: data.asOf, throughJobId: data.throughJobId, count: total })}>忽略当前范围全部失败</button>
    </div>}
    {confirm && <div className="media-row asr-queue-confirm" role="group" aria-label="确认忽略当前范围">
      <span><b>{scope}</b> · 忽略当前 {confirm.count} 条失败</span>
      <div className="buttons"><button className="primary" disabled={busy} onClick={() => ignore(confirm)}>确认忽略</button>
        <button disabled={busy} onClick={() => setConfirm(undefined)}>返回</button></div>
    </div>}
    {error && <small role="alert">{error}</small>}
    {data && !data.items.length && <p className="asr-empty">当前范围没有{tabs.find(([key]) => key === tab)?.[1]}项目。</p>}
    {data?.items.map((row) => <article className="asr-queue-row media-row" key={row.jobId ?? (row.file ? row.file.dir + '/' + row.file.file : row.title)}>
      <div className="asr-queue-title">
        <b>{row.position !== null && <span className="asr-position">#{row.position} </span>}{row.title}</b>
        <small>{row.location ?? '无已登记目录'}{row.jobId && ' · 任务 #' + row.jobId}</small>
        {row.error && <small className="errorText">{row.error}</small>}
        {row.status === 'running' && <div className="inline"><progress aria-label="转写进度" max={100} value={row.progress} /> {row.progress}%</div>}
      </div>
      <div className="buttons">
        <Pill tone={tab === 'failed' ? 'bad' : row.status === 'running' ? 'info' : 'neutral'}>{states[row.status]}</Pill>
        {row.jobId && ['pending','running','waiting'].includes(row.status) && <button disabled={busy}
          onClick={() => void act(async () => { await media('cancel', row.jobId!); update.current() })}>取消</button>}
        {row.file && <button disabled={busy} onClick={() => void act(async () => {
          await media('readWaiting', { dir: row.file!.dir, file: row.file!.file }); update.current()
        })}>手动立即识别</button>}
        {tab === 'failed' && row.jobId && data && <>
          <button disabled={busy} onClick={() => retry(row.jobId!)}>重试</button>
          <button disabled={busy} onClick={() => ignore(data, row.jobId!)}>忽略</button>
        </>}
      </div>
    </article>)}
    {data && total > data.limit && <footer className="media-row">
      <small>第 {data.offset + 1}–{Math.min(total, data.offset + data.limit)} 条，共 {total} 条</small>
      <div className="buttons">
        <button disabled={!data.offset} onClick={() => setOffset(Math.max(0, data.offset - data.limit))}>上一页</button>
        <button disabled={data.offset + data.limit >= total} onClick={() => setOffset(data.offset + data.limit)}>下一页</button>
      </div>
    </footer>}
  </section>
}
