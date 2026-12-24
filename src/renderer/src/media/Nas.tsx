import { DirectoryPriorities } from './Management'
import { GroupField } from './LibraryGroups'
import { BlacklistEditor } from './BlacklistEditor'
import type { LibraryGroup } from '../../../shared/ipc/management'
import { Drawer } from '../ui'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Directory } from '../../../shared/ipc/media'
import { smbServerRoot } from '../../../shared/ipc/nas'
import type {
  Connection,
  NasDir,
  Rule,
  NasOverview,
  NasInput,
  Location,
  NasDiagnostic,
  NasFolder,
} from '../../../shared/ipc/nas'
import { media, useActions, changedJobs } from './common'

function Field({
  name,
  value,
  onChange,
  type = 'text',
  placeholder,
  hint,
}: {
  name: string
  value: string
  onChange: (s: string) => void
  type?: string
  placeholder?: string
  hint?: string
}) {
  return (
    <label>
      {name}
      <input
        type={type}
        placeholder={placeholder}
        step={type === 'number' ? 'any' : undefined}
        value={value}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
      {hint && <small>{hint}</small>}
    </label>
  )
}
function Toggle({
  name,
  checked,
  onChange,
}: {
  name: string
  checked: boolean
  onChange: (x: boolean) => void
}) {
  return (
    <label>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {name}
    </label>
  )
}
function Form({
  save,
  close,
  children,
  busy,
  inline = false,
  submit = '保存',
}: {
  save: (e: FormEvent) => void
  close: () => void
  children: ReactNode
  busy: boolean
  inline?: boolean
  submit?: string
}) {
  const form = (
    <form className="media-form nas-form" onSubmit={save}>
      {children}
      <div className="buttons wide">
        <button className="primary" disabled={busy}>
          {submit}
        </button>
        <button type="button" onClick={close}>
          取消
        </button>
      </div>
    </form>
  )
  return inline ? (
    form
  ) : (
    <Drawer title="极空间配置" close={close}>
      {form}
    </Drawer>
  )
}
const connections = (): NasInput<'nasSave'> => ({
  name: '',
  smbHost: '',
  smbShare: '',
  webdavUrl: '',
  preferProtocol: 'smb_first',
})
const protocols = { smb_first: '优先 SMB', smb_only: '仅 SMB', webdav_only: '仅 WebDAV' }
const modes = {
  upload_backup: '本地备份至极空间',
  pull_local: '极空间拉取至本地',
  bidirectional: '双向补齐副本',
}
const triggers = { manual: '手动', after_ready: '录像入库后', after_asr: '字幕完成后' }

function ConnectionEditor({
  initial,
  passwordSaved,
  close,
  saved,
}: {
  initial: NasInput<'nasSave'>
  passwordSaved: boolean
  close: () => void
  saved: () => void
}) {
  const [draft, set] = useState(initial)
  const [result, show] = useState<NasDiagnostic[]>()
  const [failure, fail] = useState('')
  const [testing, test] = useState(false)
  const [shares, showShares] = useState<NasFolder[]>()
  const [shareBase, setShareBase] = useState('')
  const { act, busy } = useActions()
  const change = (patch: Partial<typeof draft>) => {
    set({ ...draft, ...patch })
    show(undefined)
    fail('')
    if (patch.smbHost !== undefined || patch.credentials || patch.clearPassword !== undefined)
      showShares(undefined)
  }
  async function diagnose(discover = false) {
    test(true)
    show(undefined)
    fail('')
    setShareBase(/^(?:[a-z]:|[\\/])/i.test(draft.smbShare) ? draft.smbShare.replace(/[\\/]$/, '') : '')
    try {
      if (discover) showShares(await media('nasDiscoverShares', draft))
      else {
        const diagnostics = await media('nasTestDraft', draft)
        show(diagnostics)
        if (!draft.smbShare) showShares(diagnostics.find((d) => d.protocol === 'SMB')?.folders)
      }
    } catch (e) {
      fail((e as Error).message)
    } finally {
      test(false)
    }
  }
  const fields = [
    ['name', '实例名称', '极空间 Z4', '用于在录像库区分多台设备。'],
    [
      'smbHost',
      'SMB 主机、UNC 根路径或映射盘',
      '192.168.1.100 或 Z:\\',
      '填写局域网 IP，或 Windows 中已可访问的路径。',
    ],
    ['smbShare', 'SMB 共享目录', '个人空间', '留空可在挂载时从全部共享目录中选择。'],
    [
      'webdavUrl',
      'WebDAV 地址',
      'http://192.168.1.100:5005',
      '在极空间客户端启用 WebDAV，填入局域网地址或外网 HTTPS 地址。',
    ],
  ] as const
  return (
    <Form
      save={(e) => {
        e.preventDefault()
        void act(async () => {
          await media('nasSave', draft)
          saved()
        })
      }}
      busy={busy || testing}
      close={close}
    >
      <fieldset className="wide nas-fields" disabled={busy || testing}>
        {fields.map(([key, label, placeholder, hint]) => (
          <div key={key} className="media-stack">
          <Field
            name={label}
            placeholder={placeholder}
            hint={hint}
            value={draft[key]}
            onChange={(v) => change({ [key]: v })}
          />
          {key === 'smbShare' && <>
            <button type="button" disabled={!draft.smbHost.trim() && !draft.smbShare.trim()} onClick={() => void diagnose(true)}>
              扫描共享目录
            </button>
            {shares && (
              <div className="buttons" aria-label="扫描到的共享目录">
                {shares.length ? shares.map((folder) => {
                  const path = shareBase ? shareBase + '/' + folder.path : folder.path
                  return <button type="button" key={folder.path} aria-pressed={draft.smbShare === path}
                    onClick={() => change({ smbShare: path })}>{folder.name}</button>
                }) : <small>没有可用的共享目录</small>}
              </div>
            )}
          </>}
          </div>
        ))}
        <label>
          协议策略
          <select
            aria-label="协议策略"
            value={draft.preferProtocol}
            onChange={(e) => change({ preferProtocol: e.target.value as Connection['preferProtocol'] })}
          >
            {Object.entries(protocols).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <small>优先 SMB 会在 SMB 无法读取时尝试 WebDAV。</small>
        </label>
        <Field
          name="用户名"
          placeholder="极空间用户名"
          value={draft.credentials?.user ?? ''}
          onChange={(user) => change({ credentials: { ...draft.credentials, user } })}
        />
        <Field
          name="密码"
          type="password"
          placeholder={passwordSaved && !draft.clearPassword ? '已加密保存，留空保持不变' : '输入密码或留空'}
          value={draft.credentials?.password ?? ''}
          onChange={(password) =>
            change({ clearPassword: false, credentials: { user: draft.credentials?.user ?? '', password } })
          }
        />
        {passwordSaved && (
          <Toggle
            name="清除已存密码"
            checked={!!draft.clearPassword}
            onChange={(clearPassword) =>
              change({ clearPassword, credentials: { user: draft.credentials?.user ?? '' } })
            }
          />
        )}
      </fieldset>
      <div className="wide media-stack">
        <button type="button" disabled={testing || busy} onClick={() => void diagnose()}>
          {testing ? '正在测试当前配置…' : '测试当前配置'}
        </button>
        <div aria-live="polite">
          {failure && <p className="form-error">{failure}</p>}
          {result?.map((r) => (
            <p key={r.protocol} className={r.ok ? '' : 'form-error'}>
              {r.protocol} {r.ok ? r.message : '失败：' + r.message}
            </p>
          ))}
        </div>
      </div>
    </Form>
  )
}

function BrowseFolders({
  connectionId,
  initialPath,
  selected,
  toggle,
  mount,
  serverRoot,
  disabled,
}: {
  connectionId: number
  initialPath: string
  selected: string[]
  toggle: (path: string) => void
  mount: (path: string) => void
  serverRoot: boolean
  disabled: boolean
}) {
  const [path, enter] = useState(initialPath.replaceAll('\\', '/').replace(/\/$/, ''))
  const [rows, set] = useState<NasFolder[]>()
  const [error, fail] = useState('')
  useEffect(() => {
    let live = true
    media('nasBrowse', { connectionId, path }).then(
      (r) => {
        if (live) set(r)
      },
      (e) => {
        if (live) fail((e as Error).message)
      },
    )
    return () => {
      live = false
    }
  }, [connectionId, path])
  const visit = (p: string) => {
    if (p === path) return
    set(undefined)
    fail('')
    enter(p)
  }
  const segments = path ? path.split('/') : []
  return (
    <section className="wide nas-browser" aria-label="浏览极空间文件夹">
      <div className="media-row">
        <div>
          <b>远端文件夹</b>
          <div className="buttons" aria-label="当前路径">
            <button type="button" disabled={!path} onClick={() => visit('')}>{serverRoot ? '全部共享' : '根目录'}</button>
            {segments.map((segment, i) => (
              <button type="button" key={i} disabled={i === segments.length - 1}
                onClick={() => visit(segments.slice(0, i + 1).join('/'))}>
                {segment}{serverRoot && i === 0 ? ' · 共享根' : ''}
              </button>
            ))}
          </div>
        </div>
        <div className="buttons">
          <button className="primary" type="button" disabled={disabled || !rows || (serverRoot && !path)}
            onClick={() => mount(path)}>
            直接挂载当前位置
          </button>
        </div>
      </div>
      {serverRoot && !path && <small>请选择一个共享根或进入共享目录，设备根不可挂载。</small>}
      {error ? (
        <p className="form-error">{error}</p>
      ) : rows ? (
        rows.length ? (
          <div className="nas-folders">
            {rows.map((folder) => (
              <div className="media-row" key={folder.path}>
                <button type="button" disabled={disabled} onClick={() => visit(folder.path)}>
                  {folder.name}{serverRoot && !path ? ' · 共享根' : ''} ›
                </button>
                <label className="inline">
                  <input type="checkbox" disabled={disabled} checked={selected.includes(folder.path)}
                    onChange={() => toggle(folder.path)} />
                  选定此目录
                </label>
              </div>
            ))}
          </div>
        ) : (
          <p>没有子文件夹</p>
        )
      ) : (
        <p>正在列出文件夹…</p>
      )}
    </section>
  )
}

export function NasDirectories({
  connections: servers,
  directories,
  groups,
  groupId,
  refresh,
  openSettings,
  exclusions,
  inline = false,
}: {
  connections: Connection[]
  directories: NasDir[]
  groups: LibraryGroup[]
  groupId?: number
  refresh: () => void
  openSettings?: () => void
  exclusions?: (id: number) => void
  inline?: boolean
}) {
  const [draft, set] = useState<NasInput<'nasDirSave'>>()
  const [selected, setSelected] = useState<string[]>([])
  const { act, busy, setNotice } = useActions()
  const edit = (next?: NasDir) => {
    setSelected([])
    set(
      next ? { ...next, groupId: next.groupId ?? undefined } : {
        name: '',
        path: '',
        connectionId: servers[0].id,
        groupId,
        enabled: true,
        indexOnly: true,
        autoAsr: false,
        defaultStreamer: '',
        defaultCategory: '',
        excludedSubdirs: [],
      },
    )
  }
  if (!servers.length)
    return (
      <div className="media-stack">
        <p>先添加极空间实例，再挂载该设备上的录像文件夹。</p>
        {openSettings && <button onClick={openSettings}>前往极空间与同步设置</button>}
      </div>
    )
  if (draft) {
    const close = () => set(undefined)
    const change = (patch: Partial<typeof draft>) => set({ ...draft, ...patch })
    const server = servers.find((x) => x.id === draft.connectionId)!
    const serverRoot = server.preferProtocol !== 'webdav_only' && smbServerRoot(server)
    const inferredName = (path: string) => path.replaceAll('\\', '/').replace(/\/$/, '').split('/').at(-1) || server.name + ' · 根目录'
    const save = (paths: string[]) => void act(async () => {
      if (serverRoot && paths.includes('')) throw new Error('请先选择一个 SMB 共享根或其子目录')
      if (draft.id || paths.length === 1) {
        await media('nasDirSave', { ...draft, path: paths[0], name: draft.name || inferredName(paths[0]) })
      } else {
        const { id: _id, ...options } = draft
        await media('nasDirsMount', paths.map((path) => ({ ...options, path, name: inferredName(path) })))
      }
      refresh()
      close()
      setNotice(paths.length > 1 ? '已挂载 ' + paths.length + ' 个目录' : '极空间目录已保存')
    })
    return (
      <Form
        inline={inline}
        busy={busy}
        close={close}
        submit={selected.length > 1 ? '挂载所选 ' + selected.length + ' 个目录' : draft.id ? '保存目录' : '挂载目录'}
        save={(e) => {
          e.preventDefault()
          save(selected.length ? selected : [draft.path])
        }}
      >
        <label>
          所属极空间
          <select
            aria-label="所属极空间"
            value={draft.connectionId}
            onChange={(e) => {
              setSelected([])
              change({ connectionId: +e.target.value, path: '' })
            }}
          >
            {servers.map((n) => (
              <option value={n.id} key={n.id}>
                {n.name}
              </option>
            ))}
          </select>
        </label>
        <GroupField groups={groups} value={draft.groupId} change={(groupId) => change({ groupId })} />
        <BrowseFolders
          key={draft.connectionId}
          connectionId={draft.connectionId}
          initialPath={draft.path}
          selected={selected}
          serverRoot={serverRoot}
          disabled={busy}
          mount={(path) => save([path])}
          toggle={(path) => setSelected((paths) => paths.includes(path)
            ? paths.filter((item) => item !== path) : draft.id ? [path] : [...paths, path])}
        />
        {!!selected.length && <div className="wide buttons" aria-label="所选挂载目录">
          {selected.map((path) => <button type="button" key={path} onClick={() => setSelected(selected.filter((item) => item !== path))}>
            {path} ×
          </button>)}
        </div>}
        <Field
          name="目录名称"
          value={draft.name}
          placeholder={inferredName(selected[0] ?? draft.path)}
          onChange={(name) => change({ name })}
        />
        <Field
          name={serverRoot ? '相对目录（从 SMB 共享名开始）' : '相对目录（留空为根目录）'}
          value={selected.length === 1 ? selected[0] : draft.path}
          placeholder="个人空间/直播录像/游戏"
          onChange={(path) => {
            setSelected([])
            change({ path })
          }}
        />
        <Field
          name="默认主播"
          value={draft.defaultStreamer}
          onChange={(defaultStreamer) => change({ defaultStreamer })}
        />
        <Field
          name="默认分类"
          value={draft.defaultCategory}
          onChange={(defaultCategory) => change({ defaultCategory })}
        />
        <Toggle
          name="仅扫描索引，手动按需拉取"
          checked={draft.indexOnly}
          onChange={(indexOnly) => change({ indexOnly })}
        />
        <Toggle name="启用目录" checked={draft.enabled} onChange={(enabled) => change({ enabled })} />
        <Toggle name="新增录像字幕完成后自动生成 AI 高光" checked={!!draft.autoHighlights} onChange={(autoHighlights) => change({ autoHighlights })} />
        <Toggle name="新增录像自动转写字幕" checked={!!draft.autoAsr} onChange={(autoAsr) => change({ autoAsr })} />
        <BlacklistEditor
          kind="zspace"
          directoryId={draft.id}
          connectionId={draft.connectionId}
          nasPath={selected.length === 1 ? selected[0] : draft.path}
          value={draft.excludedSubdirs ?? []}
          onChange={(excludedSubdirs) => change({ excludedSubdirs })}
          disabled={busy}
        />
      </Form>
    )
  }
  return (
    <div>
      <div className="media-row">
        <h3>极空间目录</h3>
        <button onClick={() => edit()}>挂载目录</button>
      </div>
      {directories.map((d) => (
        <div className="media-row" key={d.id}>
          <div>
            <b>{d.name}</b>
            <small>
              {groups.find((group) => group.id === d.groupId)?.name ?? '未分组'} ·{' '}
              {servers.find((s) => s.id === d.connectionId)?.name} / {d.path || '根目录'} ·{' '}
              {d.enabled ? '启用' : '停用'} · {d.autoAsr ? '自动转写' : '手动转写'} · {d.autoHighlights ? '自动高光' : '手动高光'}
              {d.excludedSubdirs.length > 0 && ` · 已屏蔽 ${d.excludedSubdirs.length} 个子目录`}
            </small>
          </div>
          <div className="buttons">
            <button
              disabled={!d.enabled || busy}
              onClick={() =>
                void act(async () => setNotice('已加入扫描任务 #' + (await media('nasScan', d.id))))
              }
            >
              扫描极空间
            </button>
            {exclusions && <button onClick={() => exclusions(d.id)}>排除子目录{d.excludedSubdirs.length ? '（' + d.excludedSubdirs.length + '）' : ''}</button>}
            <button onClick={() => edit(d)}>编辑目录</button>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await media('nasDirSave', { ...d, groupId: d.groupId ?? undefined, enabled: !d.enabled })
                  refresh()
                })
              }
            >
              {d.enabled ? '停用目录' : '启用目录'}
            </button>
            <button
              className="danger"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  if (!window.confirm('卸载此目录及其关联规则？远端文件会保留。')) return
                  await media('nasDirDelete', d.id)
                  refresh()
                })
              }
            >
              卸载目录
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}
export function NasSettings({ jobs }: { jobs: Job[] }) {
  const [groups, setGroups] = useState<LibraryGroup[]>([])
  const [overview, setOverview] = useState<NasOverview>(),
    [local, setLocal] = useState<Directory[]>([]),
    [editingConnection, setConnection] = useState<Connection | 'new'>(),
    [draft, edit] = useState<NasInput<'ruleSave'>>(),
    [rev, bump] = useState(0)
  const { act, busy, setNotice } = useActions(),
    revision = changedJobs(jobs, ['sync', 'pull'])
  useEffect(() => {
    let live = true
    Promise.all([media('nasOverview', undefined), media('directories', undefined), media('libraryGroups', undefined)]).then(
      ([o, l, groups]) => {
        if (live) {
          setOverview(o)
          setLocal(l)
          setGroups(groups)
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [rev, revision])
  if (!overview) return <p>正在读取极空间配置…</p>
  const all = [...local, ...overview.directories],
    dirName = (id: number) => all.find((d) => d.id === id)?.name
  const refresh = () => bump((n) => n + 1)
  const rule = (r?: Rule) =>
    edit(
      r ?? {
        name: '',
        sourceDirId: local[0].id,
        targetDirId: overview.directories[0].id,
        mode: 'upload_backup',
        trigger: 'manual',
        preserveSubdirs: true,
        evictLocalAfterVerify: false,
        bwlimitMbps: null,
        enabled: true,
      },
    )
  const remove = (channel: 'nasDelete' | 'nasDirDelete' | 'ruleDelete', id: number) =>
    void act(async () => {
      if (!window.confirm('移除此配置及其关联规则？磁盘上的文件会保留。')) return
      await media(channel, id)
      bump((n) => n + 1)
    })
  const save = (e: FormEvent) => {
    e.preventDefault()
    if (!draft) return
    void act(async () => {
      await media('ruleSave', draft)
      edit(undefined)
      bump((n) => n + 1)
      setNotice('已保存')
    })
  }
  const r = draft
  const run = (channel: 'nasScan' | 'ruleRun', id: number) =>
    void act(async () => setNotice('已加入任务 #' + (await media(channel, id))))
  return (
    <section className="panel media-box settings-extra">
      <h2>极空间与同步</h2>
      <div className="media-row" id="settings-nas" tabIndex={-1}>
        <h3>极空间实例</h3>
        <button onClick={() => setConnection('new')}>添加实例</button>
      </div>
      {overview.connections.map((n) => (
        <div className="media-row" key={n.id}>
          <div>
            <b>{n.name}</b>
            <small>
              {protocols[n.preferProtocol]} · {n.hasCredentials ? '已配置凭据' : '未配置凭据'}
            </small>
          </div>
          <div className="buttons">
            <button
              disabled={busy}
              onClick={() => void act(async () => setNotice(await media('nasTest', n.id)))}
            >
              测试连接
            </button>
            <button onClick={() => setConnection(n)}>编辑实例</button>
            <button className="danger" onClick={() => remove('nasDelete', n.id)}>
              移除实例
            </button>
          </div>
        </div>
      ))}
      {editingConnection && (
        <ConnectionEditor
          initial={
            editingConnection === 'new'
              ? connections()
              : { ...editingConnection, credentials: { user: editingConnection.username } }
          }
          passwordSaved={editingConnection !== 'new' && editingConnection.hasCredentials}
          close={() => setConnection(undefined)}
          saved={() => {
            setConnection(undefined)
            refresh()
            setNotice('实例已保存')
          }}
        />
      )}
      <details className="nas-browser">
        <summary>目录优先级与策略</summary>
        <DirectoryPriorities />
      </details>
      <NasDirectories
        connections={overview.connections}
        directories={overview.directories}
        groups={groups}
        refresh={refresh}
      />
      <div className="media-row" id="settings-sync" tabIndex={-1}>
        <h3>同步规则</h3>
        <button disabled={!local.length || !overview.directories.length} onClick={() => rule()}>
          新建规则
        </button>
      </div>
      {overview.rules.map((n) => (
        <div className="media-row" key={n.id}>
          <div>
            <b>{n.name}</b>
            <small>
              {dirName(n.sourceDirId)} → {dirName(n.targetDirId)} · {modes[n.mode]} ·{' '}
              {n.enabled ? triggers[n.trigger] : '已停用'}
            </small>
          </div>
          <div className="buttons">
            <button disabled={!n.enabled} onClick={() => run('ruleRun', n.id)}>
              立即执行
            </button>
            <button onClick={() => rule(n)}>编辑规则</button>
            <button className="danger" onClick={() => remove('ruleDelete', n.id)}>
              移除规则
            </button>
          </div>
        </div>
      ))}
      {r && (
        <Form save={save} close={() => edit(undefined)} busy={busy}>
          <Field name="规则名称" value={r.name} onChange={(v) => edit({ ...r, name: v })} />
          <label>
            同步模式
            <select
              aria-label="同步模式"
              value={r.mode}
              onChange={(e) => {
                const mode = e.target.value as Rule['mode']
                edit({
                  ...r,
                  mode,
                  sourceDirId: mode === 'pull_local' ? overview.directories[0].id : local[0].id,
                  targetDirId: mode === 'pull_local' ? local[0].id : overview.directories[0].id,
                  evictLocalAfterVerify: false,
                })
              }}
            >
              {Object.entries(modes).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {(['sourceDirId', 'targetDirId'] as const).map((k, i) => (
            <label key={k}>
              {i ? '目标目录' : '源目录'}
              <select
                aria-label={i ? '目标目录' : '源目录'}
                value={r[k]}
                onChange={(e) => edit({ ...r, [k]: +e.target.value })}
              >
                {((k === 'sourceDirId' ? r.mode === 'pull_local' : r.mode !== 'pull_local')
                  ? overview.directories
                  : local
                ).map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label>
            触发时机
            <select
              aria-label="触发时机"
              value={r.trigger}
              onChange={(e) => edit({ ...r, trigger: e.target.value as Rule['trigger'] })}
            >
              {Object.entries(triggers).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <Field
            type="number"
            name="带宽上限（Mbps，留空不限）"
            value={r.bwlimitMbps?.toString() ?? ''}
            onChange={(v) => edit({ ...r, bwlimitMbps: v ? Number(v) : null })}
          />
          <Toggle
            name="保留子目录"
            checked={r.preserveSubdirs}
            onChange={(v) => edit({ ...r, preserveSubdirs: v })}
          />
          {r.mode === 'upload_backup' && (
            <Toggle
              name="归档校验通过后释放源文件"
              checked={r.evictLocalAfterVerify}
              onChange={(v) => edit({ ...r, evictLocalAfterVerify: v })}
            />
          )}
          <Toggle name="启用规则" checked={r.enabled} onChange={(v) => edit({ ...r, enabled: v })} />
        </Form>
      )}
      <div className="media-row">
        <div>
          <b>按需拉取缓存</b>
          <small>{(overview.cacheBytes / 1048576).toFixed(2)} MiB</small>
        </div>
        <button
          className="danger"
          disabled={!overview.cacheBytes}
          onClick={() =>
            void act(async () => {
              if (window.confirm('校验归档后清理缓存？'))
                setNotice('已加入清理任务 #' + (await media('cacheClean', undefined)))
            })
          }
        >
          清理已归档缓存
        </button>
      </div>
    </section>
  )
}

export function ReplicaPanel({ id, revision }: { id: number; revision: string }) {
  const [locs, set] = useState<Location[]>([]),
    [dirs, options] = useState<NasDir[]>([]),
    [dir, choose] = useState(0),
    { setNotice, act, busy } = useActions()
  useEffect(() => {
    let live = true
    Promise.all([media('locations', id), media('nasDirs', undefined)]).then(
      ([l, n]) => {
        if (live) {
          set(l)
          const d = n.filter((d) => d.enabled)
          options(d)
          choose((v) => (d.some((x) => x.id === v) ? v : (d[0]?.id ?? 0)))
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [revision, id])
  const local = locs.some((l) => l.kind !== 'zspace' && l.state === 'present'),
    nas = locs.filter((l) => l.kind === 'zspace' && l.state === 'present')
  return (
    <section className="media-box">
      <h3>录像副本</h3>
      {locs.map((l) => (
        <div className="media-row" key={l.id}>
          <span>
            {l.dirName} / {l.file}
          </span>
          <small>
            {l.state === 'excluded' ? '已排除' : l.state === 'paused' ? '目录已停用' : l.state === 'evicted'
              ? '已释放'
              : l.state === 'present'
                ? l.verifiedAt
                  ? '已校验'
                  : '已登记'
                : '离线'}
          </small>
        </div>
      ))}
      <div className="buttons">
        <select aria-label="备份目标" value={dir} onChange={(e) => choose(+e.target.value)}>
          {dirs.map((d) => (
            <option value={d.id} key={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        <button
          disabled={busy || !local || !dir}
          onClick={() => void act(async () => setNotice('备份任务 #' + (await media('backup', { id, dir }))))}
        >
          备份至极空间
        </button>
        <button
          disabled={busy || !nas.length}
          onClick={() => void act(async () => setNotice('拉取任务 #' + (await media('pull', id))))}
        >
          拉取到本地缓存
        </button>
        <button
          className="danger"
          disabled={busy || !local || !nas.some((n) => n.verifiedAt)}
          onClick={() =>
            void act(async () => {
              if (window.confirm('重新校验极空间副本后，释放此录像的本地副本？字幕与封面会保留。'))
                setNotice('释放任务 #' + (await media('evict', id)))
            })
          }
        >
          释放本地原片
        </button>
      </div>
    </section>
  )
}
