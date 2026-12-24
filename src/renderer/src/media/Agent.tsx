import { DirectoryScope } from './DirectoryScope'
import { ResultSummary, actionLabels, sizeLabel } from './Management'
import type { RecordingSelection } from '../../../shared/ipc/management'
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
import { Pill, Empty, Segments } from '../ui'
import { useEffect, useRef, useState } from 'react'
import type { AiSettings, LibraryOperation, Card, ChatItem, SessionRow, SessionView } from '../../../shared/ipc/agent'
import { platforms } from '../../../shared/platforms'
import { media, useActions } from './common'
import { preciseTime } from './ClipPlayer'
import './agent.css'
import { ModelPicker, useModelCatalog } from './ModelPicker'
import { ProviderAccess } from './ProviderAccess'
import { HighlightSkillPreferences } from './HighlightSkills'

export function AgentPreferences() {
  const modelCatalog = useModelCatalog()
  const review = modelCatalog.catalog?.highlightReview
  const highlightThinking = modelCatalog.catalog?.highlightThinking ?? 'off'
  const { act, busy } = useActions()
  return (
    <div className="media-stack">
      <section className="panel media-box media-stack" id="settings-models" tabIndex={-1}>
        <h2>模型与视觉复核</h2>
        <div className="agent-models">
          <ModelPicker role="chat" label="主对话模型" {...modelCatalog} />
          <ModelPicker role="background" label="后台摘要模型" {...modelCatalog} />
        </div>
        <div className="media-row">
          <label className="agent-visual-review">
            <input type="checkbox" role="switch" checked={review?.enabled ?? true} disabled={busy || !review}
              onChange={(event) => {
                const enabled = event.target.checked
                void act(async () => {
                  await media('setVisualHighlightReview', enabled)
                  await modelCatalog.reload()
                })
              }} />
            VLM 九宫格画面复核
          </label>
          <label className="buttons">
            <small>高光分析思考档位</small>
            <select
              aria-label="高光分析思考档位"
              value={highlightThinking}
              disabled={busy || !modelCatalog.catalog}
              onChange={(event) => {
                const level = event.target.value as 'off' | 'low' | 'medium' | 'high'
                void act(async () => {
                  await media('setHighlightThinking', level)
                  await modelCatalog.reload()
                })
              }}
            >
              <option value="off">关闭（推荐，更快更稳）</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </label>
        </div>
        {highlightThinking !== 'off' && <small role="status">提示：部分推理模型仅支持开启/关闭思考，low/medium 也会以完整思考运行，可能显著拉长高光分析耗时。</small>}
        {review && <small role="status">{!review.enabled ? '已关闭 · 使用多阶段文本与韵律终审'
          : review.model ? '已就绪 · 使用 ' + review.model.provider + '/' + review.model.id + ' 抽帧复核候选高光'
            : '当前模型未就绪或暂不支持图像输入，将使用多阶段文本与韵律终审'}</small>}
      </section>
      <ProviderAccess {...modelCatalog} />
      <div id="settings-highlights" tabIndex={-1}><HighlightSkillPreferences /></div>
      <div id="settings-automation" tabIndex={-1}><DirectoryScope field="autoHighlights" /></div>
    </div>
  )
}
const actionName = {
  extract: '片段提取草案',
  pull: '极空间拉取草案',
  publish: '平台文案草案',
  highlights: '高光草案',
  batch_manage: '批量治理草案',
  dedupe_cleanup: '去重清理草案',
  operation: '工作台操作',
}
const confirmation = {
  extract: '确认提取',
  pull: '确认拉取',
  publish: '保存文案',
  highlights: '保存高光',
  batch_manage: '确认执行',
  dedupe_cleanup: '确认执行',
  operation: '确认执行',
}

const operations: Record<LibraryOperation['op'], string> = {
  scan: '扫描录像目录', asr: '转写字幕', retry_asr: '重试失败的转写',
  favorite_save: '保存收藏', favorite_remove: '移除收藏记录',
  rename: '重命名录像', priority: '调整目录优先级', reveal: '打开所在目录', publish_draft: '创建多平台草稿',
}
function OperationDetails({ input }: { input: LibraryOperation }) {
  switch (input.op) {
    case 'rename': return <p>新标题 · {input.title}</p>
    case 'scan': return <p>{input.directoryId ? '目录 #' + input.directoryId : '所有已启用目录'}</p>
    case 'priority': return <p>目录 #{input.directoryId} · 优先级 {input.priority}</p>
    case 'asr': return <p>{input.engine ?? '默认语音引擎'}{input.denoise?.enabled ? ' · 降噪 ' + input.denoise.thresholdDb + ' dBFS' : ''}</p>
    case 'retry_asr': return <p>{input.recordingId ? '指定录像' : '全部失败项'}</p>
    case 'favorite_save': return <p>{input.range.title} · {preciseTime(input.range.startMs)}–{preciseTime(input.range.endMs)}</p>
    case 'favorite_remove': return <p>收藏 #{input.id}</p>
    case 'reveal': return <p>{({ recording: '录像', asset: '成片', extract: '导出任务' })[input.kind]} #{input.id}</p>
    case 'publish_draft': return <div className="ai-operations">
      <small>成片 #{input.asset}</small>
      {input.targets.map((t, i) => <div key={i}>
        <b>{platforms[t.platform]} · {t.copy.title}</b>
        <small>{[...(t.copy.topics ?? []).map((topic) => '#' + topic), ...(t.delivery?.scheduledAt ? [new Date(t.delivery.scheduledAt).toLocaleString()] : []), ...(t.delivery?.draftOnly ? ['仅上传为草稿'] : [])].join(' · ')}</small>
      </div>)}
    </div>
  }
}
type Links = { jobStatus: (id: number) => string; jobReady: (id: number) => boolean; tasks: () => void; clip: (id: number, ms?: number) => void; publish: (id: number) => void }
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
  const risk = p.kind === 'dedupe_cleanup' || (p.kind === 'batch_manage' && ['delete', 'evict'].includes(p.input.action.type))
  const recordingId = card.execution?.recordingId ?? ('recordingId' in p.input ? p.input.recordingId : undefined)
  const { act } = useActions()
  const title = p.kind === 'operation' ? operations[p.input.op]
    : card.status === 'confirmed' && p.kind === 'extract' ? '片段导出' : actionName[p.kind]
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
        <b>{title}</b>
        <Pill tone={card.status === 'pending' ? 'warn' : card.status === 'confirmed' ? 'good' : 'neutral'}>
          {{ pending: '待确认', confirmed: '已执行', ignored: '已忽略' }[card.status]}
        </Pill>
      </header>
      {recordingId !== undefined && <small>录像 #{recordingId}</small>}
      {p.kind === 'operation' && <OperationDetails input={p.input} />}
      {card.execution?.message && <p className="execution-result">{card.execution.message}</p>}
      {card.execution?.paths?.map(({ job, file }) => <div className="execution-file" key={job}>
        <small>#{job} · {links.jobStatus(job) || '待刷新'}</small>
        <code>{file}</code>
        <button className="sm" disabled={!links.jobReady(job)} onClick={() => void act(() => media('aiReveal', { kind: 'extract', id: job }))}>打开所在目录</button>
      </div>)}
      {card.execution?.drafts?.map((id) => <button className="sm" key={id} onClick={() => links.publish(id)}>去发布页 · 草稿 #{id}</button>)}
      {p.kind === 'highlights' && <p>{p.input.highlights.map((h) => h.title).join('、')}</p>}
      {p.kind === 'batch_manage' && (
        <>
          <p>
            {actionLabels[p.input.action.type]} · {card.batchPreview?.total ?? p.input.recordingIds.length}{' '}
            条录像
          </p>
          <small>
            {card.batchPreview?.recordings
              .slice(0, 10)
              .map((r) => '#' + r.id + ' ' + r.title)
              .join('、')}
          </small>
          {p.input.action.type === 'metadata' && (
            <small>
              {[
                p.input.action.streamerName && '主播 → ' + p.input.action.streamerName,
                p.input.action.category && '分类 → ' + p.input.action.category,
                p.input.action.tags &&
                  { append: '追加标签', replace: '覆盖标签', remove: '移除标签' }[p.input.action.tags.mode] +
                    ' ' +
                    p.input.action.tags.values.join('、'),
                p.input.action.addTags?.length && '追加 ' + p.input.action.addTags.join('、'),
                p.input.action.removeTags?.length && '移除 ' + p.input.action.removeTags.join('、'),
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
          )}
          {p.input.action.type === 'asr' && (
            <small>
              {p.input.action.engine ?? '默认语音引擎'} ·{' '}
              {p.input.action.force ? '重跑已有字幕' : '跳过已有字幕'}
            </small>
          )}
          {p.input.action.type === 'backup' && <small>目标极空间目录 #{p.input.action.directoryId}</small>}
          {p.input.action.type === 'delete' && (
            <p className="form-error">
              {p.input.action.mode === 'records'
                ? '移除录像记录与字幕。原始文件保留。'
                : '本地副本进入 Windows 回收站，极空间副本直接删除。'}
              {card.batchPreview &&
                ' 涉及 ' + card.batchPreview.local + ' 份本地、' + card.batchPreview.zspace + ' 份远端副本。'}
            </p>
          )}
        </>
      )}
      {p.kind === 'dedupe_cleanup' && (
        <>
          <p className="form-error">极空间副本将直接删除。本地副本移入回收站。</p>
          {card.dedupePreview?.map((group) => (
            <div className="duplicate-copy" key={group.keep.id}>
              <div>
                <b>
                  保留 · {group.keep.directory} / {group.keep.file}
                </b>
                {group.remove.map((r) => (
                  <small key={r.id}>
                    清理 · {r.directory} / {r.file}
                  </small>
                ))}
                <small>预计移出 {sizeLabel(group.bytes)}</small>
              </div>
            </div>
          ))}
        </>
      )}
      {card.result && <ResultSummary result={card.result} />}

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
      {p.kind === 'extract' && p.input.directory && <code>{p.input.directory}</code>}
      {p.kind === 'pull' && <p>将原片拉回本地缓存。</p>}
      {p.kind === 'publish' &&
        p.input.drafts.map((d) => (
          <section key={d.platform}>
            <b>
              {platforms[d.platform]} · {d.title}
            </b>
            <p>{d.description}</p>
            <small>{[...d.tags, ...(d.topics ?? []).map((topic) => '#' + topic)].join(' · ')}</small>
            <button
              onClick={() => copy([d.title, d.description, [...d.tags, ...(d.topics ?? [])].map((t) => '#' + t).join(' ')].join('\n'))}
            >
              复制文案
            </button>
          </section>
        ))}
      {!!card.jobs.length && !card.execution?.paths && <small>{card.jobs.map((n) => '#' + n + ' ' + (links.jobStatus(n) || '待刷新')).join(' · ')}</small>}
      <div className="buttons">
        {card.status === 'pending' ? (
          <>
            <button className={risk ? 'danger' : 'primary'} onClick={() => decide(card, true)}>
              {confirmation[p.kind]}
            </button>
            <button onClick={() => decide(card, false)}>忽略</button>
          </>
        ) : (
          card.jobs.length > 0 && (
            <button className="sm" onClick={links.tasks}>
              查看 {card.jobs.length} 项任务
            </button>
          )
        )}
        {recordingId !== undefined && (
          <button
            onClick={() => links.clip(recordingId, p.kind === 'extract' ? p.input.ranges[0].startMs : 0)}
          >
            查看录像
          </button>
        )}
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
function ExecutionMode() {
  const [mode, set] = useState<AiSettings['executionMode']>('confirm')
  const { act, busy } = useActions()
  useEffect(() => {
    let live = true
    void act(async () => {
      const next = await media('aiSettings', undefined)
      if (live) set(next.executionMode)
    })
    return () => { live = false }
  }, [])
  return <div className="ai-mode">
    <small>执行模式</small>
    <Segments label="执行模式" value={mode}
      change={(next) => { if (!busy) void act(async () => { await media('aiMode', next); set(next) }) }}
      choices={[['confirm', '确认后执行'], ['direct', '直接执行']]} />
    <small>{mode === 'direct' ? '常规操作直接执行，物理删除与冷释放仍需确认' : '执行前会显示操作草案'}</small>
  </div>
}
export function AgentPage(links: Links & {
  selection: RecordingSelection[]
  clearSelection: () => void
  openAuth: () => void
  initialDraft?: string
  consumeDraft: () => void
}) {
  const modelCatalog = useModelCatalog()
  const [rows, setRows] = useState<SessionRow[]>([]),
    [id, select] = useState(''),
    [view, show] = useState<SessionView>(),
    [text, setText] = useState(links.initialDraft ?? ''),
    [sending, setSending] = useState('')
  const [drafts, setDrafts] = useState<Card[]>(),
    { act, setNotice } = useActions()
  const bottom = useRef<HTMLDivElement>(null),
    follow = useRef(true)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!links.initialDraft) return
    setText(links.initialDraft)
    input.current?.focus()
    links.consumeDraft()
  }, [links.initialDraft])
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
        await media('aiSend', {
          id: target,
          text: msg,
          recordingIds: links.selection.slice(0, 500).map((r) => r.id),
        })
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
          <ModelPicker role="chat" label="对话模型" {...modelCatalog} onOpenAuth={links.openAuth} />
          <ExecutionMode />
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
        {!drafts && links.selection.length > 0 && (
          <div className="ai-selection">
            <b>已附带 {Math.min(500, links.selection.length)} 条录像</b>
            <small>
              {links.selection
                .slice(0, 5)
                .map((r) => '#' + r.id + ' ' + r.title)
                .join(' · ')}
              {links.selection.length > 5 ? ' …' : ''}
            </small>
            <div className="buttons">
              {['帮我按标题整理主播和分类', '检查并清理重复副本', '筛选未转写录像批量转写'].map((text) => (
                <button key={text} onClick={() => setText(text)}>
                  {text}
                </button>
              ))}
              <button onClick={links.clearSelection}>移除已选上下文</button>
            </div>
          </div>
        )}
        {!drafts && (
          <form
            className="ai-input"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) send()
            }}
          >
            <textarea
              ref={input}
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
