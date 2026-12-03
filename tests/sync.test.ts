import { Transcriber } from '../src/main/services/asr/transcribe'
import { ModelManager } from '../src/main/services/asr/model'
import { MediaSettings } from '../src/main/services/asr/config'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtemp, mkdir, readFile, writeFile, readdir, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../src/main/db'
import { Rclone } from '../src/main/sidecars/rclone'
import { SidecarManager } from '../src/main/sidecars/manager'
import { Library } from '../src/main/services/library'
import { Storage } from '../src/main/services/sync/storage'
import { Sync, type SyncTask } from '../src/main/services/sync'
import { Subtitles } from '../src/main/services/asr/subtitles'
import { randomBytes } from 'node:crypto'

test('真实 WebDAV 回退、备份校验、冷释放和缓存拉回，取消限速传输', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-nas-')),
    folder = join(root, '本地'),
    remote = join(root, '服务器'),
    bin = resolve('resources/bin')
  await Promise.all([mkdir(join(folder, '节目'), { recursive: true }), mkdir(remote)])
  const user = '测试',
    password = randomBytes(16).toString('hex')
  const dav = spawn(
    join(bin, 'rclone.exe'),
    ['serve', 'webdav', remote, '--dir-cache-time', '0s', '--config=', '--addr', '127.0.0.1:0'],
    {
      windowsHide: true,
      env: { ...process.env, RCLONE_USER: user, RCLONE_PASS: password },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  )
  const closed = new Promise<void>((r) => dav.once('close', r))
  const rc = new Rclone(bin),
    tools = new SidecarManager(bin),
    { sqlite: db } = openDatabase(':memory:', resolve('resources/migrations'))
  try {
    const url = await new Promise<string>((res, rej) => {
      dav.once('error', rej)
      dav.once('exit', () => rej(new Error('WebDAV 已退出')))
      createInterface({ input: dav.stderr }).on('line', (s) => {
        const m = s.match(/http:\/\/127\.0\.0\.1:\d+/)
        if (m) res(m[0])
      })
    })
    const keys = new Map<string, string>(),
      store = new Storage(
        db,
        {
          get: (k) => keys.get(k),
          set: (k, v) => {
            keys.set(k, v)
          },
          remove: (k) => {
            keys.delete(k)
          },
        },
        rc,
      )
    const nas = store.saveConnection({
      name: '测试极空间',
      preferProtocol: 'smb_first',
      smbHost: join(root, '未挂载'),
      smbShare: '',
      webdavUrl: url,
      credentials: { user, password },
    })
    assert.equal((await store.connect(nas, '')).protocol, 'WebDAV')
    assert.equal((await rc.call<{ config: string }>('config/paths')).config, '')
    assert.equal((await fetch(url, { method: 'PROPFIND' })).status, 401)
    assert.ok(!JSON.stringify(store.connections()).includes(password))
    const [saved] = store.connections()
    assert.equal(saved.username, user)
    assert.equal(saved.hasCredentials, true)
    store.saveConnection({ ...saved, webdavUrl: url + '/', credentials: { user, password: '' } })
    assert.equal(store.connections()[0].hasCredentials, true)
    await mkdir(join(remote, '个人空间', '游戏'), { recursive: true })
    await mkdir(join(remote, '个人空间', '杂谈'), { recursive: true })
    await writeFile(join(remote, '个人空间', '说明.txt'), '只列出目录')
    const draft = { ...saved, webdavUrl: url + '/', credentials: { user, password: '' } }
    const good = await store.testDraft(draft)
    assert.equal(good.find((x) => x.protocol === 'SMB')?.ok, false)
    assert.equal(good.find((x) => x.protocol === 'WebDAV')?.ok, true)
    const wrong = await store.testDraft({ ...draft, credentials: { user, password: 'wrong-password' } })
    assert.match(wrong.find((x) => x.protocol === 'WebDAV')?.message ?? '', /账号或密码错误/)
    const subdirs = await store.browse(nas, '个人空间')
    assert.deepEqual(subdirs.map((d) => d.path).sort(), ['个人空间/杂谈', '个人空间/游戏'])
    for (const path of ['归档/年度', '未加工'])
      store.saveDir({
        name: path,
        connectionId: nas,
        path,
        defaultCategory: '分类',
        defaultStreamer: '主播',
        indexOnly: true,
        enabled: true,
      })
    const [archive, cold] = store.dirs()
    const jobs: SyncTask[] = []
    const library: Library = new Library(
      db,
      root,
      tools,
      () => 2,
      () => {},
      {
        ready: (id, d) => sync.trigger('after_ready', id, d),
        source: (id) => sync.direct(id),
        match: (n, h, s) => sync.matchRemote(n, h, s),
      },
    )
    const sync = new Sync(store, root, library, (_t, p) => jobs.push(p)),
      s = new AbortController().signal
    await library.save({
      name: '录像',
      path: folder,
      defaultCategory: '',
      defaultStreamer: '',
      watchEnabled: false,
      enabled: true,
    })
    const local = library.directories()[0],
      file = join(folder, '节目', '样片.mp4')
    store.saveRule({
      name: '归档',
      mode: 'upload_backup',
      trigger: 'after_ready',
      sourceDirId: local.id,
      targetDirId: archive.id,
      preserveSubdirs: true,
      evictLocalAfterVerify: false,
      bwlimitMbps: null,
      enabled: true,
    })
    await tools.run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x160:r=10:d=6',
      '-i',
      resolve('tests/fixtures/sensevoice-zh.wav'),
      '-c:v',
      'libx264',
      file,
    ])
    await library.scan(local.id, () => {}, s)
    const [record] = library.list({}),
      bytes = await readFile(file)
    assert.equal(jobs.length, 1)
    await sync.run(jobs.shift()!, () => {}, s)
    const backup = join(remote, archive.path, '节目', '样片.mp4')
    assert.deepEqual(await readFile(backup), bytes)
    assert.equal(library.list({})[0].syncStatus, 'synced')
    new Subtitles(db, () => {}).save(record.id, 'imported', [{ startMs: 0, endMs: 1000, text: '极空间归档' }])
    const damaged = Buffer.from(bytes)
    damaged[100] ^= 1
    await writeFile(backup, damaged)
    await assert.rejects(sync.run({ action: 'evict', id: record.id }, () => {}, s))
    assert.deepEqual(await readFile(file), bytes)
    await writeFile(backup, bytes)
    await sync.run({ action: 'evict', id: record.id }, () => {}, s)
    assert.equal(await library.source(record.id), null)
    assert.equal(library.list({})[0].syncStatus, 'nas_only')
    const remoteSource = await sync.asrRemote(record.id, s)
    const asr = new Transcriber(
      root,
      tools,
      new ModelManager(root, fetch, resolve('resources/models/sensevoice-int8')),
      new MediaSettings(db, { get: () => undefined, set() {}, remove() {} }),
      fetch,
    )
    const lines = await asr.runRemote(
      {
        ...remoteSource,
        cache: () => {
          throw new Error('可读 WebDAV 流不应触发整片缓存')
        },
      },
      'offline',
      () => {},
      s,
      () => {},
    )
    assert.match(lines.map((x) => x.text).join(''), /早上.*下午/)
    assert.deepEqual(await readdir(join(root, 'asr-tmp')), [])
    let cached = 0
    const fallback = await asr.runRemote({
      ...remoteSource,
      authorization: 'Basic invalid',
      cache: (dir, signal) => {
        cached++
        return remoteSource.cache(dir, signal)
      },
    }, 'offline', () => {}, s, () => {})
    assert.equal(cached, 1)
    assert.match(fallback.map((x) => x.text).join(''), /早上.*下午/)
    assert.deepEqual(await readdir(join(root, 'asr-tmp')), [])

    assert.ok(
      db
        .prepare("SELECT rowid FROM transcript_segments_fts WHERE transcript_segments_fts MATCH '归档'")
        .get(),
    )
    await sync.run({ action: 'pull', id: record.id }, () => {}, s)
    assert.deepEqual(await readFile((await library.source(record.id))!), bytes)
    assert.equal(await sync.cacheBytes(), bytes.length)
    await sync.run({ action: 'clean' }, () => {}, s)
    assert.equal(await sync.cacheBytes(), 0)
    await mkdir(join(remote, cold.path))
    await writeFile(join(remote, cold.path, '改名.mp4'), bytes)
    await sync.run({ action: 'scan', id: cold.id }, () => {}, s)
    assert.equal(library.list({}).length, 1)
    assert.equal(
      store.locations(record.id).filter((l) => l.kind === 'zspace' && l.state === 'present').length,
      2,
    )
    const large = join(folder, '取消.mp4')
    await writeFile(large, bytes)
    const fd = await open(large, 'r+')
    await fd.truncate(8 * 1024 * 1024)
    await fd.close()
    store.saveRule({ ...store.rules()[0], bwlimitMbps: 0.25 })
    await library.scan(local.id, () => {}, s)
    const controller = new AbortController()
    let high = 0
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      await assert.rejects(
        sync.run(
          jobs.shift()!,
          (p) => {
            high = Math.max(high, p)
            if (high > 0) controller.abort()
          },
          controller.signal,
        ),
      )
    } finally {
      clearTimeout(timer)
    }
    assert.ok(controller.signal.aborted)
    assert.ok(high > 0 && high < 99)
    assert.deepEqual(await readdir(join(remote, archive.path)), ['节目'])
    const status = await rc.call<{ jobids: number[] }>('job/list')
    for (const jobid of status.jobids) {
      const j = await rc.call<{ finished: boolean }>('job/status', { jobid })
      assert.ok(j.finished)
    }
    console.log(
      '真实 rcd 连接、归档、冷释放、拉回及 job/stop 通过，样片字节',
      bytes.length,
      '取消前进度',
      high,
    )
  } finally {
    await rc.stop()
    await tools.stop()
    db.close()
    dav.kill()
    await closed
  }
})

test('盘符直读按需探测，双向规则只补齐各自缺少的录像', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-mounted-')),
    local = join(root, '本地'),
    share = join(root, '已挂载共享')
  await Promise.all([mkdir(join(local, '子目录'), { recursive: true }), mkdir(join(share, '节目'), { recursive: true })])
  const rc = new Rclone(resolve('resources/bin')),
    tools = new SidecarManager(resolve('resources/bin')),
    db = openDatabase(':memory:', resolve('resources/migrations')).sqlite
  try {
    const storage = new Storage(db, { get: () => undefined, set: () => {}, remove: () => {} }, rc)
    const nas = storage.saveConnection({
      name: '挂载盘',
      smbHost: share,
      smbShare: '',
      webdavUrl: '',
      preferProtocol: 'smb_only',
    })
    const [connection] = storage.connections()
    assert.deepEqual(await storage.discoverShares(connection), [{ name: '节目', path: '节目' }])
    assert.deepEqual(await storage.browse(nas, ''), [{ name: '节目', path: '节目' }])
    storage.saveDir({
      name: '原片库',
      connectionId: nas,
      path: '',
      defaultStreamer: '主播',
      defaultCategory: '测试',
      indexOnly: true,
      enabled: true,
    })
    const dir = storage.dirs()[0],
      s = new AbortController().signal
    const lib: Library = new Library(
      db,
      root,
      tools,
      () => 1,
      () => {},
      {
        ready: () => {},
        source: (id, h) => sync.direct(id, h),
        match: (size, hash, s) => sync.matchRemote(size, hash, s),
      },
    )
    const sync = new Sync(storage, root, lib, () => {
      throw new Error('仅索引目录不应自动拉取')
    })
    await lib.save({
      name: '本地节目',
      path: local,
      enabled: true,
      watchEnabled: false,
      defaultCategory: '',
      defaultStreamer: '',
    })
    const remote = join(share, '远端样片.mp4'),
      source = join(local, '子目录', '本地样片.mp4')
    await tools.run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=192x160:r=10:d=2',
      '-c:v',
      'libx264',
      remote,
    ])
    await tools.run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=s=160x120:r=10:d=2',
      '-c:v',
      'libx264',
      source,
    ])
    const list = rc.list.bind(rc)
    rc.list = async (path, recursive, signal) => {
      const rows = await list(path, recursive, signal)
      return path === share.replaceAll('\\', '/') && recursive ? [
        { Path: '../不可索引.mp4', Size: 1, IsDir: false, ModTime: new Date().toISOString() }, ...rows,
      ] : rows
    }
    const warning = await sync.run({ action: 'scan', id: dir.id }, () => {}, s)
    rc.list = list
    assert.match(warning ?? '', /已跳过 1 个.*不可索引\.mp4/)
    const [r] = lib.list({})
    assert.equal(r.syncStatus, 'nas_only')
    assert.equal(db.prepare('SELECT fast_fingerprint FROM recordings').pluck().get(), null)
    assert.equal(await lib.source(r.id), remote)
    assert.equal(lib.list({})[0].durationMs, 2000)
    assert.equal(await sync.cacheBytes(), 0)
    storage.saveRule({
      name: '双向',
      mode: 'bidirectional',
      sourceDirId: lib.directories()[0].id,
      targetDirId: dir.id,
      preserveSubdirs: false,
      trigger: 'manual',
      evictLocalAfterVerify: false,
      enabled: true,
      bwlimitMbps: null,
    })
    const task: SyncTask = { action: 'rule', id: storage.rules()[0].id }
    await sync.run(task, () => {}, s)
    await sync.run(task, () => {}, s)
    assert.deepEqual(await readFile(join(share, '本地样片.mp4')), await readFile(source))
    assert.deepEqual(await readFile(join(local, '远端样片.mp4')), await readFile(remote))
    assert.deepEqual((await readdir(local)).sort(), ['子目录', '远端样片.mp4'].sort())
    assert.deepEqual(
      lib.list({}).map((r) => r.syncStatus),
      ['synced', 'synced'],
    )
  } finally {
    await rc.stop()
    await tools.stop()
    db.close()
  }
})
