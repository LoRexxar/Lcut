import { selectDedupe } from '../src/shared/dedupe-selection'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rename, stat, link, copyFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { Library, fingerprint } from '../src/main/services/library'
import { LibraryManagement } from '../src/main/services/library/management'
import { reconcileMounts } from '../src/main/services/library/mounts'
import { Storage } from '../src/main/services/sync/storage'
import { Sync } from '../src/main/services/sync'
import { SidecarManager } from '../src/main/sidecars/manager'
import { Rclone } from '../src/main/sidecars/rclone'
import { JobQueue } from '../src/main/services/queue'
import { Subtitles } from '../src/main/services/asr/subtitles'
import { createMedia } from '../src/main/services/media'
import { AgentSettings } from '../src/main/services/agent/runtime'

test('1.4.0 与 1.5.0 数据库依次升级，保留目录归属、原字幕及自动化选择', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-groups-migrate-'))
  const previous = join(root, '旧迁移')
  const current = resolve('resources/migrations')
  await mkdir(join(previous, 'meta'), { recursive: true })
  const journal = JSON.parse(await readFile(join(current, 'meta', '_journal.json'), 'utf8')) as
    { entries: { idx: number; tag: string }[] }
  const v15 = journal.entries.find((item) => item.idx === 7)!
  journal.entries = journal.entries.filter((item) => item.idx < 7)
  await Promise.all([
    writeFile(join(previous, 'meta', '_journal.json'), JSON.stringify(journal)),
    ...journal.entries.map(({ tag }) => copyFile(join(current, tag + '.sql'), join(previous, tag + '.sql'))),
  ])
  const path = join(root, '升级.db')
  const old = openDatabase(path, previous).sqlite
  old.exec(`
    INSERT INTO storage_directories(id,name,kind,path,is_cache) VALUES
      (1,'录制','local','D:/录制',0),(2,'归档','zspace','',0),(3,'缓存','local','D:/缓存',1);
    INSERT INTO recordings(id,title) VALUES(1,'旧录像');
    INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(1,2,'旧录像.mp4');
  `)
  old.exec(`INSERT INTO transcripts(id,recording_id,engine,segment_count,word_count) VALUES(1,1,'imported',1,6);
    INSERT INTO transcript_segments(transcript_id,recording_id,seq,start_ms,end_ms,text) VALUES(1,1,0,0,600,'升级保留字幕');`)
  old.close()
  journal.entries.push(v15)
  await Promise.all([
    writeFile(join(previous, 'meta', '_journal.json'), JSON.stringify(journal)),
    copyFile(join(current, v15.tag + '.sql'), join(previous, v15.tag + '.sql')),
  ])
  const v15Db = openDatabase(path, previous).sqlite
  v15Db.exec(`INSERT INTO library_groups(name) VALUES('剪辑素材');
    INSERT INTO storage_directories(name,kind,path,group_id) VALUES('素材','local','D:/素材',2);
    INSERT INTO media_settings(key,value) VALUES('agent','{"autoAsr":"off","defaultAsr":"cloud","autoSummary":true}');`)
  v15Db.close()
  const db = openDatabase(path, current).sqlite
  try {
    assert.deepEqual(db.prepare('SELECT name,auto_highlights,highlight_skill FROM library_groups ORDER BY id').raw().all(),
      [['直播录像', 1, null], ['剪辑素材', 0, null]])
    const ai = new AgentSettings(db, { get: () => undefined, set() {}, remove() {} })
    assert.deepEqual(ai.asrPriority(), [{ engine: 'cloud', enabled: true }, { engine: 'offline', enabled: true }, { engine: 'audio', enabled: false }])
    assert.equal(ai.read().autoAsr, 'off')
    assert.equal(db.prepare("SELECT 1 FROM media_settings WHERE key='asr.priority'").pluck().get(), 1)
    assert.deepEqual(db.prepare('SELECT group_id FROM storage_directories ORDER BY id').pluck().all(), [1, 1, null, 2])
    assert.deepEqual(db.prepare('SELECT auto_asr FROM storage_directories ORDER BY id').pluck().all(), [1, 1, 1, 1])
    assert.deepEqual(db.prepare('SELECT auto_highlights FROM storage_directories ORDER BY id').pluck().all(), [1, 1, 0, 0])
    assert.deepEqual(db.prepare('SELECT excluded_subdirs_json FROM storage_directories ORDER BY id').pluck().all(), ['[]', '[]', '[]', '[]'])
    assert.equal(db.prepare('SELECT relative_path FROM recording_locations').pluck().get(), '旧录像.mp4')
    assert.equal(new Subtitles(db, () => {}).list(1)[0].text, '升级保留字幕')
    assert.equal((db.pragma('foreign_key_check') as unknown[]).length, 0)
  } finally {
    db.close()
  }
})

test('分组限制素材、字幕及清理，父子挂载和文件夹筛选保留真实归属', { timeout: 75_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-library-groups-'))
  const a = join(root, '直播本地')
  const child = join(a, '独立挂载')
  const c = join(root, '素材本地')
  const nas = join(root, '极空间')
  const b = join(nas, '直播备份')
  const d = join(nas, '素材备份')
  await Promise.all([join(a, '月份', '决赛'), child, c, join(b, '独立备份'), d].map((dir) => mkdir(dir, { recursive: true })))
  const store = openDatabase(':memory:', resolve('resources/migrations'))
  const tools = new SidecarManager(resolve('resources/bin'))
  const media = createMedia(store, root, tools, () => queue, () => null!, fetch)
  const queue = new JobQueue(store.orm, media.handlers, () => {})
  const { methods: api } = media
  const signal = AbortSignal.timeout(60_000)
  const save = (name: string, path: string, groupId: number, enabled = true, watchEnabled = false, id?: number) =>
    api.saveDirectory({ id, groupId, name, path, enabled, watchEnabled, defaultStreamer: '', defaultCategory: '' })
  const waitFor = async (check: () => boolean | Promise<boolean>) => {
    while (!(await check())) {
      signal.throwIfAborted()
      await wait(75, undefined, { signal })
    }
  }
  try {
    await api.automation({ autoAsr: 'off' })
    await api.saveConfig({ quietSeconds: 1 })
    const clips = [
      [join(a, '直播原片.mp4'), 'red'],
      [join(a, '月份', '月报.mp4'), 'green'],
      [join(a, '月份', '决赛', '决赛.mp4'), 'blue'],
      [join(child, '独立原片.mp4'), 'yellow'],
      [join(c, '剪辑素材.mp4'), 'black'],
    ]
    await Promise.all(clips.map(([file, color]) => tools.run('ffmpeg',
      ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=160x96:r=10:d=1', '-c:v', 'libx264', file])))
    await copyFile(clips[0][0], join(b, '独立备份', '直播原片.mp4'))
    await copyFile(clips[4][0], join(d, '剪辑素材.mp4'))
    const groupA = (await api.libraryGroups(undefined))[0].id
    const groupC = await api.saveLibraryGroup({ name: '剪辑素材' })
    assert.throws(() => api.saveLibraryGroup({ name: ' 剪辑素材 ' }), /已存在/)
    await save('本地 A', a, groupA, true, true)
    await save('本地 C', c, groupC)
    const connectionId = await api.nasSave({ name: '极空间', smbHost: nas, smbShare: '', webdavUrl: '', preferProtocol: 'smb_only' })
    const saveNas = (name: string, path: string, groupId: number, enabled = true, id?: number) =>
      api.nasDirSave({ id, name, path, groupId, connectionId, indexOnly: true, enabled, defaultStreamer: '', defaultCategory: '' })
    await saveNas('极空间 B', '直播备份', groupA)
    await saveNas('极空间 D', '素材备份', groupC)
    queue.start()
    const A = (await api.directories(undefined)).find((dir) => dir.name === '本地 A')!
    const B = (await api.nasDirs(undefined)).find((dir) => dir.name === '极空间 B')!
    const D = (await api.nasDirs(undefined)).find((dir) => dir.name === '极空间 D')!
    await waitFor(async () => (await api.libraryGroups(undefined)).map((g) => g.recordingCount).join() === '4,1' &&
      (await api.libraryDuplicates({ groupId: groupA })).some((g) => g.copies.length === 2) &&
      (await api.libraryDuplicates({ groupId: groupC })).some((g) => g.copies.length === 2))

    const before = (await api.recordings({ directoryId: A.id })).find((item) => item.title === '独立原片')!
    await save('本地子挂载', child, groupA, true, true)
    const childDir = (await api.directories(undefined)).find((dir) => dir.name === '本地子挂载')!
    assert.equal((await api.recordings({ directoryId: childDir.id }))[0].id, before.id)
    assert.ok(!(await api.recordings({ directoryId: A.id })).some((item) => item.id === before.id))

    await saveNas('极空间子挂载', '直播备份/独立备份', groupA)
    const nasChild = (await api.nasDirs(undefined)).find((dir) => dir.name === '极空间子挂载')!
    assert.equal((await api.recordings({ directoryId: B.id })).length, 0)
    assert.equal((await api.recordings({ directoryId: nasChild.id }))[0].title, '直播原片')
    await waitFor(() => queue.list().every((job) => !['running', 'pending'].includes(job.status)))

    const aTree = await api.libraryFolders({ groupId: groupA, directoryId: A.id })
    assert.deepEqual(aTree.map((folder) => [folder.folderPath, folder.directCount, folder.totalCount]).sort(),
      [['', 1, 3], ['月份', 1, 2], ['月份/决赛', 1, 1]])
    const leaf = { groupId: groupA, directoryId: A.id, folderPath: '月份' }
    assert.deepEqual((await api.recordings(leaf)).map((r) => r.title).sort(), ['决赛', '月报'])
    assert.deepEqual((await api.librarySelect({ ...leaf, includeSubfolders: false })).map((r) => r.title), ['月报'])
    assert.deepEqual((await api.recordings({ groupId: groupC })).map((r) => r.title), ['剪辑素材'])
    assert.deepEqual((await api.librarySelect({ groupId: groupC })).map((r) => r.title), ['剪辑素材'])
    const liveDup = (await api.libraryDuplicates({ groupId: groupA })).find((g) => g.kind === 'exact')!
    assert.deepEqual(liveDup.copies.map((copy) => copy.directory).sort(), ['本地 A', '极空间子挂载'])
    const otherDup = (await api.libraryDuplicates({ groupId: groupC })).find((g) => g.kind === 'exact')!
    const foreign = otherDup.copies.find((copy) => copy.directoryId === D.id)!
    const denied = await api.libraryDedupe({ groupId: groupA,
      groups: [{ kind: 'exact', keepLocationId: liveDup.keepLocationId, deleteLocationIds: [foreign.id] }] })
    assert.equal(denied.failed, 1)
    assert.ok(await stat(join(d, '剪辑素材.mp4')))

    const subs = new Subtitles(store.sqlite, () => {})
    for (const row of [...await api.recordings({ groupId: groupA }), ...await api.recordings({ groupId: groupC })])
      subs.save(row.id, 'imported', [{ startMs: 0, endMs: 500, text: '分组验收词' }])
    assert.deepEqual((await api.search({ groupId: groupC, query: '分组验收词', mode: 'keyword' })).map((hit) => hit.title), ['剪辑素材'])
    assert.equal((await api.subtitleInit({ groupId: groupC })).zspace.total, 1)
    assert.deepEqual((await api.initZspaceSubtitles({ groupId: groupC, directoryId: nasChild.id, count: 2 })).queued, [])

    const jobsBeforeMove = queue.list().length
    await api.assignDirectoryGroup({ directoryId: childDir.id, groupId: groupC })
    await api.assignDirectoryGroup({ directoryId: nasChild.id, groupId: groupC })
    assert.deepEqual((await api.libraryGroups(undefined)).map((group) => [group.directoryCount, group.recordingCount]), [[2, 3], [4, 3]])
    assert.equal((await api.libraryFolders({ groupId: groupC, directoryId: childDir.id }))[0].totalCount, 1)
    assert.equal((await api.directoryPriorities(undefined)).find((dir) => dir.id === nasChild.id)?.recordingCount, 1)
    assert.equal(queue.list().length, jobsBeforeMove)
    await api.assignDirectoryGroup({ directoryId: childDir.id, groupId: groupA })
    await api.assignDirectoryGroup({ directoryId: nasChild.id, groupId: groupA })

    await save('本地子挂载', child, groupA, false, false, childDir.id)
    assert.ok((await api.recordings({ directoryId: A.id })).some((item) => item.id === before.id))
    await saveNas('极空间子挂载', '直播备份/独立备份', groupA, false, nasChild.id)
    assert.equal((await api.recordings({ directoryId: B.id }))[0].title, '直播原片')
    await api.deleteLibraryGroup(groupC)
    assert.equal((await api.nasDirs(undefined)).find((dir) => dir.id === D.id)?.groupId, groupA)
    await assert.rejects(async () => api.deleteLibraryGroup(groupA), /至少保留/)
  } finally {
    await queue.stop()
    await media.stop()
    await tools.stop()
    store.sqlite.close()
  }
})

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
      summarySkills: async () => ['livestream-highlights'], summary: () => {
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
    assert.equal(manager.directories().find((d) => d.id === remote)?.autoAsr, false)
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
    for (let i = 0; i < 200 && queue.list().some((j) => j.id === backup.jobs[0] &&
      (j.status === 'pending' || j.status === 'running')); i++)
      await wait(10)
    assert.equal(queue.list().find((j) => j.id === backup.jobs[0])?.status, 'succeeded')
    const suspect = record('同一原片', 300)
    await file(suspect, low, b, '同一原片.flv', 'repack differs')
    subs.save(r, 'imported', [{ startMs: 100, endMs: 900, text: '字幕甲' }])
    subs.save(mixed, 'imported', [{ startMs: 1000, endMs: 1900, text: '字幕乙' }])
    const groups = await manager.duplicates(signal)
    const exact = groups.find((g) => g.kind === 'exact' && g.copies.some((c) => c.id === second))!
    assert.equal(exact.keepLocationId, remoteLoc)
    assert.ok(groups.some((g) => g.kind === 'format_variant' && g.copies.some((c) => c.recordingId === suspect)))
    assert.ok(!groups.some((g) => g.kind === 'suspected' && g.copies.some((c) => c.recordingId === suspect)))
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
    const variantNative = record('赛事回顾', 420), variantOriginal = record('旧版封装', 430)
    const native = await file(variantNative, high, a, '归档片段.mp4', '完整 MP4')
    const original = await file(variantOriginal, low, b, '归档　片段！.flv', '完整 FLV')
    const remoteRecord = record('赛事 · 回顾', 435)
    db.prepare('UPDATE recordings SET duration_ms=NULL WHERE id=?').run(remoteRecord)
    const nasVersion = await file(remoteRecord, remote, nas, '直播导出.ts', '可访问的远端 TS')
    db.prepare('UPDATE recordings SET title=? WHERE id=?').run('赛事回顾', variantOriginal)
    subs.save(variantNative, 'imported', [{ startMs: 0, endMs: 100, text: '转换后字幕' }])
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
    assert.deepEqual(subs.list(variantNative).map((c) => c.text), ['转换后字幕', '转换前字幕'])
    await assert.rejects(stat(join(nas, '直播导出.ts')), { code: 'ENOENT' })
    assert.ok(await stat(join(a, '归档片段.mp4')))

    await Promise.all([join(a, '同批'), join(a, '不同子目录')].map((dir) => mkdir(dir)))
    const current = record('当前封装', 450), legacy = record('旧封装', 451)
    const mp4 = await file(current, high, a, '同批/live.mp4', '当前封装')
    const flv = await file(legacy, high, a, '同批/live.flv', '旧封装')
    const anotherFolder = await file(record('旧封装', 452), high, a, '不同子目录/live.flv', '独立录像')
    await file(record('当前封装', 453), high, a, '同批/li-ve.ts', '其他录像')
    const backupCopy = await file(current, remote, nas, 'live.mp4', '当前封装')
    subs.save(legacy, 'imported', [{ startMs: 0, endMs: 400, text: '沿用旧封装字幕' }])
    const scope = { directoryId: high, sameDirectoryOnly: true, kind: 'format_variant' as const }
    const [sameFolder, ...extra] = await manager.duplicates(signal, scope)
    assert.deepEqual(extra, [])
    assert.deepEqual([sameFolder.sameDirectory, sameFolder.directoryName, sameFolder.folderPath], [true, '待整理', '同批'])
    assert.deepEqual(sameFolder.copies.map((copy) => copy.id), [mp4, flv])
    const choice = selectDedupe(sameFolder, new Set([high]), 'mp4')
    assert.deepEqual(choice, { keep: mp4, remove: [flv] })
    const planFor = (deleteLocationIds: number[]) => ({
      directoryId: high, sameDirectoryOnly: true,
      groups: [{ kind: sameFolder.kind, keepLocationId: choice.keep, deleteLocationIds }],
    })
    assert.equal((await manager.cleanup(planFor([backupCopy]), signal)).failed, 1)
    assert.equal((await manager.cleanup(planFor([anotherFolder]), signal)).failed, 1)
    assert.equal((await manager.cleanup(planFor(choice.remove), signal)).succeeded, 1)
    assert.equal(subs.list(current)[0].text, '沿用旧封装字幕')
    assert.ok(await stat(join(a, '同批', 'live.mp4')))
    assert.ok(await stat(join(nas, 'live.mp4')))
    await assert.rejects(stat(join(a, '同批', 'live.flv')), { code: 'ENOENT' })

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
    assert.equal(recycled, 4)
  } finally {
    await queue.stop()
    await sync.stopMonitoring()
    await library.stop()
    await rc.stop()
    await tools.stop()
    db.close()
  }
})

test('旧索引按独立挂载规则处理，Windows 路径不误排除同前缀目录', async () => {
  const store = openDatabase(':memory:', resolve('resources/migrations'))
  const db = store.sqlite
  const tools = new SidecarManager(resolve('resources/bin'))
  const library = new Library(db, '', tools, () => 0, () => {})
  try {
    db.prepare(`INSERT INTO storage_directories(id,kind,name,path,group_id,excluded_subdirs_json) VALUES
      (1,'local','父目录','D:/父目录',1,'[]'),(2,'local','独立挂载','D:/父目录/独立',1,?)`).run('["Ärea/Old"]')
    db.exec("INSERT INTO recordings(id,title) VALUES(1,'应被排除'),(2,'同前缀保留')")
    const location = db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,1,?)')
    location.run(1, '独立\\äREA\\OLD\\素材.mp4')
    location.run(2, '独立\\äREA\\OLD_副本\\素材.mp4')
    reconcileMounts(db, 'local')
    assert.deepEqual(library.list({}).map(({ id }) => id), [2])
    assert.equal(db.prepare('SELECT count(*) FROM recording_locations WHERE directory_id=2').pluck().get(), 2)
    db.exec("UPDATE storage_directories SET excluded_subdirs_json='[]' WHERE id=2")
    assert.deepEqual(library.list({}).map(({ id }) => id).sort(), [1, 2])
  } finally { await library.stop(); await tools.stop(); db.close() }
})

test('排除子目录保留创作，在本地、极空间、搜索和任务同步生效并可恢复', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-blacklist-'))
  const localDir = join(root, '本地录像')
  const normalSub = join(localDir, '正常切片')
  const blockedSub = join(localDir, '废片缓存')
  const blockedDeep = join(blockedSub, '深层')
  const nasRoot = join(root, '极空间')
  const nasDir = join(nasRoot, '直播归档')
  const nasBlocked = join(nasDir, '忽略目录')
  const nasNormal = join(nasDir, '正片')
  await Promise.all(
    [normalSub, blockedDeep, nasBlocked, nasNormal].map((dir) => mkdir(dir, { recursive: true })),
  )
  const store = openDatabase(':memory:', resolve('resources/migrations'))
  const tools = new SidecarManager(resolve('resources/bin'))
  const media = createMedia(store, root, tools, () => queue, () => null!, fetch)
  const queue = new JobQueue(store.orm, media.handlers, () => {})
  const { methods: api } = media
  const signal = AbortSignal.timeout(75_000)
  const waitFor = async (check: () => boolean | Promise<boolean>) => {
    while (!(await check())) {
      signal.throwIfAborted()
      await wait(75, undefined, { signal })
    }
  }
  const makeVideo = (file: string, color: string) =>
    tools.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=160x96:r=10:d=1`, '-c:v', 'libx264', file])

  try {
    await api.automation({ autoAsr: 'off' })
    await api.saveConfig({ quietSeconds: 1 })
    const rootClip = join(localDir, '根录像.mp4')
    const normalClip = join(normalSub, '正常录像.mp4')
    const blockedClip = join(blockedSub, '废片一.mp4')
    const blockedDeepClip = join(blockedDeep, '废片二.mp4')
    const sharedClip = join(blockedSub, '双副本录像.mp4')
    const nasNormalClip = join(nasNormal, '远端正片.mp4')
    const nasBlockedClip = join(nasBlocked, '远端废片.mp4')
    await Promise.all([
      makeVideo(rootClip, 'red'),
      makeVideo(normalClip, 'green'),
      makeVideo(blockedClip, 'blue'),
      makeVideo(blockedDeepClip, 'yellow'),
      makeVideo(sharedClip, 'cyan'),
      makeVideo(nasNormalClip, 'magenta'),
      makeVideo(nasBlockedClip, 'white'),
    ])
    // 让双副本录像在极空间正片目录也存在一份，用于验证仅移除黑名单副本而不删除跨目录录像。
    await copyFile(sharedClip, join(nasNormal, '双副本录像.mp4'))

    const groupId = (await api.libraryGroups(undefined))[0].id
    await api.saveDirectory({
      groupId,
      name: '本地主库',
      path: localDir,
      defaultStreamer: '',
      defaultCategory: '',
      enabled: true,
      watchEnabled: false,
      autoAsr: false,
      autoHighlights: false,
    })
    const connectionId = await api.nasSave({
      name: '测试极空间',
      smbHost: nasRoot,
      smbShare: '',
      webdavUrl: '',
      preferProtocol: 'smb_only',
    })
    await api.nasDirSave({
      groupId,
      connectionId,
      name: '极空间主库',
      path: '直播归档',
      defaultStreamer: '',
      defaultCategory: '',
      indexOnly: true,
      enabled: true,
      autoAsr: false,
      autoHighlights: false,
    })

    queue.start()
    const localInfo = (await api.directories(undefined))[0]
    const nasInfo = (await api.nasDirs(undefined))[0]

    // 等待初次导入全量扫描完成（本地 5 条 + 极空间独立 2 条 = 7 条）
    await waitFor(async () => (await api.recordings({})).length === 7 && queue.list().every((j) => !['running', 'pending'].includes(j.status)))

    // 验证子目录浏览接口支持本地与极空间目录
    const localSubdirs = await api.directorySubdirs({ directoryId: localInfo.id })
    assert.deepEqual(localSubdirs.map((d) => d.path).sort(), ['废片缓存', '正常切片'])
    const localNested = await api.directorySubdirs({ directoryId: localInfo.id, subpath: '废片缓存' })
    assert.deepEqual(localNested.map((d) => d.path), ['废片缓存/深层'])
    const nasSubdirs = await api.directorySubdirs({ directoryId: nasInfo.id })
    assert.deepEqual(nasSubdirs.map((d) => d.path).sort(), ['忽略目录', '正片'])

    // 为排除目录的录像准备字幕、收藏、审阅稿、导出资产和待办。
    const subs = new Subtitles(store.sqlite, () => {})
    const allBefore = await api.recordings({})
    const recBlocked = allBefore.find((r) => r.title === '废片一')!
    const recBlockedDeep = allBefore.find((r) => r.title === '废片二')!
    const recNormal = allBefore.find((r) => r.title === '正常录像')!
    const recShared = allBefore.find((r) => r.title === '双副本录像')!
    const recNasBlocked = allBefore.find((r) => r.title === '远端废片')!
    const assetFile = join(root, '导出样例.mp4')
    const originalBytes = await readFile(blockedClip)
    await copyFile(blockedClip, assetFile)
    const assetId = Number(store.sqlite.prepare(`INSERT INTO publish_assets(source_type,recording_id,title,file_path,duration_ms)
      VALUES('external_refined',?,'独立保留样例',?,1000)`).run(recBlocked.id, assetFile).lastInsertRowid)
    const favoriteId = await api.favoriteSave({ recordingId: recBlocked.id, range: { title: '收藏样稿', startMs: 0, endMs: 600 } })
    const draft = await api.clipDraftSave({ favoriteId })
    const assetDraft = await api.clipDraftSave({ assetId })
    subs.save(recBlocked.id, 'imported', [{ startMs: 0, endMs: 800, text: '屏蔽废片独有暗语' }])
    subs.save(recNormal.id, 'imported', [{ startMs: 0, endMs: 800, text: '保留正片专有台词' }])
    store.sqlite
      .prepare("INSERT INTO highlights(recording_id,source,title,start_ms,end_ms,score) VALUES(?,'ai_auto','黑名单高光',0,500,90)")
      .run(recBlocked.id)
    const pendingSummaryJob = queue.enqueue('ai_summary', { id: recBlocked.id, transcript: 1 }, 1)
    const pendingAsrJob = queue.enqueue('asr', { id: recBlockedDeep.id, automatic: true }, 1)

    // 校验非法黑名单路径会被拒绝
    await assert.rejects(
      async () => api.setDirectoryExcludedSubdirs({ id: localInfo.id, excludedSubdirs: ['../逃逸'] }),
      /无效字符|上级目录/,
    )
    await assert.rejects(
      async () => api.setDirectoryExcludedSubdirs({ id: localInfo.id, excludedSubdirs: ['C:/Windows'] }),
      /相对路径/,
    )

    // 导入后配置本地黑名单：拉黑「废片缓存」（应同时覆盖其下「深层」）
    const localResult = await api.setDirectoryExcludedSubdirs({
      id: localInfo.id,
      excludedSubdirs: ['废片缓存'],
    })
    assert.deepEqual(localResult.excludedSubdirs, ['废片缓存'])
    assert.equal(localResult.removedRecordings, 2)
    assert.ok(localResult.cancelledJobs >= 2)

    // 磁盘原文件绝不被删除
    assert.ok(await stat(blockedClip))
    assert.ok(await stat(blockedDeepClip))
    assert.ok(await stat(sharedClip))

    // 录像列表、文件夹树、分组计数、字幕搜索、高光、待办任务均已彻底清除黑名单内容
    const afterLocal = await api.recordings({})
    assert.ok(!afterLocal.some((r) => r.title === '废片一' || r.title === '废片二'))
    // 双副本录像因极空间正片目录还有副本，仍保留且仅剩极空间位置
    assert.ok(afterLocal.some((r) => r.id === recShared.id))
    assert.deepEqual((await api.locations(recShared.id)).filter((l) => l.state === 'present').map((l) => l.directoryId), [nasInfo.id])
    assert.equal((await api.locations(recShared.id)).find((l) => l.directoryId === localInfo.id)?.state, 'excluded')

    const localTree = await api.libraryFolders({ directoryId: localInfo.id })
    assert.deepEqual(localTree.map((f) => f.folderPath).sort(), ['', '正常切片'])
    assert.equal((await api.search({ query: '屏蔽废片独有暗语', mode: 'keyword' })).length, 0)
    assert.equal(store.sqlite.prepare('SELECT count(*) FROM transcript_segments_fts').pluck().get(), 2)
    assert.equal((await api.search({ query: '保留正片专有台词', mode: 'keyword' })).length, 1)
    assert.equal((await api.allHighlights({})).total, 0)
    assert.equal((await api.favorites(undefined)).length, 0)
    assert.deepEqual((await api.clipDrafts(undefined)).map(({ id }) => id), [assetDraft.id])
    assert.equal((await api.allClips({}))[0]?.sourceAvailable, false)
    assert.equal(await api.libraryCount(undefined), afterLocal.length)
    assert.equal((await api.libraryGroups(undefined))[0].recordingCount, afterLocal.length)

    const jobStates = store.sqlite
      .prepare('SELECT id,status FROM jobs WHERE id IN (?,?)')
      .all(pendingSummaryJob, pendingAsrJob) as { id: number; status: string }[]
    for (const j of jobStates) assert.equal(j.status, 'cancelled')

    // 黑名单内新增视频，重新扫描绝不会被发现或读取
    const newlyAddedBlocked = join(blockedSub, '新增废片.mp4')
    await makeVideo(newlyAddedBlocked, 'orange')
    await api.scan(localInfo.id)
    await waitFor(() => queue.list().every((j) => !['running', 'pending'].includes(j.status)))
    assert.ok(!(await api.recordings({})).some((r) => ['废片一', '废片二', '新增废片'].includes(r.title)))

    // 配置极空间目录黑名单：拉黑「忽略目录」
    const nasResult = await api.setDirectoryExcludedSubdirs({
      id: nasInfo.id,
      excludedSubdirs: ['忽略目录'],
    })
    assert.deepEqual(nasResult.excludedSubdirs, ['忽略目录'])
    assert.equal(nasResult.removedRecordings, 1)
    assert.ok(await stat(nasBlockedClip))
    assert.ok(!(await api.recordings({})).some((r) => r.id === recNasBlocked.id))
    assert.deepEqual(
      (await api.libraryFolders({ directoryId: nasInfo.id })).map((f) => f.folderPath).sort(),
      ['', '正片'],
    )
    // 极空间重新扫描同样跳过黑名单目录，且不出现在极空间字幕初始化统计中
    await api.nasScan(nasInfo.id)
    await waitFor(() => queue.list().every((j) => !['running', 'pending'].includes(j.status)))
    assert.ok(!(await api.recordings({})).some((r) => r.title === '远端废片'))
    assert.equal((await api.subtitleInit({})).zspace.total, 2)

    // 将「废片缓存」移出本地黑名单后，自动触发重扫并恢复入库
    await api.setDirectoryExcludedSubdirs({ id: localInfo.id, excludedSubdirs: [] })
    await waitFor(
      async () =>
        (await api.recordings({ directoryId: localInfo.id })).some((r) => r.title === '新增废片') &&
        queue.list().every((j) => !['running', 'pending'].includes(j.status)),
    )
    const restoredTitles = (await api.recordings({ directoryId: localInfo.id })).map((r) => r.title)
    assert.ok(restoredTitles.includes('废片一'))
    assert.ok(restoredTitles.includes('废片二'))
    assert.ok(restoredTitles.includes('新增废片'))
    assert.equal((await api.recordings({})).find((r) => r.title === '废片一')?.id, recBlocked.id)
    assert.equal((await api.search({ query: '屏蔽废片独有暗语', mode: 'keyword' })).length, 1)
    assert.equal((await api.allHighlights({})).total, 1)
    assert.deepEqual((await api.favorites(undefined)).map(({ id }) => id), [favoriteId])
    assert.ok((await api.clipDrafts(undefined)).some(({ id }) => id === draft.id))
    assert.deepEqual(await readFile(blockedClip), originalBytes)

    await rename(assetFile, assetFile + '.暂离')
    await waitFor(async () => (await api.allClips({})).length === 0)
    assert.equal((await api.pubOverview(undefined)).assets.length, 0)
    assert.ok(!(await api.clipDrafts(undefined)).some(({ id }) => id === assetDraft.id))
    await rename(assetFile + '.暂离', assetFile)
    await waitFor(async () => (await api.allClips({})).length === 1)
    assert.ok((await api.clipDrafts(undefined)).some(({ id }) => id === assetDraft.id))
  } finally {
    await queue.stop()
    await media.stop()
    await tools.stop()
    store.sqlite.close()
  }
})
