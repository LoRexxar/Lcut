import { app, BrowserWindow, dialog, ipcMain, Menu, net, shell, Tray } from 'electron'
import { createMedia } from './services/media'
import { mediaInputs, type MediaChannel, type Params } from '../shared/ipc/media'
import { join } from 'node:path'
import { openDatabase } from './db'
import { JobQueue } from './services/queue'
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
  await applyProxy(settings.read())
  const resources = resourceDirectory(app.isPackaged, app.getAppPath(), process.resourcesPath)
  const dbPath = join(settings.dataDir, 'lcut.db')
  const { sqlite, orm } = openDatabase(dbPath, join(resources, 'migrations'))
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
    { sqlite, orm },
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
    () => {
      window?.webContents.send('jobs-changed', queue.list())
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
  handle('list-jobs', () => queue.list())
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
      return media.methods[channel](mediaInputs[channel].parse(raw) as Params<K>)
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
