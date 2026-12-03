import { useCallback, useEffect, useState } from 'react'
import type { Catalog, ProviderLogin, ProviderTest } from '../../../shared/ipc/agent'
import { notify, Pill } from '../ui'
import { media, useActions } from './common'

export function ProviderAccess({ catalog, reload }: { catalog: Catalog | undefined; reload: () => Promise<void> }) {
  const [picked, pick] = useState(''),
    [key, secret] = useState('')
  const { act, busy, setNotice } = useActions()
  const [login, state] = useState<ProviderLogin | null>(null),
    [answer, respond] = useState('')
  const [diagnostic, showDiagnostic] = useState<ProviderTest>()
  const [started, setStarted] = useState<number>()
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (started === undefined) return
    const timer = setInterval(() => setElapsed(Date.now() - started), 100)
    return () => clearInterval(timer)
  }, [started])
  const working = login?.status === 'working'
  const checkLogin = useCallback(async () => {
    const next = await media('aiLoginState', undefined)
    state(next)
    if (next?.status === 'done') await reload()
  }, [reload])
  useEffect(() => { void checkLogin().catch((e) => notify(String(e), 'bad')) }, [checkLogin])
  useEffect(() => {
    if (!working) return
    const id = setInterval(() => void checkLogin().catch((e) => notify(String(e), 'bad')), 900)
    return () => clearInterval(id)
  }, [working, checkLogin])
  const ready = catalog?.providers.filter((p) => p.ready) ?? []
  const provider = (working ? login.provider : picked) || ready[0]?.id || catalog?.providers[0]?.id || ''
  const selected = catalog?.providers.find((p) => p.id === provider)
  async function testProvider() {
    pick(provider)
    showDiagnostic(undefined)
    setElapsed(0)
    setStarted(Date.now())
    try {
      if (key.trim()) {
        await media('aiProviderKey', { provider, key })
        secret('')
        await reload()
      }
      showDiagnostic(await media('aiTestProvider', provider))
    } finally {
      setStarted(undefined)
    }
  }
  return (
    <section id="provider-access" className="panel media-box media-stack provider-access" aria-labelledby="provider-access-title" tabIndex={-1}>
      <header className="provider-heading">
        <h2 id="provider-access-title">提供商授权</h2>
        {catalog && <Pill tone={ready.length ? 'good' : 'neutral'}>已就绪 {ready.length} 个提供商</Pill>}
      </header>
      <small>已自动读取本机 pi 授权和环境变量。在这里添加的密钥由 Windows 加密保存。</small>
      <div className="provider-fields">
        <label>
          提供商
          <select
            disabled={busy || working || !catalog}
            value={provider}
            onChange={(e) => {
              pick(e.target.value)
              secret('')
              showDiagnostic(undefined)
            }}
          >
            {catalog?.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.disabled ? '已在 Lcut 停用' : p.local ? 'Lcut 已授权' : p.ready ? '本机 pi 已就绪' : '未授权'}
              </option>
            ))}
          </select>
        </label>
        <label>
          提供商 API Key
          <input
            type="password"
            autoComplete="new-password"
            disabled={busy || working || !selected}
            placeholder={selected?.local ? '本地已加密保存' : '输入提供商密钥'}
            value={key}
            onChange={(e) => secret(e.target.value)}
          />
        </label>
      </div>
      <div className="buttons provider-actions">
        <button
          type="button"
          className="primary"
          disabled={busy || working || !selected || !key.trim()}
          onClick={() =>
            void act(async () => {
              await media('aiProviderKey', { provider, key })
              secret('')
              showDiagnostic(undefined)
              await reload()
              setNotice('授权已保存')
            })
          }
        >
          保存授权
        </button>
        <button
          type="button"
          disabled={busy || working || !selected || selected.disabled}
          onClick={() => void act(testProvider)}
        >
          {started !== undefined ? '正在测试…' : key.trim() ? '保存密钥并测试连接' : '测试连接'}
        </button>
        <button
          type="button"
          disabled={busy || working || !selected}
          onClick={() => void act(async () => {
            pick(provider)
            await media('aiDisableProvider', { provider, disabled: !selected?.disabled })
            showDiagnostic(undefined)
            await reload()
          })}
        >
          {selected?.disabled ? '在 Lcut 中恢复启用' : '在 Lcut 中停用'}
        </button>
        {selected?.local && (
          <button
            type="button"
            disabled={busy || working}
            onClick={() => void act(async () => {
              await media('aiProviderKey', { provider, key: '' })
              secret('')
              showDiagnostic(undefined)
              await reload()
              setNotice('已清除 Lcut 密钥')
            })}
          >
            清除 Lcut 密钥
          </button>
        )}
        {selected?.oauth && (
          <button
            type="button"
            disabled={busy || working}
            onClick={() =>
              void act(async () => {
                await media('aiLogin', provider)
                await checkLogin()
              })
            }
          >
            使用 pi 登录
          </button>
        )}
        {selected?.signedIn && (
          <button
            type="button"
            disabled={busy || working}
            onClick={() =>
              void act(async () => {
                if (window.confirm('同时退出本机 pi 中此提供商的授权？')) {
                  await media('aiLogout', provider)
                  await reload()
                }
              })
            }
          >
            退出 pi 授权
          </button>
        )}
      </div>
      <div aria-live="polite">
        {started !== undefined && <small>正在测试连接 · {(elapsed / 1000).toFixed(1)} 秒</small>}
        {diagnostic && (
          <div className="media-stack">
            <div><Pill tone={diagnostic.ok ? 'good' : 'bad'}>{diagnostic.ok ? '测试通过' : '测试失败'}</Pill>
              {' '}{diagnostic.model && diagnostic.model + ' · '}{diagnostic.durationMs} 毫秒</div>
            <small className={diagnostic.ok ? undefined : 'form-error'}>{diagnostic.message}</small>
          </div>
        )}
      </div>
      {login?.provider === provider && (
        <div className="provider-login">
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
    </section>
  )
}
