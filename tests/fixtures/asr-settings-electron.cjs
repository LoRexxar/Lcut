const assert = require('node:assert/strict')
const { join, resolve } = require('node:path')
const { copyFile, mkdir } = require('node:fs/promises')
const { setTimeout: delay } = require('node:timers/promises')
const { app } = require('electron')
require('tsx/cjs')
const { modelEndpoint } = require('../agent-provider')
const { openDatabase } = require('../../src/main/db')
const { createMedia } = require('../../src/main/services/media')
const { Vault } = require('../../src/main/services/vault')
const { JobQueue } = require('../../src/main/services/queue')
const { Subtitles } = require('../../src/main/services/asr/subtitles')
const { SidecarManager } = require('../../src/main/sidecars/manager')

async function verify() {
  const db = openDatabase(':memory:', resolve('resources/migrations'))
  const tools = new SidecarManager(resolve('resources/bin'))
  const root = join(app.getPath('userData'), 'data')
  const endpoint = await modelEndpoint()
  const services = createMedia(
    db,
    root,
    tools,
    () => queue,
    () => null,
    fetch,
  )
  const queue = new JobQueue(db.orm, services.handlers, () => {})
  const { methods } = services
  try {
    const offline = await methods.testAsr('offline')
    assert.match(offline.text, /早上.*下午/)
    assert.equal(offline.modelLabel, 'SenseVoice-Small INT8')
    methods.automation({ autoAsr: 'off' })
    await methods.saveConfig({
      hotwords: '星河 => 星禾',
      quietSeconds: 1,
      cloud: { baseUrl: '', model: '' },
      embedding: { baseUrl: '', model: '' },
      audio: {
        mode: 'custom',
        endpoint: { baseUrl: endpoint.url, model: 'test-audio', key: 'asr-only-key' },
      },
    })
    methods.setAsrEngine('audio')
    assert.equal(methods.aiSettings().autoAsr, 'off')
    assert.equal(methods.aiSettings().defaultAsr, 'audio')
    assert.equal(methods.config().audio.endpoint.hasKey, true)
    assert.equal(new Vault(db.orm).get('media.audio'), 'asr-only-key')
    assert.equal(new Vault(db.orm).get('ai.chat'), undefined)
    const result = await methods.testAsr()
    assert.deepEqual([result.engine, result.modelLabel, result.text], ['llm', 'test-audio', '星禾逆转'])
    assert.ok(endpoint.calls.some((c) => c.step === 'audio'))

    const insert = db.sqlite.prepare("INSERT INTO recordings(title,asr_status,recorded_at) VALUES(?,'failed',?)")
    const first = Number(insert.run('失败样片一', 100).lastInsertRowid)
    const second = Number(insert.run('失败样片二', 200).lastInsertRowid)
    const existing = queue.enqueue('asr', { id: second, engine: 'offline' }, 1)
    const failed = db.sqlite.prepare("INSERT INTO jobs(type,status,payload_json,last_error) VALUES('asr','failed',?,?)")
    failed.run(JSON.stringify({ id: first }), '输入音轨不可读')
    assert.equal(methods.subtitleInit().failed, 2)
    assert.equal(methods.subtitleInit().failedItems.find((item) => item.recordingId === first).error, '输入音轨不可读')
    const [retried] = methods.retryFailedAsr()
    assert.notEqual(retried, existing)
    assert.equal(JSON.parse(queue.list().find((j) => j.id === retried).payloadJson).engine, undefined)
    assert.deepEqual(methods.retryFailedAsr(first), [])
    assert.deepEqual(methods.retryFailedAsr(), [])

    const sql = db.sqlite
    const dir = sql.prepare("INSERT INTO storage_directories(kind,name,path,priority,enabled) VALUES(?,?,?,?,?)")
    const high = Number(dir.run('zspace', '高优先目录', '赛事', 100, 1).lastInsertRowid)
    const low = Number(dir.run('zspace', '长视频目录', '回顾', 5, 1).lastInsertRowid)
    const disabled = Number(dir.run('zspace', '停用目录', '离线', 200, 0).lastInsertRowid)
    const local = Number(dir.run('local', '本地', 'D:/fixture', 0, 1).lastInsertRowid)
    const recording = sql.prepare('INSERT INTO recordings(title,recorded_at,duration_ms,asr_status) VALUES(?,?,?,?)')
    const copy = sql.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path,state) VALUES(?,?,?,?)')
    function add(title, date, length, dirs, asr = 'pending') {
      const id = Number(recording.run(title, date, length, asr).lastInsertRowid)
      for (const [directory, status] of dirs) copy.run(id, directory, title + '.mp4', status)
      return id
    }
    const newHigh = add('高目录新录像', 700, 8000, [[high, 'present'],[low, 'present']])
    const oldHigh = add('高目录旧录像', 400, 7000, [[high, 'present']])
    const newLow = add('低目录最新录像', 900, null, [[low, 'present']])
    const short = add('短片', 500, 500, [[low, 'present']], 'failed')
    const ready = add('已有字幕', 860, 2000, [[high, 'present']])
    new Subtitles(sql, () => {}).save(ready, 'imported', [{ startMs: 0, endMs: 500, text: '先跳过我' }])
    const queued = add('独立的 NAS 转写', 880, 2000, [[high, 'present']])
    const otherNasJob = queue.enqueue('asr', { id: queued, engine: 'audio' }, 1)
    const localId = add('本地任务', 500, 1000, [[local, 'present'],[high, 'missing']])
    const localJob = queue.enqueue('asr', { id: localId, engine: 'audio' }, 1)
    add('停用的视频', 999, 1, [[disabled, 'present']])
    assert.deepEqual(
      (({ total, ready, pending, queued, failed }) => [total, ready, pending, queued, failed])(methods.subtitleInit().zspace),
      [6, 1, 4, 1, 1],
    )

    const firstBatch = methods.initZspaceSubtitles({ count: 2 })
    assert.deepEqual(firstBatch.queued.map((item) => item.id), [newHigh, oldHigh])
    assert.equal(firstBatch.remaining, 2)
    const secondBatch = methods.initZspaceSubtitles({ directoryId: low, count: 1, order: 'shortest' })
    assert.deepEqual(secondBatch.queued.map((item) => item.id), [short])
    assert.equal(secondBatch.remaining, 1)
    assert.deepEqual(methods.initZspaceSubtitles({ directoryId: high, count: 5 }).queued, [])
    sql.prepare("UPDATE jobs SET status='running' WHERE id=?").run(firstBatch.jobs[0])
    assert.equal(methods.pauseZspaceSubtitles(high), 1)
    assert.equal(sql.prepare('SELECT asr_status FROM recordings WHERE id=?').pluck().get(oldHigh), 'pending')
    const still = new Map(queue.list().map((job) => [job.id, job.status]))
    assert.equal(still.get(firstBatch.jobs[0]), 'running')
    assert.equal(still.get(firstBatch.jobs[1]), 'cancelled')
    assert.equal(still.get(otherNasJob), 'pending')
    assert.equal(still.get(localJob), 'pending')
    assert.equal(still.get(secondBatch.jobs[0]), 'pending')
    assert.equal(methods.pauseZspaceSubtitles(undefined), 1)

    const lastBatch = methods.initZspaceSubtitles({ count: 3, order: 'oldest' })
    assert.deepEqual(lastBatch.queued.map((item) => item.id), [oldHigh, short, newLow])
    assert.equal(lastBatch.remaining, 0)
    const runOrder = []
    const runner = new JobQueue(db.orm, {
      asr: { concurrency: 1, async run(job) { runOrder.push(job.id) } },
    }, () => {})
    runner.start()
    for (let tries = 0; tries < 50 && runOrder.length < 4; tries++)
      await new Promise((done) => setTimeout(done, 5))
    assert.deepEqual(runOrder.slice(0, 4), [firstBatch.jobs[0], ...lastBatch.jobs])
    await runner.stop()

    sql.prepare('UPDATE storage_directories SET group_id=1 WHERE id IN (?,?)').run(low,local)
    const nasFailed = add('当前目录失败项', 600, 2000, [[low,'present']], 'failed')
    const localFailed = add('其他目录失败项', 600, 2000, [[local,'present']], 'failed')
    assert.equal(methods.subtitleInit({ groupId: 1 }).zspace.directories.find((d) => d.id === low).failed, 1)
    assert.deepEqual(methods.retryFailedAsr({ groupId: 1, directoryId: local, zspaceOnly: true }), [])
    const precise = methods.retryFailedAsr({ groupId: 1, directoryId: low, zspaceOnly: true })
    assert.deepEqual(precise.map((id) => JSON.parse(queue.list().find((j) => j.id === id).payloadJson).id), [nasFailed])
    const state = sql.prepare('SELECT asr_status FROM recordings WHERE id=?').pluck()
    assert.equal(state.get(localFailed), 'failed')
    const manual = Number(failed.run(JSON.stringify({ id: localFailed }), '原片暂时离线').lastInsertRowid)
    services.retryJob(manual)
    assert.equal(state.get(localFailed), 'queued')
    assert.equal(queue.list().find((j) => j.id === manual).status, 'pending')

    const highlight = sql.prepare('INSERT INTO highlights(recording_id,source,title,start_ms,end_ms,status,score) VALUES(?,?,?,100,500,?,?)')
    highlight.run(nasFailed,'ai_auto','赛场回顾','accepted',92)
    highlight.run(localFailed,'pi_agent','精彩反击','candidate',80)
    highlight.run(oldHigh,'ai_auto','其他分组','candidate',99)
    highlight.run(localFailed,'favorite','收藏','candidate',99)
    highlight.run(localFailed,'pi_agent','已删除','dismissed',99)
    const feed = await methods.allHighlights({ groupId: 1, sort: 'score' })
    assert.deepEqual([feed.total,feed.autoCount,feed.acceptedCount], [2,1,1])
    assert.deepEqual(feed.items.map((h) => h.score), [92,80])
    assert.deepEqual((await methods.allHighlights({ groupId: 1, source: 'pi_agent', status: 'candidate',
      minScore: 80, keyword: '反击' })).items.map((h) => h.title), ['精彩反击'])
    assert.equal((await methods.allHighlights({ groupId: 1, source: 'pi_agent', minScore: 90 })).total, 0)
    assert.equal((await methods.allHighlights({ groupId: 1, source: 'ai_auto', status: 'candidate' })).total, 0)
    assert.equal((await methods.allHighlights({ groupId: 1, sort: 'newest', limit: 1 })).items[0].score, 80)

  } finally {
    await queue.stop()
    await services.stop()
    await tools.stop()
    endpoint.close()
    db.sqlite.close()
  }
}

async function verifyPriority() {
  const store = openDatabase(':memory:', resolve('resources/migrations'))
  const db = store.sqlite
  const tools = new SidecarManager(resolve('resources/bin'))
  const root = join(app.getPath('userData'), 'priority')
  const endpoint = await modelEndpoint()
  const service = createMedia(store, root, tools, () => queue, () => null,
    async (url, init) => url.includes('/限流/') ? new Response('', { status: 429 }) : fetch(url, init))
  const queue = new JobQueue(store.orm, service.handlers, () => {})
  const { methods } = service
  const waitForAsr = async (id) => {
    const signal = AbortSignal.timeout(25_000)
    while (true) {
      const job = queue.list().find((job) => job.id === id)
      if (job && ['succeeded', 'failed'].includes(job.status)) return job
      await delay(35, undefined, { signal })
    }
  }
  const engine = (id) => db.prepare('SELECT engine FROM transcripts WHERE recording_id=? AND is_active').pluck().get(id)
  try {
    const skill = 'semantic-chapter-clipper'
    methods.saveLibraryGroup({ id: 1, autoHighlights: true, highlightSkill: skill })
    const group = () => methods.libraryGroups().find((g) => g.id === 1)
    assert.deepEqual(group().highlightSkills, [skill])
    const names = [skill, 'gaming-clutch-moments']
    methods.saveLibraryGroup({ id: 1, highlightSkills: names })
    assert.deepEqual(group().highlightSkills, names)
    assert.equal(group().highlightSkill, skill)
    const disabledGroup = methods.saveLibraryGroup({ name: '剪辑素材' })
    const addDir = db.prepare("INSERT INTO storage_directories(name,kind,path,group_id) VALUES(?,'local',?,?)")
    const addRecording = db.prepare('INSERT INTO recordings(title,recorded_at) VALUES(?,?)')
    const addCopy = db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,?,?)')
    async function add(name, group, date) {
      const dir = join(root, name)
      await mkdir(dir, { recursive: true })
      await copyFile(resolve('tests/fixtures/sensevoice-zh.wav'), join(dir, '样音.wav'))
      const id = Number(addRecording.run(name, date).lastInsertRowid)
      const directory = Number(addDir.run(name, dir, group).lastInsertRowid)
      addCopy.run(id, directory, '样音.wav')
      return { id, directory }
    }
    const live = await add('直播赛事', 1, 200)
    methods.setDirectoryAutoHighlights({ id: live.directory, autoHighlights: true })
    const clips = await add('剪辑素材', disabledGroup, 100)
    await methods.saveConfig({ hotwords: '星河 => 星禾', cloud: { baseUrl: endpoint.url + '/限流', model: 'asr' },
      audio: { mode: 'custom', endpoint: { baseUrl: endpoint.url, model: 'test-audio' } } })
    const first = queue.enqueue('asr', { id: live.id, engine: 'offline', automatic: true }, 1)
    const second = await methods.asr({ id: clips.id })
    const chain = [{ engine: 'cloud', enabled: true }, { engine: 'offline', enabled: true }, { engine: 'audio', enabled: false }]
    methods.setAsrPriority(chain)
    assert.deepEqual(methods.asrPriority(), chain)
    assert.equal(queue.list().length, 2)
    queue.start()
    for (const jobId of [first, second]) {
      const job = await waitForAsr(jobId)
      assert.equal(job.status, 'succeeded', job.lastError)
      assert.match(job.lastError, /429.*回退至内置离线模型 SenseVoice/)
    }
    assert.deepEqual([engine(live.id), engine(clips.id)], ['sensevoice', 'sensevoice'])
    const summaries = queue.list().filter((job) => job.type === 'ai_summary').map((job) => JSON.parse(job.payloadJson))
    assert.deepEqual(summaries.map(({ id, skill }) => [id, skill]).sort(), names.map((name) => [live.id, name]).sort())
    const list = methods.asrRefreshCandidates({ targetEngine: 'audio' })
    assert.deepEqual(list.map((row) => [row.id, row.engine]), [[live.id, 'sensevoice'], [clips.id, 'sensevoice']])
    assert.deepEqual(methods.asrRefreshCandidates({ groupId: 1, targetEngine: 'audio' }).map((row) => row.id), [live.id])
    assert.deepEqual(methods.asrRefreshCandidates({ directoryId: clips.directory, targetEngine: 'audio' }).map((row) => row.id), [clips.id])
    const [cloud] = await methods.asrRefreshHistory({ recordingIds: [clips.id], engine: 'cloud' })
    assert.match((await waitForAsr(cloud)).lastError, /专用云端语音：云端转写 HTTP 429/)
    assert.equal(engine(clips.id), 'sensevoice')
    assert.equal(methods.subtitleInit({ groupId: disabledGroup }).failed, 1)
    const [refresh] = await methods.asrRefreshHistory({ recordingIds: [clips.id, clips.id], engine: 'audio' })
    assert.equal((await waitForAsr(refresh)).status, 'succeeded')
    assert.deepEqual(db.prepare('SELECT engine,is_active FROM transcripts WHERE recording_id=? ORDER BY id').raw().all(clips.id),
      [['sensevoice', 0], ['audio', 1]])
    assert.equal(engine(live.id), 'sensevoice')
  } finally {
    await queue.stop()
    await service.stop()
    await tools.stop()
    endpoint.close()
    db.close()
  }
}
app
  .whenReady()
  .then(verify)
  .then(verifyPriority)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )
