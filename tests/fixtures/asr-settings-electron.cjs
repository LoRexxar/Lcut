const assert = require('node:assert/strict')
const { join, resolve } = require('node:path')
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
    assert.equal(JSON.parse(queue.list().find((j) => j.id === retried).payloadJson).engine, 'audio')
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

  } finally {
    await queue.stop()
    await services.stop()
    await tools.stop()
    endpoint.close()
    db.sqlite.close()
  }
}
app
  .whenReady()
  .then(verify)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )
