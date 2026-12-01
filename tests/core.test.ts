import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { JobQueue } from '../src/main/services/queue'

const migrations = resolve('resources/migrations')
const filename = () => join(mkdtempSync(join(tmpdir(), 'lcut-core-')), 'lcut.db')

test('迁移、中文分词和向量索引随字幕写入、编辑及级联删除', () => {
  const { sqlite } = openDatabase(filename(), migrations)
  try {
    assert.equal(sqlite.pragma('journal_mode', { simple: true }), 'wal')
    assert.equal(sqlite.pragma('foreign_keys', { simple: true }), 1)
    sqlite.exec(`INSERT INTO recordings(id,title) VALUES(1,'测试');
      INSERT INTO transcripts(id,recording_id,engine) VALUES(1,1,'imported');
      INSERT INTO transcript_segments(transcript_id,recording_id,seq,start_ms,end_ms,text) VALUES(1,1,0,0,1000,'今天直播录像');
      INSERT INTO transcript_chunks(id,transcript_id,recording_id,start_ms,end_ms,chunk_text) VALUES(1,1,1,0,1000,'直播');`)
    const search = sqlite.prepare(
      'SELECT rowid FROM transcript_segments_fts WHERE transcript_segments_fts MATCH ?',
    )
    assert.deepEqual(search.get('直播'), { rowid: 1 })
    sqlite.exec("UPDATE transcript_segments SET edited_text='字幕编辑'")
    assert.equal(search.get('直播'), undefined)
    assert.deepEqual(search.get('字幕'), { rowid: 1 })
    const vector = JSON.stringify(Array(512).fill(0.5))
    sqlite.prepare('INSERT INTO vec_transcript_chunks(chunk_id, embedding) VALUES(1, ?)').run(vector)
    assert.deepEqual(
      sqlite
        .prepare('SELECT chunk_id, distance FROM vec_transcript_chunks WHERE embedding MATCH ? AND k = 1')
        .get(vector),
      { chunk_id: 1, distance: 0 },
    )
    sqlite.exec('DELETE FROM recordings')
    assert.equal(search.get('字幕'), undefined)
    assert.equal(sqlite.prepare('SELECT chunk_id FROM vec_transcript_chunks').get(), undefined)
  } finally {
    sqlite.close()
  }
})

test('队列重启恢复、同类型并发、自动重试与手动重试', async () => {
  const file = filename()
  const before = openDatabase(file, migrations)
  before.sqlite.exec(
    "INSERT INTO jobs(type,payload_json,status,attempts,max_attempts) VALUES('probe','{}','running',1,1)",
  )
  before.sqlite.close()
  const db = openDatabase(file, migrations)
  let active = 0,
    peak = 0,
    fail = true
  const states: number[] = []
  const queue = new JobQueue(
    db.orm,
    {
      probe: {
        concurrency: 1,
        async run(job, progress) {
          peak = Math.max(peak, ++active)
          try {
            progress(40)
            await delay(5)
            if (JSON.parse(job.payloadJson).fail && fail) throw new Error('测试失败')
          } finally {
            active--
          }
        },
      },
    },
    () => {
      states.push(...queue.list().map((job) => job.progress))
    },
  )
  async function until(predicate: () => boolean) {
    const end = Date.now() + 5000
    while (!predicate()) {
      assert.ok(Date.now() < end, '等待队列状态超时')
      await delay(10)
    }
  }
  try {
    queue.start()
    const id = queue.enqueue('probe', { fail: true }, 2)
    await until(() => queue.list().some((job) => job.id === id && job.status === 'failed'))
    const [failed, recovered] = queue.list()
    assert.deepEqual([recovered.status, recovered.attempts], ['succeeded', 1])
    assert.deepEqual([failed.attempts, failed.lastError], [2, '测试失败'])
    assert.ok(states.includes(40))
    assert.equal(peak, 1)
    fail = false
    queue.retry(id)
    await until(() => queue.list()[0].status === 'succeeded')
    assert.equal(queue.list()[0].attempts, 1)
    const cancelled = queue.enqueue('probe')
    queue.cancel(cancelled)
    await until(() => queue.list()[0].status === 'cancelled')
  } finally {
    await queue.stop()
    db.sqlite.close()
  }
})

test('待转写录像依修改时间降序，相同时间优先较新编号，驻留完成可插队', async () => {
  const db = openDatabase(':memory:', migrations),
    order: number[] = []
  const queue = new JobQueue(
    db.orm,
    {
      asr: {
        concurrency: 1,
        async run(j) {
          order.push(JSON.parse(j.payloadJson).id)
        },
      },
    },
    () => {},
  )
  try {
    for (const [id, date] of [
      [1, 300],
      [2, 100],
      [3, 300],
      [4, 50],
    ]) {
      db.sqlite
        .prepare('INSERT INTO recordings(id,title,recorded_at) VALUES(?,?,?)')
        .run(id, '节目' + id, date)
      queue.enqueue('asr', { id }, 1, id === 4 ? 2 : 0)
    }
    queue.start()
    for (let i = 0; i < 100 && order.length !== 4; i++) await delay(10)
    assert.deepEqual(order, [4, 3, 1, 2])
  } finally {
    await queue.stop()
    db.sqlite.close()
  }
})
