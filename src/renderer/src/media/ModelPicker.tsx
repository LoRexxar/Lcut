import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Catalog } from '../../../shared/ipc/agent'
import { notify } from '../ui'
import { media, useActions } from './common'
import { audioEmptyMessage, readyModels } from './modelChoices'

export function AudioModelHelp({ catalog, onOpenAuth, onCustomAudio }: {
  catalog: Catalog; onOpenAuth?: () => void; onCustomAudio?: () => void
}) {
  return <div className="media-stack">
    <p role="status">{audioEmptyMessage(catalog)}</p>
    <div className="buttons">
      {onCustomAudio && <button type="button" className="sm" onClick={onCustomAudio}>独立配置语音大模型</button>}
      {onOpenAuth && <button type="button" className="sm" onClick={onOpenAuth}>前往设置授权</button>}
    </div>
  </div>
}

export function useModelCatalog() {
  const [catalog, set] = useState<Catalog>()
  const reload = useCallback(async () => set(await media('aiCatalog', undefined)), [])
  useEffect(() => {
    void reload().catch((e) => notify(String(e), 'bad'))
  }, [reload])
  return { catalog, reload }
}

export function ModelPicker({
  role,
  label,
  catalog,
  reload,
  onOpenAuth,
  onCustomAudio,
}: {
  role: keyof Catalog['selection']
  label: string
  catalog: Catalog | undefined
  reload: () => Promise<void>
  onOpenAuth?: () => void
  onCustomAudio?: () => void
}) {
  const [open, toggle] = useState(false),
    [query, search] = useState('')
  const { act, busy } = useActions()
  const panelId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) toggle(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        toggle(false)
        trigger.current?.focus()
      }
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', escape)
    }
  }, [open])
  const selected = catalog?.selection[role]
  const available = useMemo(() => readyModels(catalog?.models ?? [], role), [catalog?.models, role])
  const term = query.trim().toLowerCase()
  const choices = open ? available.filter((m) => (m.provider + ' ' + m.name + ' ' + m.id).toLowerCase().includes(term)) : []
  const active = catalog?.models.find((m) => m.provider === selected?.provider && m.id === selected.id)
  const unavailable = Boolean(selected && (!active?.ready || (role === 'audio' && !active.audio)))
  const choose = (model: Catalog['selection']['chat'], thinking?: Catalog['thinking']) =>
    act(async () => {
      await media('aiChoose', { role, model, thinking })
      await reload()
      toggle(false)
      if (!thinking) trigger.current?.focus()
    })
  return (
    <div className="pi-picker" ref={root}>
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          toggle(!open)
          if (!open) {
            search('')
            void act(reload)
          }
        }}
      >
        {label} ·{' '}
        {unavailable ? (role === 'audio' ? '所选音频模型不可用，请重新选择' : '当前所选模型不可用') : selected?.id ||
          (role === 'background' ? '跟随主模型' : role === 'chat' ? '自动选择已就绪模型' : '选择模型')}{' '}
        ▾
      </button>
      {role === 'chat' && selected && active?.ready && active.reasoning && (
        <select
          aria-label="思考强度"
          value={catalog?.thinking}
          onChange={(e) => void choose(selected, e.target.value as Catalog['thinking'])}
        >
          {['off', 'low', 'medium', 'high'].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      )}
      {open && (
        <div className="pi-options" id={panelId}>
          <input
            aria-label="查找模型"
            placeholder="搜索模型或提供商"
            autoFocus
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }}
          />
          <div className="pi-results">
            {selected && <button type="button" disabled={busy} onClick={() => void choose(null)}>
              {role === 'background' ? '跟随主模型' : '清除选择'}
            </button>}
            {choices.map((m, i) => (
              <div key={m.provider + '|' + m.id}>
                {(i === 0 || choices[i - 1].provider !== m.provider) && (
                  <small className="pi-group">{m.provider}</small>
                )}
                <button
                  type="button"
                  disabled={busy}
                  title={m.id}
                  onClick={() => void choose({ provider: m.provider, id: m.id })}
                >
                  {m.name}
                </button>
              </div>
            ))}
          </div>
          {!choices.length && <div className="pi-empty">
            {role === 'audio' && catalog && !available.length
              ? <AudioModelHelp catalog={catalog} onOpenAuth={onOpenAuth} onCustomAudio={onCustomAudio} />
              : <p role="status">{!catalog
              ? busy ? '正在读取模型目录…' : '暂时无法读取模型目录，请重新打开重试'
              : available.length ? '没有匹配的已授权模型' : '暂无已授权的可选模型，请先在设置中配置提供商授权'}</p>}
            {role !== 'audio' && catalog && !available.length && onOpenAuth && (
              <button type="button" className="sm primary" onClick={onOpenAuth}>前往设置授权</button>
            )}
          </div>}
        </div>
      )}
    </div>
  )
}
