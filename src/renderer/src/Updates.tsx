import { useEffect, useState } from 'react'
import { ArrowDownToLine, ExternalLink, LoaderCircle, RotateCw } from 'lucide-react'
import type { Desktop, UpdateState, Settings, ProxyPreferences } from '../../shared/ipc'
import { notify, Pill } from './ui'

const labels: Record<UpdateState['status'], string> = {
  idle: '尚未检查',
  checking: '正在检查',
  available: '有新版本',
  downloading: '下载中',
  downloaded: '等待安装',
  'up-to-date': '已是最新版本',
  error: '更新失败',
  unsupported: '自动更新不可用',
}

export function useUpdateState(api: Desktop) {
  const [state, setState] = useState<UpdateState>()
  useEffect(() => {
    let received = false
    const off = api.onUpdate((value) => {
      received = true
      setState(value)
    })
    void api
      .updateState()
      .then((value) => {
        if (!received) setState(value)
      })
      .catch((error: Error) => notify(error.message, 'bad'))
    return () => {
      received = true
      off()
    }
  }, [api])
  return state
}

function UpdateProxy({
  api,
  settings,
  onSave,
}: {
  api: Desktop
  settings: Settings
  onSave: (s: Settings) => void
}) {
  const [draft, set] = useState<ProxyPreferences>({
    proxyMode: settings.proxyMode,
    proxyUrl: settings.proxyUrl,
  })
  const [busy, setBusy] = useState(false)
  const [feedback, show] = useState<{ text: string; failed: boolean }>()
  const changed = draft.proxyMode !== settings.proxyMode || draft.proxyUrl !== settings.proxyUrl
  async function act(test: boolean) {
    setBusy(true)
    show(undefined)
    try {
      if (test) {
        const result = await api.testUpdateConnection()
        show({ text: '更新源连通 · ' + result.route + ' · ' + result.durationMs + ' 毫秒', failed: false })
      } else {
        const saved = await api.setProxy(draft)
        set({ proxyMode: saved.proxyMode, proxyUrl: saved.proxyUrl })
        onSave(saved)
        show({ text: '代理已保存并生效', failed: false })
      }
    } catch (error) {
      show({ text: (error as Error).message, failed: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="row update-proxy"
      onSubmit={(e) => {
        e.preventDefault()
        void act(false)
      }}
    >
      <div>
        <b>更新代理</b>
        <small>保存后立即生效。连通性测试使用已保存的代理访问 GitHub Releases。</small>
        <div className="inline">
          <select
            aria-label="代理模式"
            value={draft.proxyMode}
            disabled={busy}
            onChange={(e) => {
              show(undefined)
              set({ ...draft, proxyMode: e.target.value as ProxyPreferences['proxyMode'] })
            }}
          >
            <option value="system">跟随系统</option>
            <option value="custom">自定义代理</option>
            <option value="direct">直接连接</option>
          </select>
          {draft.proxyMode === 'custom' && (
            <input
              aria-label="代理地址"
              placeholder="http://127.0.0.1:7897"
              required
              disabled={busy}
              value={draft.proxyUrl}
              onChange={(e) => {
                show(undefined)
                set({ ...draft, proxyUrl: e.target.value })
              }}
            />
          )}
        </div>
        {feedback && (
          <small role="status" className={feedback.failed ? 'update-error' : undefined}>
            {feedback.text}
          </small>
        )}
      </div>
      <div className="buttons">
        <button disabled={busy || !changed}>保存代理</button>
        <button type="button" disabled={busy || changed} onClick={() => void act(true)}>
          {busy ? '处理中…' : '测试更新连通性'}
        </button>
      </div>
    </form>
  )
}

export function UpdatePanel({
  api,
  state,
  settings,
  onSave,
}: {
  api: Desktop
  state?: UpdateState
  settings?: Settings
  onSave: (s: Settings) => void
}) {
  const [checking, setChecking] = useState(false)
  const [installing, setInstalling] = useState(false)
  const status = state?.status ?? 'idle'
  const isChecking = checking || status === 'checking'
  const downloading = status === 'downloading'
  const failed = status === 'error'
  async function check() {
    setChecking(true)
    try {
      const result = await api.checkUpdate()
      if (result.message) notify(result.message, result.status === 'error' ? 'bad' : 'info')
    } catch (error) {
      notify(String(error), 'bad')
    } finally {
      setChecking(false)
    }
  }

  const launch = (fn: () => Promise<unknown>) =>
    void fn().catch((error: Error) => notify(error.message, 'bad'))

  return (
    <section className="panel settings" id="app-update" aria-labelledby="app-update-title">
      <header>
        <ArrowDownToLine size={18} />
        <h2 id="app-update-title">应用更新</h2>
      </header>
      <div className="row update-summary">
        <div aria-live="polite">
          <b>{state ? '当前版本 v' + state.currentVersion : '正在读取版本…'}</b>
          <Pill
            tone={
              failed
                ? 'bad'
                : status === 'downloaded' || status === 'up-to-date'
                  ? 'good'
                  : status === 'available' || downloading
                    ? 'info'
                    : 'neutral'
            }
          >
            {labels[status]}
          </Pill>
          <small className={failed ? 'update-error' : undefined}>
            {state?.message ?? '检查是否有可用的新版本。'}
          </small>
        </div>
        <div className="buttons">
          {(status === 'available' || (failed && state?.latestVersion && !installing)) && (
            <button className="primary" disabled={isChecking} onClick={() => launch(api.downloadUpdate)}>
              <ArrowDownToLine size={15} />
              {failed ? '重试下载' : '下载更新'}
            </button>
          )}
          {status === 'downloaded' ? (
            <button
              className="primary"
              disabled={installing}
              onClick={() => {
                setInstalling(true)
                launch(async () => {
                  try {
                    await api.installUpdate()
                  } catch (error) {
                    setInstalling(false)
                    throw error
                  }
                })
              }}
            >
              <RotateCw size={15} />
              {installing ? '正在重启并安装…' : '立即重启并安装 v' + state?.latestVersion}
            </button>
          ) : (
            <button disabled={!state || isChecking || downloading || installing} onClick={() => void check()}>
              {isChecking ? <LoaderCircle size={15} className="spin" /> : <RotateCw size={15} />}
              {isChecking ? '正在检查…' : failed ? '重试检查' : '检查更新'}
            </button>
          )}
          <button className="ghost" onClick={() => launch(api.openReleases)}>
            <ExternalLink size={15} />
            {failed ? '前往 Releases 手动下载' : '查看发布页'}
          </button>
        </div>
      </div>
      {downloading && (
        <div className="update-progress">
          <progress max={100} value={state?.percent ?? 0} aria-label="更新下载进度" />
          <small>
            {(state?.percent ?? 0).toFixed(1)}%
            {state?.total
              ? ' · ' +
                ((state.transferred ?? 0) / 1e6).toFixed(1) +
                ' / ' +
                (state.total / 1e6).toFixed(1) +
                ' MB · ' +
                ((state.bytesPerSecond ?? 0) / 1e6).toFixed(1) +
                ' MB/s'
              : ' · 正在准备安装包'}
          </small>
        </div>
      )}
      {settings && <UpdateProxy api={api} settings={settings} onSave={onSave} />}
    </section>
  )
}
