import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDatabase } from '../src/main/db'
import { MediaServer } from '../src/main/services/media-server'
import { Extractor } from '../src/main/services/extractor'
import { SidecarManager } from '../src/main/sidecars/manager'
import { Subtitles, parseSubtitles } from '../src/main/services/asr/subtitles'

test('实片回放鉴权、字节拖动与 FLV 分段流，双模式独立导出、伴随字幕和精剪回挂', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-clips-')),
    mp4 = join(root, '录像.mp4'),
    flv = join(root, '录像.flv')
  const tools = new SidecarManager(resolve('resources/bin')),
    db = openDatabase(':memory:', resolve('resources/migrations')).sqlite
  const server = new MediaServer(tools, async (id) => ({
    path: id === 1 ? mp4 : flv,
    audioCodec: 'aac',
    durationMs: 8000,
  }))
  const signal = new AbortController().signal
  const ff = (args: string[]) => tools.run('ffmpeg', ['-v', 'error', ...args])
  try {
    await ff([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x180:r=25:d=8',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=8',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-g',
      '50',
      '-sc_threshold',
      '0',
      '-c:a',
      'aac',
      mp4,
    ])
    await ff(['-i', mp4, '-map', '0:v', '-map', '0:a:0', '-c', 'copy', flv])
    await server.start()
    const url = server.url(1),
      bytes = await readFile(mp4)
    assert.equal((await fetch(url.split('?')[0])).status, 403)
    const range = await fetch(url, { headers: { Range: 'bytes=17-127' } })
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('Content-Range'), 'bytes 17-127/' + bytes.length)
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(17, 128))
    assert.equal(
      (await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=' + bytes.length + '-' } })).status,
      416,
    )
    const streamed = await fetch(server.url(2) + '&start=3.25'),
      fragment = join(root, '播放.mp4')
    assert.equal(streamed.status, 200)
    await writeFile(fragment, Buffer.from(await streamed.arrayBuffer()))
    await ff(['-i', fragment, '-frames:v', '1', '-f', 'null', '-'])
    db.prepare("INSERT INTO recordings(id,title,duration_ms) VALUES(1,'测试',8000)").run()
    const service = new Extractor(db, root, tools, async () => mp4)
    new Subtitles(db, () => {}).save(1, 'imported', [
      { startMs: 500, endMs: 1800, text: '起点' },
      { startMs: 2400, endMs: 4100, text: '终点' },
    ])
    const ranges = [
      { title: '第一段', startMs: 1320, endMs: 3320 },
      { title: '第二段', startMs: 4400, endMs: 5400 },
    ]
    for (const mode of ['lossless', 'accurate'] as const) {
      const jobs = await service.plan({
        recordingId: 1,
        ranges: mode === 'lossless' ? ranges : ranges.slice(0, 1),
        mode,
        subtitles: true,
      })
      for (const job of jobs) {
        const progress: number[] = []
        await service.run(job, (p) => progress.push(p), signal)
        assert.ok(progress.some((p) => p > 0))
        await service.run(job, () => assert.fail('重复执行'), signal)
      }
    }
    const assets = service.list(1)
    assert.equal(assets.length, 3)
    const accurate = assets.find((a) => a.mode === 'accurate')!
    assert.ok(Math.abs(accurate.durationMs - 2000) <= 40)
    const mediaInfo = async (path: string) =>
      JSON.parse(
        await tools.run('ffprobe', [
          '-v',
          'error',
          '-count_frames',
          '-show_entries',
          'stream=codec_type,nb_read_frames',
          '-of',
          'json',
          path,
        ]),
      )
    assert.deepEqual(
      (await mediaInfo(accurate.path)).streams.map((s: { codec_type: string }) => s.codec_type),
      ['video', 'audio', 'audio'],
    )
    assert.equal((await mediaInfo(accurate.path)).streams[0].nb_read_frames, '50')
    const distance = async (at: string) => {
      const result = await tools.run('ffmpeg', [
        '-v',
        'error',
        '-ss',
        at,
        '-i',
        mp4,
        '-i',
        accurate.path,
        '-filter_complex',
        '[0:v:0][1:v:0]psnr=stats_file=-',
        '-frames:v',
        '1',
        '-an',
        '-f',
        'null',
        '-',
      ])
      return Number(result.match(/n:1 mse_avg:([\d.]+)/)?.[1])
    }
    const [before, onFrame, after] = await Promise.all(['1.28', '1.32', '1.36'].map(distance))
    assert.ok(onFrame < before && onFrame < after, '提取首帧应匹配原片入点，而非相邻帧')
    const lossless = assets.find((a) => a.mode === 'lossless' && a.startMs === 1320)!
    const packets = async (path: string) =>
      JSON.parse(
        await tools.run('ffprobe', [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_packets',
          '-show_data_hash',
          'sha256',
          '-show_entries',
          'packet=data_hash',
          '-of',
          'json',
          path,
        ]),
      ).packets.map((p: { data_hash: string }) => p.data_hash)
    const originals = new Set(await packets(mp4))
    assert.ok((await packets(lossless.path)).every((hash: string) => originals.has(hash)))
    assert.deepEqual(parseSubtitles(await readFile(accurate.path.replace(/\.mp4$/, '.srt'), 'utf8')), [
      { startMs: 0, endMs: 480, text: '起点' },
      { startMs: 1080, endMs: 2000, text: '终点' },
    ])
    await service.attach(1, accurate.clipId, accurate.path)
    const attached = service.list(1)[0]
    assert.equal(attached.source, 'external_refined')
    assert.equal(attached.clipId, accurate.clipId)
    service.remove(accurate.id)
    assert.equal(service.list(1).find((a) => a.id === attached.id)!.clipId, null)
    assert.ok((await stat(accurate.path)).size > 0)
    console.log('无损、精确与外部成片', lossless.durationMs, accurate.durationMs, attached.durationMs, '毫秒')
  } finally {
    await server.stop()
    await tools.stop()
    db.close()
  }
})
