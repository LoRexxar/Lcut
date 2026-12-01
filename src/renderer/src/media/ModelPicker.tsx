import { useState, useEffect, useRef } from 'react'
import type { Catalog, ProviderLogin } from '../../../shared/ipc/agent'
import { media, useActions } from './common'

export function ModelPicker({
  role,
  label,
  onChoose,
}: {
  role: keyof Catalog['selection']
  label: string
  onChoose?: () => void
}) {
  const [catalog, set] = useState<Catalog>(),
    [open, toggle] = useState(false),
    [query, search] = useState('')
  const { act, busy } = useActions()
  const load = async () => set(await media('aiCatalog', undefined))
  useEffect(() => {
    void act(load)
  }, [])
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) toggle(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        toggle(false)
        root.current?.querySelector('button')?.focus()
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
  const choices = (open ? (catalog?.models ?? []) : [])
    .filter(
      (m) =>
        (role === 'audio' ? m.audio : !(m.provider === 'openai' && m.id === 'gpt-audio')) &&
        (m.provider + ' ' + m.name + ' ' + m.id).toLowerCase().includes(query.toLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(b.ready) - Number(a.ready) ||
        a.provider.localeCompare(b.provider) ||
        a.name.localeCompare(b.name),
    )
  const active = catalog?.models.find((m) => m.provider === selected?.provider && m.id === selected.id)
  const choose = (model: Catalog['selection']['chat'], thinking?: Catalog['thinking']) =>
    act(async () => {
      await media('aiChoose', { role, model, thinking })
      await load()
      onChoose?.()
      toggle(false)
    })
  return (
    <div className="pi-picker" ref={root}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          toggle(!open)
          if (!open) void act(load)
        }}
      >
        {label} ·{' '}
        {selected?.id ||
          (role === 'background' ? '跟随主模型' : role === 'chat' ? '自动选择已就绪模型' : '选择模型')}{' '}
        ▾
      </button>
      {role === 'chat' && active?.reasoning && (
        <select
          aria-label="思考强度"
          value={catalog?.thinking}
          onChange={(e) => void choose(selected!, e.target.value as Catalog['thinking'])}
        >
          {['off', 'low', 'medium', 'high'].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      )}
      {open && (
        <div className="pi-options">
          <input
            aria-label="查找模型"
            placeholder="搜索模型或提供商"
            autoFocus
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <div className="pi-results">
            <button type="button" onClick={() => void choose(null)}>
              {role === 'background' ? '跟随主模型' : '清除选择'}
            </button>
            {choices.map((m, i) => (
              <div key={m.provider + '|' + m.id}>
                {(i === 0 || choices[i - 1].provider !== m.provider || choices[i - 1].ready !== m.ready) && (
                  <small>
                    {m.ready ? '已就绪' : '待授权'} · {m.provider}
                  </small>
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
            {!choices.length && <small>没有匹配的模型</small>}
          </div>
        </div>
      )}
    </div>
  )
}
export function ProviderAccess() {
  const [catalog, set] = useState<Catalog>(),
    [provider, pick] = useState(''),
    [key, secret] = useState('')
  const { act, setNotice } = useActions()
  const load = async () => {
    const c = await media('aiCatalog', undefined)
    set(c)
    pick((prev) => prev || c.providers.find((p) => p.ready)?.id || c.providers[0]?.id || '')
  }
  useEffect(() => {
    void act(load)
  }, [])
  const [login, state] = useState<ProviderLogin | null>(null),
    [answer, respond] = useState('')
  useEffect(() => {
    let alive = true
    async function poll() {
      const v = await media('aiLoginState', undefined)
      if (alive) {
        state(v)
        if (v?.status === 'done') await load()
      }
    }
    void act(poll)
    if (login?.status !== 'working')
      return () => {
        alive = false
      }
    const id = setInterval(() => void act(poll), 900)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [login?.status])
  const selected = catalog?.providers.find((p) => p.id === provider)
  return (
    <fieldset>
      <legend>提供商授权</legend>
      <small>已自动读取本机 pi 授权和环境变量。在这里添加的密钥由 Windows 加密保存。</small>
      <select
        aria-label="提供商"
        value={provider}
        onChange={(e) => {
          pick(e.target.value)
          secret('')
        }}
      >
        {catalog?.providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name} · {p.ready ? (p.local ? 'Lcut 已授权' : '本机 pi 已就绪') : '待授权'}
          </option>
        ))}
      </select>
      <input
        type="password"
        autoComplete="new-password"
        aria-label="提供商 API Key"
        placeholder="API Key"
        value={key}
        onChange={(e) => secret(e.target.value)}
      />
      <button
        type="button"
        disabled={!key.trim()}
        onClick={() =>
          void act(async () => {
            await media('aiProviderKey', { provider, key })
            secret('')
            await load()
            setNotice('授权已保存')
          })
        }
      >
        保存授权
      </button>
      {selected?.oauth && (
        <button
          type="button"
          disabled={login?.status === 'working'}
          onClick={() =>
            void act(async () => {
              await media('aiLogin', provider)
              state(await media('aiLoginState', undefined))
            })
          }
        >
          使用 pi 登录
        </button>
      )}
      {selected?.signedIn && (
        <button
          type="button"
          onClick={() =>
            void act(async () => {
              if (window.confirm('同时退出本机 pi 中此提供商的授权？')) {
                await media('aiLogout', provider)
                await load()
              }
            })
          }
        >
          退出 pi 授权
        </button>
      )}
      {login && (
        <div>
          <small>
            {login.message} {login.code}
          </small>
          {login.status === 'working' && (
            <>
              {login.link && (
                <button type="button" onClick={() => void act(() => media('aiLoginOpen', undefined))}>
                  打开授权页面
                </button>
              )}
              {login.prompt && (
                <label>
                  {login.prompt.label}
                  {login.prompt.options ? (
                    <select value={answer} onChange={(e) => respond(e.target.value)}>
                      <option value="">选择</option>
                      {login.prompt.options.map((o) => (
                        <option value={o.id} key={o.id}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={login.prompt.secret ? 'password' : 'text'}
                      value={answer}
                      autoComplete="off"
                      onChange={(e) => respond(e.target.value)}
                    />
                  )}
                  <button
                    type="button"
                    disabled={!answer}
                    onClick={() =>
                      void act(async () => {
                        await media('aiLoginAnswer', answer)
                        respond('')
                      })
                    }
                  >
                    继续登录
                  </button>
                </label>
              )}
              <button type="button" onClick={() => void act(() => media('aiLoginCancel', undefined))}>
                取消登录
              </button>
            </>
          )}
        </div>
      )}
      {selected?.local && (
        <button
          type="button"
          onClick={() =>
            void act(async () => {
              await media('aiProviderKey', { provider, key: '' })
              await load()
            })
          }
        >
          断开 Lcut 授权
        </button>
      )}
    </fieldset>
  )
}
