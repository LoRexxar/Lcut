import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { clipboard, dialog, shell, type BrowserWindow } from 'electron'
import type { Store } from '../db'
import { readFile, writeFile } from 'node:fs/promises'
import type { SidecarManager } from '../sidecars/manager'
import { Library } from './library'
import { MediaSettings } from './asr/config'
import { Subtitles, parseSubtitles, formatSubtitles } from './asr/subtitles'
import { ModelManager } from './asr/model'
import { Transcriber } from './asr/transcribe'
import { SubtitleSearch } from './search'
import { Vault } from './vault'
import { AgentSettings } from './agent/runtime'
import { AgentTools } from './agent/tools'
import { RecordingInsights } from './agent/insights'
import { PiSessions } from './agent/sessions'
import { Rclone } from '../sidecars/rclone'
import { Storage } from './sync/storage'
import { Sync, type SyncTask } from './sync'
import type { JobQueue } from './queue'
import type { MediaChannel, MediaResults, Params } from '../../shared/ipc/media'
import { spawn } from 'node:child_process'
import { Accounts } from './publish/accounts'
import { Bilibili } from './publish/adapters/bilibili'
import { Biliup } from '../sidecars/biliup'
import { WebRunner } from './publish/adapters/web-runner'
import { douyin } from './publish/adapters/douyin'
import { kuaishou } from './publish/adapters/kuaishou'
import { channels } from './publish/adapters/channels'
import { xiaohongshu } from './publish/adapters/xiaohongshu'
import { workUrl } from './publish/adapters/cli-plugin'
import type { Platform, BiliOptions } from '../../shared/ipc/publish'
import type { PlatformUploader } from './publish/uploader'
import { platforms } from '../../shared/platforms'
import { Publishing } from './publish'
import { PublishAssets } from './publish/assets'
import { join, extname } from 'node:path'
import { access } from 'node:fs/promises'
import { MediaServer, nativeContainer } from './media-server'
import { Extractor, type ClipJob } from './extractor'
import type { Job } from '../../shared/ipc'

type Methods = { [K in MediaChannel]: (arg: Params<K>) => MediaResults[K] | Promise<MediaResults[K]> }
type Run = (job: Job, progress: (n: number) => void, signal: AbortSignal) => Promise<void>

export function createMedia(
  store: Store,
  dataDir: string,
  tools: SidecarManager,
  queue: () => JobQueue,
  window: () => BrowserWindow,
  request: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const db = store.sqlite,
    settings = new MediaSettings(db, new Vault(store.orm)),
    model = new ModelManager(dataDir, request)
  function enqueue(type: string, payload: object = {}, includeRunning = false) {
    const json = JSON.stringify(payload)
    const existing = db
      .prepare(
        "SELECT id FROM jobs WHERE type=? AND payload_json=? AND (status='pending' OR (? AND status='running')) LIMIT 1",
      )
      .pluck()
      .get(type, json, +includeRunning)
    return existing ? Number(existing) : queue().enqueue(type, payload, type === 'asr' ? 1 : 2)
  }
  const aiSettings = new AgentSettings(db, new Vault(store.orm))
  const insights = new RecordingInsights(db)
  function queueAsr(input: Params<'asr'>) {
    const active = db
      .prepare(
        "SELECT id FROM jobs WHERE type='asr' AND status IN ('pending','running') AND json_extract(payload_json,'$.id')=?",
      )
      .pluck()
      .get(input.id)
    if (active) return Number(active)
    db.prepare("UPDATE recordings SET asr_status='queued' WHERE id=?").run(input.id)
    return enqueue('asr', input)
  }
  function queueSummary(id: number) {
    const transcript = db
      .prepare('SELECT id FROM transcripts WHERE recording_id=? AND is_active=1')
      .pluck()
      .get(id)
    if (!transcript) throw new Error('请先生成或导入字幕')
    return enqueue('ai_summary', { id, transcript }, true)
  }
  const rc = new Rclone(tools.directory),
    storage = new Storage(db, new Vault(store.orm), rc)
  const schedule = (type: 'sync' | 'pull', task: SyncTask) => enqueue(type, task, true)
  const library: Library = new Library(
    db,
    dataDir,
    tools,
    () => settings.read().quietSeconds * 1000,
    (id) => enqueue('scan', { id }),
    {
      ready: (r, d) => {
        let asrJob: number | undefined
        const engine = aiSettings.read().autoAsr
        if (
          engine !== 'off' &&
          !db.prepare('SELECT 1 FROM transcripts WHERE recording_id=? AND is_active=1').get(r)
        )
          asrJob = queueAsr({ id: r, engine })
        sync.trigger('after_ready', r, d, asrJob)
      },
      match: (size, hash, s) => sync.matchRemote(size, hash, s),
      source: (id, hydrate) => sync.direct(id, hydrate),
    },
  )
  const sync = new Sync(storage, dataDir, library, schedule)
  const source = (id: number) => library.source(id)
  const extractor = new Extractor(db, dataDir, tools, source)
  const profile = createHash('sha256').update(dataDir).digest('hex').slice(0, 24)
  const cli = new Biliup(join(tools.directory, 'biliup.exe'), join(tmpdir(), 'Lcut-biliup-' + profile))
  const vault = new Vault(store.orm)
  const adapter: Bilibili = new Bilibili(cli, vault, (id, uid, raw) => accounts.storeCredential(id, uid, raw))
  const expected = (id: number) => accounts.get(id).uid
  const web = {
    douyin: new WebRunner(douyin, expected),
    xiaohongshu: new WebRunner(xiaohongshu, expected),
    channels: new WebRunner(channels, expected),
    kuaishou: new WebRunner(kuaishou, expected),
  }
  const builtin = (p: Platform): PlatformUploader<BiliOptions> => (p === 'bilibili' ? adapter : web[p])
  const accounts: Accounts = new Accounts(db, vault, builtin)
  const closeHeld = (id: number) => Object.values(web).forEach((r) => r.close(id))
  const assets = new PublishAssets(db, dataDir, tools, extractor, aiSettings)
  const publisher = new Publishing(db, assets, accounts, builtin, queue, closeHeld)
  const server = new MediaServer(tools, async (id) => {
    const path = await source(id)
    return path ? { path, ...extractor.recording(id) } : null
  })
  const index = () => {
    if (settings.read().embedding.baseUrl) enqueue('embed')
  }
  const search = new SubtitleSearch(
    db,
    settings,
    request,
    async (id) => !!(await library.source(id, false)),
    index,
  )
  const agentTools = new AgentTools(insights, search, storage, extractor, queue, (id) =>
    schedule('pull', { action: 'pull', id }),
  )
  const sessions = new PiSessions(dataDir, aiSettings, agentTools, (e) =>
    window()?.webContents.send('agent-changed', e),
  )
  function subtitlesReady(id: number) {
    sync.trigger('after_asr', id)
    if (aiSettings.read().autoSummary) queueSummary(id)
  }
  const subs = new Subtitles(db, index)
  const asr = new Transcriber(dataDir, tools, model, settings, request)
  const restoreStatus = (id: number, fallback: string) =>
    db
      .prepare(
        `UPDATE recordings SET asr_status=CASE WHEN EXISTS(SELECT 1 FROM transcripts WHERE recording_id=? AND is_active=1) THEN 'ready' ELSE ? END WHERE id=?`,
      )
      .run(id, fallback, id)

  const handlers: Record<string, { concurrency: number; run: Run }> = {
    publish: { concurrency: 1, run: (j, p, s) => publisher.run(j, p, s) },
    ai_summary: {
      concurrency: 1,
      async run(job, progress, signal) {
        const { id, transcript } = JSON.parse(job.payloadJson)
        if (
          db
            .prepare('SELECT 1 FROM transcripts WHERE id=? AND recording_id=? AND is_active=1')
            .get(transcript, id)
        )
          await insights.summarize(id, aiSettings, progress, signal)
      },
    },
    sync: { concurrency: 1, run: (job, p, s) => sync.run(JSON.parse(job.payloadJson), p, s) },
    pull: { concurrency: 1, run: (job, p, s) => sync.run(JSON.parse(job.payloadJson), p, s) },
    extract: {
      concurrency: 1,
      run: (job, p, s) => extractor.run(JSON.parse(job.payloadJson) as ClipJob, p, s),
    },
    scan: {
      concurrency: 1,
      run: (job, p, s) => sync.exclusive(() => library.scan(JSON.parse(job.payloadJson).id, p, s)),
    },
    model: { concurrency: 1, run: (_job, p, s) => model.download(p, s) },
    embed: { concurrency: 1, run: (_job, p, s) => search.index(p, s) },
    asr: {
      concurrency: 1,
      async run(job, p, signal) {
        const { id, engine } = JSON.parse(job.payloadJson) as Params<'asr'>
        if (db.prepare('SELECT 1 FROM transcripts WHERE source_job_id=?').get(job.id)) return
        db.prepare("UPDATE recordings SET asr_status='running' WHERE id=?").run(id)
        try {
          const path = await library.source(id)
          if (!path) throw new Error('原片离线或文件已变化，请重新扫描')
          const duration = Number(db.prepare('SELECT duration_ms FROM recordings WHERE id=?').pluck().get(id))
          if (!(duration > 0)) throw new Error('录像缺少有效时长')
          const lines = await asr.run(path, duration, engine, p, signal)
          signal.throwIfAborted()
          db.transaction(() => {
            subs.save(id, engine === 'cloud' ? 'cloud' : 'sensevoice', lines, job.id)
            subtitlesReady(id)
          })()
        } catch (e) {
          restoreStatus(id, signal.aborted ? 'pending' : 'failed')
          throw e
        }
      },
    },
  }
  const methods: Methods = {
    pubOverview: () => {
      const tasks = publisher.list()
      return {
        assets: assets.list(),
        accounts: accounts.list(),
        tasks,
        held: tasks.filter((t) => t.platform !== 'bilibili' && web[t.platform].has(t.id)).map((t) => t.id),
      }
    },
    pubVerify: (id) => {
      const p = publisher.task(id).platform
      if (p === 'bilibili') throw new Error('此任务没有网页验证窗口')
      web[p].open(id)
    },
    pubRecord: (x) => publisher.record(x.id, x.remoteId, x.url),
    pubLoginConfirm: (x) => {
      const p = accounts.get(x.id).platform
      if (p === 'bilibili') throw new Error('请完成扫码')
      return web[p].confirm(x.id, x.alias)
    },
    pubPlugins: () =>
      Object.fromEntries((Object.keys(platforms) as Platform[]).map((p) => [p, publisher.plugins.get(p)])),
    async pubPlugin({ platform, clear }) {
      if (clear) {
        publisher.plugins.set(platform, null)
        return
      }
      const choice = await dialog.showOpenDialog(window(), {
        title: '选择可信的上传插件',
        properties: ['openFile'],
        filters: [{ name: 'Windows 可执行文件', extensions: ['exe'] }],
      })
      if (!choice.canceled) publisher.plugins.set(platform, choice.filePaths[0])
    },
    async pubImport() {
      const r = await dialog.showOpenDialog(window(), {
        title: '导入独立成片',
        properties: ['openFile'],
        filters: [{ name: '视频', extensions: ['mp4', 'mkv', 'mov', 'ts', 'flv', 'avi', 'webm', 'm4v'] }],
      })
      return r.canceled ? null : assets.import(r.filePaths[0])
    },
    pubCoverPreview: (id) => assets.preview(id),
    async pubCover({ asset, ms }) {
      if (ms !== undefined) return assets.cover(asset, ms)
      const r = await dialog.showOpenDialog(window(), {
        properties: ['openFile'],
        filters: [{ name: '封面图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
      })
      return r.canceled ? null : assets.cover(asset, r.filePaths[0])
    },
    pubCreate: (x) => publisher.create(x),
    pubSubmit: (x) => publisher.submit(x.id, x.reviewed),
    async pubOpen(id) {
      const t = publisher.task(id)
      if (t.status !== 'published' || !t.url) throw new Error('作品链接无效')
      await shell.openExternal(workUrl(t.platform, t.url))
    },
    pubGenerate: (x) => assets.generate(x.asset, x.platforms),
    pubAccountAdd: (p) => accounts.add(p),
    pubAccountRemove: (id) => accounts.remove(id),
    pubLogin: (id) => accounts.login(id),
    pubLoginState: (id) => accounts.status(id),
    pubLoginCancel: (id) => accounts.cancelLogin(id),
    pubCheck: (id) => accounts.check(id),
    aiDrafts: () => agentTools.drafts(),
    aiSettings: () => aiSettings.public(),
    aiSaveSettings: (input) => aiSettings.save(input),
    aiSummary: queueSummary,
    insights: (id) => insights.get(id),
    markHighlight: (x) => insights.mark(x.id, x.status),
    aiCreate: () => sessions.create(),
    aiList: () => sessions.list(),
    aiLoad: (id) => sessions.load(id),
    aiDelete: (id) => sessions.remove(id),
    aiSend: (x) => sessions.send(x.id, x.text),
    aiAbort: (id) => sessions.abort(id),
    aiDecide: (x) => sessions.decide(x.session, x.card, x.confirm),
    nasOverview: async () => ({
      connections: storage.connections(),
      directories: storage.dirs(),
      rules: storage.rules(),
      cacheBytes: await sync.cacheBytes(),
    }),
    nasDirs: () => storage.dirs(),
    nasSave: (c) => sync.exclusive(() => storage.saveConnection(c)),
    nasDelete: (id) => sync.exclusive(() => storage.deleteConnection(id)),
    nasTest: async (id) => (await storage.connect(id, '')).protocol + ' 连接成功，目录可读',
    nasDirSave: (d) => sync.exclusive(() => storage.saveDir(d)),
    nasDirDelete: (id) => sync.exclusive(() => storage.deleteDir(id)),
    nasScan: (id) => schedule('sync', { action: 'scan', id }),
    ruleSave: (r) => sync.exclusive(() => storage.saveRule(r)),
    ruleDelete: (id) =>
      sync.exclusive(() => {
        db.prepare('DELETE FROM sync_rules WHERE id=?').run(id)
      }),
    ruleRun: (id) => schedule('sync', { action: 'rule', id }),
    locations: (id) => storage.locations(id),
    backup: ({ id, dir }) => schedule('sync', { action: 'backup', id, dir }),
    pull: (id) => schedule('pull', { action: 'pull', id }),
    evict: (id) => schedule('sync', { action: 'evict', id }),
    cacheClean: () => schedule('sync', { action: 'clean' }),
    async playback(id) {
      const path = await source(id)
      const { title, durationMs, videoCodec, audioCodec } = extractor.recording(id)
      return {
        nasOnly: db.prepare('SELECT sync_status FROM recordings WHERE id=?').pluck().get(id) === 'nas_only',
        title,
        durationMs,
        videoCodec,
        audioCodec,
        url: path ? server.url(id) : null,
        remux: !!path && !nativeContainer(path),
      }
    },
    clips: (id) => extractor.list(id),
    async extract(input) {
      const jobs = await extractor.plan(input)
      return queue().enqueueBatch('extract', jobs, 1)
    },
    async attachClip({ recordingId, clipId }) {
      const r = await dialog.showOpenDialog(window(), {
        title: '回挂外部精剪成片',
        properties: ['openFile'],
        filters: [{ name: '视频', extensions: ['mp4', 'mov', 'mkv', 'flv', 'ts', 'avi', 'webm', 'm4v'] }],
      })
      if (r.canceled) return false
      if (!/\.(mp4|mov|mkv|flv|ts|avi|webm|m4v)$/i.test(r.filePaths[0])) throw new Error('请选择视频文件')
      await extractor.attach(recordingId, clipId ?? null, r.filePaths[0])
      return true
    },
    async assetAction({ id, action }) {
      if (action === 'remove') return extractor.remove(id)
      const { path } = extractor.asset(id)
      if (action === 'copy') return clipboard.writeText(path)
      await access(path)
      if (action === 'reveal') return shell.showItemInFolder(path)
      const { editor } = extractor.settings()
      if (!editor) {
        const error = await shell.openPath(path)
        if (error) throw new Error(error)
      } else {
        await new Promise<void>((resolve, reject) => {
          const app = spawn(editor, [path], { detached: true, stdio: 'ignore', shell: false })
          app.once('error', reject)
          app.once('spawn', () => {
            app.unref()
            resolve()
          })
        })
      }
    },
    clipSettings: () => extractor.settings(),
    async clipPreference({ key, reset }) {
      if (reset) return extractor.preference(key, '')
      const r = await dialog.showOpenDialog(
        window(),
        key === 'editor'
          ? {
              title: '选择外部剪辑软件',
              properties: ['openFile'],
              filters: [{ name: '应用程序', extensions: ['exe'] }],
            }
          : { title: '选择默认片段导出目录', properties: ['openDirectory', 'createDirectory'] },
      )
      if (r.canceled) return extractor.settings()
      if (key === 'editor' && extname(r.filePaths[0]).toLowerCase() !== '.exe')
        throw new Error('请选择可执行程序')
      return extractor.preference(key, r.filePaths[0])
    },
    directories: () => library.directories(),
    async chooseFolder() {
      const r = await dialog.showOpenDialog(window(), { properties: ['openDirectory'] })
      return r.canceled ? null : r.filePaths[0]
    },
    saveDirectory: (d) => sync.exclusive(() => library.save(d)),
    removeDirectory: (id) => sync.exclusive(() => library.remove(id)),
    scan: (id) => {
      if (!library.directories().some((d) => d.id === id && d.enabled)) throw new Error('请先启用目录')
      return enqueue('scan', { id }, true)
    },
    recordings: (q) => library.list(q),
    metadata: (r) => library.edit(r),
    thumbnail: (id) => library.thumbnail(id),
    asr: async (input) => {
      if (!(await library.source(input.id))) throw new Error('原片离线或已变化')
      if (input.engine === 'offline' && !(await model.status()).ready) throw new Error('请先下载离线模型')
      if (input.engine === 'cloud' && !settings.read().cloud.baseUrl) throw new Error('请先配置云端转写服务')
      return queueAsr(input)
    },
    transcript: (id) => subs.list(id),
    async importSubs(id) {
      const r = await dialog.showOpenDialog(window(), {
        properties: ['openFile'],
        filters: [{ name: '字幕', extensions: ['srt', 'vtt'] }],
      })
      if (r.canceled) return false
      const cues = parseSubtitles(await readFile(r.filePaths[0], 'utf8'))
      db.transaction(() => {
        subs.save(id, 'imported', cues)
        subtitlesReady(id)
      })()
      return true
    },
    editCue: (c) => subs.edit(c.id, c.text),
    async exportSubs({ id, format }) {
      const cues = subs.list(id)
      if (!cues.length) throw new Error('此录像暂无字幕')
      const r = await dialog.showSaveDialog(window(), {
        defaultPath: '字幕-' + id + '.' + format,
        filters: [{ name: '字幕', extensions: [format] }],
      })
      if (r.canceled || !r.filePath) return false
      await writeFile(r.filePath, formatSubtitles(cues, format), 'utf8')
      return true
    },
    search: (q) => search.find(q),
    config: () => settings.public(),
    saveConfig: (input) => {
      db.transaction(() => {
        if (settings.save(input)) {
          search.reset()
          index()
        }
      })()
    },
    model: () => model.status(),
    download: () => enqueue('model', {}, true),
    removeModel: () => {
      if (
        db
          .prepare(
            "SELECT 1 FROM jobs WHERE status IN ('pending','running') AND (type='model' OR (type='asr' AND json_extract(payload_json,'$.engine')='offline'))",
          )
          .get()
      )
        throw new Error('请先取消使用模型的任务')
      return model.remove()
    },
    rebuild: () => {
      if (!settings.read().embedding.baseUrl) throw new Error('请先配置向量模型')
      return db.transaction(() => {
        search.reset()
        return enqueue('embed')
      })()
    },
    cancel: (id) => {
      const row = db.prepare('SELECT type,status,payload_json FROM jobs WHERE id=?').get(id) as
        | { type: string; status: string; payload_json: string }
        | undefined
      queue().cancel(id)
      if (row?.type === 'publish') {
        closeHeld(JSON.parse(row.payload_json).id)
        publisher.cancel(id)
      }
      if (row?.type === 'asr' && row.status === 'pending')
        restoreStatus(JSON.parse(row.payload_json).id, 'pending')
    },
  }
  return {
    handlers,
    methods,
    retryJob: (id: number) => publisher.retry(id),
    start: async () => {
      publisher.recover()
      await cli.start()
      await sync.recover()
      await Promise.all([
        server.start(),
        ...library
          .directories()
          .filter((d) => d.watchEnabled && d.enabled)
          .map((d) => library.watchDirectory(d.id)),
      ])
    },
    stop: () =>
      Promise.all([
        ...Object.values(web).map((r) => r.stop()),
        accounts.stop(),
        cli.stop(),
        sessions.stop(),
        server.stop(),
        library.stop(),
        rc.stop(),
      ]),
  }
}
