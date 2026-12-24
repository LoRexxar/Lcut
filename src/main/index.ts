import { app, BrowserWindow, dialog, ipcMain, Menu, net, shell, Tray } from 'electron'
import { createMedia } from './services/media'
import { mediaInputs, type MediaChannel, type Params } from '../shared/ipc/media'
import { join } from 'node:path'
import { openDatabase } from './db'
import { JobQueue } from './services/queue'
import { JobReader } from './services/queue/reader'
import { diagnostic, Diagnostics } from './services/diagnostics'
import { mkdir } from 'node:fs/promises'
import { SettingsStore } from './services/settings'
import { applyProxy, testUpdateConnection } from './services/network'
import { Updates, releasesUrl } from './services/updates'
import { resourceDirectory, SidecarManager } from './sidecars/manager'
import { inputs, type Channel, type Input, type Overview, type Results } from '../shared/ipc'

let window: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let cleanup: (() => Promise<void>) | undefined

function prepareQuit(): Promise<void> {
  quitting = true
  return (
    cleanup?.()
      .catch((error) => console.error('退出清理失败', error))
      .finally(() => {
        cleanup = undefined
      }) ?? Promise.resolve()
  )
}

function showWindow() {
  if (window?.isMinimized()) window.restore()
  window?.show()
  window?.focus()
}

function handle<C extends Channel>(channel: C, fn: (input: Input<C>) => Results[C] | Promise<Results[C]>) {
  ipcMain.handle(channel, (event, value: unknown) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('无权访问工作台')
    return fn(inputs[channel].parse(value) as Input<C>)
  })
}

async function start() {
  const settings = new SettingsStore(app.getPath('userData'))
  const logs = new Diagnostics(join(settings.dataDir, 'diagnostics'), app.getVersion())
  logs.install()
  await applyProxy(settings.read())
  const resources = resourceDirectory(app.isPackaged, app.getAppPath(), process.resourcesPath)
  const dbPath = join(settings.dataDir, 'lcut.db')
  const store = openDatabase(dbPath, join(resources, 'migrations'))
  const { sqlite, orm } = store
  const sidecars = new SidecarManager(join(resources, 'bin'))
  let probe: Promise<Overview> | undefined
  function overview(): Promise<Overview> {
    return (probe ??= (async () => {
      const database = sqlite
        .prepare('SELECT sqlite_version() AS version, vec_version() AS vector')
        .get() as { version: string; vector: string }
      const binaries = await sidecars.inspect()
      const encoders = await sidecars.probeEncoders(
        binaries.some((bin) => bin.name === 'ffmpeg' && bin.ready),
      )
      return {
        database: {
          ...database,
          journal: String(sqlite.pragma('journal_mode', { simple: true })),
          path: dbPath,
        },
        binaries,
        encoders,
        checkedAt: Date.now(),
      }
    })().finally(() => {
      probe = undefined
    }))
  }

  const media = createMedia(
    store,
    settings.dataDir,
    sidecars,
    () => queue,
    () => window!,
    net.fetch.bind(net),
    app.isPackaged ? join(resources, 'samples', 'asr-test-zh.wav') : undefined,
  )
  const queue: JobQueue = new JobQueue(
    orm,
    {
      health: {
        concurrency: 1,
        async run(_job, progress, signal) {
          if (sqlite.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('数据库完整性检查失败')
          progress(30)
          const result = await overview()
          signal.throwIfAborted()
          progress(90)
          const missing = result.binaries.filter((bin) => !bin.ready).map((bin) => bin.name)
          if (missing.length) throw new Error(`以下引擎未就绪：${missing.join('、')}`)
        },
      },
      ...media.handlers,
    },
    (types) => {
      window?.webContents.send('jobs-changed', types)
    },
  )
  media.recoverPublishing()
  queue.recover()
  let serviceStartup: Promise<void> | undefined
  cleanup = async () => {
    await queue.stop()
    await serviceStartup?.catch(() => {})
    await Promise.all([media.stop(), sidecars.stop()])
    sqlite.close()
    await logs.flush()
    tray?.destroy()
  }

  const icon = join(resources, 'icon.png')
  function applyTray(enabled: boolean) {
    if (enabled && !tray) {
      tray = new Tray(icon)
      tray.setToolTip('Lcut 录像工作台')
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: '打开工作台', click: showWindow },
          { type: 'separator' },
          { label: '退出 Lcut', click: () => app.quit() },
        ]),
      )
      tray.on('click', showWindow)
    } else if (!enabled && tray) {
      tray.destroy()
      tray = null
    }
  }

  handle('overview', overview)
  handle('settings', () => settings.read())
  handle('set-proxy', async (change) => {
    await applyProxy(change)
    return settings.save(change)
  })
  handle('test-update-connection', testUpdateConnection)
  handle('set-preferences', (change) => {
    const saved = settings.save(change)
    applyTray(saved.tray)
    return saved
  })
  handle('select-directory', async () => {
    const result = await dialog.showOpenDialog(window!, {
      title: '选择下次启动使用的数据目录',
      defaultPath: settings.read().nextDataDir,
      properties: ['openDirectory', 'createDirectory'],
    })
    return result.canceled ? settings.read() : settings.save({ dataDir: result.filePaths[0] })
  })
  const updates = new Updates(
    app.getVersion(),
    app.isPackaged,
    (state) => window?.webContents.send('update-state', state),
    prepareQuit,
  )
  handle('update-state', () => updates.read())
  handle('check-update', () => updates.check())
  handle('download-update', () => updates.download())
  handle('install-update', () => updates.install())
  handle('open-releases', () => shell.openExternal(releasesUrl))
  const reader = new JobReader(sqlite)
  let skillLabels: { readAt: number; value: Promise<ReadonlyMap<string, string>> } | undefined
  const labels = () => {
    if (!skillLabels || Date.now() - skillLabels.readAt > 10_000)
      skillLabels = { readAt: Date.now(), value: media.jobSkillLabels().catch(() => new Map<string, string>()) }
    return skillLabels.value
  }
  function timed<T>(phase: string, query: () => T) {
    const started = performance.now()
    try { return query() } finally {
      const elapsedMs = Math.round(performance.now() - started)
      if (elapsedMs >= 80) diagnostic('慢查询', { phase, elapsedMs })
    }
  }
  handle('list-jobs', async (input) => {
    const names = await labels()
    return timed('其他任务', () => reader.page(input, names))
  })
  handle('job-activity', async () => {
    const names = await labels()
    return timed('活动任务', () => reader.activity(names))
  })
  handle('open-diagnostics', async () => {
    await mkdir(logs.directory, { recursive: true })
    if (await shell.openPath(logs.directory)) throw new Error('无法打开本地诊断目录')
  })
  handle('renderer-fault', (phase) => { diagnostic('渲染异常', { phase }) })
  handle('enqueue-health', () => queue.enqueue('health'))
  handle('retry-job', (id) => media.retryJob(id))
  function registerMedia<K extends MediaChannel>(channel: K) {
    ipcMain.handle('media:' + channel, (event, raw: unknown) => {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame
      )
        throw new Error('无权访问工作台')
      const parsed = mediaInputs[channel].parse(raw) as Params<K>
      return channel === 'asrQueue' || channel === 'subtitleInit'
        ? timed(channel === 'asrQueue' ? '转写队列' : '字幕管理', () => media.methods[channel](parsed))
        : media.methods[channel](parsed)
    })
  }
  for (const channel of Object.keys(mediaInputs) as MediaChannel[]) registerMedia(channel)

  window = new BrowserWindow({
    title: 'Lcut 录像工作台',
    width: 1360,
    height: 800,
    minWidth: 850,
    minHeight: 580,
    icon,
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#F7F8FA',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  window.once('ready-to-show', () => window?.show())
  window.on('unresponsive', () => diagnostic('界面无响应'))
  window.on('responsive', () => diagnostic('界面恢复响应'))
  window.webContents.on('render-process-gone', (_event, details) =>
    diagnostic('渲染进程退出', { result: details.reason }))
  window.webContents.on('did-change-theme-color', (_event, color) => {
    if (color) window?.setBackgroundColor(color)
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.on('close', (event) => {
    if (tray && !quitting) {
      event.preventDefault()
      window?.hide()
    }
  })
  window.on('closed', () => {
    window = null
  })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL)
    await window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
  if (quitting) return
  serviceStartup = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
    if (quitting) return
    await media.start()
    if (quitting) return
    queue.start()
    media.scanAfterStartup()
  })
  applyTray(settings.read().tray)
  if (settings.read().autoCheck && app.isPackaged) void updates.check()
  await serviceStartup
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', showWindow)
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (!cleanup) return
    event.preventDefault()
    if (quitting) return
    void prepareQuit().then(() => app.quit())
  })
  void app
    .whenReady()
    .then(start)
    .catch((error) => {
      dialog.showErrorBox('Lcut 启动失败', String(error))
      app.quit()
    })
} else app.quit()
