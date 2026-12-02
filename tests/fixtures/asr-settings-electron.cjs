const assert = require('node:assert/strict')
const { join, resolve } = require('node:path')
const { app } = require('electron')
require('tsx/cjs')
const { modelEndpoint } = require('../agent-provider')
const { openDatabase } = require('../../src/main/db')
const { createMedia } = require('../../src/main/services/media')
const { Vault } = require('../../src/main/services/vault')
const { JobQueue } = require('../../src/main/services/queue')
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
