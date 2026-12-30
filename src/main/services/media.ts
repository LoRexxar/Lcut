import { ZspaceSubtitles } from './asr/zspace'
import { Waveforms } from './audio/waveform'
import { LibraryManagement } from './library/management'
import {
  normalizeExcludedSubdirs,
  normalizeSubdir,
  parseExcludedSubdirs,
  blacklistImpact,
  lostSourceJobs,
  reconcileMounts,
  relativeMount,
  type ExclusionImpact,
} from './library/mounts'
import type { NasDir } from '../../shared/ipc/nas'
import type { AsrEngine, AsrRefreshCandidate, Card } from '../../shared/ipc/agent'
import { autoHighlightSkills, feedGroupFilter, highlightLocations } from './library/groups'
import { sourceStatus, visibleAsset, visibleDraft, visibleLocation, visibleRecording } from './library/visibility'
import { AssetFiles } from './library/asset-files'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { clipboard, dialog, shell, type BrowserWindow } from 'electron'
import type { Store } from '../db'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import type { SidecarManager } from '../sidecars/manager'
import { Library, type AsrReadiness } from './library'
import { MediaSettings } from './asr/config'
import { Subtitles, parseSubtitles, formatSubtitles } from './asr/subtitles'
import { ModelManager } from './asr/model'
import { Transcriber } from './asr/transcribe'
import { SubtitleSearch } from './search'
import { Vault } from './vault'
import { AgentSettings } from './agent/runtime'
import { makeContactSheet } from './agent/contact-sheet'
import { AgentTools } from './agent/tools'
import { RecordingInsights } from './agent/insights'
import type { HighlightTrace } from './agent/highlight-editor'
import { HighlightSkills } from './agent/skills'
import { PiSessions } from './agent/sessions'
import { Rclone } from '../sidecars/rclone'
import { Storage, relPath } from './sync/storage'
import { Sync, type SyncTask } from './sync'
import { ManualJobError, WaitForRecording, type JobQueue } from './queue'
import { asrRecording } from './queue/asr-order'
import { AsrQueueView } from './queue/asr-view'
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
import { workUrl } from './publish/work-url'
import type { Platform, BiliOptions } from '../../shared/ipc/publish'
import type { PlatformUploader } from './publish/uploader'
import { Publishing } from './publish'
import { PublishAssets } from './publish/assets'
import { basename, join, extname, isAbsolute, relative, sep } from 'node:path'
import { access } from 'node:fs/promises'
import { MediaServer, nativeContainer } from './media-server'
import { Extractor, type ClipJob } from './extractor'
import { reviewCaptions } from './extractor/caption-review'
import { ClipReview } from './extractor/review'
import { soundtracks } from './extractor/effects'
import { arrangeMusic, audioExtensions, MusicLibrary } from './extractor/music-library'
import type { Handler } from './queue'

type Methods = { [K in MediaChannel]: (arg: Params<K>) => MediaResults[K] | Promise<MediaResults[K]> }
type Run = Handler['run']

export function createMedia(
  store: Store,
  dataDir: string,
  tools: SidecarManager,
  queue: () => JobQueue,
  window: () => BrowserWindow,
  request: (url: string, init?: RequestInit) => Promise<Response>,
  sample = join(tools.directory, '..', '..', 'tests', 'fixtures', 'sensevoice-zh.wav'),
  highlightTrace?: HighlightTrace,
) {
  const db = store.sqlite,
    settings = new MediaSettings(db, new Vault(store.orm)),
    model = new ModelManager(dataDir, request, join(tools.directory, '..', 'models', 'sensevoice-int8'))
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
  const waveforms = new Waveforms(dataDir, tools)
  const skills = new HighlightSkills(db, dataDir, join(tools.directory, '..', 'skills'))
  const zspaceSubtitles = new ZspaceSubtitles(db)
  const transcriptionQueue = new AsrQueueView(db)
  const groupRecord = feedGroupFilter
  type AsrInput = Params<'asr'> & { force?: boolean }
  type AsrPayload = AsrInput & { automatic?: boolean; revision?: number | null; zspaceInit?: number; partial?: boolean }
  type ActiveAsr = { id: number; status: string; payload_json: string }
  type AsrCandidate = { id: number; revision: number | null }
  const activeAsr = "FROM jobs WHERE type='asr' AND status IN ('pending','running','waiting')"
  const findActiveAsr = db.prepare(`SELECT id,status,payload_json ${activeAsr}
    AND ${asrRecording('jobs')}=? ORDER BY status='running',id LIMIT 1`)
  const findRevision = db.prepare('SELECT recorded_at FROM recordings WHERE id=?').pluck()
  const updateAsrJob = db.prepare('UPDATE jobs SET priority=max(priority,?),payload_json=? WHERE id=?')
  const wakeAsr = db.prepare("UPDATE jobs SET status='pending',resume_at=NULL WHERE id=? AND status='waiting'")
  function prepareAsr(payload: AsrPayload, active: ActiveAsr | undefined, priority: number) {
    const { denoise, force, automatic, engine, revision } = payload
    if (active) {
      if (active.status !== 'running') {
        const pending = JSON.parse(active.payload_json) as AsrPayload
        if ((force || !pending.force) && (priority || !automatic) && (!automatic || pending.automatic))
          updateAsrJob.run(priority, JSON.stringify({ ...payload, zspaceInit: payload.zspaceInit ?? pending.zspaceInit }), active.id)
        if (payload.partial) wakeAsr.run(active.id)
        return active.id
      }
      const running = JSON.parse(active.payload_json) as AsrPayload
      if (denoise?.enabled &&
          (!running.denoise?.enabled || denoise.thresholdDb !== running.denoise.thresholdDb))
        throw new Error('此录像正在转写，请等待任务结束后再重跑去背景音转写')
      if (force) {
        if (running.force && running.engine === engine && running.revision === revision) return active.id
      } else if (!running.partial || payload.partial || running.revision === revision) return active.id
    }
    return payload
  }
  const queueAsr = db.transaction((input: AsrInput & { partial?: boolean }, automatic = false, priority = 0, zspaceInit?: number) => {
    const revision = findRevision.get(input.id) as number | null | undefined
    if (revision === undefined) throw new Error('录像已移除')
    const result = prepareAsr({ ...input, automatic, revision, zspaceInit }, findActiveAsr.get(input.id) as ActiveAsr | undefined, priority)
    recordingsChanged()
    if (typeof result !== 'number') return queue().enqueue('asr', result, 1, priority)
    queue().notify('asr')
    return result
  })
  const queueAsrBatch = db.transaction((candidates: AsrCandidate[], forceEngine?: AsrEngine, skipActive = false, automatic = false) => {
    if (!candidates.length) return []
    const active = new Map<number, ActiveAsr>()
    const jobs = db.prepare(`SELECT id,status,payload_json,asr_recording_id recordingId
      ${activeAsr}`).all() as (ActiveAsr & { recordingId: number })[]
    for (const job of jobs) {
      const existing = active.get(job.recordingId)
      if (!existing || (job.status === existing.status ? job.id < existing.id : job.status !== 'running'))
        active.set(job.recordingId, job)
    }

    const results = candidates.filter(({ id }) => !skipActive || !active.has(id)).map(({ id, revision }) =>
      prepareAsr({ id, revision, automatic, ...(forceEngine && { engine: forceEngine, force: true }) }, active.get(id), 0))
    const pending = results.filter((result): result is AsrPayload => typeof result !== 'number')
    const inserted = queue().enqueueBatch('asr', pending, 1)
    if (results.length) recordingsChanged()
    if (results.length && !inserted.length) queue().notify('asr')
    let offset = 0
    return results.map((result) => typeof result === 'number' ? result : inserted[offset++])
  })
  const sameSummary = "type='ai_summary' AND json_valid(payload_json) AND json_extract(payload_json,'$.id')=? AND coalesce(json_extract(payload_json,'$.skill'),'')=?"
  function queueSummary(id: number, skill?: string, automatic = false, fresh = false) {
    const transcript = db
      .prepare('SELECT id FROM transcripts WHERE recording_id=? AND is_active=1')
      .pluck()
      .get(id)
    if (!transcript) throw new Error('请先生成或导入字幕')
    const active = db.prepare(`SELECT id FROM jobs WHERE ${sameSummary} AND json_extract(payload_json,'$.transcript')=?
      AND status IN ('pending','running') ORDER BY id DESC LIMIT 1`).pluck().get(id, skill ?? '', transcript) as number | undefined
    if (active) {
      if (!automatic) db.prepare(`UPDATE jobs SET payload_json=json_remove(payload_json,'$.automatic')
        WHERE id=? AND json_extract(payload_json,'$.automatic')=1`).run(active)
      return active
    }
    return queue().enqueue('ai_summary', { id, transcript, skill, ...(automatic && { automatic }), ...(fresh && { fresh: true }) }, 1)
  }
  const rc = new Rclone(tools.directory),
    storage = new Storage(db, new Vault(store.orm), rc)
  const schedule = (type: 'sync' | 'pull', task: SyncTask) => enqueue(type, task, true)
  const deferredSync = new Set<number>()
  let recordingNotice: NodeJS.Timeout | undefined
  function recordingsChanged() {
    recordingNotice ??= setTimeout(() => {
      recordingNotice = undefined
      window()?.webContents.send('recordings-changed')
    }, 120)
  }
  const assetFiles = new AssetFiles(db, recordingsChanged)
  store.trackAssets(assetFiles)
  const hasRecording = (id: number) => !!db.prepare(`SELECT 1 WHERE ${visibleRecording('?')}`).get(id)
  function requireRecording(id: number) {
    if (!hasRecording(id)) throw new Error('录像当前没有可用来源，请检查目录或排除规则')
  }
  const autoAsrDirectory = db.prepare('SELECT 1 FROM storage_directories WHERE id=? AND enabled AND auto_asr AND NOT is_cache')
  function onReady(id: number, dir: number, state: AsrReadiness) {
    recordingsChanged()
    if (!state.partial && deferredSync.delete(id) && !state.reread) sync.trigger('after_asr', id)

    const active = findActiveAsr.get(id) as ActiveAsr | undefined
    if (!state.partial && active?.status === 'waiting') {
      wakeAsr.run(active.id)
      queue().notify('asr')
      return active.id
    }
    if (!state.requested && (aiSettings.read().autoAsr === 'off' || !autoAsrDirectory.get(dir))) return
    if (!state.requested && !state.reread && db.prepare("SELECT 1 FROM recordings WHERE id=? AND asr_status='ignored'").get(id)) return
    if (!state.reread && db.prepare('SELECT 1 FROM transcripts WHERE recording_id=? AND is_active').get(id))
      return
    return queueAsr({ id, partial: state.partial }, !state.requested, state.priority)
  }
  const library: Library = new Library(
    db,
    dataDir,
    tools,
    () => settings.read().quietSeconds * 1000,
    (id) => enqueue('scan', { id }, true),
    {
      changed: recordingsChanged,
      unavailable: onLostSources,
      ready: (id, dir, state) => {
        const job = onReady(id, dir, state)
        if (!state.partial) sync.trigger('after_ready', id, dir, job)
      },
      match: (size, hash, s) => sync.matchRemote(size, hash, s),
      source: (id, hydrate, locationId) => sync.direct(id, hydrate, locationId),
      stream: (id, locationId, hydrate) => sync.stream(id, locationId, hydrate),
    },
  )
  const sync = new Sync(
    storage,
    dataDir,
    library,
    schedule,
    () => settings.read().quietSeconds * 1000,
    onReady,
    (ids) => { onLostSources(ids); recordingsChanged() },
  )
  function fill(dir: number) {
    const candidates = db
      .prepare(
        `SELECT r.id,r.recorded_at revision FROM recordings r WHERE r.asr_status<>'ignored' AND EXISTS(SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
      WHERE l.recording_id=r.id AND l.state='present' AND d.enabled AND d.auto_asr AND d.kind='local' AND NOT d.is_cache AND d.id=?)
      AND NOT EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id=r.id AND t.is_active) ORDER BY r.recorded_at DESC,r.id DESC`,
      )
      .all(dir) as AsrCandidate[]
    queueAsrBatch(candidates, undefined, true, true)
  }
  const source = (id: number) => library.pick(id)
  const musicLibrary = new MusicLibrary(db, dataDir, tools, request, arrangeMusic(aiSettings))
  const extractor = new Extractor(db, dataDir, tools, source, (path, spans, signal) => asr.calibrate(path, spans, signal),
    (parts, hotwords, signal, related) => reviewCaptions(aiSettings, parts, hotwords, signal, related), () => settings.read().hotwords, musicLibrary)
  const clipReview = new ClipReview(db, extractor, source)
  const readWaveform = (id: number, signal?: AbortSignal) => {
    const row = db.prepare('SELECT recorded_at, fast_fingerprint, file_size FROM recordings WHERE id=?').get(id)
    if (!row) throw new Error('录像不存在')
    return waveforms.get(id, JSON.stringify(row), async () => {
      const path = await source(id)
      if (!path) throw new Error('原片离线，请先拉取或检查目录连接')
      return { path, durationMs: extractor.recording(id).durationMs }
    }, signal)
  }
  const insights = new RecordingInsights(db, skills, readWaveform, async (id) => {
    const path = await library.pick(id, false).catch(() => null)
    return path ? (segments, signal) => makeContactSheet(tools, path, segments, signal) : null
  }, async (id, spans, signal) => {
    const path = await library.pick(id, false)
    return path ? asr.calibrate(path, spans, signal) : []
  })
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
  }, (id) => extractor.playbackAsset(id), (id) => extractor.musicPath(id))
  let serverReady: Promise<void> | undefined
  const startServer = () => (serverReady ??= server.start())
  let directoryScan: NodeJS.Timeout | undefined
  const index = () => {
    if (settings.read().embedding.baseUrl) enqueue('embed')
  }
  const search = new SubtitleSearch(
    db,
    settings,
    request,
    async () => true,
    index,
  )
  const subs = new Subtitles(db, index)
  const management = new LibraryManagement(
    db,
    library,
    sync,
    dataDir,
    {
      asr: (id, engine) => queueAsr({ id, engine }),
      summarySkills: () => skills.enabledNames(),
      summary: queueSummary,
      sync: schedule,
    },
    (path) => shell.trashItem(path),
    recordingsChanged,
    subs,
  )
  const agentTools = new AgentTools(
    insights,
    search,
    storage,
    extractor,
    queue,
    (id) => schedule('pull', { action: 'pull', id }),
    management,
    () => methods,
  )
  const sessions = new PiSessions(dataDir, aiSettings, agentTools, (e) =>
    window()?.webContents.send('agent-changed', e),
  )
  function subtitlesReady(id: number, transcript: number, names: string[]) {
    if (library.isPartial(id) || sync.isPartial(id)) deferredSync.add(id)
    else sync.trigger('after_asr', id)
    for (const skill of names) queueSummary(id, skill, true)
  }
  const asr = new Transcriber(dataDir, tools, model, settings, request, aiSettings)

  const handlers: Record<string, { concurrency: number; run: Run }> = {
    library_manage: {
      concurrency: 1,
      async run(job, progress, signal) {
        const { session, card, proposal, snapshot } = JSON.parse(job.payloadJson) as {
          session: string
          card: string
          proposal: Card['proposal']
          snapshot?: string
        }
        const previous = db
          .prepare('SELECT result FROM agent_decisions WHERE card=? AND session=?')
          .get(card, session) as { result: string | null } | undefined
        if (!previous || previous.result) return
        progress(5)
        const result =
          proposal.kind === 'batch_manage' || proposal.kind === 'dedupe_cleanup'
            ? await management.runApproved(proposal, snapshot, signal)
            : null
        if (!result) throw new Error('未知的录像治理操作')
        db.prepare('UPDATE agent_decisions SET result=? WHERE card=? AND session=?').run(
          JSON.stringify(result),
          card,
          session,
        )
        window()?.webContents.send('agent-changed', { id: session })
      },
    },
    publish: { concurrency: 1, run: (j, p, s, stage) => {
      stage?.('向平台提交作品')
      return publisher.run(j, p, s)
    } },
    ai_summary: {
      concurrency: 1,
      async run(job, progress, signal, stage) {
        const { id, transcript, skill, fresh } = JSON.parse(job.payloadJson) as {
          id: number; transcript: number; skill?: string; fresh?: boolean
        }
        if (
          db
            .prepare('SELECT 1 FROM transcripts WHERE id=? AND recording_id=? AND is_active=1')
            .get(transcript, id)
        )
        {
          const polish = extractor.settings().autoPolish && await aiSettings.hasSubtitleReviewModel()
          await insights.summarize(id, aiSettings, progress, signal, skill, highlightTrace, stage, job.id,
            polish ? (finding) => extractor.polishFindings(id, [finding], signal) : undefined, { fresh: !!fresh })
          return
        }
        db.prepare(`UPDATE highlight_runs SET status_json=json_set(status_json,'$.outcome','stale',
          '$.reason','字幕版本已更新，请从头重新分析。','$.active',json('[]')) WHERE job_id=?`).run(job.id)
        throw new ManualJobError('字幕版本已更新，请从头重新分析。')
      },
    },
    sync: {
      concurrency: 1,
      run: (job, p, s, stage) => {
        const input = JSON.parse(job.payloadJson)
        stage?.(({ scan: '核对极空间录像目录', rule: '应用同步规则', backup: '传输并核验备份',
          evict: '核验备份并释放本地空间', clean: '检查本地缓存' } as Record<string, string>)[input.action] ?? '同步文件')
        return sync.run(input, p, s)
      },
    },
    pull: { concurrency: 1, run: (job, p, s, stage) => {
      stage?.('读取并校验极空间副本')
      return sync.run(JSON.parse(job.payloadJson), p, s)
    } },
    extract: {
      concurrency: 1,
      run: (job, p, s, stage) => {
        stage?.('读取源素材与导出设置')
        return extractor.run(JSON.parse(job.payloadJson) as ClipJob, p, s, job.id, stage)
      },
    },
    scan: {
      concurrency: 1,
      async run(job, p, s, stage) {
        const x = JSON.parse(job.payloadJson)
        stage?.('扫描目录与核验可用录像')
        await sync.exclusive(async () => {
          await library.scan(x.id, p, s)
          if (x.manual) fill(x.id)
        })
      },
    },
    model: { concurrency: 1, run: (_job, p, s) => model.download(p, s) },
    embed: { concurrency: 1, run: (_job, p, s) => search.index(p, s) },
    asr: {
      concurrency: 1,
      async run(job, p, signal, stage) {
        const { id, engine, denoise, automatic, force, partial } = JSON.parse(job.payloadJson) as AsrPayload
        if (db.prepare('SELECT 1 FROM transcripts WHERE source_job_id=?').get(job.id)) return
        if (findRevision.get(id) === undefined) throw new Error('录像已移除')
        let local: Awaited<ReturnType<Library['asrLocal']>>
        try {
          stage?.('核验录像副本与录制状态')
          local = await library.asrLocal(id, !!partial)
          const duration = Number(db.prepare('SELECT duration_ms FROM recordings WHERE id=?').pluck().get(id))
          // 自动任务在执行时读取优先级，排队中的旧任务也随配置生效。
          const engines = engine && !automatic ? [engine] : aiSettings.asrPriority()
            .filter((item) => item.enabled).map((item) => item.engine)
          const run = (file: string, length: number) => asr.runChain(engines, async (selected) => {
            stage?.(selected === 'offline' ? '使用离线引擎转写' : '使用已配置引擎转写')
            const lines = await asr.run(file, length, selected, p, signal, denoise)
            if (!lines.length) throw new Error(force ? '刷新未识别出字幕，已保留原版本' : '未识别到语音')
            return lines
          }, signal)
          const result =
            local
              ? await run(local.path, duration)
              : await asr.withRemoteAudio(
                  await sync.asrRemote(id, signal),
                  signal,
                  (file, length) => {
                    db.prepare('UPDATE recordings SET duration_ms=? WHERE id=? AND (duration_ms IS NULL OR duration_ms=0)').run(length, id)
                    return run(file, length)
                  },
                )
          const configured = autoHighlightSkills(db, id, null)
          const names = configured ?? autoHighlightSkills(db, id, await skills.enabledNames())
          signal.throwIfAborted()
          if (local && (!partial || !local.directory)) await library.verifyAsrSource(local)
          signal.throwIfAborted()
          db.transaction(() => {
            const transcript = subs.save(id, result.engine === 'offline' ? 'sensevoice' : result.engine, result.lines, job.id)
            if (transcript !== undefined) subtitlesReady(id, transcript, names)
          })()
          recordingsChanged()
          return result.warning
        } catch (e) {
          if (!signal.aborted && local && (!partial || !local.directory) && !(e instanceof WaitForRecording)) await library.verifyAsrSource(local, e)
          throw e
        }
      },
    },
  }
  function configureAutomation(x: Params<'automation'>) {
    aiSettings.automation(x)
    const engine = x.defaultAsr ?? (x.autoAsr === 'off' ? undefined : x.autoAsr)
    if (engine) aiSettings.setAsrPriority(aiSettings.legacyAsrPriority(engine))
    if (x.autoAsr === 'off') cancelPendingAutomaticAsr()
  }
  const cancelPendingAutomaticAsr = db.transaction((checkDirectories = false) => {
    const pending = db
      .prepare(
        `SELECT id,json_extract(payload_json,'$.id') recordingId FROM jobs
        WHERE type='asr' AND status IN ('pending','waiting') AND json_extract(payload_json,'$.automatic')=1
        AND (NOT ? OR NOT EXISTS(SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
          WHERE l.recording_id=json_extract(jobs.payload_json,'$.id') AND l.state='present'
            AND d.enabled AND d.auto_asr AND NOT d.is_cache))`,
      )
      .all(+checkDirectories) as { id: number; recordingId: number }[]
    queue().cancelPending(pending.map((job) => job.id))
    if (pending.length) recordingsChanged()
  })
  function cancelOutOfScopeHighlights() {
    const ids = db.prepare(`SELECT id FROM jobs WHERE type='ai_summary' AND status='pending'
      AND json_extract(payload_json,'$.automatic')=1 AND NOT EXISTS(
        SELECT 1 ${highlightLocations} AND l.recording_id=json_extract(jobs.payload_json,'$.id'))`).pluck().all() as number[]
    queue().cancelPending(ids)
  }
  const cancelOutOfScopeAsr = () => cancelPendingAutomaticAsr(true)
  function onLostSources(ids: number[]) {
    const jobs = lostSourceJobs(db, ids)
    if (!jobs.length) return
    queue().cancelPending(jobs)
    for (const id of jobs) queue().cancel(id)
  }
  const directoryRecordings = (id: number | undefined) => id === undefined ? [] : db.prepare(
    'SELECT DISTINCT recording_id FROM recording_locations WHERE directory_id=?').pluck().all(id) as number[]
  function applyExclusionImpact(purges: ExclusionImpact[], dirIds: number[], kind: 'local' | 'zspace') {
    for (const id of dirIds) {
      if (kind === 'local') library.forgetExcluded(id)
      else sync.forgetExcluded(id)
    }
    const jobIds = [...new Set(purges.flatMap((p) => p.cancelJobIds))]
    if (jobIds.length) {
      queue().cancelPending(jobIds)
      for (const jobId of jobIds) queue().cancel(jobId)
    }
    if (purges.some((p) => p.matchedLocations > 0)) {
      cancelOutOfScopeAsr()
      cancelOutOfScopeHighlights()
      recordingsChanged()
    }
  }
  const refreshLocations = `FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
    LEFT JOIN library_groups g ON g.id=d.group_id
    WHERE l.recording_id=r.id AND ${visibleLocation('l', 'd')}
      AND (@group IS NULL OR d.group_id=@group) AND (@directory IS NULL OR d.id=@directory)`
  const refreshRecords = `FROM recordings r JOIN transcripts t ON t.recording_id=r.id AND t.is_active
    WHERE t.engine<>@engine AND EXISTS(SELECT 1 ${refreshLocations})`
  function refreshNasMounts(paths: Pick<NasDir, 'connectionId' | 'path' | 'id'>[]) {
    for (const mount of storage.dirs()) {
      if (!paths.some((d) => d.connectionId === mount.connectionId &&
        (d.id === mount.id || relativeMount(d.path, mount.path)))) continue
      sync.clearWaiting(mount.id)
      if (mount.enabled) schedule('sync', { action: 'scan', id: mount.id })
    }
    recordingsChanged()
  }
  const methods: Methods = {
    pubOverview: async () => {
      await assetFiles.refresh()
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
    async pubImport() {
      const r = await dialog.showOpenDialog(window(), {
        title: '导入独立成片',
        properties: ['openFile'],
        filters: [{ name: '视频', extensions: ['mp4', 'mkv', 'mov', 'ts', 'flv', 'avi', 'webm', 'm4v'] }],
      })
      return r.canceled ? null : assets.import(r.filePaths[0])
    },
    pubCoverPreview: (id) => assets.preview(id),
    pubCoverSave: ({ asset, png }) => assets.saveCover(asset, png),
    pubDraftSaved: (id) => publisher.draftSaved(id),
    async pubCoverSource({ asset, ms }) {
      if (ms !== undefined) return assets.coverSource(asset, ms)
      const r = await dialog.showOpenDialog(window(), {
        title: '导入封面底图',
        properties: ['openFile'],
        filters: [{ name: '封面图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
      })
      return r.canceled ? null : assets.coverSource(asset, r.filePaths[0])
    },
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
    aiLogin: (p) => aiSettings.login(p),
    aiLoginOpen: () => shell.openExternal(aiSettings.loginUrl()),
    aiLoginState: () => aiSettings.loginState(),
    aiLoginCancel: () => aiSettings.cancelLogin(),
    aiLoginAnswer: (v) => aiSettings.answer(v),
    aiLogout: (p) => aiSettings.logout(p),
    aiCatalog: () => aiSettings.catalog(),
    aiReloadCatalog: () => aiSettings.reloadCatalog(),
    setVisualHighlightReview: (enabled) => aiSettings.setVisualHighlightReview(enabled),
    setHighlightThinking: (level) => aiSettings.setHighlightThinking(level),
    aiTestProvider: (provider) => aiSettings.testProvider(provider),
    aiTestRole: (role) => aiSettings.testRole(role),
    aiSaveCustomProvider: (input) => aiSettings.saveCustomProvider(input),
    aiDeleteCustomProvider: (id) => aiSettings.deleteCustomProvider(id),
    aiDisableProvider: (input) => aiSettings.disableProvider(input),
    aiChoose: (x) => aiSettings.choose(x),
    aiProviderKey: (x) => aiSettings.providerKey(x),
    automation: configureAutomation,
    asrPriority: () => aiSettings.asrPriority(),
    setAsrPriority: (chain) => aiSettings.setAsrPriority(chain),
    setAutoAsr: (enabled) => {
      aiSettings.automation({ autoAsr: enabled ? aiSettings.public().defaultAsr : 'off' })
      if (!enabled) cancelPendingAutomaticAsr()
    },
    setAsrEngine: (engine) =>
      configureAutomation({
        autoAsr: aiSettings.read().autoAsr === 'off' ? 'off' : engine,
        defaultAsr: engine,
      }),
    asrModel: () => aiSettings.audioSelection(),
    asrRefreshCandidates: ({ groupId, directoryId, targetEngine }) => {
      const rows = db.prepare(`SELECT r.id,r.title,t.engine,r.duration_ms durationMs,r.recorded_at recordedAt,
        (SELECT json_group_array(json_object('group',g.name,'directory',d.name)) ${refreshLocations}) locations
        ${refreshRecords} ORDER BY r.recorded_at DESC,r.id DESC`)
        .all({ group: groupId ?? null, directory: directoryId ?? null, engine: targetEngine }) as
        (Omit<AsrRefreshCandidate, 'locations'> & { locations: string })[]
      return rows.map(({ locations, ...row }) => ({ ...row, locations: JSON.parse(locations) }))
    },
    async asrRefreshHistory({ recordingIds, engine }) {
      await asr.requireReady(engine)
      const candidates = db.prepare(`SELECT r.id,r.recorded_at revision ${refreshRecords}
          AND r.id IN (SELECT value FROM json_each(@ids)) ORDER BY r.recorded_at DESC,r.id DESC`)
          .all({ group: null, directory: null, engine, ids: JSON.stringify(recordingIds) }) as AsrCandidate[]
      return queueAsrBatch(candidates, engine)
    },
    testAsr: async (selected) => {
      const fallback = aiSettings.public().defaultAsr
      const engine = selected === 'llm' ? 'audio' : (selected ?? fallback)
      const config = settings.read()
      const modelLabel =
        engine === 'offline'
          ? 'SenseVoice-Small INT8'
          : engine === 'cloud'
            ? config.cloud.model
            : config.audio.mode === 'custom'
              ? config.audio.endpoint.model
              : (await aiSettings.audioSelection())?.label
      if (!modelLabel) throw new Error('请先配置并保存要测试的语音模型')
      const signal = AbortSignal.timeout(45_000)
      const start = performance.now()
      const sourceDuration = Number(
        await tools.run(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', sample],
          5000,
          signal,
        ),
      )
      if (!(sourceDuration > 0)) throw new Error('内置中文样音缺少有效时长')
      const lines = await asr.run(sample, Math.ceil(sourceDuration * 1000), engine, () => {}, signal)
      if (!lines.length) throw new Error('模型未识别出样音中的语音，请检查配置')
      return {
        engine: engine === 'audio' ? 'llm' : engine,
        modelLabel,
        durationMs: Math.round(performance.now() - start),
        text: lines.map((c) => c.text).join(' '),
      }
    },
    aiDrafts: () => agentTools.drafts(),
    aiSettings: () => aiSettings.public(),
    aiMode: (mode) => { aiSettings.executionMode(mode) },
    async aiReveal({ kind, id }) {
      const job = kind === 'extract' ? db.prepare("SELECT payload_json FROM jobs WHERE id=? AND type='extract' AND status='succeeded'").pluck().get(id) as string | undefined : undefined
      const path = kind === 'asset' ? assets.get(id).path : kind === 'recording' ? await library.source(id, false) : job ? (JSON.parse(job) as ClipJob).file : null
      if (!path) throw new Error('没有可在资源管理器中打开的本地文件')
      await access(path)
      shell.showItemInFolder(path)
    },
    aiSaveSettings: (input) => aiSettings.save(input),
    async highlightResumable({ id, skill, skills: requested }) {
      const catalog = await skills.catalog()
      const names = [...new Set(requested ?? (skill ? [skill] : catalog.enabled))]
      if (names.some((name) => !catalog.skills.some((s) => s.name === name)))
        throw new Error('高光技能不存在，请刷新技能列表')
      return insights.resumableJobs(id, aiSettings, names)
    },
    async aiSummary(input) {
      const { id, skill, skills: requested, mode } = typeof input === 'number'
        ? { id: input, skill: undefined, skills: undefined, mode: undefined }
        : input
      const catalog = await skills.catalog()
      const names = [...new Set(requested ?? (skill ? [skill] : catalog.enabled))]
      if (names.some((name) => !catalog.skills.some((s) => s.name === name)))
        throw new Error('高光技能不存在，请刷新技能列表')
      if (mode === 'resume') {
        const resumable = await insights.resumableJobs(id, aiSettings, names)
        const bySkill = new Map(resumable.map((item) => [item.skill, item.jobId]))
        return db.transaction(() => names.map((name) => {
          const match = bySkill.get(name)
          if (match !== undefined) {
            queue().retry(match, true)
            return match
          }
          return queueSummary(id, name)
        }))()
      }
      return db.transaction(() => names.map((name) => queueSummary(id, name, false, mode === 'fresh')))()
    },
    setHighlightSkills: (names) => skills.setEnabled(names),
    highlightSkills: () => skills.catalog(),
    setHighlightSkill: (name) => skills.select(name),
    async openHighlightSkills() {
      await skills.prepare()
      const reason = await shell.openPath(skills.directory)
      if (reason) throw new Error(reason)
    },
    allHighlights: (input) => insights.allHighlights(input),
    insights: (id) => hasRecording(id) ? insights.get(id) : { summary: '', highlights: [] },
    markHighlight: (x) => insights.mark(x.id, x.status),
    aiCreate: () => sessions.create(),
    aiList: () => sessions.list(),
    aiLoad: (id) => sessions.load(id),
    aiDelete: (id) => sessions.remove(id),
    aiSend: (x) => sessions.send(x.id, x.text, x.recordingIds),
    aiAbort: (id) => sessions.abort(id),
    aiDecide: (x) => sessions.decide(x.session, x.card, x.confirm),
    nasOverview: async () => ({
      connections: storage.connections(),
      directories: storage.dirs(),
      rules: storage.rules(),
      cacheBytes: await sync.cacheBytes(),
    }),
    nasDirs: () => storage.dirs(),
    nasConnections: () => storage.connections(),
    nasTestDraft: (draft) => storage.testDraft(draft),
    nasDiscoverShares: (draft) => storage.discoverShares(draft),
    nasBrowse: ({ connectionId, path }) => storage.browse(connectionId, path),
    nasSave: (c) => sync.exclusive(() => storage.saveConnection(c)),
    nasDelete: (id) => sync.exclusive(() => storage.deleteConnection(id)),
    nasTest: async (id) => (await storage.connect(id, '')).protocol + ' 连接成功，目录可读',
    nasDirSave: (d) =>
      sync.exclusive(() => {
        const previous = storage.dirs().find((dir) => dir.id === d.id)
        const affected = directoryRecordings(d.id)
        const purges: ExclusionImpact[] = []
        const id = storage.saveDir(d, cancelOutOfScopeAsr, cancelOutOfScopeHighlights, (dirId, excludedSubdirs) => {
          purges.push(blacklistImpact(db, dirId, excludedSubdirs))
        })
        applyExclusionImpact(purges, [id], 'zspace')
        onLostSources(affected)
        refreshNasMounts([{ ...d, id }, ...(previous ? [previous] : [])])
      }),
    nasDirsMount: (dirs) =>
      sync.exclusive(() => {
        const purges: ExclusionImpact[] = []
        const ids = db.transaction(() =>
          dirs.map((d) =>
            storage.saveDir(d, cancelOutOfScopeAsr, cancelOutOfScopeHighlights, (dirId, excludedSubdirs) => {
              purges.push(blacklistImpact(db, dirId, excludedSubdirs))
            }),
          ),
        )()
        applyExclusionImpact(purges, ids, 'zspace')
        refreshNasMounts(ids.map((id, i) => ({ ...dirs[i], id })))
      }),
    nasDirDelete: (id) =>
      sync.exclusive(() => {
        const affected = directoryRecordings(id)
        const previous = storage.dirs().find((dir) => dir.id === id)
        storage.deleteDir(id)
        onLostSources(affected)
        sync.clearWaiting(id)
        if (previous) refreshNasMounts([previous])
      }),
    nasScan: (id) => schedule('sync', { action: 'scan', id }),
    ruleSave: (r) => sync.exclusive(() => storage.saveRule(r)),
    ruleDelete: (id) =>
      sync.exclusive(() => {
        db.prepare('DELETE FROM sync_rules WHERE id=?').run(id)
      }),
    ruleRun: (id) => schedule('sync', { action: 'rule', id }),
    locations: (id) => {
      const flags = new Map((db.prepare('SELECT id,enabled,excluded_subdirs_json exclusions FROM storage_directories').all() as
        { id: number; enabled: number; exclusions: string | null }[]).map((row) => [row.id, row]))
      const excluded = db.prepare('SELECT lcut_under_exclusion(?,?)').pluck()
      return storage.locations(id).map((location) => {
        const dir = flags.get(location.directoryId)
        const state = !dir?.enabled ? 'paused' : excluded.get(location.file, dir.exclusions) ? 'excluded' : location.state
        return { ...location, state }
      })
    },
    backup: ({ id, dir }) => schedule('sync', { action: 'backup', id, dir }),
    pull: (id) => schedule('pull', { action: 'pull', id }),
    evict: (id) => schedule('sync', { action: 'evict', id }),
    cacheClean: () => schedule('sync', { action: 'clean' }),
    waveform: readWaveform,
    async playback(id) {
      const path = await source(id)
      if (path) await startServer()
      const { title, durationMs, videoCodec, audioCodec } = extractor.recording(id)
      return {
        nasOnly: db.prepare(`SELECT ${sourceStatus('?')}`).pluck().get(id, id) === 'nas_only',
        title,
        durationMs,
        videoCodec,
        audioCodec,
        url: path ? server.url(id) : null,
        remux: !!path && !nativeContainer(path),
      }
    },
    async allClips(filter) { await assetFiles.refresh(); return extractor.allClips(filter) },
    async libraryAvailable({ recordingId, assetId, draftId }) {
      if (recordingId !== undefined) return hasRecording(recordingId)
      await assetFiles.refresh()
      return draftId !== undefined
        ? !!db.prepare(`SELECT 1 FROM clip_drafts d WHERE d.id=? AND ${visibleDraft('d')}`).get(draftId)
        : !!db.prepare(`SELECT 1 FROM publish_assets a WHERE a.id=? AND ${visibleAsset('a')}`).get(assetId)
    },
    libraryVisibleIds: (ids) => db.prepare(`SELECT value FROM json_each(?) WHERE ${visibleRecording('value')}`)
      .pluck().all(JSON.stringify(ids)) as number[],
    libraryIssues: () => {
      const where = `NOT ${visibleRecording('r.id')}`
      const total = Number(db.prepare(`SELECT count(*) FROM recordings r WHERE ${where}`).pluck().get())
      const recordings = db.prepare(`SELECT title,
        CASE WHEN EXISTS(SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
            WHERE l.recording_id=r.id AND d.enabled AND NOT d.is_cache AND
              lcut_under_exclusion(l.relative_path,d.excluded_subdirs_json)) THEN '来源已排除'
          WHEN EXISTS(SELECT 1 FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
            WHERE l.recording_id=r.id AND NOT d.enabled AND NOT d.is_cache) THEN '目录已停用'
          ELSE '文件缺失或没有索引来源' END reason
        FROM recordings r WHERE ${where} ORDER BY r.recorded_at DESC,r.id DESC LIMIT 30`)
        .all() as { title: string; reason: string }[]
      return { total, recordings }
    },
    async assetPlayback(id) {
      await access(extractor.asset(id).path)
      await startServer()
      return server.url(id, 'assets')
    },
    async clipDraftSave(input) { await assetFiles.refresh(); return clipReview.create(input) },
    async clipDrafts(input) { await assetFiles.refresh(); return clipReview.list(input?.recordingId) },
    async clipDraftGet(id) {
      await assetFiles.refresh()
      const draft = clipReview.get(id)
      if (!draft.assetId) return { draft, playback: await methods.playback(draft.recordingId!) }
      const asset = extractor.playbackAsset(draft.assetId)
      const available = asset && await access(asset.path).then(() => true, () => false)
      const remux = !!available && !nativeContainer(asset.path)
      const codecs = remux ? JSON.parse(await tools.run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name',
        '-of', 'json', asset.path], 12_000)).streams as { codec_type: string; codec_name: string }[] : []
      if (available) await startServer()
      return { draft, playback: { title: draft.range.title, durationMs: asset?.durationMs ?? draft.range.endMs,
        audioCodec: codecs.find(({ codec_type }) => codec_type === 'audio')?.codec_name ?? null,
        videoCodec: codecs.find(({ codec_type }) => codec_type === 'video')?.codec_name ?? '', nasOnly: false, remux,
        url: available ? server.url(draft.assetId, 'assets') : null } }
    },
    clipDraftCaptions: (id) => clipReview.captions(id),
    clipDraftPolish: (id) => clipReview.captions(id, true),
    clipDraftSaveCaptions: ({ id, captions }) => clipReview.saveCaptions(id, captions),
    async clipDraftSrt(id) {
      const cues = clipReview.savedCaptions(id)
      const { filePath, canceled } = await dialog.showSaveDialog(window(), {
        title: '导出已保存的 SRT 字幕', defaultPath: clipReview.get(id).range.title.replace(/[<>:"/\\|?*]/g, '_') + '.srt',
        filters: [{ name: 'SRT 字幕', extensions: ['srt'] }],
      })
      if (canceled || !filePath) return false
      await writeFile(filePath, formatSubtitles(cues, 'srt'), 'utf8')
      return true
    },
    clipDraftMusicTracks: (query) => musicLibrary.tracks(query),
    clipDraftPickMusic: ({ id, track }) => clipReview.pickMusic(id, track),
    clipDraftSaveMusic: (input) => clipReview.saveMusic(input),
    clipDraftMixPreview: (input) => clipReview.preview(input),
    async clipDraftExport(input) {
      return queue().enqueue('extract', await clipReview.export(input), 1)
    },
    async clips(id) { await assetFiles.refresh(); return extractor.list(id) },
    favorites: () => extractor.favorites(),
    favoriteSave: (input) => { requireRecording(input.recordingId); return extractor.favoriteSave(input) },
    favoriteRename: ({ id, title }) => extractor.favoriteRename(id, title),
    favoriteRemove: (id) => extractor.favoriteRemove(id),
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
    clipAutoPolish: (enabled) => extractor.autoPolish(enabled),
    clipSubtitleDraft: ({ recordingId, range, polish }) => extractor.captionDraft(recordingId, range, polish, AbortSignal.timeout(90_000)),
    clipMixPreview: ({ recordingId, range, music, subtitleReview }) => extractor.mixPreview(recordingId, range, music, subtitleReview),
    async clipMusicSources(change) {
      if (!change) return musicLibrary.sources()
      if (change.action === 'online') return musicLibrary.sources({ online: change.value })
      if (change.action === 'refresh') return musicLibrary.sources({ refresh: true })
      if (change.action === 'remove') return musicLibrary.sources({ remove: change.index })
      const result = await dialog.showOpenDialog(window(), { title: '添加本地音乐目录', properties: ['openDirectory', 'multiSelections'] })
      return musicLibrary.sources(result.canceled ? undefined : { add: result.filePaths })
    },
    async clipMusicReference(id) {
      const page = musicLibrary.reference(id)
      if (page) await shell.openExternal(page)
    },
    async clipMusic(kind) {
      let file: string | undefined
      if (kind === 'file') {
        const result = await dialog.showOpenDialog(window(), {
          title: '选择本地配乐', properties: ['openFile'],
          filters: [{ name: '音频文件', extensions: audioExtensions }],
        })
        if (result.canceled) return null
        file = result.filePaths[0]
      }
      const mood = kind === 'builtin' || kind === 'file' ? 'comic' : kind
      const id = await extractor.selectMusic(file, mood)
      await startServer()
      return { id, name: file ? basename(file) : soundtracks[mood].title, url: server.url(id, 'music') }
    },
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
    subtitleInit: (input) => {
      const scope = { group: input?.groupId ?? null }
      const dirs = new Set([...library.directories(), ...storage.dirs()]
        .filter((dir) => scope.group === null || dir.groupId === scope.group).map((dir) => dir.id))
      return {
      total: Number(db.prepare(`SELECT count(*) FROM recordings r WHERE ${groupRecord}`).pluck().get(scope)),
      ready: Number(
        db.prepare(`SELECT count(DISTINCT t.recording_id) FROM transcripts t JOIN recordings r
          ON r.id=t.recording_id WHERE t.is_active AND ${groupRecord}`).pluck().get(scope),
      ),
      failed: Number(db.prepare(`SELECT count(*) FROM recordings r WHERE asr_status='failed' AND ${groupRecord}`).pluck().get(scope)),
      failedItems: db.prepare(`
        SELECT r.id recordingId,r.title,
          (SELECT substr(j.last_error,1,300) FROM jobs j
           WHERE j.type='asr' AND j.status='failed' AND j.asr_recording_id=r.id
           ORDER BY j.id DESC LIMIT 1) error
        FROM recordings r WHERE r.asr_status='failed' AND ${groupRecord} ORDER BY r.recorded_at DESC,r.id DESC LIMIT 100
      `).all(scope) as MediaResults['subtitleInit']['failedItems'],
      active:
        (db
          .prepare(
            `SELECT r.title,j.progress FROM jobs j JOIN recordings r ON r.id=j.asr_recording_id
             WHERE j.type='asr' AND j.status='running' AND ${groupRecord} LIMIT 1`,
          )
          .get(scope) as { title: string; progress: number } | undefined) ?? null,
      engine: aiSettings.read().autoAsr,
      waiting: [...library.waiting(), ...sync.waiting()].filter((file) => dirs.has(file.dir)),
      directories: dirs.size,
      zspace: zspaceSubtitles.state(input?.groupId),
      }
    },
    initZspaceSubtitles(input) {
      return zspaceSubtitles.initialize(input, (id, directoryId) =>
        queueAsr({ id, engine: input.engine }, false, 0, directoryId))
    },
    pauseZspaceSubtitles: (input) => zspaceSubtitles.pause(
      typeof input === 'number' ? input : input?.directoryId,
      (ids) => queue().cancelPending(ids),
      typeof input === 'object' ? input.groupId : undefined,
    ),
    retryFailedAsr: db.transaction((input: Params<'retryFailedAsr'>) => queueAsrBatch(transcriptionQueue.failures(
      typeof input === 'number' ? { recordingId: input } : input ?? {},
    ), undefined, true)),
    asrQueue: (filter) => transcriptionQueue.page(filter, [...library.waiting(), ...sync.waiting()]),
    asrRecordingState: (id) => {
      const status = db.prepare('SELECT asr_status FROM recordings WHERE id=?').pluck().get(id) as string | undefined
      if (!status) throw new Error('录像已移除')
      const error = status === 'failed' ? db.prepare(`SELECT last_error FROM jobs WHERE type='asr' AND ${asrRecording('jobs')}=?
        ORDER BY id DESC LIMIT 1`).pluck().get(id) as string | null | undefined : null
      return { status: (status === 'pending' || status === 'ready') && library.waiting().some((file) => file.recordingId === id) ? 'waiting' : status,
        error: error ?? null }
    },
    ignoreAsrFailure: (filter) => {
      const count = transcriptionQueue.ignore(filter)
      if (count) { queue().notify('asr'); recordingsChanged() }
      return count
    },
    readWaiting: (x) =>
      storage.dirs().some((d) => d.id === x.dir)
        ? sync.exclusive(() => sync.checkNas(x.dir, x.file, true))
        : library.readWaiting(x.dir, x.file),
    fillSubtitles: (input) => {
      const selected = library.directories().filter((dir) =>
        dir.enabled && dir.autoAsr && (input?.groupId === undefined || dir.groupId === input.groupId))
      if (!selected.length) throw new Error('当前范围内没有启用自动转写的本地目录，请在转写设置中开启后重试')
      for (const d of selected)
        enqueue('scan', { id: d.id, manual: true }, true)
    },
    directories: () => library.directories(),
    async chooseFolder() {
      const r = await dialog.showOpenDialog(window(), { properties: ['openDirectory'] })
      return r.canceled ? null : r.filePaths[0]
    },
    async chooseSubfolder({ basePath }) {
      if (!isAbsolute(basePath)) throw new Error('请先填写有效的录像目录路径')
      const base = await realpath(basePath)
      const r = await dialog.showOpenDialog(window(), {
        title: '选择要加入黑名单的子目录',
        defaultPath: base,
        properties: ['openDirectory'],
      })
      if (r.canceled || !r.filePaths[0]) return null
      const picked = await realpath(r.filePaths[0])
      const rel = relative(base, picked)
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel))
        throw new Error('请选择当前录像目录内部的子目录')
      return normalizeSubdir(rel)
    },
    async directorySubdirs({ directoryId, localPath: dirLocalPath, connectionId, nasPath, subpath }) {
      const sub = subpath ? relPath(subpath) : ''
      if (directoryId !== undefined) {
        const row = db
          .prepare('SELECT kind,path,nas_connection_id connectionId FROM storage_directories WHERE id=? AND NOT is_cache')
          .get(directoryId) as { kind: string; path: string; connectionId: number | null } | undefined
        if (!row) throw new Error('录像目录不存在')
        if (row.kind === 'local') return library.listSubdirs(row.path, sub)
        if (!row.connectionId) throw new Error('极空间实例不存在')
        const base = relPath(row.path)
        const target = relPath([base, sub].filter(Boolean).join('/'))
        const folders = await storage.browse(row.connectionId, target)
        return folders.map((folder) => ({
          name: folder.name,
          path: base && folder.path.toLowerCase().startsWith(base.toLowerCase() + '/')
            ? folder.path.slice(base.length + 1)
            : folder.path,
        }))
      }
      if (dirLocalPath) return library.listSubdirs(dirLocalPath, sub)
      if (connectionId !== undefined) {
        const base = relPath(nasPath ?? '')
        const target = relPath([base, sub].filter(Boolean).join('/'))
        const folders = await storage.browse(connectionId, target)
        return folders.map((folder) => ({
          name: folder.name,
          path: base && folder.path.toLowerCase().startsWith(base.toLowerCase() + '/')
            ? folder.path.slice(base.length + 1)
            : folder.path,
        }))
      }
      return []
    },
    saveDirectory: (d) =>
      sync.exclusive(async () => {
        const affected = directoryRecordings(d.id)
        const purges: ExclusionImpact[] = []
        let savedId: number | undefined
        await library.save(d, cancelOutOfScopeAsr, cancelOutOfScopeHighlights, (dirId, excludedSubdirs) => {
          savedId = dirId
          purges.push(blacklistImpact(db, dirId, excludedSubdirs))
        })
        if (savedId !== undefined) applyExclusionImpact(purges, [savedId], 'local')
        onLostSources(affected)
      }),
    removeDirectory: (id) => sync.exclusive(async () => {
      const affected = directoryRecordings(id)
      await library.remove(id)
      onLostSources(affected)
      recordingsChanged()
    }),
    scan: (id) => {
      if (!library.directories().some((d) => d.id === id && d.enabled)) throw new Error('请先启用目录')
      return enqueue('scan', { id }, true)
    },
    scanLibrary: (input) => {
      const { directoryId, groupId } = typeof input === 'number' ? { directoryId: input } : input ?? {}
      const enabled = (dir: { id: number; enabled: boolean; groupId?: number | null }) =>
        dir.enabled && (directoryId === undefined || directoryId === dir.id) &&
        (groupId === undefined || groupId === dir.groupId)
      const local = library.directories().filter(enabled)
      const remote = storage.dirs().filter(enabled)
      if (!local.length && !remote.length) throw new Error('请先启用要扫描的录像目录')
      return [
        ...local.map((d) => enqueue('scan', { id: d.id }, true)),
        ...remote.map((d) => schedule('sync', { action: 'scan', id: d.id })),
      ]
    },
    directoryPriorities: () => management.directories(),
    libraryGroups: () => management.groups(),
    libraryCount: () => Number(db.prepare(`SELECT count(*) FROM recordings r WHERE ${visibleRecording('r.id')}`).pluck().get()),
    libraryFolders: (q) => management.folders(q),
    saveLibraryGroup: db.transaction((input: Params<'saveLibraryGroup'>) => {
      const id = management.saveGroup(input)
      if (input.autoHighlights === false) cancelOutOfScopeHighlights()
      recordingsChanged()
      return id
    }),
    assignDirectoryGroup: (input) => sync.exclusive(() => management.assignDirectory(input)),
    deleteLibraryGroup: (id) => sync.exclusive(() => management.deleteGroup(id)),
    setDirectoryPriority: ({ id, priority }) => management.priority(id, priority),
    setDirectoryAutoHighlights: db.transaction(({ id, autoHighlights }: Params<'setDirectoryAutoHighlights'>) => {
      if (!db.prepare('UPDATE storage_directories SET auto_highlights=? WHERE id=? AND NOT is_cache').run(+autoHighlights, id).changes)
        throw new Error('录像目录不存在')
      if (!autoHighlights) cancelOutOfScopeHighlights()
      recordingsChanged()
    }),
    setDirectoryAutoAsr: db.transaction(({ id, autoAsr }: Params<'setDirectoryAutoAsr'>) => {
      if (!db.prepare('UPDATE storage_directories SET auto_asr=? WHERE id=? AND NOT is_cache').run(+autoAsr, id).changes)
        throw new Error('录像目录不存在')
      if (!autoAsr) cancelOutOfScopeAsr()
      recordingsChanged()
    }),
    setDirectoryExcludedSubdirs: ({ id, excludedSubdirs }) =>
      sync.exclusive(async () => {
        const row = db
          .prepare(
            'SELECT id,kind,enabled,nas_connection_id connectionId,excluded_subdirs_json excludedSubdirsJson FROM storage_directories WHERE id=? AND NOT is_cache',
          )
          .get(id) as
          | { id: number; kind: 'local' | 'zspace'; enabled: number; connectionId: number | null; excludedSubdirsJson: string | null }
          | undefined
        if (!row) throw new Error('录像目录不存在')
        const prev = parseExcludedSubdirs(row.excludedSubdirsJson)
        const next = normalizeExcludedSubdirs(excludedSubdirs)
        const nextKeys = new Set(next.map((item) => item.toLowerCase()))
        const relaxed = prev.some((item) => !nextKeys.has(item.toLowerCase()))
        const purged = db.transaction(() => {
          db.prepare('UPDATE storage_directories SET excluded_subdirs_json=? WHERE id=?').run(JSON.stringify(next), id)
          reconcileMounts(db, row.kind, row.connectionId ?? undefined)
          return blacklistImpact(db, id, next)
        })()
        applyExclusionImpact([purged], [id], row.kind)
        if (row.kind === 'local') {
          await library.watchDirectory(id)
          if (relaxed && row.enabled) enqueue('scan', { id }, true)
        } else if (relaxed && row.enabled) {
          schedule('sync', { action: 'scan', id })
        }
        recordingsChanged()
        return {
          excludedSubdirs: next,
          removedRecordings: purged.hiddenRecordings,
          cancelledJobs: purged.cancelJobIds.length,
        }
      }),
    libraryPolicies: () => management.policies(),
    setLibraryPolicies: (p) => management.setPolicies(p),
    librarySelect: (q) => management.select(q),
    libraryBatchPreview: (input) => Array.isArray(input)
      ? management.preview(input) : management.preview(input.recordingIds, input.groupId),
    libraryBatch: (p) =>
      p.action.type === 'delete'
        ? management.runApproved({ kind: 'batch_manage', input: p }, p.snapshot, AbortSignal.timeout(900000))
        : management.batch(p, AbortSignal.timeout(900000)),
    libraryDuplicates: (input) => management.duplicates(AbortSignal.timeout(180000), input),
    libraryDedupe: (p) => management.cleanup(p, AbortSignal.timeout(900000)),
    recordings: (q) => library.list(q),
    metadata: (r) => library.edit(r),
    thumbnail: (id) => library.thumbnail(id),
    asr: async (input) => {
      if (input.engine) await asr.requireReady(input.engine)
      return queueAsr(input)
    },
    transcript: (id) => hasRecording(id) ? subs.list(id) : [],
    async importSubs(id) {
      const r = await dialog.showOpenDialog(window(), {
        properties: ['openFile'],
        filters: [{ name: '字幕', extensions: ['srt', 'vtt'] }],
      })
      if (r.canceled) return false
      const cues = parseSubtitles(await readFile(r.filePaths[0], 'utf8'))
      const configured = autoHighlightSkills(db, id, null)
      const names = configured ?? autoHighlightSkills(db, id, await skills.enabledNames())
      db.transaction(() => {
        const transcript = subs.save(id, 'imported', cues)
        if (transcript !== undefined) subtitlesReady(id, transcript, names)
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
      return settings.public()
    },
    model: () => model.status(),
    download: () => enqueue('model', {}, true),
    removeModel: () => {
      if (
        db
          .prepare(
            `SELECT 1 FROM jobs WHERE status IN ('pending','running') AND (type='model' OR (type='asr' AND
              (json_extract(payload_json,'$.engine')='offline' OR (? AND (json_extract(payload_json,'$.engine') IS NULL
                OR json_extract(payload_json,'$.automatic')=1)))))`,
          )
          .get(Number(aiSettings.asrPriority().some(({ engine, enabled }) => engine === 'offline' && enabled)))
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
      if (row?.type === 'asr') recordingsChanged()
    },
  }
  return {
    handlers,
    methods,
    jobSkillLabels: () => skills.resolveLabels(),
    retryJob: db.transaction((id: number) => {
      const prior = db.prepare(`SELECT j.payload_json payload,j.status,r.status_json analysis FROM jobs j
        LEFT JOIN highlight_runs r ON r.job_id=j.id WHERE j.id=? AND j.type='ai_summary'`)
        .get(id) as { payload: string; status: string; analysis: string | null } | undefined
      if (prior) {
        if (!['failed', 'cancelled'].includes(prior.status)) return
        const { id: recording, skill } = JSON.parse(prior.payload) as { id: number; skill?: string }
        const newer = db.prepare(`SELECT id,status FROM jobs WHERE ${sameSummary} AND id>? ORDER BY id DESC LIMIT 1`)
          .get(recording, skill ?? '', id) as { id: number; status: string } | undefined
        if (newer) {
          if (newer.status === 'pending' || newer.status === 'running') return
          throw new Error('已有更新的分析记录，请从最新任务继续或从头分析。')
        }
        if (!prior.analysis || JSON.parse(prior.analysis).outcome === 'stale') queueSummary(recording, skill)
        else queue().retry(id, true)
        return
      }
      if (!db.prepare("SELECT 1 FROM jobs WHERE id=? AND type='asr'").get(id)) { publisher.retry(id); return }
      const current = transcriptionQueue.failures({ jobId: id })[0]
      if (!current) return
      const { engine, denoise, force, zspaceInit } = JSON.parse(current.payload) as AsrPayload
      queueAsr({ id: current.id, engine, denoise, force }, false, 0, zspaceInit)
    }),
    recoverPublishing: () => publisher.recover(),
    start: async () => {
      if (aiSettings.read().autoAsr === 'off') cancelPendingAutomaticAsr()
      void cli.start().catch((error) => console.error('投稿引擎准备失败', error))
      await Promise.all([
        sync.exclusive(async () => {
          await sync.recover()
          reconcileMounts(db, 'local')
          for (const c of storage.connections()) reconcileMounts(db, 'zspace', c.id)
          for (const dir of library.directories()) {
            if (dir.excludedSubdirs.length)
              applyExclusionImpact([blacklistImpact(db, dir.id, dir.excludedSubdirs)], [dir.id], 'local')
          }
          for (const dir of storage.dirs()) {
            if (dir.excludedSubdirs.length)
              applyExclusionImpact([blacklistImpact(db, dir.id, dir.excludedSubdirs)], [dir.id], 'zspace')
          }
          db.prepare("DELETE FROM media_settings WHERE key GLOB 'upload-plugin.*'").run()
          recordingsChanged()
        }),
        skills.prepare(),
        assetFiles.start(),
        startServer(),
      ])
    },
    scanAfterStartup: () => {
      directoryScan = setTimeout(() => {
        for (const d of library.directories().filter((d) => d.enabled)) {
          if (d.watchEnabled) void library.watchDirectory(d.id).catch((error) => console.error('目录监听失败', error))
          enqueue('scan', { id: d.id }, true)
        }
        for (const d of storage.dirs().filter((d) => d.enabled)) schedule('sync', { action: 'scan', id: d.id })
      }, 1000)
    },
    stop: async () => {
      clearTimeout(directoryScan)
      await Promise.all([
        ...Object.values(web).map((r) => r.stop()),
        accounts.stop(),
        cli.stop(),
        sessions.stop(),
        aiSettings.stop(),
        serverReady?.catch(() => {}).then(() => server.stop()),
        library.stop(),
        assetFiles.stop(),
        sync.stopMonitoring().finally(() => rc.stop()),
      ]).finally(() => clearTimeout(recordingNotice))
    },
  }
}
