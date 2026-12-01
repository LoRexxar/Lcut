import {
  Sparkles,
  Square,
  ArrowUp,
  Plus,
  Trash2,
  Bookmark,
  MessageSquare,
  Workflow,
  Scissors,
  Download,
  FileText,
} from 'lucide-react'
import { Pill, Empty } from '../ui'
import { useEffect, useRef, useState } from 'react'
import type { AiSettings, Card, ChatItem, SessionRow, SessionView } from '../../../shared/ipc/agent'
import { platforms } from '../../../shared/platforms'
import type { Params } from '../../../shared/ipc/media'
import { media, useActions } from './common'
import { preciseTime } from './ClipPlayer'
import './agent.css'

export function AgentPreferences() {
  const [cfg, set] = useState<Params<'aiSaveSettings'>>(),
    [saved, show] = useState<AiSettings>()
  const { act, setNotice, busy } = useActions()
  const refresh = async () => {
    const v = await media('aiSettings', undefined)
    set(v)
    show(v)
  }
  useEffect(() => {
    void act(refresh)
  }, [])
  return (
    <section className="panel media-box settings-extra">
      <h2>AI 模型与自动化</h2>
      {cfg && (
        <form
          className="media-stack"
          onSubmit={(e) => {
            e.preventDefault()
            void act(async () => {
              await media('aiSaveSettings', cfg)
              await refresh()
              setNotice('AI 设置已保存')
            })
          }}
        >
          {(['chat', 'background'] as const).map((k) => (
            <fieldset className="ai-endpoint" key={k}>
              <legend>{k === 'chat' ? '主对话模型' : '后台分析模型（留空复用主模型）'}</legend>
              {(['baseUrl', 'model', 'key'] as const).map((field) => (
                <label key={field}>
                  {field === 'baseUrl' ? '兼容接口地址' : field === 'model' ? '模型 ID' : 'API 密钥'}
                  <input
                    type={field === 'key' ? 'password' : 'text'}
                    autoComplete="off"
                    value={cfg[k][field] ?? ''}
                    placeholder={
                      field === 'key'
                        ? saved?.[k].hasKey
                          ? '已加密保存'
                          : '可选'
                        : field === 'baseUrl'
                          ? 'https://…/v1'
                          : ''
                    }
                    onChange={(e) => set({ ...cfg, [k]: { ...cfg[k], [field]: e.target.value } })}
                  />
                </label>
              ))}
              {saved?.[k].hasKey && (
                <button type="button" onClick={() => set({ ...cfg, [k]: { ...cfg[k], key: '' } })}>
                  {cfg[k].key === '' ? '保存后移除密钥' : '移除密钥'}
                </button>
              )}
            </fieldset>
          ))}
          <label>
            录像入库后自动转写{' '}
            <select
              value={cfg.autoAsr}
              onChange={(e) => set({ ...cfg, autoAsr: e.target.value as AiSettings['autoAsr'] })}
            >
              <option value="off">关闭</option>
              <option value="offline">本地离线</option>
              <option value="cloud">云端 API</option>
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={cfg.autoSummary}
              onChange={(e) => set({ ...cfg, autoSummary: e.target.checked })}
            />{' '}
            字幕完成后自动生成摘要与高光
          </label>
          <div>
            <button className="primary" disabled={busy}>
              保存 AI 设置
            </button>
          </div>
        </form>
      )}
    </section>
  )
}

const actionName = { extract: '片段提取草案', pull: '极空间拉取草案', publish: '平台文案草案' }
type Links = { jobStatus: (id: number) => string; tasks: () => void; clip: (id: number, ms?: number) => void }
function ProposalCard({
  card,
  decide,
  links,
  copy,
}: {
  card: Card
  decide: (c: Card, yes: boolean) => void
  links: Links
  copy: (s: string) => void
}) {
  const p = card.proposal
  return (
    <section className="ai-card">
      <header>
        {p.kind === 'extract' ? (
          <Scissors size={17} />
        ) : p.kind === 'pull' ? (
          <Download size={17} />
        ) : (
          <FileText size={17} />
        )}
        <b>{actionName[p.kind]}</b>
        <Pill tone={card.status === 'pending' ? 'warn' : card.status === 'confirmed' ? 'good' : 'neutral'}>
          {{ pending: '待确认', confirmed: '已确认', ignored: '已忽略' }[card.status]}
        </Pill>
      </header>
      <small>录像 #{p.input.recordingId}</small>
      {p.kind === 'extract' && (
        <>
          <p>
            {p.input.mode === 'lossless' ? '无损快剪' : '精确提取'}
            {p.input.subtitles ? ' · 伴随 SRT 字幕' : ''}
          </p>
          {p.input.ranges.map((r, i) => (
            <div key={i}>
              {r.title} · {preciseTime(r.startMs)} – {preciseTime(r.endMs)}
            </div>
          ))}
        </>
      )}
      {p.kind === 'pull' && <p>将原片拉回本地缓存。</p>}
      {p.kind === 'publish' &&
        p.input.drafts.map((d) => (
          <section key={d.platform}>
            <b>
              {platforms[d.platform]} · {d.title}
            </b>
            <p>{d.description}</p>
            <small>{d.tags.join(' · ')}</small>
            <button
              onClick={() => copy([d.title, d.description, d.tags.map((t) => '#' + t).join(' ')].join('\n'))}
            >
              复制文案
            </button>
          </section>
        ))}
      <div className="buttons">
        {card.status === 'pending' ? (
          <>
            <button className="primary" onClick={() => decide(card, true)}>
              {{ extract: '确认提取', pull: '确认拉取', publish: '保存文案' }[p.kind]}
            </button>
            <button onClick={() => decide(card, false)}>忽略</button>
          </>
        ) : (
          card.jobs.length > 0 && (
            <button onClick={links.tasks}>
              任务中心 · {card.jobs.map((n) => '#' + n + ' ' + links.jobStatus(n)).join('、')}
            </button>
          )
        )}
        <button
          onClick={() =>
            links.clip(p.input.recordingId, p.kind === 'extract' ? p.input.ranges[0].startMs : 0)
          }
        >
          查看录像
        </button>
      </div>
    </section>
  )
}
function Message({ m }: { m: ChatItem }) {
  if (m.kind === 'tool')
    return (
      <details className="ai-tool">
        <summary>
          <Workflow size={14} />
          工具调用 · {m.name}
        </summary>
        <b>入参</b>
        <pre>{JSON.stringify(m.args, null, 2)}</pre>
        <b>结果</b>
        <pre>{m.result ?? '正在调用…'}</pre>
      </details>
    )
  return (
    <div className={'ai-message ' + m.kind}>
      <small>
        {m.kind === 'assistant' && <Sparkles size={14} />}{' '}
        {m.kind === 'user' ? '你' : m.kind === 'assistant' ? 'Lcut 助手' : '运行提示'}
      </small>
      <div className="message-text">
        {m.text.split(/(```[\s\S]*?```)/g).map((part, i) =>
          part.startsWith('```') ? (
            <pre key={i}>
              <code>{part.slice(3, -3).replace(/^\w*\n/, '')}</code>
            </pre>
          ) : (
            <p key={i}>{part}</p>
          ),
        )}
      </div>
    </div>
  )
}
export function AgentPage(links: Links) {
  const [rows, setRows] = useState<SessionRow[]>([]),
    [id, select] = useState(''),
    [view, show] = useState<SessionView>(),
    [text, setText] = useState(''),
    [sending, setSending] = useState('')
  const [drafts, setDrafts] = useState<Card[]>(),
    { act, setNotice } = useActions()
  const bottom = useRef<HTMLDivElement>(null),
    follow = useRef(true)
  const list = async () => {
    const l = await media('aiList', undefined)
    setRows(l)
    return l
  }
  useEffect(() => {
    let live = true
    void media('aiList', undefined).then(
      (l) => {
        if (live) {
          setRows(l)
          select(l[0]?.id || '')
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [])
  useEffect(() => {
    show(undefined)
    follow.current = true
    if (!id) return
    let live = true,
      seq = 0,
      delta = 0,
      partial = ''
    const refresh = async () => {
      const n = ++seq,
        at = delta
      try {
        const v = await media('aiLoad', id)
        if (live && seq === n) {
          show(at === delta ? v : { ...v, partial })
          setRows((rows) => rows.map((r) => (r.id === id ? { ...r, title: v.title } : r)))
        }
      } catch (e) {
        if (live) setNotice(String(e))
      }
    }
    const off = window.lcut.onAgent((e) => {
      if (e.id !== id) return
      if (e.partial === undefined) {
        delta++
        partial = ''
        void refresh()
      } else {
        delta++
        partial = e.partial
        show((v) => (v ? { ...v, busy: true, partial } : v))
      }
    })
    void refresh()
    return () => {
      live = false
      off()
    }
  }, [id])
  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: 'nearest' })
  }, [view])
  const create = async () => {
    const r = await media('aiCreate', undefined)
    setRows((rows) => [r, ...rows])
    select(r.id)
    setDrafts(undefined)
    return r.id
  }
  const decide = (card: Card, confirm: boolean) =>
    void act(async () => {
      await media('aiDecide', { session: id, card: card.id, confirm })
    })
  const copy = (s: string) =>
    void act(async () => {
      await navigator.clipboard.writeText(s)
      setNotice('已复制')
    })
  const send = () =>
    void act(async () => {
      const msg = text.trim()
      if (!msg) return
      const target = id || (await create())
      setText('')
      setSending(target)
      try {
        await media('aiSend', { id: target, text: msg })
      } catch (e) {
        setText((current) => current || msg)
        throw e
      } finally {
        setSending('')
      }
    })
  const busy = view?.busy || (sending === id && !!id)
  return (
    <div className="ai-workbench">
      <section aria-label="对话会话" className="panel ai-sessions">
        <button
          className="primary"
          onClick={() =>
            void act(async () => {
              await create()
            })
          }
        >
          <Plus size={15} />
          新建会话
        </button>
        <div className="session-list">
          {rows.map((r) => (
            <div key={r.id} className="session-item">
              <button
                aria-current={id === r.id && !drafts}
                key={r.id}
                onClick={() => {
                  select(r.id)
                  setDrafts(undefined)
                }}
              >
                <MessageSquare size={14} />
                <span>{r.title}</span>
              </button>
              <button
                className="icon ghost danger"
                aria-label={'删除会话 ' + r.title}
                disabled={r.id === id && busy}
                onClick={() =>
                  void act(async () => {
                    if (!confirm('删除这段对话？已保存文案及已提交任务将保留。')) return
                    await media('aiDelete', r.id)
                    const remaining = await list()
                    if (r.id === id) select(remaining[0]?.id || '')
                  })
                }
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
        <button onClick={() => void act(async () => setDrafts(await media('aiDrafts', undefined)))}>
          <Bookmark size={14} />
          已保存文案
        </button>
      </section>
      <section className="panel ai-chat">
        <header>
          <h2>{drafts ? '已保存文案' : view?.title || '新会话'}</h2>
        </header>
        <div
          className="ai-thread"
          onScroll={(e) => {
            const d = e.currentTarget
            follow.current = d.scrollHeight - d.clientHeight - d.scrollTop < 80
          }}
        >
          {drafts ? (
            drafts.length ? (
              drafts.map((c) => (
                <ProposalCard key={c.id} card={c} links={links} decide={decide} copy={copy} />
              ))
            ) : (
              <p>暂无已保存文案。</p>
            )
          ) : (
            <>
              {!view?.items.length && !view?.partial && (
                <Empty icon={<Sparkles />} title="想从哪段录像开始？">
                  输入台词线索，或让助手为一场录像起草提取方案。
                </Empty>
              )}
              {view?.items.map((m, i) => (
                <div key={i}>
                  <Message m={m} />
                  {m.card && <ProposalCard card={m.card} decide={decide} copy={copy} links={links} />}
                </div>
              ))}
              {view?.partial && (
                <div className="ai-message assistant">
                  <small>Lcut 助手</small>
                  <p>{view.partial}</p>
                </div>
              )}
              {busy && <small role="status">生成中…</small>}
            </>
          )}
          <div ref={bottom} />
        </div>
        {!drafts && (
          <form
            className="ai-input"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) send()
            }}
          >
            <textarea
              aria-label="对话内容"
              placeholder="输入消息，Shift + Enter 换行"
              maxLength={32000}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229 &&
                  !busy
                ) {
                  e.preventDefault()
                  send()
                }
              }}
            />
            {busy ? (
              <button type="button" onClick={() => void act(() => media('aiAbort', id))}>
                <Square size={14} />
                停止生成
              </button>
            ) : (
              <button className="primary" disabled={!text.trim()}>
                <ArrowUp size={15} />
                发送
              </button>
            )}
          </form>
        )}
      </section>
    </div>
  )
}
