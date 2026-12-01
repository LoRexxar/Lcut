import { useEffect, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Card } from '../../../shared/ipc/agent'
import type {
  PublishResults,
  Platform,
  Copy,
  Ledger,
  BiliOptions,
  Account,
  LoginState,
} from '../../../shared/ipc/publish'
import { lines, platforms } from '../../../shared/platforms'
import { changedJobs, media, time, useActions } from './common'
const keys = Object.keys(platforms) as Platform[]
const status = {
  draft: '草稿',
  queued: '排队中',
  uploading: '投稿中',
  published: '已发布',
  failed: '失败',
  needs_user_action: '待人工处理',
}
const auth: Record<string, string> = {
  new: '待扫码',
  valid: '已登录',
  expired: '需重新登录',
  unknown: '待检查',
}
const sources: Record<string, string> = {
  standalone: '独立成片',
  external_refined: '外部精剪',
  extracted_clip: '提取片段',
}
const defaults: BiliOptions = { tid: 171, copyright: 1, source: '', line: '', limit: 3, dtime: null }
const blank: Copy = { title: '', description: '', tags: [] }
type PlatformCopy = Copy & { platform: Platform }
type FormText = { title: string; description: string; tags: string }
const formText = (c: Copy): FormText => ({
  title: c.title,
  description: c.description,
  tags: c.tags.join('，'),
})
const toCopy = (f: FormText): Copy => ({
  ...f,
  tags: f.tags
    .split(/[,，]/)
    .map((x) => x.trim())
    .filter(Boolean),
})
function Fields({ value, change }: { value: FormText; change: (x: FormText) => void }) {
  return (
    <>
      <label>
        标题
        <input value={value.title} onChange={(e) => change({ ...value, title: e.target.value })} />
      </label>
      <label>
        标签（逗号分隔）
        <input value={value.tags} onChange={(e) => change({ ...value, tags: e.target.value })} />
      </label>
      <label className="wide">
        简介
        <textarea
          value={value.description}
          onChange={(e) => change({ ...value, description: e.target.value })}
        />
      </label>
    </>
  )
}
function AccountView({ accounts, refresh }: { accounts: Account[]; refresh: () => Promise<void> }) {
  const [platform, setPlatform] = useState<Platform>('bilibili'),
    [login, setLogin] = useState(0),
    [state, setState] = useState<LoginState>({ state: 'idle' }),
    { act, notice, busy, setNotice } = useActions()
  useEffect(() => {
    if (!login) return
    let active = true,
      timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      try {
        const s = await media('pubLoginState', login)
        if (!active) return
        setState(s)
        if (s.state === 'waiting') timer = setTimeout(() => void tick(), 400)
        else {
          setLogin(0)
          setNotice(s.state === 'ready' ? '登录成功' : (s.message ?? '扫码已结束'))
          await refresh()
        }
      } catch (e) {
        if (active) {
          setLogin(0)
          setNotice(String(e))
        }
      }
    }
    void tick()
    return () => {
      active = false
      clearTimeout(timer)
      void media('pubLoginCancel', login).catch(() => {})
    }
  }, [login])
  const start = async (id: number) => {
    await media('pubLogin', id)
    setState({ state: 'waiting' })
    setLogin(id)
  }
  return (
    <section className="panel media-box">
      <div className="media-row">
        <h2>发布账号</h2>
        <label>
          平台{' '}
          <select
            aria-label="账号平台"
            value={platform}
            onChange={(e) => setPlatform(e.target.value as Platform)}
          >
            {keys.map((k) => (
              <option key={k} value={k}>
                {platforms[k]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {platform !== 'bilibili' ? (
        <p>{platforms[platform]}将在 Phase 3B 开放登录与上传，当前可保存文案草稿。</p>
      ) : (
        <>
          <button
            disabled={busy || !!login}
            onClick={() =>
              void act(async () => {
                const id = await media('pubAccountAdd', undefined)
                await refresh()
                await start(id)
              })
            }
          >
            添加 B站账号
          </button>
          {accounts
            .filter((a) => a.platform === platform)
            .map((a) => (
              <div className="media-row" key={a.id}>
                <div>
                  <b>{a.nickname}</b>
                  <small>
                    账号 #{a.id} · {auth[a.auth ?? 'new'] ?? a.auth}
                    {a.uid && ' · UID ' + a.uid}
                    {a.checked && ' · ' + new Date(a.checked).toLocaleString()}
                  </small>
                </div>
                <div className="buttons">
                  <button disabled={busy || !!login} onClick={() => void act(() => start(a.id))}>
                    扫码登录
                  </button>
                  <button
                    disabled={busy || !!login || !a.uid}
                    onClick={() =>
                      void act(async () => {
                        try {
                          await media('pubCheck', a.id)
                          setNotice('登录态有效')
                        } finally {
                          await refresh()
                        }
                      })
                    }
                  >
                    检查登录态
                  </button>
                  <button
                    disabled={busy || !!login}
                    onClick={() =>
                      void act(async () => {
                        if (confirm('移除此账号及其登录凭据？')) {
                          await media('pubAccountRemove', a.id)
                          await refresh()
                        }
                      })
                    }
                  >
                    移除账号
                  </button>
                </div>
              </div>
            ))}
          {login > 0 && (
            <div className="media-row">
              <div>
                <b>使用哔哩哔哩客户端扫码</b>
                {state.qr ? (
                  <img
                    width="220"
                    height="220"
                    style={{ display: 'block', imageRendering: 'pixelated' }}
                    src={state.qr}
                    alt="B站登录二维码"
                  />
                ) : (
                  <p>正在加载二维码…</p>
                )}
              </div>
              <button
                onClick={() =>
                  void act(async () => {
                    await media('pubLoginCancel', login)
                  })
                }
              >
                取消扫码
              </button>
            </div>
          )}
        </>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}
export function PublishPage({ jobs, viewClip }: { jobs: Job[]; viewClip: (id: number) => void }) {
  const [tab, setTab] = useState('创建发布'),
    [data, setData] = useState<PublishResults['pubOverview']>({ assets: [], accounts: [], tasks: [] }),
    [cards, setCards] = useState<Card[]>([])
  const [asset, setAsset] = useState(0),
    [edit, setEdit] = useState(0),
    [common, setCommon] = useState<FormText>(formText(blank)),
    [specific, setSpecific] = useState<Partial<Record<Platform, FormText>>>({}),
    [targets, setTargets] = useState<Platform[]>(['bilibili']),
    [accounts, setAccounts] = useState<number[]>([]),
    [bili, setBili] = useState(defaults),
    [seconds, setSeconds] = useState('0')
  const { act, notice, busy, setNotice } = useActions()
  const refresh = async () => setData(await media('pubOverview', undefined))
  const signature = changedJobs(jobs, ['publish'])
  useEffect(() => {
    void refresh().catch((e) => setNotice(String(e)))
  }, [signature])
  useEffect(() => {
    void media('aiDrafts', undefined)
      .then(setCards)
      .catch((e) => setNotice(String(e)))
  }, [])
  const a = data.assets.find((x) => x.id === asset)
  function select(id: number, title: string) {
    setAsset(id)
    setEdit(0)
    setCommon(formText({ ...blank, title }))
    setSpecific({})
    setSeconds('0')
  }
  function load(t: Ledger) {
    select(t.asset, t.title)
    setEdit(t.id)
    setBili(t.bili)
    setTargets([t.platform])
    setAccounts(t.account ? [t.account] : [])
    setCommon(formText(t))
    setTab('创建发布')
  }
  function apply(ds: PlatformCopy[]) {
    setSpecific(Object.fromEntries(ds.map((d) => [d.platform, formText(d)])))
    setTargets(ds.map((d) => d.platform))
  }
  async function save(submit: boolean) {
    if (submit && targets.includes('bilibili') && !confirm('将向选定的 B站账号投稿，确认入队？')) return
    const batch = targets.flatMap((platform) =>
      (platform === 'bilibili' && accounts.length ? accounts : [null]).map((account) => ({
        account,
        platform,
        copy: toCopy(specific[platform] ?? common),
      })),
    )
    await media('pubCreate', {
      edit: edit || undefined,
      reviewed: !!edit && data.tasks.some((t) => t.id === edit && t.status === 'needs_user_action'),
      asset,
      submit,
      targets: batch,
      bili,
    })
    setEdit(0)
    await refresh()
    setTab('作品台账')
  }
  return (
    <div className="media-stack">
      <div className="buttons">
        {['创建发布', '作品台账', '账号管理'].map((n) => (
          <button
            key={n}
            aria-pressed={n === tab}
            className={n === tab ? 'primary' : ''}
            onClick={() => {
              setTab(n)
              setNotice('')
            }}
          >
            {n}
          </button>
        ))}
      </div>
      {notice && (
        <div className="notice" role="status">
          {notice}
        </div>
      )}
      {tab === '账号管理' && <AccountView accounts={data.accounts} refresh={refresh} />}
      {tab === '作品台账' && (
        <section className="panel media-box">
          <h2>作品台账 · {data.tasks.length}</h2>
          {!data.tasks.length && <p>保存草稿或提交发布后，作品将显示在这里。</p>}
          {data.tasks.map((t) => {
            const job = jobs.find((j) => j.id === t.jobId)
            const state = t.status === 'queued' && job?.status === 'running' ? 'uploading' : t.status
            const percent = job?.progress ?? t.progress
            return (
              <div className="media-row" key={t.id}>
                <div className="grow">
                  <b>{t.title}</b>
                  <small>
                    {platforms[t.platform]} · {t.nickname || '未绑定账号'} · {t.assetTitle} · {status[state]}
                    {t.published ? ' · ' + new Date(t.published).toLocaleString() : ''}
                  </small>
                  {t.error && <p className="errorText">{t.error}</p>}
                  {state === 'uploading' && (
                    <div>
                      <progress aria-label="投稿进度" max={100} value={percent} /> {percent}%
                    </div>
                  )}
                </div>
                <div className="buttons">
                  {t.status === 'needs_user_action' && (
                    <button
                      onClick={() => {
                        if (confirm('已核对创作中心，此作品尚未收稿，继续编辑？')) load(t)
                      }}
                    >
                      核对后编辑
                    </button>
                  )}
                  {['draft', 'failed'].includes(t.status) && <button onClick={() => load(t)}>编辑</button>}
                  {t.platform === 'bilibili' &&
                    ['draft', 'failed', 'needs_user_action'].includes(t.status) && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            const reviewed = t.status === 'needs_user_action'
                            if (
                              !confirm(
                                reviewed
                                  ? '请先核对创作中心，确认没有已收稿作品并重新投稿？'
                                  : '确认向此账号投稿？',
                              )
                            )
                              return
                            await media('pubSubmit', { id: t.id, reviewed })
                            await refresh()
                          })
                        }
                      >
                        {t.status === 'draft'
                          ? '提交发布'
                          : t.status === 'failed'
                            ? '重试投稿'
                            : '核对后重投'}
                      </button>
                    )}
                  {['queued', 'uploading'].includes(t.status) && t.jobId && (
                    <button
                      onClick={() =>
                        void act(async () => {
                          await media('cancel', t.jobId!)
                          await refresh()
                        })
                      }
                    >
                      取消
                    </button>
                  )}
                  {t.url && <button onClick={() => void act(() => media('pubOpen', t.id))}>打开作品</button>}
                  {t.recordingId && <button onClick={() => viewClip(t.recordingId!)}>原录像</button>}
                </div>
              </div>
            )
          })}
        </section>
      )}
      {tab === '创建发布' && (
        <>
          <section className="panel media-box media-form">
            <h2 className="wide">{edit ? '编辑发布草稿' : '发布资产'}</h2>
            <label>
              选择成片
              <select
                disabled={busy}
                value={asset}
                onChange={(e) => {
                  const x = data.assets.find((x) => x.id === Number(e.target.value))
                  if (x) select(x.id, x.title)
                }}
              >
                <option value={0}>选择待发布资产</option>
                {data.assets.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.title} · {sources[x.source]}
                  </option>
                ))}
              </select>
            </label>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const id = await media('pubImport', undefined)
                  if (id) {
                    const next = await media('pubOverview', undefined)
                    setData(next)
                    select(id, next.assets.find((x) => x.id === id)!.title)
                  }
                })
              }
            >
              导入独立成片
            </button>
            {a && (
              <>
                <small className="wide">
                  {time(a.durationMs ?? 0)} · {a.path}
                </small>
                <label>
                  封面时间（秒）
                  <input
                    type="number"
                    min="0"
                    step=".1"
                    value={seconds}
                    onChange={(e) => setSeconds(e.target.value)}
                  />
                </label>
                <div className="buttons">
                  {(['截帧作封面', '选择封面图片'] as const).map((n, i) => (
                    <button
                      disabled={busy}
                      key={n}
                      onClick={() =>
                        void act(async () => {
                          await media('pubCover', {
                            asset,
                            ms: i ? undefined : Math.round(Number(seconds) * 1000),
                          })
                          await refresh()
                        })
                      }
                    >
                      {n}
                    </button>
                  ))}
                </div>
                {a.cover && <small className="wide">已设置封面 · {a.cover}</small>}
              </>
            )}
          </section>
          {a && (
            <section className="panel media-box media-form">
              <h2 className="wide">投稿信息</h2>
              <Fields value={common} change={setCommon} />
              <div className="buttons wide">
                {keys.map((k) => (
                  <label key={k}>
                    <input
                      type="checkbox"
                      checked={targets.includes(k)}
                      onChange={(e) =>
                        setTargets(e.target.checked ? [...targets, k] : targets.filter((v) => v !== k))
                      }
                    />
                    {platforms[k]}
                  </label>
                ))}
              </div>
              <div className="buttons wide">
                <button
                  disabled={busy || !targets.length}
                  onClick={() =>
                    void act(async () => apply(await media('pubGenerate', { asset, platforms: targets })))
                  }
                >
                  用 pi 生成文案
                </button>
                <select
                  aria-label="套用已保存文案"
                  value=""
                  onChange={(e) => {
                    const c = cards.find((c) => c.id === e.target.value)
                    if (c?.proposal.kind === 'publish') apply(c.proposal.input.drafts)
                  }}
                >
                  <option value="">套用已保存文案</option>
                  {cards
                    .filter(
                      (c) =>
                        c.proposal.kind === 'publish' &&
                        (c.proposal.input.assetId
                          ? c.proposal.input.assetId === asset
                          : c.proposal.input.recordingId === a.recordingId),
                    )
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.proposal.kind === 'publish' && c.proposal.input.drafts[0].title}
                      </option>
                    ))}
                </select>
              </div>
              {targets.map(
                (k) =>
                  specific[k] && (
                    <fieldset className="wide" key={k}>
                      <legend>{platforms[k]}专属文案</legend>
                      <Fields value={specific[k]!} change={(v) => setSpecific({ ...specific, [k]: v })} />
                      <button onClick={() => setSpecific({ ...specific, [k]: undefined })}>
                        改用公共文案
                      </button>
                    </fieldset>
                  ),
              )}
              {targets.includes('bilibili') && (
                <fieldset className="wide">
                  <legend>B站投稿参数</legend>
                  <div className="buttons wide">
                    {data.accounts.length ? (
                      data.accounts.map((ac) => (
                        <label key={ac.id}>
                          <input
                            type="checkbox"
                            checked={accounts.includes(ac.id)}
                            onChange={(e) =>
                              setAccounts(
                                e.target.checked ? [...accounts, ac.id] : accounts.filter((i) => i !== ac.id),
                              )
                            }
                          />
                          {ac.nickname} · {auth[ac.auth ?? 'new']}
                        </label>
                      ))
                    ) : (
                      <button onClick={() => setTab('账号管理')}>添加投稿账号</button>
                    )}
                  </div>
                  <label>
                    分区 tid
                    <input
                      type="number"
                      min="1"
                      value={bili.tid}
                      onChange={(e) => setBili({ ...bili, tid: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    版权
                    <select
                      value={bili.copyright}
                      onChange={(e) => setBili({ ...bili, copyright: Number(e.target.value) as 1 | 2 })}
                    >
                      <option value={1}>自制</option>
                      <option value={2}>转载</option>
                    </select>
                  </label>
                  {bili.copyright === 2 && (
                    <label className="wide">
                      转载来源
                      <input
                        value={bili.source}
                        onChange={(e) => setBili({ ...bili, source: e.target.value })}
                      />
                    </label>
                  )}
                  <label>
                    上传线路
                    <select
                      value={bili.line}
                      onChange={(e) => setBili({ ...bili, line: e.target.value as BiliOptions['line'] })}
                    >
                      <option value="">自动选择</option>
                      {lines.map((l) => (
                        <option key={l}>{l}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    分片并发
                    <input
                      type="number"
                      min={1}
                      max={32}
                      value={bili.limit}
                      onChange={(e) => setBili({ ...bili, limit: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    定时发布（可选，至少四小时后）
                    <input
                      type="datetime-local"
                      value={
                        bili.dtime
                          ? new Date(
                              (bili.dtime - new Date(bili.dtime * 1000).getTimezoneOffset() * 60) * 1000,
                            )
                              .toISOString()
                              .slice(0, 16)
                          : ''
                      }
                      onChange={(e) =>
                        setBili({
                          ...bili,
                          dtime: e.target.value
                            ? Math.floor(new Date(e.target.value).getTime() / 1000)
                            : null,
                        })
                      }
                    />
                  </label>
                </fieldset>
              )}
              <div className="buttons wide">
                <button disabled={busy || !targets.length} onClick={() => void act(() => save(false))}>
                  保存草稿
                </button>
                <button
                  className="primary"
                  disabled={busy || !targets.includes('bilibili') || !accounts.length}
                  onClick={() => void act(() => save(true))}
                >
                  立即入队发布
                </button>
                {targets.some((k) => k !== 'bilibili') && <small>其他平台将保存为草稿</small>}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}
