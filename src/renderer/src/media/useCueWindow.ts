import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

export function offsetIndex(offsets: number[], top: number) {
  let lower = 0, upper = offsets.length - 1
  while (lower + 1 < upper) {
    const middle = (lower + upper) >>> 1
    if (offsets[middle] <= top) lower = middle
    else upper = middle
  }
  return lower
}

export function useCueWindow(rows: { id: number }[]) {
  const scroller = useRef<HTMLDivElement>(null)
  const heights = useRef(new Map<number, number>())
  const observer = useRef<ResizeObserver>(null)
  const [measurement, remeasure] = useState(0)
  const [viewport, setViewport] = useState({ top: 0, height: 450 })
  const offsets = useMemo(() => {
    const result = [0]
    for (const row of rows) result.push(result.at(-1)! + (heights.current.get(row.id) ?? 44))
    return result
  }, [rows, measurement])
  const layout = useRef(offsets)
  const anchor = useRef<{ index: number; delta: number } | undefined>(undefined)
  const sync = useCallback(() => {
    const box = scroller.current
    if (box) setViewport((state) => state.top === box.scrollTop && state.height === box.clientHeight
      ? state : { top: box.scrollTop, height: box.clientHeight })
  }, [])
  const track = useCallback((row: HTMLDivElement | null) => {
    if (!row || !observer.current) return
    const reader = observer.current
    reader.observe(row)
    return () => reader.unobserve(row)
  }, [])
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    let width = box.clientWidth
    observer.current = new ResizeObserver((entries) => {
      const index = offsetIndex(layout.current, box.scrollTop)
      let changed = false
      if (box.clientWidth && width !== box.clientWidth) {
        width = box.clientWidth
        heights.current.clear()
        changed = true
      }
      for (const { target } of entries) {
        if (target === box) continue
        const el = target as HTMLElement
        const id = Number(el.dataset.cueId), height = el.offsetHeight
        if (height > 0 && height !== heights.current.get(id)) {
          heights.current.set(id, height)
          changed = true
        }
      }
      if (changed) {
        anchor.current ??= { index, delta: box.scrollTop - layout.current[index] }
        remeasure((n) => n + 1)
      }
      sync()
    })
    observer.current.observe(box)
    box.querySelectorAll('[data-cue-id]').forEach((row) => observer.current?.observe(row))
    sync()
    return () => { observer.current?.disconnect(); observer.current = null }
  }, [])
  useLayoutEffect(() => {
    layout.current = offsets
    if (anchor.current && scroller.current) {
      const { index, delta } = anchor.current
      scroller.current.scrollTop = (offsets[index] ?? 0) + delta
      anchor.current = undefined
      sync()
    }
  }, [offsets])
  const jump = (index: number, center = true) => {
    const box = scroller.current
    if (!box || index < 0 || index >= rows.length) return
    if (center || offsets[index] < box.scrollTop || offsets[index + 1] > box.scrollTop + box.clientHeight) {
      anchor.current = undefined
      box.scrollTop = Math.max(0, offsets[index] - (center ? box.clientHeight / 3 : 0))
      sync()
    }
  }
  return {
    scroller, offsets, jump, sync,
    start: Math.max(0, offsetIndex(offsets, viewport.top) - 8),
    end: Math.min(rows.length, offsetIndex(offsets, viewport.top + viewport.height) + 9),
    track,
  }
}
