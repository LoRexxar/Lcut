import { selectDedupe } from '../../../shared/dedupe-selection'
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
  LibraryGroup,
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
              {d.groupName ?? '未分组'} · {d.kind === 'local' ? '本地' : '极空间'} · {d.path || '根目录'}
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
  groupId,
  close,
  refresh,
}: {
  rows: RecordingSelection[]
  remote: NasDir[]
  groupId?: number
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
    void act(async () => showPreview(await media('libraryBatchPreview', { recordingIds: ids, groupId })))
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
      show(await media('libraryBatch', { recordingIds: ids, groupId, action, snapshot: preview?.snapshot }))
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
                    : groupId === undefined
                      ? '原文件保留，移除元数据、字幕与索引。重新扫描可再次入库。'
                      : '移除当前分组的副本记录，保留原文件和其他分组中的副本。'}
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
const duplicateTypes = {
  exact: '精确重复',
  format_variant: '同名不同后缀',
  suspected: '同标题疑似重复',
}
export function DedupePanel({ groupId: initialGroup, libraryGroups, close, refresh, openAgent }: {
  groupId?: number
  libraryGroups: LibraryGroup[]
  close: () => void
  refresh: () => void
  openAgent: (draft: string) => void
}) {
  const [groupId, setGroupId] = useState(initialGroup)
  const [directoryId, setDirectoryId] = useState<number>()
  const [sameDirectoryOnly, setSameDirectoryOnly] = useState(true)
  const [groups, set] = useState<DuplicateGroup[]>()
  const [decisions, setDecisions] = useState<Record<string, Decision>>({})
  const [scope, setScope] = useState<'all' | 'cross' | 'local' | 'zspace'>('all')
  const [kind, setKind] = useState<'all' | DuplicateGroup['kind']>('format_variant')
  const [mounted, setMounted] = useState<DirectoryPriority[]>([])
  const [targets, setTargets] = useState(new Set<number>())
  const [format, setFormat] = useState('mp4')
  const [result, show] = useState<BatchResult>()
  const { act, busy } = useActions()
  const selectedGroup = libraryGroups.find((item) => item.id === groupId)
  const inGroup = mounted.filter((dir) => groupId === undefined || dir.groupId === groupId)
  const selectedDir = inGroup.find((dir) => dir.id === directoryId)
  const directories = directoryId === undefined ? inGroup : inGroup.filter((dir) => dir.id === directoryId)
  const query = { groupId, directoryId, sameDirectoryOnly, kind: kind === 'all' ? undefined : kind }
  const load = async () => {
    set(undefined)
    const [data, dirs] = await Promise.all([
      media('libraryDuplicates', query),
      media('directoryPriorities', undefined),
    ])
    setMounted(dirs)
    setDecisions(Object.fromEntries(data.map((g) => [
      g.id,
      {
        keep: g.keepLocationId,
        remove: g.kind === 'exact' && !targets.size
          ? g.copies.filter((c) => c.id !== g.keepLocationId).map((c) => c.id) : [],
      },
    ])))
    set(data)
  }
  useEffect(() => {
    show(undefined)
    void act(load)
  }, [groupId, directoryId, sameDirectoryOnly, kind])
  const exact = groups?.filter((g) => g.kind === 'exact').length ?? 0
  const variants = groups?.filter((g) => g.kind === 'format_variant').length ?? 0
  const visible = (groups ?? []).filter((g) => {
    const nas = g.copies.filter((c) => c.kind === 'zspace').length
    const local = g.copies.length - nas
    return (kind === 'all' || kind === g.kind) &&
      (scope === 'all' || (scope === 'cross' ? !!nas && !!local : scope === 'local' ? !nas : !local)) &&
      (!targets.size || g.copies.some((c) => targets.has(c.directoryId)))
  })
  const chosen = visible.flatMap((g) => g.copies.filter((c) => decisions[g.id]?.remove.includes(c.id)))
  const retain = new Set(visible.flatMap((g) => decisions[g.id]?.remove.length ? [decisions[g.id].keep] : []))
  const conflict = chosen.some((c) => retain.has(c.id)) || new Set(chosen.map((c) => c.id)).size !== chosen.length
  function chooseByDirectory(variantsOnly: boolean) {
    const assigned = new Set<number>()
    setDecisions(Object.fromEntries(visible.map((g) => {
      const choice = selectDedupe(g, targets, variantsOnly && format !== 'priority' ? format : undefined)
      const inclusive = g.kind !== 'suspected' || kind === 'suspected'
      if ((!inclusive || (variantsOnly && g.kind !== 'format_variant')) ||
          [choice.keep, ...choice.remove].some((id) => assigned.has(id))) {
        return [g.id, { keep: choice.keep, remove: [] }]
      }
      if (choice.remove.length) for (const id of [choice.keep, ...choice.remove]) assigned.add(id)
      return [g.id, choice]
    }).concat((groups ?? []).filter((g) => !visible.includes(g)).map((g) => [
      g.id, { keep: g.keepLocationId, remove: [] },
    ]))))
  }
  const bytes = (kind: 'local' | 'zspace') =>
    chosen
      .filter((c) => (kind === 'zspace' ? c.kind === 'zspace' : c.kind !== 'zspace'))
      .reduce((n, c) => n + (c.size ?? 0), 0)
  function change(g: DuplicateGroup, id: number, keep: boolean) {
    const d = decisions[g.id]
    const keepCopy = g.copies.find((c) => c.id === id)!
    const next = keep
      ? {
          keep: id,
          remove:
            g.kind === 'exact'
              ? g.copies.filter((c) => c.id !== id && (!targets.size || targets.has(c.directoryId))).map((c) => c.id)
              : d.remove.filter((i) => i !== id && (g.kind !== 'format_variant' || g.copies.find((c) => c.id === i)!.format !== keepCopy.format)),
        }
      : { ...d, remove: d.remove.includes(id) ? d.remove.filter((x) => x !== id) : [...d.remove, id] }
    setDecisions({ ...decisions, [g.id]: next })
  }
  function clean() {
    if (!window.confirm('清理 ' + chosen.length + ' 份勾选副本？本地文件移入回收站，极空间文件直接删除。'))
      return
    void act(async () => {
      const plan: DedupePlan = {
        groupId,
        directoryId,
        sameDirectoryOnly,
        groups: visible.flatMap((g) => {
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
  function handoff() {
    const groupLabel = selectedGroup ? `「${selectedGroup.name}」（groupId=${groupId}）` : '全部录像分组'
    const dirLabel = selectedDir ? `「${selectedDir.name}」（directoryId=${directoryId}）` : '全部检查目录'
    const sources = { all: '', cross: '。仅看跨本地与极空间的组', local: '。仅看本地组', zspace: '。仅看极空间组' }
    openAgent([
      '请检查重复副本并制定去重清理方案。',
      `范围：${groupLabel}，${dirLabel}。sameDirectoryOnly=${sameDirectoryOnly}（${sameDirectoryOnly ? '仅比较同一挂载目录中同一文件夹的副本' : '允许跨目录比较'}）${sources[scope]}。`,
      kind === 'all' ? '检查全部重复类型。' : `只检查${duplicateTypes[kind]}（kind=${kind}）。`,
      format === 'priority' ? '按目录优先级保留副本。' : `同名不同后缀的副本优先保留 ${format.toUpperCase()}。`,
      '请核对每组保留与待清理的文件并列出预计释放空间。生成清理草案后，等我确认再执行。',
    ].join('\n'))
  }
  return (
    <Drawer
      title="去重清理"
      close={() => {
        if (!busy) close()
      }}
    >
      <div className="media-stack">
        <div className="media-form">
          <label>录像分组
            <select disabled={busy} value={groupId ?? ''} onChange={(event) => {
              setGroupId(Number(event.target.value) || undefined)
              setDirectoryId(undefined)
              setTargets(new Set())
            }}>
              <option value="">全部录像库</option>
              {libraryGroups.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label>检查目录
            <select disabled={busy} value={directoryId ?? ''} onChange={(event) => {
              setDirectoryId(Number(event.target.value) || undefined)
              setTargets(new Set())
              setScope('all')
            }}>
              <option value="">全部目录</option>
              {inGroup.map((dir) => <option key={dir.id} value={dir.id}>
                {dir.name} · {dir.kind === 'local' ? '本地' : '极空间'}
              </option>)}
            </select>
          </label>
          <label className="wide">
            <input type="checkbox" checked={sameDirectoryOnly} disabled={busy} onChange={(event) => {
              setSameDirectoryOnly(event.target.checked)
              if (scope === 'cross') setScope('all')
            }} />
            仅检查同一目录（同文件夹）内
          </label>
        </div>
        <div className="media-stack">
          {groups && <b>{kind === 'all'
            ? `精确重复 ${exact} 组 · 同名不同后缀 ${variants} 组 · 疑似重复 ${groups.length - exact - variants} 组`
            : `${duplicateTypes[kind]} ${groups.length} 组`}</b>}
          <small>
            勾选 {chosen.length} 份 · 预计本地 {sizeLabel(bytes('local'))} · 极空间{' '}
            {sizeLabel(bytes('zspace'))}
          </small>
          {directoryId === undefined && <Segments label="来源范围" value={scope} change={setScope}
            choices={sameDirectoryOnly
              ? [['all', '全部'], ['local', '仅本地'], ['zspace', '仅极空间']]
              : [['all', '全部'], ['cross', '跨本地与极空间'], ['local', '仅本地'], ['zspace', '仅极空间']]} />}
          <Segments label="重复类型" value={kind} change={setKind}
            choices={[[ 'all', '全部类型' ], [ 'exact', '精确重复' ], [ 'format_variant', '同名不同后缀' ], [ 'suspected', '同标题疑似重复' ]]} />
          {(kind === 'format_variant' || (kind === 'all' && variants > 0)) && <div className="buttons dedupe-format-actions">
            <label htmlFor="dedupe-format">优先保留后缀</label>
            <select id="dedupe-format" value={format} disabled={busy} onChange={(e) => setFormat(e.target.value)}>
              {['mp4', 'mkv', 'flv', 'ts', 'mov', 'priority'].map((value) => <option key={value} value={value}>{value === 'priority' ? '按目录优先级' : value.toUpperCase()}</option>)}
            </select>
            <button className="primary" disabled={busy || !visible.some((g) => g.kind === 'format_variant')}
              onClick={() => chooseByDirectory(true)}>勾选其余后缀版本</button>
          </div>}
          <details className="dedupe-directories" open>
            <summary>指定清理目录{targets.size ? ' · 已选 ' + targets.size + ' 项' : ''}</summary>
            <div className="buttons">
              {directories.map((d) => <label key={d.id} className="buttons">
                <input type="checkbox" checked={targets.has(d.id)} disabled={busy} onChange={(e) => {
                  const next = new Set(targets)
                  if (e.target.checked) next.add(d.id)
                  else next.delete(d.id)
                  setTargets(next)
                  setDecisions((old) => Object.fromEntries(Object.entries(old).map(([id, decision]) => [id, { ...decision, remove: [] }])))
                }} />
                {d.name} · {d.kind === 'zspace' ? '极空间' : '本地'}
              </label>)}
            </div>
            <button disabled={!targets.size || busy || !visible.length} onClick={() => chooseByDirectory(false)}>按指定目录勾选清理</button>
          </details>
          {conflict && <p role="alert">部分副本同时被选为保留和清理，请调整勾选后再执行。</p>}
          <div className="buttons">
            <button disabled={busy} onClick={() => void act(load)}>
              重新扫描
            </button>
            <button disabled={busy} onClick={handoff}>交给 AI 助手分析去重</button>
            <button className="danger" disabled={busy || !chosen.length || conflict} onClick={clean}>
              清理勾选副本
            </button>
          </div>
        </div>
        {result && <ResultSummary result={result} />}
        {busy && !groups && <p role="status">正在检查重复副本…</p>}
        {!busy && groups && !visible.length && <p>当前范围内未发现重复副本。</p>}
        {visible.map((g) => (
          <details className="duplicate-group" key={g.id} open>
            <summary>
              <Pill tone={g.kind === 'exact' ? 'info' : 'warn'}>
                {{ exact: '精确重复', format_variant: '同名不同后缀', suspected: '疑似重复（需人工核对）' }[g.kind]}
              </Pill>{' '}
              {g.sameDirectory && <><Pill tone="info">同目录</Pill>{' '}{g.directoryName} / {g.folderPath || '根目录'} · </>}
              {g.copies[0].title} · {g.copies.length} 份
            </summary>
            {g.copies.map((c) => (
              <div className="duplicate-copy" key={c.id}>
                <div>
                  <b>
                    <Pill tone={c.kind === 'zspace' ? 'info' : 'neutral'}>{c.kind === 'zspace' ? '极空间' : '本地'}</Pill>{' '}
                    <Pill tone={c.format === format ? 'good' : 'warn'}>{c.format.toUpperCase() || '无后缀'}</Pill>{' '}
                    {c.directory} · 优先级 {c.priority}
                  </b>
                  <small>{c.file}</small>
                  <small>
                    {sizeLabel(c.size ?? 0)} · {c.verifiedAt ? '已验证' : '未验证'}
                    {c.id === g.keepLocationId ? ' · 建议保留' : g.kind === 'exact' ? ' · 建议清理' : ''}
                  </small>
                </div>
                <div className="duplicate-decisions">
                  <label className="inline">
                    <input
                      type="radio"
                      name={g.id}
                      checked={decisions[g.id]?.keep === c.id}
                      onChange={() => change(g, c.id, true)}
                      disabled={busy}
                    />
                    保留
                  </label>
                  <label className="inline">
                    <input
                      type="checkbox"
                      checked={decisions[g.id]?.remove.includes(c.id) ?? false}
                      disabled={busy || (!!targets.size && !targets.has(c.directoryId)) || decisions[g.id]?.keep === c.id || (g.kind === 'format_variant' && g.copies.find((x) => x.id === decisions[g.id]?.keep)?.format === c.format)}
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
