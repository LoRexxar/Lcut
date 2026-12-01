import { Drawer } from '../ui'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Directory } from '../../../shared/ipc/media'
import type { Connection, NasDir, Rule, NasOverview, NasInput, Location } from '../../../shared/ipc/nas'
import { media, useActions, changedJobs } from './common'

function Field({
  name,
  value,
  onChange,
  type = 'text',
}: {
  name: string
  value: string
  onChange: (s: string) => void
  type?: string
}) {
  return (
    <label>
      {name}
      <input
        type={type}
        step={type === 'number' ? 'any' : undefined}
        value={value}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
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
}: {
  save: (e: FormEvent) => void
  close: () => void
  children: ReactNode
  busy: boolean
}) {
  return (
    <Drawer title="极空间配置" close={close}>
      <form className="media-form nas-form" onSubmit={save}>
        {children}
        <div className="buttons wide">
          <button className="primary" disabled={busy}>
            保存
          </button>
          <button type="button" onClick={close}>
            取消
          </button>
        </div>
      </form>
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
type Draft =
  | { type: 'nas'; v: NasInput<'nasSave'> }
  | { type: 'dir'; v: NasInput<'nasDirSave'> }
  | { type: 'rule'; v: NasInput<'ruleSave'> }
export function NasSettings({ jobs }: { jobs: Job[] }) {
  const [overview, setOverview] = useState<NasOverview>(),
    [local, setLocal] = useState<Directory[]>([]),
    [draft, edit] = useState<Draft>(),
    [rev, bump] = useState(0)
  const { act, busy, setNotice } = useActions(),
    revision = changedJobs(jobs, ['sync', 'pull'])
  useEffect(() => {
    let live = true
    Promise.all([media('nasOverview', undefined), media('directories', undefined)]).then(
      ([o, l]) => {
        if (live) {
          setOverview(o)
          setLocal(l)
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
  const connection = (c?: Connection) => edit({ type: 'nas', v: c ? { ...c } : connections() })
  const directory = (d?: NasDir) =>
    edit({
      type: 'dir',
      v: d ?? {
        name: '',
        path: '',
        connectionId: overview.connections[0].id,
        enabled: true,
        indexOnly: true,
        defaultCategory: '',
        defaultStreamer: '',
      },
    })
  const rule = (r?: Rule) =>
    edit({
      type: 'rule',
      v: r ?? {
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
    })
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
      switch (draft.type) {
        case 'nas':
          await media('nasSave', draft.v)
          break
        case 'dir':
          await media('nasDirSave', draft.v)
          break
        case 'rule':
          await media('ruleSave', draft.v)
          break
      }
      edit(undefined)
      bump((n) => n + 1)
      setNotice('已保存')
    })
  }
  const d = draft?.type === 'dir' ? draft.v : null,
    c = draft?.type === 'nas' ? draft.v : null,
    r = draft?.type === 'rule' ? draft.v : null
  const run = (channel: 'nasScan' | 'ruleRun', id: number) =>
    void act(async () => setNotice('已加入任务 #' + (await media(channel, id))))
  return (
    <section className="panel media-box settings-extra">
      <h2>极空间与同步</h2>
      <div className="media-row">
        <h3>极空间实例</h3>
        <button onClick={() => connection()}>添加实例</button>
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
            <button onClick={() => connection(n)}>编辑实例</button>
            <button className="danger" onClick={() => remove('nasDelete', n.id)}>
              移除实例
            </button>
          </div>
        </div>
      ))}
      {c && (
        <Form save={save} close={() => edit(undefined)} busy={busy}>
          {(['name', 'smbHost', 'smbShare', 'webdavUrl'] as const).map((key, i) => (
            <Field
              key={key}
              name={['实例名称', 'SMB 主机、UNC 根路径或映射盘', 'SMB 共享目录', 'WebDAV 地址'][i]}
              value={c[key]}
              onChange={(v) => edit({ type: 'nas', v: { ...c, [key]: v } })}
            />
          ))}
          <label>
            协议策略
            <select
              aria-label="协议策略"
              value={c.preferProtocol}
              onChange={(e) =>
                edit({
                  type: 'nas',
                  v: { ...c, preferProtocol: e.target.value as Connection['preferProtocol'] },
                })
              }
            >
              {Object.entries(protocols).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <Toggle
            name="设置或替换凭据"
            checked={!!c.credentials}
            onChange={(on) =>
              edit({ type: 'nas', v: { ...c, credentials: on ? { user: '', password: '' } : undefined } })
            }
          />
          {c.credentials &&
            (['user', 'password'] as const).map((k) => (
              <Field
                key={k}
                name={k === 'user' ? '账号' : '密码'}
                type={k === 'user' ? 'text' : 'password'}
                value={c.credentials![k]}
                onChange={(v) =>
                  edit({ type: 'nas', v: { ...c, credentials: { ...c.credentials!, [k]: v } } })
                }
              />
            ))}
        </Form>
      )}
      <div className="media-row">
        <h3>极空间目录</h3>
        <button disabled={!overview.connections.length} onClick={() => directory()}>
          挂载目录
        </button>
      </div>
      {overview.directories.map((n) => (
        <div className="media-row" key={n.id}>
          <div>
            <b>{n.name}</b>
            <small>
              {overview.connections.find((c) => c.id === n.connectionId)?.name} / {n.path || '根目录'} ·{' '}
              {n.enabled ? '启用' : '停用'}
              {n.indexOnly ? ' · 仅索引' : ''}
            </small>
          </div>
          <div className="buttons">
            <button disabled={!n.enabled} onClick={() => run('nasScan', n.id)}>
              扫描极空间
            </button>
            <button onClick={() => directory(n)}>编辑目录</button>
            <button onClick={() => remove('nasDirDelete', n.id)}>卸载目录</button>
          </div>
        </div>
      ))}
      {d && (
        <Form save={save} close={() => edit(undefined)} busy={busy}>
          <label>
            所属极空间
            <select
              aria-label="所属极空间"
              value={d.connectionId}
              onChange={(e) => edit({ type: 'dir', v: { ...d, connectionId: +e.target.value } })}
            >
              {overview.connections.map((n) => (
                <option value={n.id} key={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
          {(['name', 'path', 'defaultStreamer', 'defaultCategory'] as const).map((k, i) => (
            <Field
              key={k}
              name={['目录名称', '相对目录（留空为根目录）', '默认主播', '默认分类'][i]}
              value={d[k]}
              onChange={(v) => edit({ type: 'dir', v: { ...d, [k]: v } })}
            />
          ))}
          <Toggle
            name="仅扫描索引，手动按需拉取"
            checked={d.indexOnly}
            onChange={(v) => edit({ type: 'dir', v: { ...d, indexOnly: v } })}
          />
          <Toggle
            name="启用目录"
            checked={d.enabled}
            onChange={(v) => edit({ type: 'dir', v: { ...d, enabled: v } })}
          />
        </Form>
      )}
      <div className="media-row">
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
          <Field
            name="规则名称"
            value={r.name}
            onChange={(v) => edit({ type: 'rule', v: { ...r, name: v } })}
          />
          <label>
            同步模式
            <select
              aria-label="同步模式"
              value={r.mode}
              onChange={(e) => {
                const mode = e.target.value as Rule['mode']
                edit({
                  type: 'rule',
                  v: {
                    ...r,
                    mode,
                    sourceDirId: mode === 'pull_local' ? overview.directories[0].id : local[0].id,
                    targetDirId: mode === 'pull_local' ? local[0].id : overview.directories[0].id,
                    evictLocalAfterVerify: false,
                  },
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
                onChange={(e) => edit({ type: 'rule', v: { ...r, [k]: +e.target.value } })}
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
              onChange={(e) =>
                edit({ type: 'rule', v: { ...r, trigger: e.target.value as Rule['trigger'] } })
              }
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
            onChange={(v) => edit({ type: 'rule', v: { ...r, bwlimitMbps: v ? Number(v) : null } })}
          />
          <Toggle
            name="保留子目录"
            checked={r.preserveSubdirs}
            onChange={(v) => edit({ type: 'rule', v: { ...r, preserveSubdirs: v } })}
          />
          {r.mode === 'upload_backup' && (
            <Toggle
              name="归档校验通过后释放源文件"
              checked={r.evictLocalAfterVerify}
              onChange={(v) => edit({ type: 'rule', v: { ...r, evictLocalAfterVerify: v } })}
            />
          )}
          <Toggle
            name="启用规则"
            checked={r.enabled}
            onChange={(v) => edit({ type: 'rule', v: { ...r, enabled: v } })}
          />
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
            {l.state === 'evicted'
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
