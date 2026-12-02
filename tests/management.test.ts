import { selectDedupe } from '../src/shared/dedupe-selection'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rename, stat, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { Library, fingerprint } from '../src/main/services/library'
import { LibraryManagement } from '../src/main/services/library/management'
import { Storage } from '../src/main/services/sync/storage'
import { Sync } from '../src/main/services/sync'
import { SidecarManager } from '../src/main/sidecars/manager'
import { Rclone } from '../src/main/sidecars/rclone'
import { JobQueue } from '../src/main/services/queue'
import { Subtitles } from '../src/main/services/asr/subtitles'

test('目录优先、批量队列及删除边界，精确去重核实可读保留项并保留字幕', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-management-'))
  const a = join(root, '本地一'),
    b = join(root, '本地二'),
    nas = join(root, '极空间'),
    trash = join(root, '回收站替身')
  await Promise.all([a, b, nas, trash].map((p) => mkdir(p)))
  const store = openDatabase(':memory:', resolve('resources/migrations')),
    db = store.sqlite
  const tools = new SidecarManager(resolve('resources/bin')),
    rc = new Rclone(tools.directory)
  const storage = new Storage(db, { get: () => undefined, set() {}, remove() {} }, rc)
  const library: Library = new Library(
    db,
    root,
    tools,
    () => 0,
    () => {},
    {
      ready() {},
      match: async () => undefined,
      source: (id, hydrate, loc) => sync.direct(id, hydrate, loc),
      stream: (id, loc, hydrate) => sync.stream(id, loc, hydrate),
    },
  )
  const sync: Sync = new Sync(storage, root, library, () => 0)
  const started: number[] = []
  const queue = new JobQueue(
    store.orm,
    {
      asr: {
        concurrency: 1,
        async run(job) {
          started.push(JSON.parse(job.payloadJson).id)
        },
      },
      sync: {
        concurrency: 1,
        async run(job, p, s) {
          await sync.run(JSON.parse(job.payloadJson), p, s)
        },
      },
    },
    () => {},
  )
  const subs = new Subtitles(db, () => {})
  let recycled = 0
  const manager = new LibraryManagement(
    db,
    library,
    sync,
    root,
    {
      asr: (id, engine) => queue.enqueue('asr', { id, engine }),
      summary: () => {
        throw new Error('没有摘要任务')
      },
      sync: (type, task) => queue.enqueue(type, task, 1),
    },
    (file) => rename(file, join(trash, String(++recycled))),
    () => {},
    subs,
  )
  const signal = AbortSignal.timeout(45_000)
  const directory = (name: string, path: string) =>
    Number(
      db.prepare("INSERT INTO storage_directories(name,path,kind) VALUES(?,?,'local')").run(name, path)
        .lastInsertRowid,
    )
  const record = (title: string, date: number) =>
    Number(
      db.prepare('INSERT INTO recordings(title,recorded_at,duration_ms) VALUES(?,?,?)').run(title, date, 6000)
        .lastInsertRowid,
    )
  async function file(id: number, dir: number, root: string, name: string, content: string) {
    const p = join(root, name)
    await writeFile(p, content)
    const s = await stat(p)
    db.prepare('UPDATE recordings SET file_size=? WHERE id=?').run(s.size, id)
    return Number(
      db
        .prepare(
          'INSERT INTO recording_locations(recording_id,directory_id,relative_path,observed_size,observed_mtime,verified_at) VALUES(?,?,?,?,?,?)',
        )
        .run(id, dir, name, s.size, s.mtimeMs, Date.now()).lastInsertRowid,
    )
  }
  try {
    const high = directory('待整理', a),
      low = directory('次要目录', b)
    const connectionId = storage.saveConnection({
      name: '挂载盘',
      smbHost: nas,
      smbShare: '',
      webdavUrl: '',
      preferProtocol: 'smb_only',
    })
    const remote = storage.saveDir({
      name: '归档',
      connectionId,
      path: '',
      defaultStreamer: '',
      defaultCategory: '',
      indexOnly: false,
      enabled: true,
    })
    manager.priority(high, 20)
    manager.priority(remote, 40)
    assert.deepEqual(
      manager.directories().map((d) => d.priority),
      [40, 20, 0],
    )
    const r = record('同一原片', 100),
      mixed = record('副本别名', 250),
      other = record('独立作品', 990)
    const local = await file(r, high, a, '同一原片.mp4', 'identical video copy')
    const remoteLoc = await file(r, remote, nas, '原片归档.mp4', 'identical video copy')
    const second = await file(mixed, low, b, '同一原片.mp4', 'identical video copy')
    await file(other, low, b, '新视频.mp4', 'unrelated')
    db.prepare('UPDATE recordings SET fast_fingerprint=? WHERE id=?').run(
      await fingerprint(join(a, '同一原片.mp4'), 20),
      r,
    )
    assert.equal(await library.source(r, false), join(nas, '原片归档.mp4'))
    manager.setPolicies({ dedupePolicy: 'prefer_local', readPolicy: 'local_first' })
    assert.equal(await library.source(r, false), join(a, '同一原片.mp4'))
    manager.setPolicies({ dedupePolicy: 'priority', readPolicy: 'priority' })
    const batch = await manager.batch(
      {
        recordingIds: [other, r],
        action: { type: 'metadata', streamerName: '主播甲', category: '比赛', addTags: ['新标签'] },
      },
      signal,
    )
    assert.equal(batch.succeeded, 2)
    assert.equal(manager.query({ category: '比赛' }, 100).length, 2)
    const asr = await manager.batch(
      { recordingIds: [other, r], action: { type: 'asr', engine: 'offline' } },
      signal,
    )
    assert.equal(asr.jobs.length, 2)
    queue.start()
    for (let i = 0; i < 100 && started.length < 2; i++) await wait(10)
    assert.deepEqual(started, [r, other])
    const backup = await manager.batch(
      { recordingIds: [other, r], action: { type: 'backup', directoryId: remote } },
      signal,
    )
    assert.deepEqual([backup.succeeded, backup.skipped], [1, 1])
    for (let i = 0; i < 200 && queue.list().find((j) => j.id === backup.jobs[0])?.status === 'running'; i++)
      await wait(10)
    assert.equal(queue.list().find((j) => j.id === backup.jobs[0])?.status, 'succeeded')
    const suspect = record('同一原片', 300)
    await file(suspect, low, b, '同一原片.flv', 'repack differs')
    subs.save(r, 'imported', [{ startMs: 100, endMs: 900, text: '字幕甲' }])
    subs.save(mixed, 'imported', [{ startMs: 1000, endMs: 1900, text: '字幕乙' }])
    const groups = await manager.duplicates(signal)
    const exact = groups.find((g) => g.kind === 'exact' && g.copies.some((c) => c.id === second))!
    assert.equal(exact.keepLocationId, remoteLoc)
    assert.ok(groups.some((g) => g.kind === 'suspected' && g.copies.some((c) => c.recordingId === suspect)))
    const plan = {
      groups: [{ kind: 'exact' as const, keepLocationId: remoteLoc, deleteLocationIds: [local, second] }],
    }
    await rename(join(nas, '原片归档.mp4'), join(nas, '离线.mp4'))
    assert.equal((await manager.cleanup(plan, signal)).failed, 2)
    assert.ok(await stat(join(a, '同一原片.mp4')))
    await rename(join(nas, '离线.mp4'), join(nas, '原片归档.mp4'))
    const cleaned = await manager.cleanup(plan, signal)
    assert.equal(cleaned.succeeded, 2, JSON.stringify(cleaned))
    assert.equal(manager.select({ storage: 'nas_only' })[0].id, r)
    assert.deepEqual(
      subs.list(r).map((c) => c.text),
      ['字幕甲', '字幕乙'],
    )
    const variantNative = record('保留封装', 420), variantOriginal = record('旧版封装', 430)
    const native = await file(variantNative, high, a, '归档片段.mp4', '完整 MP4')
    const original = await file(variantOriginal, low, b, '归档片段.flv', '完整 FLV')
    const nasVersion = await file(record('远端封装', 435), remote, nas, '归档片段.ts', '可访问的远端 TS')
    subs.save(variantOriginal, 'imported', [{ startMs: 100, endMs: 900, text: '转换前字幕' }])
    const variant = (await manager.duplicates(signal)).find((g) => g.kind === 'format_variant' && g.copies.some((c) => c.id === native))!
    assert.deepEqual(selectDedupe(variant, new Set([low])), { keep: nasVersion, remove: [original] })
    assert.deepEqual(selectDedupe(variant, new Set([low]), 'flv'), { keep: nasVersion, remove: [] })
    const byDirectories = selectDedupe(variant, new Set([low, remote]), 'mp4')
    assert.equal(byDirectories.keep, native)
    assert.deepEqual(new Set(byDirectories.remove), new Set([original, nasVersion]))
    const variants = { groups: [{ kind: variant.kind, keepLocationId: native, deleteLocationIds: byDirectories.remove }] }
    await rename(join(a, '归档片段.mp4'), join(a, '暂时不可用.mp4'))
    assert.equal((await manager.cleanup(variants, signal)).failed, 2)
    await rename(join(a, '暂时不可用.mp4'), join(a, '归档片段.mp4'))
    const variantsCleaned = await manager.cleanup(variants, signal)
    assert.equal(variantsCleaned.succeeded, 2, JSON.stringify(variantsCleaned))
    assert.deepEqual(subs.list(variantNative).map((c) => c.text), ['转换前字幕'])
    await assert.rejects(stat(join(nas, '归档片段.ts')), { code: 'ENOENT' })
    assert.ok(await stat(join(a, '归档片段.mp4')))

    await link(join(a, '归档片段.mp4'), join(b, '硬链接.mp4'))
    const hardStat = await stat(join(b, '硬链接.mp4'))
    const hard = Number(db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path,observed_size,observed_mtime) VALUES(?,?,?,?,?)')
      .run(variantNative, low, '硬链接.mp4', hardStat.size, hardStat.mtimeMs).lastInsertRowid)
    const aliases = await manager.cleanup({ groups: [{ kind: 'exact', keepLocationId: native, deleteLocationIds: [hard] }] }, signal)
    assert.equal(aliases.failed, 1)
    assert.match(aliases.errors[0].message, /同一个物理文件/)
    assert.ok(await stat(join(b, '硬链接.mp4')))

    const recordsOnly = await manager.batch(
      { recordingIds: [suspect], action: { type: 'delete', mode: 'records' } },
      signal,
    )
    assert.equal(recordsOnly.succeeded, 1)
    assert.ok(await stat(join(b, '同一原片.flv')))
    const invalid = record('越界文件', 0)
    await writeFile(join(root, '安全文件.mp4'), '保留')
    db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,?,?)').run(
      invalid,
      high,
      '../安全文件.mp4',
    )
    const failed = await manager.batch(
      { recordingIds: [invalid], action: { type: 'delete', mode: 'files' } },
      signal,
    )
    assert.equal(failed.failed, 1)
    assert.match(failed.errors[0].message, /相对路径/)
    assert.ok(await stat(join(root, '安全文件.mp4')))
    assert.ok(manager.select({}).some((r) => r.id === invalid))
    const gone = await manager.batch({ recordingIds: [r], action: { type: 'delete', mode: 'files' } }, signal)
    assert.equal(gone.succeeded, 1, JSON.stringify(gone))
    await assert.rejects(stat(join(nas, '原片归档.mp4')), { code: 'ENOENT' })
    assert.equal(recycled, 3)
  } finally {
    await queue.stop()
    await sync.stopMonitoring()
    await library.stop()
    await rc.stop()
    await tools.stop()
    db.close()
  }
})
