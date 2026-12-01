import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { Library } from '../src/main/services/library'
import { SidecarManager } from '../src/main/sidecars/manager'
import { MediaSettings } from '../src/main/services/asr/config'
import { Subtitles, correctText, parseSubtitles, formatSubtitles } from '../src/main/services/asr/subtitles'
import { SubtitleSearch } from '../src/main/services/search'
import { ModelManager } from '../src/main/services/asr/model'
import { Transcriber } from '../src/main/services/asr/transcribe'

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
    assert.ok(record.durationMs >= 1000)
    assert.ok((await service.thumbnail(record.id))?.startsWith('data:image/jpeg'))
    assert.equal(service.list({}).length, 1)
    assert.equal(db.sqlite.prepare('SELECT count(*) FROM recording_locations').pluck().get(), 2)
    await service.remove(1)
    assert.equal(await service.source(record.id), copy)
    await fs.rename(copy, copy + '.offline')
    await service.scan(2, () => {}, signal)
    assert.equal(await service.source(record.id), null)
    assert.equal(service.list({}).length, 1)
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

test(
  '真实 FFmpeg 与 SenseVoice INT8 识别指定中文样音',
  { skip: !process.env.LCUT_ASR_SAMPLE || !process.env.LCUT_ASR_DATA },
  async () => {
    const dataDir = process.env.LCUT_ASR_DATA!,
      sample = process.env.LCUT_ASR_SAMPLE!,
      manager = tools()
    const db = openDatabase(':memory:', migrations),
      settings = new MediaSettings(db.sqlite, vault)
    try {
      const engine = new Transcriber(dataDir, manager, new ModelManager(dataDir, fetch), settings, fetch)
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
      console.log('真实离线转写', lines)
    } finally {
      await manager.stop()
      db.sqlite.close()
    }
  },
)
