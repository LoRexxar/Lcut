import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { fingerprint, Library } from '../src/main/services/library'
import { WaitForRecording } from '../src/main/services/queue'
import { SidecarManager } from '../src/main/sidecars/manager'
import { MediaSettings } from '../src/main/services/asr/config'
import { Subtitles, correctText, parseSubtitles, formatSubtitles } from '../src/main/services/asr/subtitles'
import { SubtitleSearch } from '../src/main/services/search'
import { ModelManager } from '../src/main/services/asr/model'
import { Transcriber } from '../src/main/services/asr/transcribe'
import { configChanges, fromConfig } from '../src/renderer/src/media/configDraft'

const signal = new AbortController().signal
const config = () => ({
  quietSeconds: 1,
  hotwords: '开饭 => 开放',
  cloud: { baseUrl: '', model: '' },
  embedding: { baseUrl: '', model: '' },
})
const vault = { get: () => undefined, set: () => {}, remove: () => {} }
const tools = () => new SidecarManager(resolve('resources/bin'))
const migrations = resolve('resources/migrations')

test('热保存只落盘有效改动，保留待补全服务原有配置', () => {
  const db = openDatabase(':memory:', migrations).sqlite
  try {
    const settings = new MediaSettings(db, vault)
    settings.save({ cloud: { baseUrl: 'https://asr.example/v1', model: 'sensevoice' } })
    const saved = settings.public()
    const draft = fromConfig(saved)
    draft.cloud.baseUrl = 'https://'
    draft.quietSeconds = '43'
    draft.hotwords = '正在输入'
    const { patch, incomplete } = configChanges(draft, saved)
    assert.deepEqual(patch, { quietSeconds: 43 })
    assert.deepEqual([...incomplete], ['cloud', 'hotwords'])
    settings.save(patch)
    assert.deepEqual(settings.read().cloud, { baseUrl: 'https://asr.example/v1', model: 'sensevoice' })
    assert.equal(settings.read().quietSeconds, 43)
    assert.equal(draft.cloud.baseUrl, 'https://')
  } finally {
    db.close()
  }
})

test('两个目录的同一录像经过静默守卫后共用资产，移除目录保留资产', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'lcut-library-')),
    a = join(root, '甲'),
    b = join(root, '乙')
  await Promise.all([fs.mkdir(a), fs.mkdir(b)])
  const db = openDatabase(join(root, 'lcut.db'), migrations),
    manager = tools()
  const service = new Library(
    db.sqlite,
    root,
    manager,
    () => 150,
    () => {},
  )
  try {
    for (const path of [a, b])
      await service.save({
        name: path,
        path,
        enabled: true,
        watchEnabled: false,
        defaultStreamer: '主播',
        defaultCategory: '测试',
      })
    const source = join(a, '样片.mp4'),
      copy = join(b, '副本.mp4')
    await manager.run('ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=s=160x120:d=1',
      '-c:v',
      'mpeg4',
      source,
    ])
    const original = await fs.readFile(source)
    await fs.writeFile(copy, original.subarray(0, 100))
    const scan = service.scan(2, () => {}, signal)
    await delay(60)
    await fs.appendFile(copy, original.subarray(100))
    await delay(110)
    assert.equal(service.list({}).length, 0)
    await scan
    await service.scan(1, () => {}, signal)
    const [record] = service.list({ directoryId: 1, streamer: '主播' })
    assert.ok((record.durationMs ?? 0) >= 1000)
    assert.ok((await service.thumbnail(record.id))?.startsWith('data:image/jpeg'))
    assert.equal(service.list({}).length, 1)
    assert.equal(db.sqlite.prepare('SELECT count(*) FROM recording_locations').pluck().get(), 2)
    await service.remove(1)
    assert.equal(await service.source(record.id), copy)
    await fs.rename(copy, copy + '.offline')
    await service.scan(2, () => {}, signal)
    assert.equal(await service.source(record.id), null)
    assert.equal(service.list({}).length, 0)
    assert.equal(db.sqlite.prepare('SELECT count(*) FROM recordings').pluck().get(), 1)
    await fs.rename(copy + '.offline', copy)
    await service.scan(2, () => {}, signal)
    assert.equal(service.list({})[0]?.id, record.id)
  } finally {
    await service.stop()
    await manager.stop()
    db.sqlite.close()
  }
})

test('导入、纠偏、滑窗与维度切换后，离线录像的混合检索仍返回有效句和上下文', async () => {
  const db = openDatabase(':memory:', migrations),
    settings = new MediaSettings(db.sqlite, vault)
  let dim = 3
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { input } = JSON.parse(body) as { input: string[] }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        data: input.map((s, index) => ({
          index,
          embedding: Array.from({ length: dim }, (_, i) => (i === 0 && s.includes('星空') ? 1 : 0)),
        })),
      }),
    )
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const port = (server.address() as { port: number }).port
    const c = config()
    c.embedding = { baseUrl: 'http://127.0.0.1:' + port, model: '本地验证' }
    const search = new SubtitleSearch(db.sqlite, settings, fetch, async () => false),
      subs = new Subtitles(db.sqlite, () => {})
    db.sqlite.exec(
      "INSERT INTO recordings(id,title,streamer_name,recorded_at) VALUES(1,'录像','甲',100),(2,'其他','乙',200)",
    )
    db.sqlite.exec(`INSERT INTO storage_directories(id,kind,name,path) VALUES(1,'zspace','极空间','归档');
      INSERT INTO recording_locations(recording_id,directory_id,relative_path,state)
      VALUES(1,1,'录像.mp4','present'),(2,1,'其他.mp4','present')`)
    const lines = parseSubtitles(
      '1\n00:00:01,000 --> 00:00:04,000\n开饭星空\n\n2\n00:01:05,000 --> 00:01:10,000\n第二句\n\n3\n00:01:23,000 --> 00:01:25,000\n结束',
    )
    lines[0].text = correctText(lines[0].text, c.hotwords)
    subs.save(1, 'imported', lines)
    subs.save(2, 'imported', parseSubtitles('WEBVTT\n\n00:01.000 --> 00:04.000\n星空'))
    assert.equal(
      db.sqlite
        .prepare("SELECT count(*) FROM transcript_chunks WHERE recording_id=1 AND chunk_text LIKE '%第二句%'")
        .pluck()
        .get(),
      2,
    )
    assert.deepEqual(parseSubtitles(formatSubtitles(lines, 'srt')), lines)
    const q = { query: '星空', mode: 'hybrid' as const, streamer: '甲', from: 0, until: 150 }
    assert.deepEqual((await search.find(q))[0].sources, ['关键词'])
    settings.save(c)
    for (dim of [3, 8]) {
      await search.index(() => {}, signal)
      if (dim === 3) search.reset()
    }
    const hit = (await search.find(q))[0]
    assert.equal(hit.online, false)
    assert.equal(hit.recordingId, 1)
    assert.deepEqual(hit.sources, ['关键词', '语义'])
    assert.ok(hit.context.some((c) => c.text === '开放星空'))
    subs.edit(hit.cue.id, '校对后的银河')
    assert.equal((await search.find({ ...q, mode: 'keyword' })).length, 0)
    await search.index(() => {}, signal)
    assert.match(formatSubtitles(subs.list(1), 'txt'), /银河/)
  } finally {
    server.close()
    db.sqlite.close()
  }
})

test('真实 FFmpeg 与 SenseVoice INT8 识别指定中文样音', async () => {
  const dataDir = await fs.mkdtemp(join(tmpdir(), 'lcut-asr-')),
    sample = resolve('tests/fixtures/sensevoice-zh.wav'),
    manager = tools()
  const db = openDatabase(':memory:', migrations),
    settings = new MediaSettings(db.sqlite, vault)
  try {
    const engine = new Transcriber(
      dataDir,
      manager,
      new ModelManager(dataDir, fetch, resolve('resources/models/sensevoice-int8')),
      settings,
      fetch,
    )
    const info = JSON.parse(
      await manager.run('ffprobe', ['-v', 'error', '-of', 'json', '-show_format', sample]),
    )
    const lines = await engine.run(
      sample,
      Math.ceil(Number(info.format.duration) * 1000),
      'offline',
      () => {},
      signal,
    )
    assert.match(lines.map((c) => c.text).join(''), /早上.*下午/)
    const filtered = await engine.run(
      sample,
      Math.ceil(Number(info.format.duration) * 1000),
      'offline',
      () => {},
      signal,
      { enabled: true, thresholdDb: -45 },
    )
    assert.match(filtered.map((c) => c.text).join(''), /早上.*下午/)
    console.log('真实离线转写与去背景音重跑', lines, filtered)
  } finally {
    await manager.stop()
    db.sqlite.close()
  }
})

test('持续写入单文件驻留、手动读取与结束后优先转写', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'lcut-writer-')),
    folder = join(root, '节目')
  await fs.mkdir(folder)
  const db = openDatabase(':memory:', migrations),
    manager = tools(),
    ready: { id: number; priority?: number; manual?: boolean }[] = []
  const service = new Library(
    db.sqlite,
    root,
    manager,
    () => 160,
    () => {},
    {
      ready: (id, _dir, { priority, partial: manual }) => {
        ready.push({ id, priority, manual })
      },
      source: async () => null,
      match: async () => undefined,
    },
  )
  try {
    await service.save({
      path: folder,
      name: '节目',
      enabled: true,
      watchEnabled: false,
      defaultStreamer: '',
      defaultCategory: '',
    })
    const file = join(folder, '直播.ts')
    await manager.run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=s=160x120:d=3',
      '-c:v',
      'mpeg2video',
      '-f',
      'mpegts',
      file,
    ])
    const bytes = await fs.readFile(file)
    const scan = service.scan(1, () => {}, signal)
    for (let i = 0; i < 50 && !service.waiting().length; i++) await delay(10)
    const timer = setInterval(() => {
      void fs.appendFile(file, bytes.subarray(-1880))
    }, 50)
    try {
      await service.readWaiting(1, '直播.ts')
      await scan
      assert.ok(ready.some((x) => x.manual))
      assert.equal(service.waiting()[0].file, '直播.ts')
    } finally {
      clearInterval(timer)
    }
    for (let i = 0; i < 100 && service.waiting().length; i++) await delay(50)
    assert.deepEqual(service.waiting(), [])
    assert.equal(ready.at(-1)?.priority, 2)
    assert.equal(ready.at(-1)?.manual, false)
    assert.equal(service.list({}).length, 1)
  } finally {
    await service.stop()
    await manager.stop()
    db.sqlite.close()
  }
})

test('升级后只恢复同一录像的缺失位置，并校验只读缓存版本', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'lcut-legacy-asr-'))
  const folders = ['录像', '缓存', '停用'].map((name) => join(root, name))
  await Promise.all(folders.map((folder) => fs.mkdir(folder)))
  const { sqlite } = openDatabase(':memory:', migrations)
  const manager = tools()
  const service = new Library(sqlite, root, manager, () => 180, () => {})
  try {
    const dir = sqlite.prepare("INSERT INTO storage_directories(id,name,kind,path,enabled,is_cache) VALUES(?,?,'local',?,?,?)")
    folders.forEach((folder, index) => dir.run(index + 1, folder, folder, +(index !== 2), +(index === 1)))
    const source = join(folders[0], '直播.ts')
    const cache = join(folders[1], '缓存.ts')
    await manager.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:d=3', '-c:v', 'mpeg2video', '-f', 'mpegts', cache])
    const bytes = await fs.readFile(cache)
    const original = bytes.subarray(0, bytes.length - 1880)
    await fs.writeFile(source, original)
    const replaced = Buffer.from(original)
    replaced[400] ^= 1
    await fs.writeFile(join(folders[0], '同名.ts'), replaced)
    await fs.writeFile(join(folders[2], '停用.ts'), original)
    const originalHash = await fingerprint(source, original.length)
    const cacheHash = await fingerprint(cache, bytes.length)
    const record = sqlite.prepare("INSERT INTO recordings(id,title,file_size,fast_fingerprint) VALUES(?,'升级前录像',?,?)")
    const location = sqlite.prepare('INSERT INTO recording_locations(id,recording_id,directory_id,relative_path,state,observed_size) VALUES(?,?,?,?,?,?)')
    const add = (id: number, directory: number, filename: string, readable = false) => {
      const size = readable ? bytes.length : original.length
      record.run(id, size, readable ? cacheHash : originalHash)
      location.run(id, id, directory, filename, readable ? 'present' : 'missing', size)
    }
    add(1, 1, '直播.ts')
    add(2, 1, '同名.ts')
    add(3, 1, '已删除.ts')
    add(4, 3, '停用.ts')
    add(5, 2, '缓存.ts', true)
    for (const id of [2, 3, 4]) assert.equal(await service.asrLocal(id, false), undefined)
    const stored = sqlite.prepare('SELECT state FROM recording_locations WHERE id=?').pluck()
    assert.deepEqual([2, 3, 4].map((id) => stored.get(id)), ['missing', 'missing', 'missing'])
    assert.deepEqual(service.directories().map((directory) => directory.id), [1, 3])
    const readCache = await service.asrLocal(5, false)
    assert.equal(readCache?.path, cache)
    assert.deepEqual(service.waiting(), [])
    await fs.appendFile(cache, bytes.subarray(-188))
    await assert.rejects(service.verifyAsrSource(readCache!), /本地缓存副本在转写期间发生变化/)
    assert.equal(await service.asrLocal(5, false), undefined)
    assert.deepEqual(service.waiting(), [])

    await fs.appendFile(source, bytes.subarray(original.length))
    // 扫描先进入驻留，同一个位置的重试复用这次观察。
    const scan = service.scan(1, () => {}, signal)
    try {
      await assert.rejects(service.asrLocal(1, false), WaitForRecording)
      assert.equal(service.waiting().filter((file) => file.recordingId === 1).length, 1)
    } finally {
      await scan
    }
    assert.equal(stored.get(1), 'present')
    assert.equal(await service.asrLocal(1, false).then((file) => file?.path), source)
    assert.equal(sqlite.prepare('SELECT file_size FROM recordings WHERE id=1').pluck().get(), bytes.length)
    assert.equal(sqlite.prepare('SELECT count(*) FROM recording_locations WHERE recording_id=1').pluck().get(), 1)
  } finally {
    await service.stop()
    await manager.stop()
    sqlite.close()
  }
})

test('内置样音、独立音频配置、转写回退和历史刷新走 Electron 队列', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'lcut-asr-settings-'))
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  await promisify(execFile)(
    process.execPath,
    ['--user-data-dir=' + root, resolve('tests/fixtures/asr-settings-electron.cjs')],
    {
      env,
      windowsHide: true,
      timeout: 65000,
    },
  )
})

test('字幕来源范围按实际副本与同步状态筛选，关键词和向量使用同一范围', async () => {
  const store = openDatabase(':memory:', migrations)
  const db = store.sqlite
  const config = new MediaSettings(db, vault)
  const subtitles = new Subtitles(db, () => {})
  const search = new SubtitleSearch(db, config, async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] }
    return Response.json({ data: input.map((_text, index) => ({ index, embedding: [1, 0, 0] })) })
  }, async () => true)
  try {
    const directory = db.prepare('INSERT INTO storage_directories(id,kind,name,path) VALUES(?,?,?,?)')
    directory.run(1, 'local', '本地', 'D:/fixture')
    directory.run(2, 'zspace', '极空间', '直播回顾')
    const record = db.prepare('INSERT INTO recordings(id,title,sync_status) VALUES(?,?,?)')
    const location = db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path,state) VALUES(?,?,?,?)')
    const titles = ['仅本地', '仅极空间', '双端归档', '已逐出', '原片丢失']
    for (const [offset, status] of ['local_only', 'nas_only', 'synced', 'nas_only', 'local_only'].entries()) {
      const id = offset + 1
      record.run(id, titles[offset], status)
      subtitles.save(id, 'imported', [{ startMs: 0, endMs: 4200, text: '星河论坛' }])
    }
    for (const [id, dir, state] of [[1,1,'present'],[2,2,'present'],[3,1,'present'],[3,2,'present'],[4,1,'evicted'],[4,2,'present'],[5,1,'missing']] as const)
      location.run(id, dir, titles[id - 1] + '.mp4', state)
    const expected = { all: [1,2,3,4], local: [1,3], zspace: [2,3,4], local_only: [1], nas_only: [2,4], synced: [3] }
    for (const mode of ['keyword','semantic'] as const) {
      if (mode === 'semantic') {
        config.save({ cloud: { baseUrl: '', model: '' }, embedding: { baseUrl: 'http://127.0.0.1/fixture', model: 'embed' }, hotwords: '', quietSeconds: 1 })
        await search.index(() => {}, signal)
      }
      for (const [source, ids] of Object.entries(expected)) {
        const result = await search.find({ query: '星河论坛', mode, source: source as keyof typeof expected })
        assert.deepEqual(result.map((item) => item.recordingId).sort(), ids)
        assert.ok(result.every((item) => item.sources.includes(mode === 'keyword' ? '关键词' : '语义')))
      }
    }
  } finally {
    db.close()
  }
})
