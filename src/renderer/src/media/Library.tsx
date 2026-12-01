import { useEffect, useRef, useState } from 'react'
import { ReplicaPanel } from './Nas'
import type { NasDir, SyncStatus } from '../../../shared/ipc/nas'
import type { Cue, Directory, Params, Recording } from '../../../shared/ipc/media'
import type { Job } from '../../../shared/ipc'
import { media, time, statusName, useActions, changedJobs } from './common'

const blank: Params<'saveDirectory'> = {
  path: '',
  name: '',
  defaultStreamer: '',
  defaultCategory: '',
  enabled: true,
  watchEnabled: true,
}
const syncNames: Record<SyncStatus, string> = {
  local_only: '仅本地',
  synced: '已同步极空间',
  nas_only: '仅在极空间',
}
function Directories({ rows, refresh }: { rows: Directory[]; refresh: () => void }) {
  const [draft, set] = useState<Params<'saveDirectory'>>(),
    { act, notice, busy, setNotice } = useActions()
  return (
    <details className="panel media-box">
      <summary>录像目录（{rows.length}）</summary>
      {rows.map((d) => (
        <div className="media-row" key={d.id}>
          <div>
            <b>{d.name}</b>
            <small>
              {d.path} · {d.enabled ? (d.watchEnabled ? '自动监听' : '手动扫描') : '已停用'}
            </small>
          </div>
          <div className="buttons">
            <button
              disabled={!d.enabled || busy}
              onClick={() =>
                void act(async () => {
                  setNotice('扫描任务 #' + (await media('scan', d.id)) + ' 已加入队列')
                })
              }
            >
              扫描
            </button>
            <button onClick={() => set({ ...d })}>编辑</button>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await media('saveDirectory', { ...d, enabled: !d.enabled })
                  refresh()
                })
              }
            >
              {d.enabled ? '停用' : '启用'}
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  if (window.confirm('移除此目录关联及相关同步规则？已入库的录像与字幕会保留。')) {
                    await media('removeDirectory', d.id)
                    set(undefined)
                    refresh()
                  }
                })
              }
            >
              移除
            </button>
          </div>
        </div>
      ))}
      {!draft ? (
        <button onClick={() => set({ ...blank })}>添加本地目录</button>
      ) : (
        <form
          className="media-form"
          onSubmit={(e) => {
            e.preventDefault()
            void act(async () => {
              await media('saveDirectory', draft)
              set(undefined)
              refresh()
            })
          }}
        >
          <label>
            目录路径
            <div className="buttons">
              <input required value={draft.path} onChange={(e) => set({ ...draft, path: e.target.value })} />
              <button
                type="button"
                onClick={() =>
                  void act(async () => {
                    const p = await media('chooseFolder', undefined)
                    if (p) set({ ...draft, path: p, name: draft.name || p.split(/[\\/]/).pop() || p })
                  })
                }
              >
                浏览
              </button>
            </div>
          </label>
          {(
            [
              ['name', '目录名称'],
              ['defaultStreamer', '默认主播'],
              ['defaultCategory', '默认分类'],
            ] as const
          ).map(([k, l]) => (
            <label key={k}>
              {l}
              <input
                required={k === 'name'}
                value={draft[k]}
                onChange={(e) => set({ ...draft, [k]: e.target.value })}
              />
            </label>
          ))}
          <label>
            <input
              type="checkbox"
              checked={draft.watchEnabled}
              onChange={(e) => set({ ...draft, watchEnabled: e.target.checked })}
            />{' '}
            自动监听新增与变更
          </label>
          <div className="buttons">
            <button disabled={busy}>保存目录</button>
            <button type="button" onClick={() => set(undefined)}>
              取消
            </button>
          </div>
        </form>
      )}
      {notice && <p role="alert">{notice}</p>}
    </details>
  )
}
function Cover({ r }: { r: Recording }) {
  const [src, set] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    if (r.hasThumb)
      void media('thumbnail', r.id).then(
        (v) => {
          if (live) set(v)
        },
        () => {
          if (live) set(null)
        },
      )
    return () => {
      live = false
    }
  }, [r.id, r.hasThumb])
  return src ? <img className="cover" alt="" src={src} /> : <span className="cover">{r.format}</span>
}
import { Highlights, useInsights } from './Insights'
function Detail({
  record,
  close,
  refresh,
  revision,
}: {
  record: Recording
  close: () => void
  refresh: () => void
  revision: string
}) {
  const insights = useInsights(record.id, revision)
  const [draft, set] = useState({ ...record, tags: record.tags.join('，') }),
    [cues, show] = useState<Cue[]>([]),
    [cuePage, setCuePage] = useState(0),
    [editing, edit] = useState<Cue>(),
    [rev, reload] = useState(0)
  const { act, notice, setNotice, busy } = useActions()
  useEffect(() => {
    let live = true
    void media('transcript', record.id).then(
      (v) => {
        if (live) {
          show(v)
          setCuePage((n) => Math.min(n, Math.max(0, Math.ceil(v.length / 80) - 1)))
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [record.id, rev, revision])
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog ref={dialog} onCancel={close} aria-label="录像详情" className="panel media-box detail">
      <div className="media-row">
        <h2>录像详情</h2>
        <button onClick={close}>关闭详情</button>
      </div>
      <form
        className="media-form"
        onSubmit={(e) => {
          e.preventDefault()
          void act(async () => {
            await media('metadata', {
              id: record.id,
              title: draft.title,
              category: draft.category,
              streamerName: draft.streamerName,
              tags: draft.tags
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter(Boolean),
            })
            refresh()
            setNotice('录像信息已保存')
          })
        }}
      >
        {(
          [
            ['title', '标题'],
            ['streamerName', '主播'],
            ['category', '分类'],
            ['tags', '标签（逗号分隔）'],
          ] as const
        ).map(([k, l]) => (
          <label key={k}>
            {l}
            <input
              required={k === 'title'}
              value={draft[k]}
              onChange={(e) => set({ ...draft, [k]: e.target.value })}
            />
          </label>
        ))}
        <button disabled={busy}>保存录像信息</button>
      </form>
      <h3>字幕（{cues.length} 句）</h3>
      <div className="buttons">
        {(['offline', 'cloud'] as const).map((engine) => (
          <button
            disabled={busy}
            key={engine}
            onClick={() =>
              void act(async () => {
                const id = await media('asr', { id: record.id, engine })
                setNotice('转写任务 #' + id + ' 已加入队列')
              })
            }
          >
            {engine === 'offline' ? '离线转字幕' : '云端转字幕'}
          </button>
        ))}
        <button
          disabled={busy}
          onClick={() =>
            void act(async () => {
              if (await media('importSubs', record.id)) {
                reload((n) => n + 1)
                refresh()
              }
            })
          }
        >
          导入 SRT / VTT
        </button>
        {(['srt', 'txt'] as const).map((format) => (
          <button
            disabled={!cues.length || busy}
            key={format}
            onClick={() =>
              void act(async () => {
                if (await media('exportSubs', { id: record.id, format })) setNotice('字幕已导出')
              })
            }
          >
            导出 {format.toUpperCase()}
          </button>
        ))}
      </div>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {cues.length > 80 && (
        <div className="buttons">
          <button disabled={cuePage === 0} onClick={() => setCuePage((n) => n - 1)}>
            上一组字幕
          </button>
          <span>
            第 {cuePage + 1} / {Math.ceil(cues.length / 80)} 页
          </span>
          <button disabled={(cuePage + 1) * 80 >= cues.length} onClick={() => setCuePage((n) => n + 1)}>
            下一组字幕
          </button>
        </div>
      )}
      <div className="cue-list">
        {cues.slice(cuePage * 80, (cuePage + 1) * 80).map((c) => (
          <div className="media-row" key={c.id}>
            <small>{time(c.startMs)}</small>
            {editing?.id === c.id ? (
              <>
                <textarea value={editing.text} onChange={(e) => edit({ ...editing, text: e.target.value })} />
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await media('editCue', { id: c.id, text: editing.text })
                      edit(undefined)
                      reload((n) => n + 1)
                    })
                  }
                >
                  保存校对
                </button>
                <button onClick={() => edit(undefined)}>取消</button>
              </>
            ) : (
              <>
                <span>{c.text}</span>
                <button onClick={() => edit(c)}>校对</button>
              </>
            )}
          </div>
        ))}
      </div>
      <Highlights id={record.id} state={insights} />
      <ReplicaPanel id={record.id} revision={revision} />
    </dialog>
  )
}
export function LibraryPage({ jobs, viewClip }: { jobs: Job[]; viewClip: (id: number) => void }) {
  const [dirs, setDirs] = useState<Directory[]>([]),
    [remote, setRemote] = useState<NasDir[]>([]),
    [rows, setRows] = useState<Recording[]>([]),
    [selected, select] = useState<Recording>(),
    [rev, bump] = useState(0)
  const [query, set] = useState<Params<'recordings'>>({ offset: 0 }),
    [error, fail] = useState('')
  const revision = changedJobs(jobs, ['scan', 'asr', 'sync', 'pull', 'ai_summary'])
  useEffect(() => {
    let live = true
    Promise.all([
      media('directories', undefined),
      media('recordings', query),
      media('nasDirs', undefined),
    ]).then(
      ([d, r, n]) => {
        if (live) {
          setDirs(d)
          setRemote(n)
          setRows(r)
          fail('')
        }
      },
      (e) => {
        if (live) fail(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [query, rev, revision])
  const update = (v: Partial<typeof query>) => set({ ...query, offset: 0, ...v })
  return (
    <div className="media-stack">
      <Directories rows={dirs} refresh={() => bump((n) => n + 1)} />
      <div className="media-filters">
        <input
          aria-label="搜索录像"
          placeholder="搜索标题、分类或标签"
          value={query.keyword ?? ''}
          onChange={(e) => update({ keyword: e.target.value })}
        />
        <select
          aria-label="录像目录"
          value={query.directoryId ?? ''}
          onChange={(e) => update({ directoryId: Number(e.target.value) || undefined })}
        >
          <option value="">所有目录</option>
          <optgroup label="本地目录">
            {dirs.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </optgroup>
          <optgroup label="极空间目录">
            {remote.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </optgroup>
        </select>
        <input
          aria-label="主播"
          placeholder="主播"
          value={query.streamer ?? ''}
          onChange={(e) => update({ streamer: e.target.value })}
        />
        <select
          aria-label="存储位置"
          value={query.storage ?? ''}
          onChange={(e) => update({ storage: (e.target.value || undefined) as typeof query.storage })}
        >
          <option value="">所有存储位置</option>
          {Object.entries(syncNames).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select
          aria-label="转写状态"
          value={query.status ?? ''}
          onChange={(e) => update({ status: e.target.value })}
        >
          <option value="">所有转写状态</option>
          {Object.entries(statusName).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {error && <p role="alert">{error}</p>}
      {selected && (
        <Detail
          key={selected.id}
          record={selected}
          close={() => select(undefined)}
          revision={revision}
          refresh={() => bump((n) => n + 1)}
        />
      )}
      <section className="panel media-box">
        {rows.map((r) => (
          <div className="media-row" key={r.id}>
            <Cover r={r} />
            <div className="grow">
              <b>{r.title}</b>
              <small>
                {[
                  r.streamerName,
                  r.category,
                  r.format,
                  r.durationMs ? time(r.durationMs) : '时长待探测',
                  statusName[r.asrStatus],
                  syncNames[r.syncStatus],
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </div>
            <button onClick={() => select(r)}>详情与字幕</button>
            <button onClick={() => viewClip(r.id)}>查看与提取</button>
          </div>
        ))}
        {!rows.length && <p>当前筛选下没有录像。可在上方添加目录并扫描。</p>}
        <div className="buttons">
          <button disabled={!query.offset} onClick={() => update({ offset: (query.offset ?? 0) - 50 })}>
            上一页
          </button>
          <span>第 {1 + (query.offset ?? 0) / 50} 页</span>
          <button disabled={rows.length < 50} onClick={() => update({ offset: (query.offset ?? 0) + 50 })}>
            下一页
          </button>
        </div>
      </section>
    </div>
  )
}
