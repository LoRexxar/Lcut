import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ScanLine, Star } from 'lucide-react'
import type { Cue } from '../../../shared/ipc/media'
import { activeDuration, segmentsOf, type Segment, type Interval } from '../../../shared/ipc/clips'
import { preciseTime } from './ClipPlayer'
import { waveRangeLabel } from './Waveform'
import type { WaveRange } from './waveRange'
import { useCueWindow } from './useCueWindow'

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
  waveRange,
  clearWaveRange, preselect, play,
  now,
  seek,
  select,
  favorite,
  exportOne,
  manage,
  apply,
  busy,
}: {
  cues: Cue[]
  waveRange: WaveRange | null
  preselect?: Interval
  play: (range: Interval) => void
  clearWaveRange: () => void
  now: number
  seek: (ms: number) => void
  select: (c: Cue, edge: 'startMs' | 'endMs') => void
  favorite: (range: Interval) => void
  exportOne: (range: Interval) => void
  manage: (range: Interval) => void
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
  const windowed = useCueWindow(cues)
  const [follow, setFollow] = useState(true)
  const [selected, setSelected] = useState(new Set<number>())
  const anchor = useRef<number>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; range: Interval }>()
  const menuRef = useRef<HTMLDivElement>(null)
  const picked = useMemo(() => cues.filter((c) => selected.has(c.id)), [cues, selected])
  const range = useMemo(() => {
    if (!picked.length) return null
    const segments: Segment[] = []
    let contiguous = false
    for (const cue of cues) {
      if (!selected.has(cue.id)) { contiguous = false; continue }
      const last = segments.at(-1)
      if (last && (contiguous || cue.startMs < last.endMs)) last.endMs = Math.max(last.endMs, cue.endMs)
      else segments.push({ startMs: cue.startMs, endMs: cue.endMs })
      contiguous = true
    }
    return { ...cueRange(picked), segments }
  }, [cues, selected, picked])
  const applied = useRef<Interval>(undefined)
  useEffect(() => {
    if (!preselect || !cues.length || preselect === applied.current) return
    applied.current = preselect
    const parts = segmentsOf(preselect)
    const matches = cues.filter((c) => parts.some((s) => c.endMs > s.startMs && c.startMs < s.endMs))
    setSelected(new Set(matches.map((c) => c.id)))
    if (matches.length) {
      const index = cues.indexOf(matches[0])
      setFollow(false)
      windowed.jump(index)
    }
  }, [preselect, cues])
  const interval = useMemo(() => waveRange && {
    ...waveRange,
    title: cues.length ? cueRange(cues).title : '波形片段',
  }, [cues, waveRange])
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
    if (!waveRange && follow && !selected.size) windowed.jump(active, false)
  }, [active, waveRange, follow, selected.size])
  return (
    <section className="panel clip-cues">
      {interval ? <div className="cue-selection wave-cue-selection">
        <div className="wave-cue-title" role="status">
          <ScanLine size={14} aria-hidden="true" />
          <b>波形框选</b><time>{waveRangeLabel(interval)}</time><small>共 {cues.length} 句</small>
        </div>
        <div className="buttons">
          <button className="sm" onClick={() => apply(interval)}>设为剪辑区间</button>
          <button className="sm" disabled={busy} onClick={() => favorite(interval)}>收藏此区间</button>
          <button className="sm" disabled={busy} onClick={() => exportOne(interval)}>直接导出</button>
          <button className="sm" disabled={busy} onClick={() => manage(interval)}>存为待编辑</button>
          <button className="sm ghost" onClick={clearWaveRange}>显示全部字幕</button>
        </div>
      </div> : <header>
        <span>按时间排列</span>
        <div className="buttons"><small>{cues.length} 句</small>
          {cues.length > 0 && <button className="sm ghost" onClick={() => {
            setFollow(true)
            windowed.jump(active >= 0 ? active : Math.max(0, lo - 1))
          }}>{follow ? '当前句' : '回到当前句'}</button>}
        </div>
      </header>}
      {range && <div className="cue-selection">
        <small title={range.title}>已选 {picked.length} 句 · 共 {range.segments.length} 段 · 有效时长 {(activeDuration(range) / 1000).toFixed(1)} 秒{range.segments.length > 12 && "（单个片段最多支持 12 段）"}</small>
        <div className="buttons">
          <button className="sm" onClick={() => play(range)}>播放所选</button>
          <button className="sm" disabled={busy || range.segments.length > 12} onClick={() => favorite(range)}>收藏所选片段</button>
          <button className="sm" disabled={busy || range.segments.length > 12} onClick={() => exportOne(range)}>直接导出所选</button>
          <button className="sm" disabled={busy || range.segments.length > 12} onClick={() => manage(range)}>存为待编辑</button>
          <button className="sm" disabled={range.segments.length > 12} onClick={() => apply(range)}>设为剪辑区间</button>
          <button className="sm ghost" onClick={clear}>清空</button>
        </div>
      </div>}
      <div ref={windowed.scroller} className="clip-cue-scroll" tabIndex={0}
        onScroll={windowed.sync} onWheel={() => setFollow(false)} onTouchMove={() => setFollow(false)}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) setFollow(false)
        }}
        onKeyDown={(event) => {
          if (['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(event.key)) setFollow(false)
        }}>
        <div className="clip-cue-window" style={{ height: windowed.offsets.at(-1) }}>
        {cues.slice(windowed.start, windowed.end).map((c, i) => {
          const index = windowed.start + i
          return <div ref={windowed.track} data-cue-id={c.id} className="clip-cue" key={c.id} aria-current={index === active}
            style={{ top: windowed.offsets[index] }} data-selected={selected.has(c.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({
                x: Math.max(8, Math.min(e.clientX, window.innerWidth - 194)),
                y: Math.max(8, Math.min(e.clientY, window.innerHeight - 168)),
                range: selected.has(c.id) && range ? range : cueRange([c]),
              })
            }}>
            <input type="checkbox" aria-label={'选择字幕 ' + (index + 1)}
              checked={selected.has(c.id)}
              onChange={(e) => toggle(index, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey)}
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
        })}
        </div>
        {!cues.length && <p>{waveRange ? '该框选区间内暂无字幕' : '此录像暂无字幕，可在录像库导入或转写。'}</p>}
      </div>
      {menu && createPortal(
        <div className="cue-menu" role="menu" ref={menuRef} style={{ left: menu.x, top: menu.y }}>
          {([
            ['收藏该片段', () => favorite(menu.range)],
            ['直接导出该片段', () => exportOne(menu.range)],
            ['存为待编辑片段', () => manage(menu.range)],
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
