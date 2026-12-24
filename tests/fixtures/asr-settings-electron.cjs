const assert = require('node:assert/strict')
const { join, resolve } = require('node:path')
const { copyFile, mkdir } = require('node:fs/promises')
const { appendFileSync, readFileSync, statSync, writeFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { app } = require('electron')
require('tsx/cjs')
const { modelEndpoint } = require('../agent-provider')
const { openDatabase } = require('../../src/main/db')
const { createMedia } = require('../../src/main/services/media')
const { Vault } = require('../../src/main/services/vault')
const { JobQueue } = require('../../src/main/services/queue')
const { fingerprint } = require('../../src/main/services/library')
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
    const manualDir = db.sqlite.prepare("INSERT INTO storage_directories(kind,name,path) VALUES('local','转写测试','D:/fixture-retry')").run().lastInsertRowid
    const manualLocation = db.sqlite.prepare("INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,?,?)")
    manualLocation.run(first, manualDir, '失败样片一.mp4')
    manualLocation.run(second, manualDir, '失败样片二.mp4')
    const existing = queue.enqueue('asr', { id: second, engine: 'offline' }, 1)
    const failed = db.sqlite.prepare("INSERT INTO jobs(type,status,payload_json,last_error) VALUES('asr','failed',?,?)")
    failed.run(JSON.stringify({ id: first }), '输入音轨不可读')
    assert.equal(methods.subtitleInit().failed, 1)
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
    failed.run(JSON.stringify({ id: short }), '无可读音轨')
    const ready = add('已有字幕', 860, 2000, [[high, 'present']])
    new Subtitles(sql, () => {}).save(ready, 'imported', [{ startMs: 0, endMs: 500, text: '先跳过我' }])
    const queued = add('独立的 NAS 转写', 880, 2000, [[high, 'present']])
    const otherNasJob = queue.enqueue('asr', { id: queued, engine: 'audio' }, 1)
    const localId = add('本地任务', 500, 1000, [[local, 'present'],[high, 'missing']])
    const localJob = queue.enqueue('asr', { id: localId, engine: 'audio' }, 1)
    add('停用的视频', 999, 1, [[disabled, 'present']])
    assert.deepEqual(
      (({ total, ready, pending, queued, failed }) => [total, ready, pending, queued, failed])(methods.subtitleInit().zspace),
      [6, 1, 3, 1, 1],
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
    failed.run(JSON.stringify({ id: nasFailed }), 'NAS 测试失败')
    assert.equal(methods.subtitleInit({ groupId: 1 }).zspace.directories.find((d) => d.id === low).failed, 1)
    assert.deepEqual(methods.retryFailedAsr({ groupId: 1, directoryId: local, zspaceOnly: true }), [])
    const precise = methods.retryFailedAsr({ groupId: 1, directoryId: low, zspaceOnly: true })
    assert.deepEqual(precise.map((id) => JSON.parse(queue.list().find((j) => j.id === id).payloadJson).id), [nasFailed])
    const state = sql.prepare('SELECT asr_status FROM recordings WHERE id=?').pluck()
    assert.equal(state.get(localFailed), 'failed')
    const manual = Number(failed.run(JSON.stringify({ id: localFailed }), '原片暂时离线').lastInsertRowid)
    services.retryJob(manual)
    assert.equal(state.get(localFailed), 'queued')
    assert.equal(queue.list().find((j) => j.id === manual).status, 'failed')
    assert.ok(queue.list().some((j) => j.id > manual && j.status === 'pending' && JSON.parse(j.payloadJson).id === localFailed))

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
async function waitFor(check) {
  const signal = AbortSignal.timeout(28_000)
  for (;;) {
    const result = check()
    if (result) return result
    await delay(30, undefined, { signal })
  }
}

async function verifyWaitingRecording() {
  const root = join(app.getPath('userData'), 'recording-queue')
  const directory = join(root, '节目')
  await mkdir(directory, { recursive: true })
  const file = join(directory, '仍在录制.ts'), stable = join(directory, '已结束.ts')
  const source = join(root, '完整测试.ts')
  const tools = new SidecarManager(resolve('resources/bin'))
  const store = openDatabase(join(root, '隔离.db'), resolve('resources/migrations'))
  const db = store.sqlite
  let service, queue, producer
  try {
    await tools.run('ffmpeg', ['-v','error','-f','lavfi','-i','color=s=160x96:r=10',
      '-stream_loop','-1','-i',resolve('tests/fixtures/sensevoice-zh.wav'),'-t','28','-c:v','mpeg2video',
      '-c:a','mp2','-f','mpegts',source])
    const media = readFileSync(source)
    const boundary = (portion) => Math.floor(media.length * portion / 188) * 188
    let cursor = boundary(.24), injected = false
    writeFileSync(file, media.subarray(0, cursor))
    writeFileSync(stable, media.subarray(0, boundary(.28)))
    const dir = Number(db.prepare("INSERT INTO storage_directories(kind,name,path,watch_enabled,auto_asr) VALUES('local','节目',?,0,0)").run(directory).lastInsertRowid)
    const add = async (title, path) => {
      const s = statSync(path)
      const id = Number(db.prepare("INSERT INTO recordings(title,recorded_at,file_size,fast_fingerprint) VALUES(?,?,?,?)")
        .run(title, Math.round(s.mtimeMs), s.size, await fingerprint(path, s.size)).lastInsertRowid)
      db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path,observed_size,observed_mtime) VALUES(?,?,?,?,?)')
        .run(id, dir, path === file ? '仍在录制.ts' : '已结束.ts', s.size, s.mtimeMs)
      return id
    }
    const liveId = await add('仍在录制', file), nextId = await add('已结束', stable)
    db.prepare("INSERT INTO jobs(type,payload_json,status,last_error) VALUES('asr',?,'failed','旧尝试失败')").run(JSON.stringify({ id: liveId }))
    const setup = () => {
      service = createMedia(store, root, tools, () => queue, () => null, fetch)
      const handler = service.handlers.asr
      queue = new JobQueue(store.orm, { ...service.handlers, asr: { ...handler, run(job, progress, signal) {
        return handler.run(job, (n) => {
          if (JSON.parse(job.payloadJson).id === liveId && !producer && !injected) {
            injected = true
            appendFileSync(file, media.subarray(cursor))
            cursor = media.length
          }
          progress(n)
        }, signal)
      } } }, () => {})
    }
    setup()
    await service.methods.saveConfig({ quietSeconds: 1 })
    service.methods.automation({ autoAsr:'off', defaultAsr:'offline' })
    const row = (id) => db.prepare('SELECT status,attempts,last_error error FROM jobs WHERE id=?').get(id)
    const transcriptCount = () => Number(db.prepare('SELECT count(*) FROM transcripts WHERE recording_id=?').pluck().get(liveId))
    assert.equal(service.methods.asrRecordingState(liveId).status,'failed')
    const [retry] = service.methods.retryFailedAsr(liveId)
    assert.equal(service.methods.asrRecordingState(liveId).status,'queued')
    assert.deepEqual(service.methods.retryFailedAsr(liveId),[])
    assert.equal(await service.methods.asr({ id:liveId }),retry)
    const next = await service.methods.asr({ id:nextId, engine:'offline' })
    const addBytes = () => {
      const end = Math.min(cursor + 1880, boundary(.80))
      if (end > cursor) appendFileSync(file, media.subarray(cursor,end))
      cursor = end
    }
    addBytes()
    producer = setInterval(addBytes,90)
    queue.start()
    await waitFor(() => row(retry).status === 'waiting')
    assert.equal(row(retry).attempts,0)
    assert.equal(db.prepare("SELECT state FROM recording_locations WHERE recording_id=?").pluck().get(liveId),'present')
    assert.equal(service.methods.asrQueue({tab:'waiting',offset:0}).items.find((item) => item.jobId===retry).title,'仍在录制')
    assert.equal(transcriptCount(),0)
    await waitFor(() => row(next).status === 'succeeded' || row(next).status === 'failed')
    assert.equal(row(next).status,'succeeded',row(next).error)
    assert.equal(row(retry).status,'waiting')
    await queue.stop()
    await service.stop()
    setup()
    queue.start()
    assert.equal(row(retry).status,'waiting')
    clearInterval(producer); producer=undefined
    if (cursor < boundary(.82)) {
      appendFileSync(file,media.subarray(cursor,boundary(.82)))
      cursor=boundary(.82)
    }
    await waitFor(() => injected && row(retry).status === 'waiting')
    assert.equal(transcriptCount(),0)
    assert.equal(row(retry).attempts,0)
    await waitFor(() => ['succeeded','failed'].includes(row(retry).status))
    assert.equal(row(retry).status,'succeeded',row(retry).error)
    const cues=service.methods.transcript(liveId)
    assert.equal(transcriptCount(),1)
    assert.equal(db.prepare('SELECT count(*) FROM recordings').pluck().get(),2)
    assert.ok(cues.at(-1).endMs>20_000)
    assert.match(cues.map(({text})=>text).join(''), /早上.*下午/)
    assert.equal(service.methods.asrRecordingState(liveId).status,'ready')
    assert.equal(service.methods.asrQueue({tab:'failed',offset:0}).counts.failed,0)
    console.log('持续追加与重新启动后完成', { cues:cues.length, end:cues.at(-1).endMs, attempts:row(retry).attempts })
  } finally {
    clearInterval(producer)
    await queue?.stop()
    await service?.stop()
    await tools.stop()
    db.close()
  }
}

async function verifyQueueView() {
  const root = join(app.getPath('userData'), 'queue-pages')
  await mkdir(root, { recursive: true })
  const database = join(root,'隔离.db')
  let store = openDatabase(database, resolve('resources/migrations'))
  const tools = new SidecarManager(resolve('resources/bin'))
  let queue, service
  const setup = () => {
    service = createMedia(store, root, tools, () => queue, () => null, fetch)
    queue = new JobQueue(store.orm, service.handlers, () => {})
  }
  setup()
  try {
    const sql=store.sqlite
    const group=service.methods.saveLibraryGroup({ name:'另一个分组' })
    const insertDir=sql.prepare("INSERT INTO storage_directories(kind,group_id,name,path,priority) VALUES(?,?,?,?,?)")
    const high=Number(insertDir.run('local',1,'高优先',join(root,'优先'),100).lastInsertRowid)
    const ordinary=Number(insertDir.run('local',1,'普通',join(root,'普通'),0).lastInsertRowid)
    const other=Number(insertDir.run('local',group,'另一组',join(root,'另一组'),0).lastInsertRowid)
    const remote=Number(insertDir.run('zspace',1,'指定批次','远端',0).lastInsertRowid)
    const record=sql.prepare('INSERT INTO recordings(title,recorded_at) VALUES(?,?)')
    const add=(title,dir,date)=>{
      const id=Number(record.run(title,date).lastInsertRowid)
      sql.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,?,?)').run(id,dir,title+'.ts')
      return id
    }
    const failure=sql.prepare("INSERT INTO jobs(type,payload_json,status,last_error) VALUES('asr',?,'failed',?)")
    const failed=(id,reason)=>Number(failure.run(JSON.stringify({id}),reason).lastInsertRowid)
    const one=add('本组重复失败',high,30), two=add('跨组故障',other,20), after=add('稍后失败',ordinary,10)
    const first=failed(one,'第一次'), latest=failed(one,'第二次')
    failed(two,'另一组错误')
    failure.run('{损坏的旧任务','无法读取旧任务')
    sql.prepare("INSERT INTO jobs(type,payload_json,status,last_error) VALUES('scan','{}','failed','其他任务')").run()
    const snapshot=service.methods.asrQueue({tab:'failed',groupId:1,offset:0})
    assert.deepEqual(snapshot.items.map((item)=>[item.jobId,item.error]),[[latest,'第二次']])
    await delay(5)
    const future=failed(after,'新的尝试仍失败')
    assert.equal(service.methods.ignoreAsrFailure({groupId:1,asOf:snapshot.asOf,throughJobId:snapshot.throughJobId}),1)
    assert.equal(service.methods.asrRecordingState(one).status,'ignored')
    assert.equal(service.methods.asrQueue({tab:'failed',groupId:1,offset:0}).items[0].jobId,future)
    assert.equal(service.methods.asrQueue({tab:'failed',groupId:group,offset:0}).counts.failed,1)
    assert.equal(sql.prepare('SELECT status FROM jobs WHERE id=?').pluck().get(first),'failed')
    assert.equal(sql.prepare('SELECT count(*) FROM jobs WHERE type=? AND status=?').pluck().get('scan','failed'),1)
    assert.equal(service.methods.asrQueue({tab:'history',groupId:1,offset:0}).items.find((job)=>job.jobId===latest).status,'ignored')
    assert.deepEqual(service.methods.retryFailedAsr(one),[])
    service.retryJob(latest)
    assert.equal(service.methods.asrRecordingState(one).status,'ignored')
    const highRecord=add('优先目录任务',high,1)
    const prioritized=queue.enqueue('asr',{id:highRecord},1)
    const batch=queue.enqueue('asr',{id:add('指定批次任务',remote,1),zspaceInit:remote},1)
    for (let i=0;i<318;i++) queue.enqueue('asr',{id:add('录像 '+i,ordinary,100+i)},1)
    assert.equal(queue.list().length,300)
    const list=service.methods.asrQueue({tab:'pending',groupId:1,offset:0})
    assert.equal(list.counts.pending,320)
    assert.deepEqual(list.items.slice(0,2).map((row)=>row.jobId),[batch,prioritized])
    const last=service.methods.asrQueue({tab:'pending',groupId:1,offset:300})
    assert.equal(last.items.length,20)
    assert.equal(last.items[0].position,301)
    await queue.stop(); await service.stop(); sql.close()
    store=openDatabase(database,resolve('resources/migrations'))
    setup()
    assert.equal(service.methods.asrRecordingState(one).status,'ignored')
    const job=await service.methods.asr({id:one})
    assert.equal(service.methods.asrRecordingState(one).status,'queued')
    store.sqlite.prepare("UPDATE jobs SET status='failed',last_error='本次具体故障',updated_at=? WHERE id=?").run(Date.now(),job)
    assert.equal(service.methods.asrRecordingState(one).error,'本次具体故障')
    assert.ok(service.methods.asrQueue({tab:'failed',groupId:1,offset:0}).items.some((row)=>row.jobId===job))
    console.log('分页及跨组忽略', {pending:list.counts.pending,last:last.items.length,ignored:latest,currentFailure:job})
  } finally {
    await queue.stop()
    await service.stop()
    await tools.stop()
    if (store.sqlite.open) store.sqlite.close()
  }
}


app
  .whenReady()
  .then(verify)
  .then(verifyPriority)
  .then(verifyWaitingRecording)
  .then(verifyQueueView)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )
