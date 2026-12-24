import { CoverEditor } from './CoverEditor'
import { defaultDelivery } from '../../../shared/ipc/publish'
import { Image, Film, Sparkles, FileText } from 'lucide-react'
import { Segments, Pill, PlatformBadge, Empty } from '../ui'
import { useEffect, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { Card } from '../../../shared/ipc/agent'
import type {
  PublishResults,
  Platform,
  Copy,
  Ledger,
  BiliOptions,
  Delivery,
  Account,
  LoginState,
} from '../../../shared/ipc/publish'
import { lines, platforms } from '../../../shared/platforms'
import { changedJobs, media, time, useActions } from './common'
const keys = Object.keys(platforms) as Platform[]
const status = {
  draft: '本地草稿',
  draft_saved: '已存平台草稿',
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
type FormText = { title: string; description: string; tags: string; topics: string[] }
const formText = (c: Copy): FormText => ({
  title: c.title,
  description: c.description,
  tags: c.tags.join('，'),
  topics: c.topics ?? [],
})
const toCopy = (f: FormText): Copy => ({
  ...f,
  tags: f.tags
    .split(/[,，]/)
    .map((x) => x.trim())
    .filter(Boolean),
})
function Topics({ topics, change }: { topics: string[]; change: (values: string[]) => void }) {
  const [text, set] = useState('')
  const add = (value: string) => {
    change([...new Set([...topics, ...value.split(/[\s,，]+/).map((item) => item.replaceAll('#', '').trim()).filter(Boolean)])].slice(0, 20))
    set('')
  }
  return <div className="wide publish-topics">
    <label>话题
      <input value={text} maxLength={80} placeholder="输入 #赛事回顾 后按回车"
        onChange={(e) => /[,，]/.test(e.target.value) ? add(e.target.value) : set(e.target.value)}
        onBlur={() => { if (text.trim()) add(text) }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); add(text) }
        }} />
    </label>
    {!!topics.length && <div className="tags">{topics.map((topic) => <button className="sm" key={topic}
      aria-label={'移除话题 ' + topic} onClick={() => change(topics.filter((x) => x !== topic))}>#{topic} ×</button>)}</div>}
  </div>
}
function localDate(ms: number) {
  const d = new Date(ms)
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
function DeliveryFields({ value, change, bili }: { value: Delivery; change: (next: Delivery) => void; bili: boolean }) {
  const earliest = () => Date.now() + (bili ? 14400000 : 0) + 120000
  return <fieldset className="wide media-form delivery-fields">
    <legend>发布时间与方式</legend>
    <div className="buttons wide">
      <label><input type="checkbox" checked={value.scheduledAt !== null} onChange={(e) =>
        change({ ...value, scheduledAt: e.target.checked ? earliest() : null })} /> 开启定时发布</label>
      <label><input type="checkbox" checked={value.draftOnly} onChange={(e) =>
        change({ ...value, draftOnly: e.target.checked })} /> 仅上传为草稿（不直接发布）</label>
    </div>
    {value.scheduledAt !== null && <label className="wide">定时发布日期与时间（本地时间）
      <input type="datetime-local" min={localDate(earliest())} value={value.scheduledAt ? localDate(value.scheduledAt) : ''}
        onChange={(e) => change({ ...value, scheduledAt: e.target.value ? new Date(e.target.value).getTime() : 0 })} />
    </label>}
    {bili && (value.draftOnly || value.scheduledAt !== null) && <small className="wide">
      {value.draftOnly ? 'B站可保存 Lcut 本地草稿。上传至 B站草稿箱需要在创作中心手动操作。' : 'B站定时投稿须至少提前四小时。'}
    </small>}
  </fieldset>
}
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
      <Topics topics={value.topics} change={(topics) => change({ ...value, topics })} />
      <label className="wide">
        简介
        <textarea
          aria-label="简介"
          value={value.description}
          onChange={(e) => change({ ...value, description: e.target.value })}
        />
      </label>
    </>
  )
}
function CoverPreview({ id, cover }: { id: number; cover?: string | null }) {
  const [src, set] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    set(null)
    if (cover)
      void media('pubCoverPreview', id).then(
        (v) => {
          if (live) set(v)
        },
        () => {},
      )
    return () => {
      live = false
    }
  }, [id, cover])
  return (
    <div className="pub-cover">
      {src ? (
        <img src={src} alt="成片封面" />
      ) : (
        <div>
          <Image size={24} />
          <small>暂无封面</small>
        </div>
      )}
    </div>
  )
}
function AccountView({ accounts, refresh }: { accounts: Account[]; refresh: () => Promise<void> }) {
  const [platform, setPlatform] = useState<Platform>('bilibili'),
    [login, setLogin] = useState(0),
    [alias, setAlias] = useState(''),
    [state, setState] = useState<LoginState>({ state: 'idle' }),
    { act, busy, setNotice } = useActions()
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
    setAlias('')
    await media('pubLogin', id)
    setState({ state: 'waiting' })
    setLogin(id)
  }
  return (
    <section className="panel media-box">
      <div className="media-row">
        <h2>发布账号</h2>
        <div className="platform-tabs" aria-label="账号平台">
          {keys.map((k) => (
            <button key={k} disabled={!!login} aria-pressed={platform === k} onClick={() => setPlatform(k)}>
              <PlatformBadge platform={k} />
            </button>
          ))}
        </div>
      </div>
      <>
        <button
          disabled={busy || !!login}
          onClick={() =>
            void act(async () => {
              const id = await media('pubAccountAdd', platform)
              await refresh()
              await start(id)
            })
          }
        >
          添加{platforms[platform]}账号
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
                  {platform === 'bilibili' ? '扫码登录' : '打开登录窗口'}
                </button>
                <button
                  disabled={busy || !!login}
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
                  className="danger"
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
              <b>{platform === 'bilibili' ? '使用哔哩哔哩客户端扫码' : '请在独立创作者窗口完成登录'}</b>
              {state.qr ? (
                <img
                  width="220"
                  height="220"
                  style={{ display: 'block', imageRendering: 'pixelated' }}
                  src={state.qr}
                  alt="B站登录二维码"
                />
              ) : platform === 'bilibili' ? (
                <p>正在加载二维码…</p>
              ) : (
                <div className="buttons">
                  <label>
                    账号昵称 <input value={alias} onChange={(e) => setAlias(e.target.value)} />
                  </label>
                  <button
                    disabled={!alias.trim()}
                    onClick={() =>
                      void act(async () => {
                        await media('pubLoginConfirm', { id: login, alias })
                        setNotice('正在校验登录态')
                      })
                    }
                  >
                    我已登录，校验账号
                  </button>
                </div>
              )}
            </div>
            <button
              onClick={() =>
                void act(async () => {
                  await media('pubLoginCancel', login)
                })
              }
            >
              取消登录
            </button>
          </div>
        )}
      </>
    </section>
  )
}
export function PublishPage({ jobs, viewClip, openDraft, selectedAssetId }: { selectedAssetId?: number; jobs: Job[]; viewClip: (id: number) => void; openDraft?: number }) {
  const [tab, setTab] = useState('创建发布'),
    [data, setData] = useState<PublishResults['pubOverview']>({
      assets: [],
      accounts: [],
      tasks: [],
      held: [],
    }),
    [cards, setCards] = useState<Card[]>([])
  const [filter, setFilter] = useState('all'),
    [copyTab, setCopyTab] = useState<Platform | 'common'>('common')
  const [record, setRecord] = useState(0),
    [remoteId, setRemoteId] = useState(''),
    [remoteUrl, setRemoteUrl] = useState('')
  const [asset, setAsset] = useState(0),
    [edit, setEdit] = useState(0),
    [common, setCommon] = useState<FormText>(formText(blank)),
    [specific, setSpecific] = useState<Partial<Record<Platform, FormText>>>({}),
    [targets, setTargets] = useState<Platform[]>(['bilibili']),
    [accounts, setAccounts] = useState<number[]>([]),
    [bili, setBili] = useState(defaults),
    [coverEdit, setCoverEdit] = useState(false),
    [delivery, setDelivery] = useState<Delivery>(defaultDelivery),
    [overrides, setOverrides] = useState<Partial<Record<Platform, Delivery>>>({})
  const { act, busy, setNotice } = useActions()
  const refresh = async () => setData(await media('pubOverview', undefined))
  const signature = changedJobs(jobs, ['publish'])
  useEffect(() => {
    void refresh().catch((e) => setNotice(String(e)))
  }, [signature])
  useEffect(() => window.lcut.onRecordings(() => {
    void refresh().catch((error) => setNotice(String(error)))
  }), [])
  useEffect(() => {
    if (tab !== '作品台账' || !data.held.length) return
    const timer = setInterval(() => void refresh().catch((e) => setNotice(String(e))), 2000)
    return () => clearInterval(timer)
  }, [tab, data.held.length])
  useEffect(() => {
    void media('aiDrafts', undefined)
      .then(setCards)
      .catch((e) => setNotice(String(e)))
  }, [])
  const a = data.assets.find((x) => x.id === asset)
  useEffect(() => {
    if (asset && !a && tab === '创建发布') {
      setAsset(0)
      setNotice('所选成片的文件当前不可用，请重新选择')
    }
  }, [asset, a, tab])
  function select(id: number, title: string) {
    setCopyTab('common')
    setAsset(id)
    setEdit(0)
    setCommon(formText({ ...blank, title }))
    setSpecific({})
    setDelivery(defaultDelivery)
    setOverrides({})
  }
  function load(t: Ledger) {
    select(t.asset, t.title)
    setEdit(t.id)
    setBili(t.bili)
    setDelivery({ scheduledAt: t.scheduledAt, draftOnly: t.draftOnly })
    setTargets([t.platform])
    setAccounts(t.account ? [t.account] : [])
    setCommon(formText(t))
    setTab('创建发布')
  }
  useEffect(() => {
    if (!openDraft && !selectedAssetId) return
    void media('pubOverview', undefined).then((next) => {
      setData(next)
      if (selectedAssetId) {
        const a = next.assets.find((item) => item.id === selectedAssetId)
        if (a) select(a.id, a.title)
        return
      }
      const draft = next.tasks.find((task) => task.id === openDraft)
      if (draft?.status === 'draft') load(draft)
      else setTab('作品台账')
    }).catch((error) => setNotice(String(error)))
  }, [openDraft, selectedAssetId])
  function apply(ds: PlatformCopy[]) {
    setSpecific(Object.fromEntries(ds.map((d) => [d.platform, formText(d)])))
    setCopyTab(ds[0]?.platform ?? 'common')
    setTargets(ds.map((d) => d.platform))
  }
  async function save(submit: boolean) {

    const batch = targets.flatMap((platform) =>
      (data.accounts.some((a) => a.platform === platform && accounts.includes(a.id))
        ? accounts.filter((id) => data.accounts.some((a) => a.id === id && a.platform === platform))
        : [null]
      ).map((account) => ({
        account,
        platform,
        copy: toCopy(specific[platform] ?? common),
        delivery: overrides[platform] ?? delivery,
      })),
    )
    for (const target of batch) {
      const { scheduledAt, draftOnly } = target.delivery
      if (scheduledAt !== null && scheduledAt <= Date.now() + (target.platform === 'bilibili' ? 14400000 : 0))
        throw new Error(platforms[target.platform] + ' 的定时发布时间不在可用范围内')
      if (submit && target.account && target.platform === 'bilibili' && draftOnly)
        throw new Error('B站仅可在创作中心手动保存平台草稿')
    }
    if (submit && !confirm(batch.every((t) => !t.account || t.delivery.draftOnly)
      ? '将上传到所选平台的草稿箱。确认入队？'
      : '确认按各平台的发布方式向已选账号提交？')) return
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
      <Segments
        label="发布视图"
        value={tab}
        change={setTab}
        choices={[
          ['创建发布', '创建发布'],
          ['作品台账', '作品台账'],
          ['账号管理', '账号管理'],
        ]}
      />
      {tab === '账号管理' && (
        <>
          <AccountView accounts={data.accounts} refresh={refresh} />
        </>
      )}
      {tab === '作品台账' && (
        <section className="panel media-box">
          <h2>
            作品台账 <span className="count">{data.tasks.length}</span>
          </h2>
          <div className="filter-strip">
            <Segments
              label="台账状态"
              value={filter}
              change={setFilter}
              choices={[['all', '全部'], ...Object.entries(status)] as [string, string][]}
            />
          </div>
          {!data.tasks.length && <p>保存草稿或提交发布后，作品将显示在这里。</p>}
          {filter !== 'all' && !data.tasks.some((t) => t.status === filter) && (
            <Empty icon={<FileText />} title="当前状态下没有作品" />
          )}
          {data.tasks
            .filter((t) => filter === 'all' || t.status === filter)
            .map((t) => {
              const job = jobs.find((j) => j.id === t.jobId)
              const state = t.status === 'queued' && job?.status === 'running' ? 'uploading' : t.status
              const percent = job?.progress ?? t.progress
              return (
                <div className="media-row ledger-row" key={t.id}>
                  <CoverPreview id={t.asset} cover={data.assets.find((a) => a.id === t.asset)?.cover} />
                  <div className="grow">
                    <div className="tags">
                      <PlatformBadge platform={t.platform} />
                      <Pill
                        tone={
                          state === 'published'
                            ? 'good'
                            : state === 'failed'
                              ? 'bad'
                              : state === 'needs_user_action'
                                ? 'warn'
                                : state === 'draft'
                                  ? 'neutral'
                                  : 'info'
                        }
                      >
                        {state === 'needs_user_action' && t.draftOnly ? '待确认草稿' : status[state]}
                      </Pill>
                    </div>
                    <b>{t.title}</b>
                    <small>
                      {t.nickname || '未绑定账号'} · {t.assetTitle}
                      {t.published ? ' · ' + new Date(t.published).toLocaleString() : ''}
                    </small>
                    {t.scheduledAt !== null && <small>定时于 {localDate(t.scheduledAt).replace('T', ' ')}</small>}
                    {!!t.topics.length && <small>{t.topics.map((topic) => '#' + topic).join('　')}</small>}
                    {t.error && (
                      <p className={state === 'needs_user_action' ? 'action-required' : 'errorText'}>
                        {t.error}
                      </p>
                    )}
                    {state === 'uploading' && (
                      <div>
                        <progress aria-label="投稿进度" max={100} value={percent} /> {percent}%
                      </div>
                    )}
                  </div>
                  <div className="buttons">
                    {t.status === 'needs_user_action' && (
                      <>
                        {data.held.includes(t.id) && (
                          <button onClick={() => void act(() => media('pubVerify', t.id))}>
                            打开验证窗口
                          </button>
                        )}
                        {t.draftOnly ? <button onClick={() => void act(async () => {
                          if (!confirm('已在创作中心核对平台草稿保存成功？')) return
                          await media('pubDraftSaved', t.id)
                          await refresh()
                        })}>标记已存草稿</button> : <button
                          onClick={() => {
                            setRecord(t.id)
                            setRemoteId('')
                            setRemoteUrl('')
                          }}
                        >
                          登记已核对作品
                        </button>}
                        {!t.draftOnly && record === t.id && (
                          <div className="media-form">
                            <label>
                              作品编号
                              <input value={remoteId} onChange={(e) => setRemoteId(e.target.value)} />
                            </label>
                            <label>
                              作品链接
                              <input value={remoteUrl} onChange={(e) => setRemoteUrl(e.target.value)} />
                            </label>
                            <button
                              disabled={!remoteId || !remoteUrl}
                              onClick={() =>
                                void act(async () => {
                                  await media('pubRecord', { id: t.id, remoteId, url: remoteUrl })
                                  setRecord(0)
                                  await refresh()
                                })
                              }
                            >
                              确认已发布
                            </button>
                            <button onClick={() => setRecord(0)}>取消登记</button>
                          </div>
                        )}
                      </>
                    )}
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
                    {['draft', 'failed', 'needs_user_action'].includes(t.status) && (
                      <button
                        disabled={busy || (t.platform === 'bilibili' && t.draftOnly)}
                        onClick={() =>
                          void act(async () => {
                            const reviewed = t.status === 'needs_user_action'
                            if (
                              !confirm(
                                t.draftOnly ? '确认向此账号上传草稿？' : reviewed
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
                        {t.draftOnly ? '上传至草稿箱' : t.status === 'draft'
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
                    {t.url && (
                      <button onClick={() => void act(() => media('pubOpen', t.id))}>打开作品</button>
                    )}
                    {t.recordingId && <button onClick={() => viewClip(t.recordingId!)}>原录像</button>}
                  </div>
                </div>
              )
            })}
        </section>
      )}
      {tab === '创建发布' && (
        <div className="publish-grid">
          <div className="media-stack">
            <section className="panel media-box media-form publish-asset-form">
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
              {a && <div className="wide"><CoverPreview id={asset} cover={a.cover} /></div>}
              {!a && <small className="wide">先选择已导出的片段，或导入一段视频，再填写发布信息。</small>}
              {a && (
                <>
                  <small className="wide">
                    {sources[a.source]} · {time(a.durationMs ?? 0)}
                  </small>
                  <div className="buttons wide">
                    <button disabled={busy} onClick={() => setCoverEdit(true)}><Image size={15} /> 快捷编辑封面</button>
                  </div>
                  {coverEdit && <CoverEditor key={a.id} asset={a} saved={refresh} close={() => setCoverEdit(false)} />}
                </>
              )}
            </section>
            {a && (
              <section className="panel media-box">
                <h2>发布目标</h2>{' '}
                <div className="target-platforms wide">
                  {keys.map((k) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={targets.includes(k)}
                        onChange={(e) =>
                          setTargets(e.target.checked ? [...targets, k] : targets.filter((v) => v !== k))
                        }
                      />
                      <PlatformBadge platform={k} />
                    </label>
                  ))}
                </div>
                <fieldset className="wide">
                  <legend>投稿账号</legend>
                  <div className="account-picker">
                    {data.accounts
                      .filter((a) => targets.includes(a.platform))
                      .map((ac) => (
                        <label key={ac.id}>
                          <input
                            type="checkbox"
                            checked={accounts.includes(ac.id)}
                            onChange={(e) =>
                              setAccounts(
                                e.target.checked ? [...accounts, ac.id] : accounts.filter((v) => v !== ac.id),
                              )
                            }
                          />
                          <PlatformBadge platform={ac.platform} />
                          <span>{ac.nickname}</span>
                          <small>{auth[ac.auth ?? 'new']}</small>
                        </label>
                      ))}
                    <button onClick={() => setTab('账号管理')}>管理投稿账号</button>
                  </div>
                </fieldset>
              </section>
            )}
          </div>
          {a ? (
            <section className="panel media-box media-form">
              <h2 className="wide">投稿信息</h2>

              <div className="buttons wide">
                <button
                  disabled={busy || !targets.length}
                  onClick={() =>
                    void act(async () => apply(await media('pubGenerate', { asset, platforms: targets })))
                  }
                >
                  <Sparkles size={14} />用 pi 生成文案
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
              <div className="wide">
                <Segments
                  label="平台文案"
                  value={copyTab === 'common' || targets.includes(copyTab) ? copyTab : 'common'}
                  change={setCopyTab}
                  choices={[['common', '公共文案'], ...targets.map((k) => [k, platforms[k]] as const)]}
                />
              </div>
              {(copyTab === 'common' || !targets.includes(copyTab)) && (
                <>
                  <Fields value={common} change={setCommon} />
                  <DeliveryFields value={delivery} change={setDelivery} bili={targets.includes('bilibili')} />
                </>
              )}
              {targets.map(
                (k) =>
                  k === copyTab && (
                    <fieldset className="wide" key={k}>
                      <legend>{platforms[k]}专属文案</legend>
                      <Fields
                        value={specific[k] ?? common}
                        change={(v) => setSpecific({ ...specific, [k]: v })}
                      />
                      <button onClick={() => setSpecific({ ...specific, [k]: undefined })}>改用公共文案</button>
                      <DeliveryFields value={overrides[k] ?? delivery} change={(value) => setOverrides({ ...overrides, [k]: value })} bili={k === 'bilibili'} />
                      {overrides[k] && <button onClick={() => setOverrides({ ...overrides, [k]: undefined })}>使用统一发布时间与方式</button>}
                    </fieldset>
                  ),
              )}

              {targets.includes('bilibili') &&
                (copyTab === 'common' || copyTab === 'bilibili' || !targets.includes(copyTab)) && (
                  <details className="advanced wide">
                    <summary>B站高级投稿选项</summary>
                    <div className="media-form">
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
                    </div>
                  </details>
                )}
              <div className="buttons wide submit-bar">
                <button disabled={busy || !targets.length} onClick={() => void act(() => save(false))}>
                  保存草稿
                </button>
                <button
                  className="primary"
                  disabled={
                    busy ||
                    !data.accounts.some((a) => targets.includes(a.platform) && accounts.includes(a.id))
                  }
                  onClick={() => void act(() => save(true))}
                >
                  {targets.every((target) => (overrides[target] ?? delivery).draftOnly) ? '入队上传草稿' : '立即入队发布'}
                </button>
                {targets.some(
                  (k) => !data.accounts.some((a) => a.platform === k && accounts.includes(a.id)),
                ) && <small>未勾选账号的平台将保存为草稿</small>}
              </div>
            </section>
          ) : (
            <section className="panel">
              <Empty icon={<Film />} title="选择待发布成片">
                选择已有资产或导入视频，即可编辑文案与投稿目标。
              </Empty>
            </section>
          )}
        </div>
      )}
    </div>
  )
}
