import { useEffect, useState } from 'react'
import type { Directory, Params, SearchHit } from '../../../shared/ipc/media'
import { media, time, useActions } from './common'

function highlight(text: string, terms: string[]) {
  const words = new Set(terms.map((t) => t.toLocaleLowerCase()))
  if (![...words].some((word) => text.toLocaleLowerCase().includes(word))) return <mark>{text}</mark>
  const escaped = Array.from(words)
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return text
    .split(new RegExp('(' + escaped.join('|') + ')', 'ig'))
    .map((part, i) => (words.has(part.toLocaleLowerCase()) ? <mark key={i}>{part}</mark> : part))
}
export function SearchPage({ viewClip }: { viewClip: (id: number, ms: number) => void }) {
  const [dirs, setDirs] = useState<Pick<Directory, 'id' | 'name'>[]>([]),
    [q, set] = useState<Params<'search'>>({ query: '', mode: 'hybrid' }),
    [from, start] = useState(''),
    [to, end] = useState('')
  const [hits, show] = useState<SearchHit[]>(),
    { busy, act, notice, setNotice } = useActions()
  useEffect(() => {
    void Promise.all([media('directories', undefined), media('nasDirs', undefined)]).then(
      ([l, n]) => setDirs([...l, ...n]),
      (e) => setNotice(String(e)),
    )
  }, [])
  return (
    <div className="media-stack">
      <form
        className="panel media-box media-form search-form"
        onSubmit={(e) => {
          e.preventDefault()
          void act(async () => {
            const a = from ? new Date(from + 'T00:00:00') : undefined,
              b = to ? new Date(to + 'T00:00:00') : undefined
            if (b) b.setDate(b.getDate() + 1)
            if (a && b && a >= b) throw new Error('日期范围无效')
            show(await media('search', { ...q, from: a?.getTime(), until: b?.getTime() }))
          })
        }}
      >
        <label>
          搜索字幕
          <input
            required
            value={q.query}
            placeholder="输入台词、关键词或话题"
            onChange={(e) => set({ ...q, query: e.target.value })}
          />
        </label>
        <label>
          检索模式
          <select value={q.mode} onChange={(e) => set({ ...q, mode: e.target.value as typeof q.mode })}>
            <option value="hybrid">混合检索</option>
            <option value="keyword">仅关键词</option>
            <option value="semantic">语义检索</option>
          </select>
        </label>
        <button className="primary" disabled={busy}>
          搜索
        </button>
        <details className="search-filters">
          <summary>筛选条件</summary>
          <div>
            {' '}
            <label>
              目录
              <select
                value={q.directoryId ?? ''}
                onChange={(e) => set({ ...q, directoryId: Number(e.target.value) || undefined })}
              >
                <option value="">所有目录</option>
                {dirs.map((d) => (
                  <option value={d.id} key={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              主播
              <input value={q.streamer ?? ''} onChange={(e) => set({ ...q, streamer: e.target.value })} />
            </label>
            <label>
              录像起始日期
              <input type="date" value={from} onChange={(e) => start(e.target.value)} />
            </label>
            <label>
              录像结束日期
              <input type="date" value={to} onChange={(e) => end(e.target.value)} />
            </label>
          </div>
        </details>
      </form>
      {notice && <p role="alert">{notice}</p>}
      {hits && <h2>命中 {hits.length} 个片段</h2>}
      {hits?.map((h) => (
        <article className="panel media-box search-hit" key={h.cue.id}>
          <div className="media-row">
            <b>{h.title}</b>
            <small>
              {h.syncStatus === 'nas_only' ? '仅在极空间' : h.online ? '原片在线' : '原片离线'} ·{' '}
              {h.sources.join(' + ')}
            </small>
          </div>
          <p>
            <time>{time(h.cue.startMs)}</time> {highlight(h.cue.text, h.terms)}
          </p>
          <details>
            <summary>前后字幕</summary>
            {h.context.map((c) => (
              <div key={c.id}>
                <time>{time(c.startMs)}</time> {c.text}
              </div>
            ))}
          </details>
          <button onClick={() => viewClip(h.recordingId, h.cue.startMs)}>查看与提取</button>
          {h.syncStatus === 'nas_only' && (
            <button
              onClick={() =>
                void act(async () => setNotice('拉取任务 #' + (await media('pull', h.recordingId))))
              }
            >
              拉取到本地缓存
            </button>
          )}
        </article>
      ))}
    </div>
  )
}
