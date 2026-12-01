import { NsisUpdater, type AppUpdater } from 'electron-updater'
import type { UpdateState } from '../../shared/ipc'

export const releasesUrl = 'https://github.com/LoRexxar/Lcut/releases'

export class Updates {
  private state: UpdateState
  private updater?: AppUpdater
  private installing = false

  constructor(
    private currentVersion: string,
    private packaged: boolean,
    private publish: (state: UpdateState) => void,
    private prepareInstall: () => Promise<void>,
    private createUpdater: () => AppUpdater = () => new NsisUpdater(),
    private checkTimeoutMs = 25_000,
  ) {
    this.state = {
      currentVersion,
      status: packaged ? 'idle' : 'unsupported',
      message: packaged ? undefined : '开发模式下无法检查更新，请使用 Windows 安装版。',
    }
  }

  read() {
    return this.state
  }

  private set(change: Omit<UpdateState, 'currentVersion'>) {
    this.state = { currentVersion: this.currentVersion, ...change }
    this.publish(this.state)
    return this.state
  }

  private fail(error: unknown, keepUpdate = false) {
    const detail = error instanceof Error ? error.message : String(error)
    const action = this.installing ? '安装' : keepUpdate ? '下载' : '检查'
    const hint = /ERR_UPDATER_INVALID_SIGNATURE|not signed|signature/i.test(detail)
      ? '安装包签名校验失败，请从官方发布页手动下载。'
      : this.installing
        ? '无法启动安装程序，请从官方发布页手动下载。'
        : '请检查网络或代理设置，也可前往官方发布页。'
    return this.set({
      status: 'error',
      latestVersion: keepUpdate ? this.state.latestVersion : undefined,
      checkedAt: keepUpdate ? this.state.checkedAt : Date.now(),
      message: action + '更新失败：' + hint + '\n' + detail,
    })
  }

  private connect() {
    const source = this.createUpdater()
    this.updater = source
    source.autoDownload = false
    source.autoInstallOnAppQuit = true
    const is = (status: UpdateState['status']) => this.updater === source && this.state.status === status

    source.on('checking-for-update', () => {
      if (this.updater === source && this.state.status !== 'checking') this.set({ status: 'checking' })
    })
    source.on('update-available', (info) => {
      if (is('checking'))
        this.set({
          status: 'available',
          latestVersion: info.version,
          checkedAt: Date.now(),
          message: '发现新版本 v' + info.version,
        })
    })
    source.on('update-not-available', () => {
      if (is('checking'))
        this.set({
          status: 'up-to-date',
          checkedAt: Date.now(),
          message: '已是最新版本 v' + this.currentVersion,
        })
    })
    source.on('download-progress', ({ percent, transferred, total, bytesPerSecond }) => {
      if (is('downloading'))
        this.set({
          ...this.state,
          percent: Math.min(100, Math.max(0, percent)),
          transferred,
          total,
          bytesPerSecond,
        })
    })
    source.on('update-downloaded', (info) => {
      if (is('downloading'))
        this.set({
          status: 'downloaded',
          latestVersion: info.version,
          percent: 100,
          checkedAt: this.state.checkedAt,
          message: '更新已就绪。可立即重启安装，或在退出 Lcut 时安装。',
        })
    })
    source.on('error', (error) => {
      if (is('checking')) this.fail(error)
      else if (is('downloading') || (is('downloaded') && this.installing)) this.fail(error, true)
    })
    return source
  }

  async check() {
    if (!this.packaged || ['checking', 'downloading', 'downloaded'].includes(this.state.status))
      return this.state
    this.set({ status: 'checking', message: '正在连接更新服务…' })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const source = this.updater ?? this.connect()
      const result = await Promise.race([
        source.checkForUpdates(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // electron-updater 会复用未完成的检查。隔离超时实例及其事件，允许立即重试。
            this.updater = undefined
            reject(new Error('更新检查超时'))
          }, this.checkTimeoutMs)
        }),
      ])
      if (!result && this.state.status === 'checking')
        return this.set({ status: 'unsupported', message: '当前安装方式不支持自动更新。' })
    } catch (error) {
      if (this.state.status === 'checking') this.fail(error)
    } finally {
      clearTimeout(timer)
    }
    return this.state
  }

  download() {
    if (
      !this.updater ||
      this.installing ||
      !this.state.latestVersion ||
      !['available', 'error'].includes(this.state.status)
    )
      return this.state
    this.set({ ...this.state, status: 'downloading', percent: 0, message: '正在下载更新…' })
    void this.updater.downloadUpdate().catch((error) => {
      if (this.state.status === 'downloading') this.fail(error, true)
    })
    return this.state
  }

  async install() {
    if (this.state.status !== 'downloaded' || this.installing) return
    this.installing = true
    await this.prepareInstall()
    this.updater!.quitAndInstall(false, true)
  }
}
