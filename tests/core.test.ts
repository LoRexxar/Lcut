import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { JobQueue } from '../src/main/services/queue'
import { JobReader } from '../src/main/services/queue/reader'
import { Diagnostics } from '../src/main/services/diagnostics'
import { reconcileMounts } from '../src/main/services/library/mounts'
import { createMedia } from '../src/main/services/media'
import { SidecarManager } from '../src/main/sidecars/manager'

import { SettingsStore } from '../src/main/services/settings'

test('旧工作台偏好默认自动播放，关闭后重新打开仍生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lcut-prefs-'))
  assert.equal(new SettingsStore(dir).read().autoPlayOnSelect, true)
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ dataDir: dir, tray: false, autoCheck: false }))
  const old = new SettingsStore(dir)
  assert.equal(old.read().autoPlayOnSelect, true)
  old.save({ autoPlayOnSelect: false })
  assert.equal(new SettingsStore(dir).read().autoPlayOnSelect, false)
})

const migrations = resolve('resources/migrations')
const filename = () => join(mkdtempSync(join(tmpdir(), 'lcut-core-')), 'lcut.db')

test('任务视图独立分页并投影真实目标，本地诊断只记录受控字段', async () => {
  const { sqlite, orm } = openDatabase(':memory:', migrations)
  const log = new Diagnostics(mkdtempSync(join(tmpdir(), 'lcut-diag-')), '测试')
  log.install()
  const queue = new JobQueue(orm, { ai_summary: { concurrency: 1, async run(_job, _progress, _signal, stage) {
    stage?.('候选审阅 · 等待模型')
    throw new Error('模型超时 https://example.test/?token=worker-sensitive C:\\Private\\录制.mp4 Cookie: worker-sensitive')
  } } }, () => {})
  try {
    sqlite.exec("INSERT INTO recordings(id,title) VALUES(1,'测试录像')")
    const jobId = queue.enqueue('ai_summary', { id: 1, skill: 'one', key: 'worker-sensitive' }, 1)
    const insert = sqlite.prepare("INSERT INTO jobs(type,payload_json,status) VALUES(?,?,'failed')")
    sqlite.transaction(() => {
      for (let i = 0; i < 360; i++) insert.run('asr', '{"id":1}')
      for (let i = 0; i < 38; i++) insert.run('scan', '{"id":1}')
    })()
    queue.start()
    for (let i = 0; i < 60 && !sqlite.prepare("SELECT 1 FROM jobs WHERE id=? AND status='failed'").get(jobId); i++) await delay(10)
    await log.flush()
    const text = await readFile(join(log.directory, '诊断.jsonl'), 'utf8')
    assert.doesNotMatch(text, /worker-sensitive|录制\.mp4|example\.test/)
    const events = text.trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(events.some((event) => event.jobId === jobId && event.recordingId === 1 && event.result === '超时'))
    const reader = new JobReader(sqlite), names = new Map([['one','中文策略']])
    const first = reader.page({ offset: 0 }, names), second = reader.page({ offset: 35 }, names)
    assert.equal(first.total, 39)
    const shown = second.rows.find((row) => row.id === jobId)!
    assert.equal(shown.target, '测试录像 · 中文策略')
    assert.equal(shown.status, 'failed')
    assert.equal(shown.stage, '候选审阅 · 等待模型')
    assert.equal('payloadJson' in shown, false)
    assert.doesNotMatch(shown.lastError ?? '', /worker-sensitive/)
  } finally {
    await queue.stop()
    sqlite.close()
  }
})

test('0013 旧库升级保留字幕、收藏和外键，新增音频事件为空', async () => {
  const path = filename(), previous = join(path, '..', '旧迁移')
  const journal = JSON.parse(await readFile(join(migrations, 'meta', '_journal.json'), 'utf8')) as
    { entries: { idx: number; tag: string }[] }
  journal.entries = journal.entries.filter(({ idx }) => idx <= 13)
  await mkdir(join(previous, 'meta'), { recursive: true })
  await Promise.all([
    writeFile(join(previous, 'meta', '_journal.json'), JSON.stringify(journal)),
    ...journal.entries.map(({ tag }) => copyFile(join(migrations, tag + '.sql'), join(previous, tag + '.sql'))),
  ])
  const old = openDatabase(path, previous).sqlite
  old.exec(`INSERT INTO recordings(id,title) VALUES(1,'旧录像');
    INSERT INTO transcripts(id,recording_id,engine) VALUES(1,1,'offline');
    INSERT INTO transcript_segments(transcript_id,recording_id,seq,start_ms,end_ms,text) VALUES(1,1,0,0,1000,'旧字幕');
    INSERT INTO highlights(id,recording_id,title,start_ms,end_ms,source) VALUES(1,1,'旧收藏',0,1000,'favorite');
    INSERT INTO extracted_clips(recording_id,highlight_id,title,start_ms,end_ms,video_path) VALUES(1,1,'旧导出',0,1000,'导出.mp4');`)
  old.close()
  const upgraded = openDatabase(path, migrations).sqlite
  try {
    assert.deepEqual(upgraded.prepare('SELECT text,audio_events FROM transcript_segments').get(), { text: '旧字幕', audio_events: null })
    assert.deepEqual(upgraded.prepare('SELECT title,feedback_at FROM highlights').get(), { title: '旧收藏', feedback_at: null })
    assert.deepEqual(upgraded.pragma('foreign_key_check'), [])
    upgraded.exec('DELETE FROM highlights WHERE id=1')
    assert.equal(upgraded.prepare('SELECT highlight_id FROM extracted_clips').pluck().get(), null)
  } finally { upgraded.close() }
})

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
  const queue: JobQueue = new JobQueue(
    db.orm,
    {
      probe: {
        concurrency: 1,
        async run(job, progress) {
          peak = Math.max(peak, ++active)
          try {
            progress(40.9)
            progress(40.1)
            assert.equal(queue.list().find((row) => row.id === job.id)?.progress, 40)
            await delay(5)
            if (JSON.parse(job.payloadJson).fail && fail) throw new Error('测试失败')
          } finally {
            active--
          }
        },
      },
    },
    () => {},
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

test('大库启动扫描保留历史转写，手动补齐与取消合并写入和通知', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lcut-large-'))
  const child = join(root, 'local', 'child'), share = join(root, 'share')
  await Promise.all([mkdir(child, { recursive: true }), mkdir(join(share, 'nas'), { recursive: true })])
  const store = openDatabase(join(root, 'lcut.db'), migrations), db = store.sqlite
  const tools = new SidecarManager(resolve('resources/bin'))
  const media = createMedia(store, root, tools, () => queue, () => null!, fetch)
  let notices = 0
  const queue: JobQueue = new JobQueue(store.orm, media.handlers, () => notices++)
  const scalar = (query: string) => db.prepare(query).pluck().get()
  const asrJobs = () => scalar("SELECT count(*) FROM jobs WHERE type='asr'")
  try {
    db.prepare("INSERT INTO nas_connections(id,name,smb_host,prefer_protocol) VALUES(1,'极空间',?,'smb_only')").run(share)
    db.prepare(`INSERT INTO storage_directories(id,kind,name,path,nas_connection_id,index_only)
      VALUES(10,'local','父目录',?,NULL,0),(11,'local','子目录',?,NULL,0),(12,'zspace','极空间','nas',1,1)`)
      .run(join(root, 'local'), child)
    const files = await Promise.all(Array.from({ length: 1500 }, async (_, i) => {
      const name = '录像' + i + '.mp4'
      const path = join(i < 750 ? child : join(share, 'nas'), name)
      await writeFile(path, name)
      return { name, ...(await stat(path)) }
    }))
    db.transaction(() => {
      const record = db.prepare('INSERT INTO recordings(id,title,recorded_at,file_size,fast_fingerprint) VALUES(?,?,?,?,?)')
      const location = db.prepare(`INSERT INTO recording_locations(recording_id,directory_id,relative_path,state,observed_size,observed_mtime)
        VALUES(?,?,?,?,?,?)`)
      for (const [i, file] of files.entries()) {
        record.run(i + 1, file.name, i, file.size, '历史指纹' + i)
        if (i < 750) location.run(i + 1, 10, 'child\\' + file.name, 'present', file.size, file.mtimeMs)
        else location.run(i + 1, 12, file.name, 'present', file.size, Math.floor(file.mtimeMs))
      }
      for (let i = 0; i < 4250; i++) location.run(1, 10, 'child/历史缺失' + i + '.mp4', 'missing', null, null)
      location.run(1, 11, files[0].name, 'missing', null, null)
      db.exec(`INSERT INTO jobs(type,status,payload_json) VALUES('scan','running','{}'),('sync','running','{}');
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<2000)
        INSERT INTO jobs(type,status,payload_json) SELECT 'health','succeeded','{}' FROM n`)
    })()
    const started = performance.now()
    reconcileMounts(db, 'local')
    const migration = performance.now() - started
    t.diagnostic('5,000 条位置归属迁移 ' + migration.toFixed(1) + ' ms')
    assert.ok(migration < 300)
    assert.equal(scalar('SELECT count(*) FROM recording_locations WHERE directory_id=10'), 0)
    assert.equal(scalar('SELECT count(*) FROM recording_locations WHERE directory_id=11'), 5000)
    assert.equal(scalar("SELECT state FROM recording_locations WHERE directory_id=11 AND relative_path='录像0.mp4'"), 'present')
    assert.equal(queue.list().length, 300)
    assert.deepEqual(queue.list().slice(-2).map(({ id }) => id), [2, 1])

    media.scanAfterStartup()
    for (let i = 0; i < 200 && scalar("SELECT count(*) FROM jobs WHERE status='pending'") !== 3; i++) await delay(10)
    const signal = new AbortController().signal
    const scans = queue.list().filter((job) => job.status === 'pending')
    assert.equal(scans.length, 3)
    for (const job of scans) await media.handlers[job.type].run(job, () => {}, signal)
    assert.equal(asrJobs(), 0)
    assert.equal(scalar('SELECT count(*) FROM recordings'), 1500)

    db.function('test_transaction', () => Number(db.inTransaction))
    db.exec(`CREATE TRIGGER status_transaction BEFORE UPDATE OF asr_status ON recordings
        WHEN NOT test_transaction() BEGIN SELECT raise(ABORT,'缺少录像事务'); END;
      CREATE TRIGGER enqueue_transaction BEFORE INSERT ON jobs WHEN new.type='asr' AND NOT test_transaction()
        BEGIN SELECT raise(ABORT,'缺少入队事务'); END;
      CREATE TRIGGER cancel_transaction BEFORE UPDATE OF status ON jobs WHEN new.type='asr' AND NOT test_transaction()
        BEGIN SELECT raise(ABORT,'缺少取消事务'); END;`)
    media.methods.fillSubtitles(undefined)
    const manual = queue.list().find((job) => job.type === 'scan' && job.payloadJson === '{"id":11,"manual":true}')!
    const fillStart = performance.now()
    await media.handlers.scan.run(manual, () => {}, signal)
    t.diagnostic('扫描并补齐 750 条本地历史字幕 ' + (performance.now() - fillStart).toFixed(1) + ' ms')
    assert.equal(asrJobs(), 750)
    notices = 0
    const cancelStart = performance.now()
    media.methods.setAutoAsr(false)
    t.diagnostic('批量取消 750 条自动转写 ' + (performance.now() - cancelStart).toFixed(1) + ' ms')
    assert.equal(scalar("SELECT count(*) FROM jobs WHERE type='asr' AND status='cancelled'"), 750)
    assert.equal(scalar("SELECT count(*) FROM recordings WHERE asr_status='queued'"), 0)
    await delay(150)
    assert.equal(notices, 1)
  } finally {
    await queue.stop()
    await media.stop()
    await tools.stop()
    db.close()
  }
})

test('目录转写范围过滤入库和补齐，并原子取消自动排队，保留手动及其他开启目录的任务', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lcut-directory-asr-'))
  const paths = ['允许', '待关闭'].map((name) => join(root, name))
  await Promise.all(paths.map((path) => mkdir(path)))
  const store = openDatabase(':memory:', migrations), db = store.sqlite
  const tools = new SidecarManager(resolve('resources/bin'))
  const { methods: api, handlers, stop } = createMedia(store, root, tools, () => queue, () => null!, fetch)
  const queue = new JobQueue(store.orm, handlers, () => {})
  try {
    await api.saveConfig({ quietSeconds: 1 })
    await api.automation({ autoAsr: 'offline' })
    for (const [i, path] of paths.entries()) {
      await api.saveDirectory({ name: String(i), path, defaultStreamer: '', defaultCategory: '', watchEnabled: false, enabled: true })
    }
    const [enabled, disabled] = await api.directories(undefined)
    assert.equal(enabled.autoAsr && disabled.autoAsr, true)
    const video = (dir: number, name: string, color: string) => tools.run('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=64x64:d=1', '-c:v', 'libx264', join(paths[dir], name + '.mp4'),
    ])
    await Promise.all([video(0, '保留排队', 'red'), video(1, '取消排队', 'blue'), video(1, '手动排队', 'green')])
    const scan = async (id: number) => {
      const job = await api.scan(id)
      await handlers.scan.run(queue.list().find((item) => item.id === job)!, () => {}, AbortSignal.timeout(8000))
    }
    await scan(enabled.id)
    await scan(disabled.id)
    const byTitle = () => new Map(db.prepare('SELECT id,title,asr_status FROM recordings').all().map((row) => {
      const record = row as { id: number; title: string; asr_status: string }
      return [record.title, record] as const
    }))
    const stale = byTitle().get('取消排队')!
    const manualId = byTitle().get('手动排队')!.id
    const manual = await api.asr({ id: manualId })
    const keptId = byTitle().get('保留排队')!.id
    const location = db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,?,?)')
    location.run(keptId, disabled.id, '另一份副本.mp4')
    db.function('test_transaction', () => Number(db.inTransaction))
    db.exec(`CREATE TRIGGER asr_directory_transaction BEFORE UPDATE OF auto_asr ON storage_directories
      WHEN NOT test_transaction() BEGIN SELECT raise(ABORT,'缺少目录更新事务'); END;`)
    await api.setDirectoryAutoAsr({ id: disabled.id, autoAsr: false })
    const jobs = () => queue.list().filter((item) => item.type === 'asr')
    assert.deepEqual(jobs().filter((job) => job.status === 'cancelled').map((job) => JSON.parse(job.payloadJson).id), [stale.id])
    assert.equal(byTitle().get('取消排队')?.asr_status, 'pending')
    assert.equal(jobs().find((job) => job.id === manual)?.status, 'pending')
    assert.equal(jobs().find((job) => JSON.parse(job.payloadJson).id === keptId)?.status, 'pending')
    await video(1, '关闭后入库', 'yellow')
    await scan(disabled.id)
    const late = byTitle().get('关闭后入库')!
    assert.equal(late.asr_status, 'pending')
    assert.ok(!jobs().some((job) => JSON.parse(job.payloadJson).id === late.id))
    const before = Math.max(...queue.list().map((job) => job.id))
    await api.fillSubtitles(undefined)
    const fills = queue.list().filter((job) => job.id > before)
    assert.deepEqual(fills.map((job) => [job.type, JSON.parse(job.payloadJson).id]), [['scan', enabled.id]])
    const explicit = await api.asr({ id: late.id })
    assert.equal(JSON.parse(jobs().find((job) => job.id === explicit)!.payloadJson).automatic, false)
    await api.setDirectoryAutoAsr({ id: enabled.id, autoAsr: false })
    assert.throws(() => api.fillSubtitles(undefined), /没有启用自动转写的本地目录/)
  } finally {
    await queue.stop()
    await stop()
    await tools.stop()
    db.close()
  }
})
