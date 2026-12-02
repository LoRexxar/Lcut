import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Star } from 'lucide-react'
import type { Cue } from '../../../shared/ipc/media'
import type { Interval } from '../../../shared/ipc/clips'
import { preciseTime } from './ClipPlayer'

export function cueRange(cues: Cue[]): Interval {
  let startMs = Infinity, endMs = 0
  for (const cue of cues) {
    startMs = Math.min(startMs, cue.startMs)
    endMs = Math.max(endMs, cue.endMs)
  }
  return { startMs, endMs, title: cues.map((c) => c.text).join(' ').trim().slice(0, 160) || '字幕片段' }
}

export function Transcript({
  cues,
  now,
  seek,
  select,
  favorite,
  exportOne,
  apply,
  busy,
}: {
  cues: Cue[]
  now: number
  seek: (ms: number) => void
  select: (c: Cue, edge: 'startMs' | 'endMs') => void
  favorite: (range: Interval) => void
  exportOne: (range: Interval) => void
  apply: (range: Interval) => void
  busy: boolean
}) {
  let lo = 0,
    hi = cues.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (cues[mid].startMs <= now) lo = mid + 1
    else hi = mid
  }
  const active = lo && now < cues[lo - 1].endMs ? lo - 1 : -1
  const [page, setPage] = useState(0),
    list = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState(new Set<number>())
  const anchor = useRef<number>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; range: Interval }>()
  const menuRef = useRef<HTMLDivElement>(null)
  const picked = cues.filter((c) => selected.has(c.id))
  const range = picked.length ? cueRange(picked) : null
  const clear = () => {
    setSelected(new Set())
    anchor.current = null
  }
  function toggle(index: number, checked: boolean, shift: boolean) {
    const origin = shift ? anchor.current ?? index : index
    const next = new Set(selected)
    for (const cue of cues.slice(Math.min(origin, index), Math.max(origin, index) + 1)) {
      if (checked || shift) next.add(cue.id)
      else next.delete(cue.id)
    }
    anchor.current = index
    setSelected(next)
  }
  useEffect(() => {
    if (!menu) return
    const closeOutside = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(undefined)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(undefined) }
    window.addEventListener('pointerdown', closeOutside)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', closeOutside)
      window.removeEventListener('keydown', escape)
    }
  }, [menu])
  useEffect(() => {
    if (active >= 0 && !selected.size) setPage(Math.floor(active / 60))
  }, [active])
  useEffect(() => {
    const box = list.current,
      row = box?.querySelector<HTMLElement>('[aria-current=true]')
    if (box && row && !selected.size)
      box.scrollTop +=
        row.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3
  }, [page, active])
  return (
    <section className="panel clip-cues">
      <header>
        <span>按时间排列</span>
        <small>{cues.length} 句</small>
      </header>
      {range && <div className="cue-selection">
        <small title={range.title}>已选 {picked.length} 句 · {preciseTime(range.startMs)} — {preciseTime(range.endMs)}（{((range.endMs - range.startMs) / 1000).toFixed(1)} 秒）</small>
        <div className="buttons">
          <button className="sm" disabled={busy} onClick={() => favorite(range)}>收藏所选片段</button>
          <button className="sm" disabled={busy} onClick={() => exportOne(range)}>直接导出所选</button>
          <button className="sm" onClick={() => apply(range)}>设为剪辑区间</button>
          <button className="sm ghost" onClick={clear}>清空</button>
        </div>
      </div>}
      <div ref={list} className="clip-cue-scroll">
        {cues.slice(page * 60, page * 60 + 60).map((c, i) => (
          <div className="clip-cue" key={c.id} aria-current={page * 60 + i === active} data-selected={selected.has(c.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({
                x: Math.max(8, Math.min(e.clientX, window.innerWidth - 194)),
                y: Math.max(8, Math.min(e.clientY, window.innerHeight - 168)),
                range: selected.has(c.id) && range ? range : cueRange([c]),
              })
            }}>
            <input type="checkbox" aria-label={'选择字幕 ' + (page * 60 + i + 1)}
              checked={selected.has(c.id)}
              onChange={(e) => toggle(page * 60 + i, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey)}
            />
            <button className="cue-jump" onClick={() => seek(c.startMs)}>
              <time>{preciseTime(c.startMs)}</time>
              {c.text}
            </button>
            <button className="sm icon ghost cue-favorite" title="收藏此句" aria-label="收藏此句" disabled={busy} onClick={() => favorite(cueRange([c]))}><Star size={14} /></button>
            <div className="buttons">
              <button onClick={() => select(c, 'startMs')} title="从此句开始">
                起
              </button>
              <button onClick={() => select(c, 'endMs')} title="至此句结束">
                止
              </button>
            </div>
          </div>
        ))}
        {!cues.length && <p>此录像暂无字幕，可在录像库导入或转写。</p>}
      </div>
      {cues.length > 60 && (
        <div className="buttons">
          <button disabled={!page} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          {page + 1} / {Math.ceil(cues.length / 60)}
          <button disabled={(page + 1) * 60 >= cues.length} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      )}
      {menu && createPortal(
        <div className="cue-menu" role="menu" ref={menuRef} style={{ left: menu.x, top: menu.y }}>
          {([
            ['收藏该片段', () => favorite(menu.range)],
            ['直接导出该片段', () => exportOne(menu.range)],
            ['设为剪辑起止区间', () => apply(menu.range)],
            ['取消选择', clear],
          ] as const).map(([label, action], i) =>
            <button key={label} autoFocus={i === 0} role="menuitem" disabled={busy && i < 2} onClick={() => {
              action()
              setMenu(undefined)
            }}>{label}</button>)}
        </div>, document.body,
      )}
    </section>
  )
}
