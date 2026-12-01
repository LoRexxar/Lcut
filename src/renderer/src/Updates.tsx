import { useEffect, useState } from 'react'
import { ArrowDownToLine, ExternalLink, LoaderCircle, RotateCw } from 'lucide-react'
import type { Desktop, UpdateState } from '../../shared/ipc'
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

export function UpdatePanel({ api, state }: { api: Desktop; state?: UpdateState }) {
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
    </section>
  )
}
