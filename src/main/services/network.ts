import { session } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { ProxyPreferences } from '../../shared/ipc'
import { releasesUrl } from './updates'

export async function applyProxy({ proxyMode, proxyUrl }: ProxyPreferences) {
  const rules =
    proxyMode === 'custom'
      ? {
          mode: 'fixed_servers' as const,
          proxyRules: proxyUrl.replace(/\/$/, ''),
          proxyBypassRules: '<local>;127.0.0.1;localhost',
        }
      : { mode: proxyMode }
  // electron-updater 使用独立的 Chromium Session。
  await Promise.all([session.defaultSession.setProxy(rules), autoUpdater.netSession.setProxy(rules)])
}

export async function testUpdateConnection() {
  const network = autoUpdater.netSession
  const started = Date.now()
  const signal = AbortSignal.timeout(10_000)
  try {
    const response = await network.fetch(releasesUrl, { method: 'HEAD', signal, cache: 'no-store' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return { route: await network.resolveProxy(releasesUrl), durationMs: Date.now() - started }
  } catch (error) {
    throw new Error(
      signal.aborted
        ? '更新源连接超时，请检查代理地址与网络。'
        : '无法连接更新源：' + (error as Error).message,
    )
  }
}
