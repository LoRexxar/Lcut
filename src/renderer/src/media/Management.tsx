import { useEffect, useState } from 'react'
import { Drawer, Pill, Segments, notify } from '../ui'
import { media, useActions } from './common'
import type {
  BatchAction,
  BatchPreview,
  BatchResult,
  DedupePlan,
  DirectoryPriority,
  DuplicateGroup,
  LibraryPolicies,
  RecordingSelection,
} from '../../../shared/ipc/management'
import type { NasDir } from '../../../shared/ipc/nas'

export const sizeLabel = (bytes: number) => {
  const magnitude = bytes >= 1e9 ? 1e9 : bytes >= 1e6 ? 1e6 : bytes >= 1e3 ? 1e3 : 1
  return (
    (bytes / magnitude).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) +
    ' ' +
    { 1: 'B', 1000: 'KB', 1000000: 'MB', 1000000000: 'GB' }[magnitude]
  )
}
export const actionLabels: Record<BatchAction['type'], string> = {
  metadata: '编辑主播、分类与标签',
  asr: '转写字幕',
  summary: '生成 AI 摘要与高光',
  backup: '备份到极空间',
  pull: '拉取到本地缓存',
  evict: '安全释放本地空间',
  delete: '删除所选录像',
}
export function ResultSummary({ result }: { result: BatchResult }) {
  return (
    <div className="management-result" role="status">
      <b>
        成功 {result.succeeded} · 跳过 {result.skipped} · 失败 {result.failed}
      </b>
      <small>
        已移出 {sizeLabel(result.freedBytes)}
        {result.jobs.length ? ' · 已安排 ' + result.jobs.length + ' 项任务' : ''}
      </small>
      {!!result.errors.length && (
        <ul>
          {result.errors.map((e, i) => (
            <li className="form-error" key={i}>
              #{e.id} {e.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
export function DirectoryPriorities() {
  const [rows, setRows] = useState<DirectoryPriority[]>([])
  const [policies, setPolicies] = useState<LibraryPolicies>()
  const { act, busy } = useActions()
  const refresh = async () => {
    const [dirs, p] = await Promise.all([
      media('directoryPriorities', undefined),
      media('libraryPolicies', undefined),
    ])
    setRows(dirs)
    setPolicies(p)
  }
  useEffect(() => {
    void act(refresh)
  }, [])
  return (
    <section className="media-stack" aria-label="目录优先级与策略">
      <h3>目录优先级排序</h3>
      <small>数值越大越优先。读取副本、去重推荐和自动转写会使用目录设置。</small>
      {!rows.length && <p>添加录像目录后可设置优先级。</p>}
      {rows.map((d) => (
        <div className="media-row" key={d.id}>
          <div>
            <b>{d.name}</b>
            <small>
              {d.kind === 'local' ? '本地' : '极空间'} · {d.path || '根目录'}
              {d.enabled ? '' : ' · 已停用'}
            </small>
          </div>
          <label>
            优先级
            <input
              key={d.priority}
              type="number"
              aria-label={d.name + ' 优先级'}
              defaultValue={d.priority}
              min="-1000000"
              max="1000000"
              step="1"
              disabled={busy}
              onBlur={(e) => {
                const priority = e.target.valueAsNumber
                if (priority === d.priority) return
                if (!e.target.validity.valid || !Number.isInteger(priority)) {
                  e.target.value = String(d.priority)
                  return
                }
                void act(async () => {
                  await media('setDirectoryPriority', { id: d.id, priority })
                  await refresh()
                  notify('目录优先级已保存', 'good')
                })
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
            />
          </label>
        </div>
      ))}
      {policies && (
        <div className="media-form">
          <label>
            去重默认保留策略
            <select
              value={policies.dedupePolicy}
              onChange={(e) => {
                const p = { ...policies, dedupePolicy: e.target.value as LibraryPolicies['dedupePolicy'] }
                void act(async () => {
                  await media('setLibraryPolicies', p)
                  setPolicies(p)
                })
              }}
            >
              <option value="priority">按目录优先级</option>
              <option value="prefer_zspace">优先保留极空间</option>
              <option value="prefer_local">优先保留本地</option>
            </select>
          </label>
          <label>
            多副本读取顺序
            <select
              value={policies.readPolicy}
              onChange={(e) => {
                const p = { ...policies, readPolicy: e.target.value as LibraryPolicies['readPolicy'] }
                void act(async () => {
                  await media('setLibraryPolicies', p)
                  setPolicies(p)
                })
              }}
            >
              <option value="priority">按目录优先级</option>
              <option value="local_first">本地优先</option>
              <option value="zspace_first">极空间优先</option>
            </select>
          </label>
        </div>
      )}
    </section>
  )
}

export function BatchEditor({
  rows,
  remote,
  close,
  refresh,
}: {
  rows: RecordingSelection[]
  remote: NasDir[]
  close: () => void
  refresh: () => void
}) {
  const [type, setType] = useState<BatchAction['type']>('metadata')
  const [streamer, setStreamer] = useState(''),
    [category, setCategory] = useState(''),
    [tags, setTags] = useState('')
  const [tagMode, setTagMode] = useState<'append' | 'replace' | 'remove'>('append')
  const [force, setForce] = useState(false),
    [target, pick] = useState(0)
  const [deleteMode, setDeleteMode] = useState<'records' | 'files'>('records')
  const [preview, showPreview] = useState<BatchPreview>(),
    [result, show] = useState<BatchResult>()
  const [confirm, ask] = useState(false)
  const { act, busy } = useActions()
  const ids = rows.map((r) => r.id)
  useEffect(() => {
    void act(async () => showPreview(await media('libraryBatchPreview', ids)))
  }, [])
  function run() {
    const action: BatchAction =
      type === 'metadata'
        ? {
            type,
            streamerName: streamer,
            category,
            tags:
              tags.trim() || tagMode === 'replace'
                ? {
                    mode: tagMode,
                    values: tags
                      .split(/[，,\n]/)
                      .map((t) => t.trim())
                      .filter(Boolean),
                  }
                : undefined,
          }
        : type === 'asr'
          ? { type, force }
          : type === 'backup'
            ? { type, directoryId: target }
            : type === 'delete'
              ? { type, mode: deleteMode }
              : { type }
    if (type === 'delete' && !confirm) {
      ask(true)
      return
    }
    void act(async () => {
      show(await media('libraryBatch', { recordingIds: ids, action, snapshot: preview?.snapshot }))
      refresh()
      ask(false)
    })
  }
  return (
    <Drawer
      title={confirm ? '确认批量删除' : '批量管理'}
      close={() => {
        if (!busy) close()
      }}
    >
      <div className="media-stack">
        <p>
          已选 {rows.length} 条录像
          {preview && ' · ' + preview.local + ' 份本地副本 · ' + preview.zspace + ' 份极空间副本'}
        </p>
        {result ? (
          <ResultSummary result={result} />
        ) : (
          <>
            {!confirm && (
              <label>
                批量操作
                <select
                  value={type}
                  aria-label="批量操作"
                  onChange={(e) => setType(e.target.value as BatchAction['type'])}
                >
                  {Object.entries(actionLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!confirm && type === 'metadata' && (
              <div className="media-form">
                <label>
                  主播
                  <input
                    value={streamer}
                    onChange={(e) => setStreamer(e.target.value)}
                    placeholder="留空保留原值"
                  />
                </label>
                <label>
                  分类
                  <input
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    placeholder="留空保留原值"
                  />
                </label>
                <label>
                  标签方式
                  <select value={tagMode} onChange={(e) => setTagMode(e.target.value as typeof tagMode)}>
                    <option value="append">追加标签</option>
                    <option value="replace">覆盖标签</option>
                    <option value="remove">移除指定标签</option>
                  </select>
                </label>
                <label>
                  标签
                  <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="以逗号分隔" />
                </label>
              </div>
            )}
            {type === 'asr' && (
              <label>
                <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                重跑已有字幕的录像（默认跳过）
              </label>
            )}
            {type === 'summary' && <small>只处理已有字幕的录像。无字幕项会列为跳过。</small>}
            {type === 'backup' && (
              <label>
                目标极空间目录
                <select value={target} onChange={(e) => pick(+e.target.value)}>
                  <option value="0">请选择</option>
                  {remote
                    .filter((d) => d.enabled)
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {type === 'delete' && (
              <fieldset className="media-stack">
                <legend>删除方式</legend>
                <label>
                  <input
                    type="radio"
                    name="delete-mode"
                    checked={deleteMode === 'records'}
                    disabled={busy}
                    onChange={() => setDeleteMode('records')}
                  />
                  仅移除录像库记录
                </label>
                <label>
                  <input
                    type="radio"
                    name="delete-mode"
                    checked={deleteMode === 'files'}
                    disabled={busy}
                    onChange={() => setDeleteMode('files')}
                  />
                  删除记录并删除物理文件
                </label>
                <small>
                  {deleteMode === 'files'
                    ? '本地文件移入 Windows 回收站。极空间文件由远端删除。'
                    : '原文件保留，移除元数据、字幕与索引。重新扫描可再次入库。'}
                </small>
                {preview && (
                  <p>
                    预计移出{' '}
                    {sizeLabel(deleteMode === 'files' ? preview.localBytes + preview.zspaceBytes : 0)}
                    {deleteMode === 'files' &&
                      '（本地 ' +
                        sizeLabel(preview.localBytes) +
                        ' · 极空间 ' +
                        sizeLabel(preview.zspaceBytes) +
                        '）'}
                  </p>
                )}
              </fieldset>
            )}
            <div className="buttons">
              <button
                className={confirm ? 'danger' : 'primary'}
                disabled={busy || (type === 'backup' && !target) || (type === 'delete' && !preview)}
                onClick={run}
              >
                {busy
                  ? '处理中…'
                  : confirm
                    ? '确认删除'
                    : type === 'delete'
                      ? '核对删除范围'
                      : '执行批量操作'}
              </button>
              {confirm && (
                <button disabled={busy} onClick={() => ask(false)}>
                  返回检查
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </Drawer>
  )
}

type Decision = { keep: number; remove: number[] }
export function DedupePanel({ close, refresh }: { close: () => void; refresh: () => void }) {
  const [groups, set] = useState<DuplicateGroup[]>()
  const [decisions, setDecisions] = useState<Record<string, Decision>>({})
  const [result, show] = useState<BatchResult>()
  const { act, busy } = useActions()
  const load = () =>
    act(async () => {
      const data = await media('libraryDuplicates', undefined)
      set(data)
      setDecisions(
        Object.fromEntries(
          data.map((g) => [
            g.id,
            {
              keep: g.keepLocationId,
              remove:
                g.kind === 'exact' ? g.copies.filter((c) => c.id !== g.keepLocationId).map((c) => c.id) : [],
            },
          ]),
        ),
      )
    })
  useEffect(() => {
    void load()
  }, [])
  const exact = groups?.filter((g) => g.kind === 'exact').length ?? 0
  const chosen = (groups ?? []).flatMap((g) => g.copies.filter((c) => decisions[g.id]?.remove.includes(c.id)))
  const bytes = (kind: 'local' | 'zspace') =>
    chosen
      .filter((c) => (kind === 'zspace' ? c.kind === 'zspace' : c.kind !== 'zspace'))
      .reduce((n, c) => n + (c.size ?? 0), 0)
  function change(g: DuplicateGroup, id: number, keep: boolean) {
    const d = decisions[g.id]
    const next = keep
      ? {
          keep: id,
          remove:
            g.kind === 'exact'
              ? g.copies.filter((c) => c.id !== id).map((c) => c.id)
              : d.remove.filter((i) => i !== id),
        }
      : { ...d, remove: d.remove.includes(id) ? d.remove.filter((x) => x !== id) : [...d.remove, id] }
    setDecisions({ ...decisions, [g.id]: next })
  }
  function clean() {
    if (!window.confirm('清理 ' + chosen.length + ' 份勾选副本？本地文件移入回收站，极空间文件直接删除。'))
      return
    void act(async () => {
      const plan: DedupePlan = {
        groups: (groups ?? []).flatMap((g) => {
          const d = decisions[g.id]
          return d.remove.length
            ? [{ kind: g.kind, keepLocationId: d.keep, deleteLocationIds: d.remove }]
            : []
        }),
      }
      show(await media('libraryDedupe', plan))
      refresh()
      await load()
    })
  }
  return (
    <Drawer
      title="全库去重清理"
      close={() => {
        if (!busy) close()
      }}
    >
      <div className="media-stack">
        <div className="media-stack">
          <b>
            精确重复 {exact} 组 · 疑似重复 {(groups?.length ?? 0) - exact} 组
          </b>
          <small>
            勾选 {chosen.length} 份 · 预计本地 {sizeLabel(bytes('local'))} · 极空间{' '}
            {sizeLabel(bytes('zspace'))}
          </small>
          <div className="buttons">
            <button disabled={busy} onClick={() => void load()}>
              重新扫描
            </button>
            <button className="danger" disabled={busy || !chosen.length} onClick={clean}>
              清理勾选副本
            </button>
          </div>
        </div>
        {result && <ResultSummary result={result} />}
        {busy && !groups && <p role="status">正在扫描副本并比对指纹…</p>}
        {!busy && groups?.length === 0 && <p>未发现重复副本。</p>}
        {groups?.map((g) => (
          <details className="duplicate-group" key={g.id} open>
            <summary>
              <Pill tone={g.kind === 'exact' ? 'info' : 'warn'}>
                {g.kind === 'exact' ? '精确重复' : '疑似重复（需人工核对）'}
              </Pill>{' '}
              {g.copies[0].title} · {g.copies.length} 份
            </summary>
            {g.copies.map((c) => (
              <div className="duplicate-copy" key={c.id}>
                <div>
                  <b>
                    {c.directory} · {c.kind === 'zspace' ? '极空间' : '本地'} · 优先级 {c.priority}
                  </b>
                  <small>{c.file}</small>
                  <small>
                    {c.format.toUpperCase()} · {sizeLabel(c.size ?? 0)} · {c.verifiedAt ? '已验证' : '未验证'}
                    {c.id === g.keepLocationId ? ' · 建议保留' : g.kind === 'exact' ? ' · 建议清理' : ''}
                  </small>
                </div>
                <div>
                  <label>
                    <input
                      type="radio"
                      name={g.id}
                      checked={decisions[g.id]?.keep === c.id}
                      onChange={() => change(g, c.id, true)}
                      disabled={busy}
                    />
                    保留
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={decisions[g.id]?.remove.includes(c.id) ?? false}
                      disabled={busy || decisions[g.id]?.keep === c.id}
                      onChange={() => change(g, c.id, false)}
                    />
                    清理
                  </label>
                </div>
              </div>
            ))}
          </details>
        ))}
      </div>
    </Drawer>
  )
}
