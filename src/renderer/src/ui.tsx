import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react'
import { platforms } from '../../shared/platforms'
import type { Platform } from '../../shared/ipc/publish'
export type Tone = 'neutral' | 'info' | 'good' | 'warn' | 'bad'
export function Pill({ children, tone = 'neutral' }: { children: ReactNode; tone?: Tone }) {
  return <span className={'pill ' + tone}>{children}</span>
}
export function PlatformBadge({ platform }: { platform: Platform }) {
  return (
    <span className={'platform-badge ' + platform}>
      <i />
      {platforms[platform]}
    </span>
  )
}
export function Segments<T extends string>({
  choices,
  value,
  change,
  label,
}: {
  choices: readonly (readonly [T, ReactNode])[]
  value: T
  change: (v: T) => void
  label: string
}) {
  return (
    <div className="segments" role="group" aria-label={label}>
      {choices.map(([k, title]) => (
        <button type="button" key={k} aria-pressed={value === k} onClick={() => change(k)}>
          {title}
        </button>
      ))}
    </div>
  )
}
export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-icon">{icon}</span>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
    </div>
  )
}
export function PageActions({ children }: { children: ReactNode }) {
  return <div className="page-actions">{children}</div>
}
export function FilterDetails({ count, clear, children }: { count: number; clear: () => void; children: ReactNode }) {
  return <details className="filter-details">
    <summary>更多筛选{count > 0 && <span className="count">{count}</span>}</summary>
    <div className="filter-details-fields">{children}{count > 0 && <button type="button" onClick={clear}>清除筛选</button>}</div>
  </details>
}
export function MoreActions({ label = '更多', children }: { label?: string; children: ReactNode }) {
  const id = useId(), menu = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return <>
    <button ref={button} type="button" className="menu-trigger" popoverTarget={id} aria-expanded={open} aria-controls={id}
      onClick={() => {
        const anchor = button.current!.getBoundingClientRect(), panel = menu.current!
        panel.style.setProperty('--menu-top', anchor.bottom + 5 + 'px')
        panel.style.setProperty('--menu-right', Math.max(10, innerWidth - anchor.right) + 'px')
      }}>{label}</button>
    <div id={id} ref={menu} popover="auto" className="actions-menu" aria-label={label}
      onToggle={(event) => {
        const visible = event.currentTarget.matches(':popover-open')
        setOpen(visible)
        if (visible) event.currentTarget.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { menu.current?.hidePopover(); button.current?.focus(); return }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        if (!items.length) return
        event.preventDefault()
        const at = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
          (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        items[next]?.focus()
      }}
      onClickCapture={(event) => {
        if ((event.target as HTMLElement).closest('button:not(:disabled)')) {
          menu.current?.hidePopover()
          button.current?.focus()
        }
      }}>{children}</div>
  </>
}
export function Drawer({
  title,
  close,
  children,
  wide = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={wide ? 'drawer drawer-wide' : 'drawer'}
      aria-label={title}
      onCancel={(event) => { event.preventDefault(); close() }}
      onClick={(e) => {
        if (e.target === ref.current && e.clientX < ref.current.getBoundingClientRect().left) close()
      }}
    >
      <header>
        <h2>{title}</h2>
        <button className="icon ghost" aria-label="关闭面板" onClick={close}>
          <X size={17} />
        </button>
      </header>
      <div className="drawer-body">{children}</div>
    </dialog>
  )
}
type Toast = { id: number; text: string; tone: 'good' | 'bad' | 'info' }
let nextId = 0
export function notify(text: string, tone: Toast['tone'] = 'info') {
  if (text)
    window.dispatchEvent(new CustomEvent<Toast>('lcut-toast', { detail: { id: ++nextId, text, tone } }))
}
function ToastItem({ item, remove }: { item: Toast; remove: (id: number) => void }) {
  useEffect(() => {
    const t = setTimeout(() => remove(item.id), item.tone === 'bad' ? 8500 : 4200)
    return () => clearTimeout(t)
  }, [item, remove])
  const Icon = item.tone === 'good' ? CheckCircle2 : item.tone === 'bad' ? AlertCircle : Info
  return (
    <div className={'toast ' + item.tone} role={item.tone === 'bad' ? 'alert' : 'status'}>
      <Icon size={18} />
      <span>{item.text}</span>
      <button className="icon ghost" aria-label="关闭通知" onClick={() => remove(item.id)}>
        <X size={14} />
      </button>
    </div>
  )
}
export function Toasts() {
  const [items, set] = useState<Toast[]>([])
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const listener = (e: Event) => set((prev) => [...prev.slice(-3), (e as CustomEvent<Toast>).detail])
    window.addEventListener('lcut-toast', listener)
    return () => window.removeEventListener('lcut-toast', listener)
  }, [])
  useLayoutEffect(() => {
    if (items.length) ref.current?.showPopover()
    else ref.current?.hidePopover()
  }, [items])
  const remove = useCallback((id: number) => set((prev) => prev.filter((t) => t.id !== id)), [])
  return (
    <div popover="manual" className="toasts" ref={ref}>
      {items.map((item) => (
        <ToastItem key={item.id} item={item} remove={remove} />
      ))}
    </div>
  )
}
