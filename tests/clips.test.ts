import { Waveforms } from '../src/main/services/audio/waveform'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDatabase } from '../src/main/db'
import { MediaServer } from '../src/main/services/media-server'
import { Extractor } from '../src/main/services/extractor'
import { ClipReview } from '../src/main/services/extractor/review'
import { alignExportSubtitle, exportSubtitleText } from '../src/main/services/extractor/subtitle-boundary'
import { captionTimeline, captionWidth } from '../src/main/services/extractor/caption-timeline'
import { applyCaptionReview, applyTimedCaptionEdits, reviewCaptions } from '../src/main/services/extractor/caption-review'
import type { AgentSettings } from '../src/main/services/agent/runtime'
import { layoutCaption, musicFilters, musicOffset, subtitleAss } from '../src/main/services/extractor/effects'
import { checkedArrangement } from '../src/main/services/extractor/music-library'
import { SidecarManager } from '../src/main/sidecars/manager'
import { Subtitles, parseSubtitles } from '../src/main/services/asr/subtitles'
import { cuesInWaveRange, isRangeDrag, waveformRange } from '../src/renderer/src/media/waveRange'

test('波形单击与横向框选分离，反向框选保留所有相交字幕且排除仅相接边界', () => {
  assert.equal(isRangeDrag(100, 105.9), false)
  assert.equal(isRangeDrag(100, 94), true)
  const range = waveformRange(5200, 1800)!
  assert.deepEqual(range, { startMs: 1800, endMs: 5200 })
  assert.equal(waveformRange(0, 0), null)
  const cues = [
    { id: 1, startMs: 1000, endMs: 1800 },
    { id: 2, startMs: 1500, endMs: 2000 },
    { id: 3, startMs: 2400, endMs: 3300 },
    { id: 4, startMs: 4900, endMs: 5700 },
    { id: 5, startMs: 5200, endMs: 6000 },
  ]
  assert.deepEqual(cuesInWaveRange(cues, range).map(({ id }) => id), [2, 3, 4])
  assert.deepEqual(cuesInWaveRange(cues, { startMs: 7000, endMs: 7500 }), [])
})

test('导出用听清的边界保留原字和校对字，不从片外恢复半句', () => {
  const authored = { startMs: 1000, endMs: 6200, text: '订单已生效，第二十号明天出发？别忘了带证件。' }
  const span = { startMs: 1000, endMs: 4100 }
  const observed = [{ startMs: 1140, endMs: 3970, text: '订单已生肖，第20号明天出发？。' }]
  assert.deepEqual(alignExportSubtitle(authored, span, observed), {
    startMs: 1140, endMs: 3970, text: '订单已生效，第二十号明天出发？',
  })
  const edited = { ...authored, text: '订单已确认，第２０号明天出发？。别忘了带证件。' }
  assert.equal(alignExportSubtitle(edited, span, observed)?.text, '订单已确认，第２０号明天出发？')
  const tail = { startMs: 4800, endMs: 6200, text: '别忘了带证件。' }
  assert.equal(alignExportSubtitle(edited, { startMs: 4750, endMs: 6200 }, [tail])?.text, tail.text)
  assert.equal(alignExportSubtitle(edited, span, []), undefined)
  const numeric = { ...authored, text: '领取凭证编号为二十，记得带证件。' }
  assert.equal(alignExportSubtitle(numeric, span, [{ ...observed[0], text: '领取凭证编号为21' }]), undefined)
  assert.equal(exportSubtitleText('，下一句？。'), '下一句？')
})

test('精校校验事实与人工改字，词时标断句，窄画幅按宽度排版', () => {
  const text = '他从侧门抵达，等所有工作人员确认之后再出发。'
  const words = [...text].map((char, i) => ({ text: char, startMs: 100 + i * 185, endMs: 240 + i * 185 }))
  const parts = [{ span: { startMs: 0, endMs: 7000 }, offset: 0,
    cues: [{ startMs: 0, endMs: 4700, text }, { startMs: 4700, endMs: 5800, text: '我没拿好合约20份。', edited: true },
      { startMs: 6000, endMs: 7000, text: '还没发送20份。' }],
    heard: [{ startMs: 100, endMs: 4700, text, words }] }]
  const result = applyCaptionReview(parts, { edits: [
    { id: 1, from: '侧门', to: '南门' }, { id: 2, from: '合约', to: '合同' },
    { id: 3, from: '没发送', to: '已发送' }, { id: 3, from: '20', to: '30' },
  ] })
  assert.equal(result?.count, 1)
  assert.match(parts[0].cues[0].text, /南门/)
  assert.equal(parts[0].cues[1].text, '我没拿好合约20份。')
  assert.equal(parts[0].cues[2].text, '还没发送20份。')
  parts[0].cues[0].text = text
  const timeline = captionTimeline(parts)
  assert.ok(timeline.filter((line) => line.endMs <= 4700).length > 1)
  assert.ok(timeline[1].startMs > timeline[0].startMs)
  const late = '请在窗口领好文件，然后确认交接完成。'
  const spoken = [...'请在窗口领好文件然后那个要稍等一下先排个队然后再确认交接完成']
    .map((char, i) => ({ text: char, startMs: 200 + i * 230, endMs: 380 + i * 230 }))
  const grounded = captionTimeline([{ span: {startMs: 0, endMs: 9000}, offset: 0,
    cues: [{ startMs: 0, endMs: 8600, text: late }],
    heard: [{ startMs: 200, endMs: 8600, text: '', words: spoken }] }])
  assert.ok(grounded.at(-1)!.endMs >= spoken.at(-1)!.endMs)
  const mixed = 'LongMixedEnglishWord混排字幕文字可以安全显示'
  const layout = layoutCaption(mixed, 9).split('\\N')
  assert.equal(layout.join(''), mixed)
  assert.ok(layout.every((line) => captionWidth(line) <= 9))
  assert.match(subtitleAss(timeline, 'box', 360, 640), /PlayResX: 405/)
})

test('停顿后的数字单独显示，断句建议匹配末尾标点并保留数量短语', () => {
  const timed = (text: string, startMs: number) => ({ text, startMs, endMs: startMs + text.length * 180,
    words: [...text].map((char, i) => ({ text: char, startMs: startMs + i * 180, endMs: startMs + i * 180 + 160 })) })
  const parts = [{ span: { startMs: 0, endMs: 10_000 }, offset: 0,
    cues: [{ startMs: 0, endMs: 10_000, text: '好，出库前还有2.6米，复核是26米，你能再数一下这一个包装箱吗？' }],
    heard: [timed('好', 100), timed('出库前还有2.6米', 2000), timed('复核是26米', 4700), timed('你能再数一下这一个包装箱吗', 6500)] }]
  applyCaptionReview(parts, { breaks: [{ id: 1, after: '还有2.6米，' }] })
  const cues = captionTimeline(parts)
  assert.deepEqual(cues.slice(0, 3).map(({ startMs, text }) => [startMs, text]),
    [[100, '好，'], [2000, '出库前还有2.6米，'], [4700, '复核是26米，']])
  assert.ok(cues.some(({ text }) => text.includes('一个包装箱')))
  assert.ok(cues.every(({ text }) => !text.endsWith('你')))
})

test('关掉原声闪避时保留智能配乐的情绪曲线', () => {
  const mix = { smart: true, duck: true, volume: .3, fade: true,
    moment: { mood: 'comic' as const, startMs: 6300, endMs: 7700 } }
  const on = musicFilters(2, 10, mix, true)
  const off = musicFilters(2, 10, { ...mix, duck: false }, true)
  assert.equal(on[0], off[0])
  assert.notEqual(off[0], musicFilters(2, 10, { ...mix, duck: false, smart: false }, true)[0])
  assert.ok(on.some((filter) => filter.includes('sidechaincompress')))
  assert.ok(off.every((filter) => !filter.includes('sidechaincompress')))
})

test('模型只能选择候选 ID，试听和导出使用同一素材相位与情绪区间', () => {
  const allowed = ['source:beat', 'source:quiet']
  const draft = { trackId: allowed[0], sourceMs: 1700, enterMs: 3000, endMs: 13_000,
    gain: .82, dip: { startMs: 7000, endMs: 8300 } }
  assert.equal(checkedArrangement({ ...draft, trackId: 'https://example.invalid/audio' }, allowed, 15_000), undefined)
  assert.equal(checkedArrangement({ ...draft, endMs: 17_000 }, allowed, 15_000), undefined)
  const plan = checkedArrangement(draft, allowed, 15_000)!
  const mix = { smart: true, duck: false, volume: .32, fade: true, trackMs: 4800, arrangement: plan }
  assert.equal(musicOffset(mix, 0), 3.5)
  assert.equal(musicOffset(mix, 7), .9)
  const preview = musicFilters(1, 5, mix, true, 7, 15).join(';')
  assert.match(preview, /atrim=start=0\.9:duration=5/)
  assert.match(preview, /\(t\+7\)-7/)
  assert.doesNotMatch(preview, /sidechaincompress/)
})

test('初审遗漏有听写分歧的关联词才合并复核，限原句已分屏文字', async () => {
  const base = [{ span: { startMs: 0, endMs: 9000 }, offset: 0,
    cues: [{ startMs: 100, endMs: 5000, text: '这个数据来自演炼场，继续等指挥。' },
      { startMs: 6000, endMs: 8700, text: '附近都没收到通知。', edited: true }],
    heard: [{ startMs: 100, endMs: 4900, text: '这个数据来自演练，继续等指挥。' }] }]
  const known = { id: 1, from: '演炼场', to: '演练场' }
  const primary = { edits: [], breaks: [{ id: 1, after: '演炼场，' }], music: { mood: 'suspense', payoff: 1 } }
  const supplemental = { edits: [{ ...known, to: '演出场' }, { ...known, id: 2 }, known] }
  const mock = (...answers: unknown[]) => {
    const sent: object[] = []
    const settings = { hasSubtitleReviewModel: async () => true,
      agent: (async () => ({ abort() {}, state: { model: { provider: 'test', id: 'test' }, messages: [] },
        async prompt(value: string) {
          const reply = answers[sent.push(JSON.parse(value)) - 1]
          if (reply instanceof Error) throw reply
          this.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(reply) }] } as never)
        } })) as unknown as AgentSettings['agent'],
    }
    return { sent, settings }
  }
  const parts = structuredClone(base), first = mock(primary, supplemental)
  const result = await reviewCaptions(first.settings, parts, '', new AbortController().signal, ['演练场'])
  assert.equal(first.sent.length, 2)
  assert.deepEqual(result?.supplemental, [{ from: known.from, to: known.to, startMs: 100, endMs: 5000 }])
  assert.equal(result?.music?.mood, 'suspense')
  const lines = [{ startMs: 100, endMs: 2300, text: '这个数据来自演炼场，' },
    { startMs: 2400, endMs: 5000, text: '继续等指挥。' }, { startMs: 6100, endMs: 8500, text: '再去演炼场。' }]
  assert.equal(applyTimedCaptionEdits(lines, result!.supplemental!), 1)
  assert.deepEqual(lines.map(({ startMs, endMs, text }) => [startMs, endMs, text]),
    [[100, 2300, '这个数据来自演练场，'], [2400, 5000, '继续等指挥。'], [6100, 8500, '再去演炼场。']])
  for (const [reply, heard, expectedCalls] of [[{ ...primary, edits: [known] }, base[0].heard[0].text, 1],
    [primary, base[0].cues[0].text, 1], [primary, base[0].heard[0].text, 2]] as const) {
    const trial = structuredClone(base), { sent, settings } = mock(reply, new Error('请求失败'))
    trial[0].heard[0].text = heard
    const review = await reviewCaptions(settings, trial, '', new AbortController().signal, ['演练场'])
    assert.equal(sent.length, expectedCalls)
    assert.equal(review?.music?.mood, 'suspense')
    assert.equal(review?.supplemental, undefined)
  }
})

test('字幕换行避开行首标点和术语内部分隔，能容纳时只用两行', () => {
  const caption = '请先核实甲ABC，长度是7.25米。'
  const rows = layoutCaption(caption, 8.6).split('\\N')
  assert.equal(rows.join(''), caption)
  assert.equal(rows.length, 2)
  assert.ok(rows.every((line) => !/^[，。]/u.test(line)))
  assert.ok(rows.some((line) => line.includes('甲ABC')))
  assert.ok(rows.some((line) => line.includes('7.25')))
})

test('实片回放鉴权、字节拖动与 FLV 分段流，双模式独立导出、伴随字幕和精剪回挂', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-clips-')),
    mp4 = join(root, '录像.mp4'),
    flv = join(root, '录像.flv')
  const tools = new SidecarManager(resolve('resources/bin')),
    db = openDatabase(':memory:', resolve('resources/migrations')).sqlite
  const service = new Extractor(db, root, tools, async () => mp4)
  const server = new MediaServer(tools, async (id) => ({
    path: id === 1 ? mp4 : flv,
    audioCodec: 'aac',
    durationMs: 8000,
  }), (id) => service.playbackAsset(id))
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
    const saved = { recordingId: 1, range: { title: '收藏原声', startMs: 500, endMs: 4100 } }
    const favoriteId = service.favoriteSave(saved)
    assert.equal(service.favoriteSave(saved), favoriteId)
    service.favoriteRename(favoriteId, '收藏第一段')
    assert.deepEqual(service.favorites(), [{ ...saved.range, title: '收藏第一段', id: favoriteId, recordingId: 1, recordingTitle: '测试' }])
    service.favoriteRemove(favoriteId)
    assert.deepEqual(service.favorites(), [])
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
    const combined = { title: '拼剪', startMs: 0, endMs: 4900,
      segments: [{ startMs: 0, endMs: 1000 }, { startMs: 4000, endMs: 4900 }] }
    service.favoriteSave({ recordingId: 1, range: combined })
    assert.deepEqual(service.favorites()[0].segments, combined.segments)
    let copied = ''
    for (const mode of ['accurate', 'lossless'] as const) {
      const [job] = await service.plan({ recordingId: 1, ranges: [combined], mode, subtitles: true })
      await service.run(job, () => {}, signal)
      if (mode === 'lossless') copied = job.file
      assert.ok(Math.abs(await service.inspect(job.file) - 1900) < (mode === 'accurate' ? 60 : 350))
      const subtitles = parseSubtitles(await readFile(job.file.replace(/\.mp4$/, '.srt'), 'utf8'))
      const frames = JSON.parse(await tools.run('ffprobe', ['-v', 'error', '-select_streams', 'V:0',
        '-skip_frame', 'nokey', '-show_frames', '-show_entries', 'frame=pts_time', '-of', 'json', job.file])).frames
      const start = mode === 'accurate' ? 0 : Math.round(Number(frames[0].pts_time) * 1000)
      const next = mode === 'accurate' ? 1000 : Math.round(Number(frames[1].pts_time) * 1000)
      assert.deepEqual(subtitles, [{ startMs: start + 500, endMs: start + 1000, text: '起点' },
        { startMs: next, endMs: next + 100, text: '终点' }])
    }
    const silent = join(root, '无音轨.mp4')
    await ff(['-i', mp4, '-map', '0:V:0', '-c', 'copy', silent])
    const silentService = new Extractor(db, root, tools, async () => silent)
    const [silentJob] = await silentService.plan({ recordingId: 1, ranges: [combined], mode: 'accurate', subtitles: false })
    await silentService.run(silentJob, () => {}, signal)
    assert.deepEqual((await mediaInfo(silentJob.file)).streams.map((s: { codec_type: string }) => s.codec_type), ['video'])
    assert.ok(Math.abs(await silentService.inspect(silentJob.file) - 1900) <= 40)
    const track = await silentService.selectMusic()
    await assert.rejects(silentService.plan({ recordingId: 1, ranges: [combined], mode: 'lossless',
      subtitles: true, burn: 'box' }), /烧录字幕必须重编码视频/)
    const [effects] = await silentService.plan({ recordingId: 1, ranges: [combined], mode: 'accurate',
      subtitles: true, burn: 'box', music: { track, volume: .25, fade: true, duck: true } })
    assert.equal(effects.mode, 'accurate')
    await silentService.run(effects, () => {}, signal)
    assert.deepEqual((await mediaInfo(effects.file)).streams.map((s: { codec_type: string }) => s.codec_type), ['video', 'audio'])
    assert.ok(Math.abs(await silentService.inspect(effects.file) - 1900) <= 40)
    assert.deepEqual(parseSubtitles(await readFile(effects.file.replace(/\.mp4$/, '.srt'), 'utf8')), [
      { startMs: 500, endMs: 1000, text: '起点' }, { startMs: 1000, endMs: 1100, text: '终点' },
    ])
    const review = new ClipReview(db, service, async () => mp4)
    const draft = await review.create({ recordingId: 1, range: combined })
    const fresh = await review.create({ recordingId: 1, range: { title: '首次审阅', startMs: 0, endMs: 3900 } })
    assert.ok((await review.captions(fresh.id)).baseline.length > 0)
    const edited = { cues: [{ startMs: 1200, endMs: 1700, text: '片段审阅稿' }], srt: true, burn: false, style: 'box' as const }
    review.saveCaptions(draft.id, edited)
    const choice = await review.pickMusic(draft.id, 'builtin:comic')
    assert.ok(choice.music)
    await review.saveMusic({ id: draft.id, choice: choice.choice, options: {
      ...choice.music, sourceMs: 1000, enterMs: 120, endMs: 1900, fadeInMs: 120, fadeOutMs: 220,
    } })
    const reopened = new ClipReview(db, service, async () => mp4)
    assert.deepEqual(reopened.get(draft.id).range.segments, combined.segments)
    assert.equal(reopened.get(draft.id).music?.sourceMs, 1000)
    assert.deepEqual(reopened.savedCaptions(draft.id), edited.cues)
    const mixed = await reopened.export({ id: draft.id, mode: 'lossless' })
    await service.run(mixed, () => {}, signal)
    assert.deepEqual(await packets(mixed.file), await packets(copied))
    assert.ok((await packets(mixed.file)).every((hash: string) => originals.has(hash)))
    assert.ok(Math.abs(await service.inspect(mixed.file) - await service.inspect(copied)) <= 50)
    assert.ok(parseSubtitles(await readFile(mixed.file.replace(/\.mp4$/, '.srt'), 'utf8')).some((line) => line.text === '片段审阅稿'))
    assert.match(await readFile(mixed.file.replace(/\.mp4$/, '.用曲.md'), 'utf8'), /Kiddie Thief/)
    const subtitles = new Subtitles(db, () => {})
    subtitles.save(1, 'imported', [
      { startMs: 0, endMs: 6000, text: '片外的另一句话，以及保留的部分' },
      { startMs: 6300, endMs: 7700, text: '原识别' },
    ])
    const corrected = db.prepare("SELECT id FROM transcript_segments WHERE text='原识别'").pluck().get() as number
    subtitles.edit(corrected, '用户校对')
    let timedRecognized = true
    const precise = new Extractor(db, root, tools, async () => silent, async (_source, spans) => {
      assert.deepEqual(spans.map(({ startMs, endMs }) => ({ startMs, endMs })), [{ startMs: timedRecognized ? 4000 : 4100, endMs: 7000 }])
      return timedRecognized ? [[{ startMs: 4300, endMs: 5100, text: '保留的部分' }]] : []
    })
    for (const burn of [undefined, 'outline'] as const) {
      const [cut] = await precise.plan({ recordingId: 1, ranges: [{ title: '边界字幕', startMs: 4000, endMs: 7000 }],
        mode: 'accurate', subtitles: true, burn })
      await precise.run(cut, () => {}, signal)
      assert.deepEqual(parseSubtitles(await readFile(cut.file.replace(/\.mp4$/, '.srt'), 'utf8')), [
        { startMs: 300, endMs: 1100, text: '保留的部分' }, { startMs: 2300, endMs: 3000, text: '用户校对' },
      ])
    }
    timedRecognized = false
    const [uncertain] = await precise.plan({ recordingId: 1, ranges: [{ title: '边界待校对', startMs: 4100, endMs: 7000 }],
      mode: 'accurate', subtitles: true, burn: 'outline' })
    assert.match((await precise.run(uncertain, () => {}, signal)) ?? '', /1 条字幕.*待校对/)
    const fallback = parseSubtitles(await readFile(uncertain.file.replace(/\.mp4$/, '.srt'), 'utf8'))
    assert.deepEqual(fallback.map(({ text }) => text), ['〔字幕边界待校对〕', '用户校对'])
    await service.attach(1, accurate.clipId, accurate.path)
    const attached = service.list(1)[0]
    assert.equal(attached.source, 'external_refined')
    assert.equal(attached.clipId, accurate.clipId)
    const feed = await service.allClips({ recordingId: 1, source: 'external_refined', keyword: '测试' })
    assert.deepEqual(feed.map((a) => [a.id,a.exists,a.fileSize,a.recordingTitle]), [
      [attached.id,true,(await stat(accurate.path)).size,'测试'],
    ])
    assert.deepEqual(await service.allClips({ groupId: 999 }), [])
    const assetUrl = server.url(attached.id, 'assets')
    assert.equal((await fetch(assetUrl.split('?')[0])).status, 403)
    const assetBytes = await fetch(assetUrl, { headers: { Range: 'bytes=16-31' } })
    assert.equal(assetBytes.status, 206)
    assert.deepEqual(Buffer.from(await assetBytes.arrayBuffer()), (await readFile(accurate.path)).subarray(16,32))
    await service.attach(1, null, flv)
    const remux = await fetch(server.url(service.list(1)[0].id, 'assets') + '&start=1')
    assert.equal(remux.status, 200)
    assert.equal(Buffer.from(await remux.arrayBuffer()).subarray(4,8).toString(), 'ftyp')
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

test('真实音量包络与缓存，MP4、FLV 和 TS 预览均应用分贝降噪', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-waveform-'))
  const mp4 = join(root, '波形.mp4')
  const flv = join(root, '波形.flv')
  const ts = join(root, '波形.ts')
  const tools = new SidecarManager(resolve('resources/bin'))
  const server = new MediaServer(tools, async (id) => ({
    path: [mp4, flv, ts][id - 1],
    audioCodec: 'aac',
    durationMs: 4000,
  }))
  const ff = (args: string[]) => tools.run('ffmpeg', ['-v', 'error', ...args])
  try {
    await ff([
      '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=25:d=4',
      '-f', 'lavfi', '-i', 'sine=frequency=500:duration=4',
      '-af', "volume='if(lt(t,2),0.03,2)':eval=frame",
      '-c:v', 'libx264', '-g', '25', '-c:a', 'aac', mp4,
    ])
    for (const path of [flv, ts]) await ff(['-i', mp4, '-c', 'copy', path])
    const waveforms = new Waveforms(root, tools)
    const first = await waveforms.get(1, '原片', async () => ({ path: mp4, durationMs: 4000 }))
    assert.equal(first.rms.length, 400)
    assert.ok(first.rms[80] < -45 && first.rms[300] > -24)
    assert.ok(first.peak[300] > first.rms[300])
    assert.deepEqual(await new Waveforms(root, tools).get(1, '原片', async () => assert.fail('应直接读取磁盘缓存')), first)
    await server.start()
    const lowered = async (id: number) => {
      const url = server.url(id) + '&denoise=-35'
      const res = await fetch(url)
      assert.equal(res.status, 200)
      const clip = join(root, id + '-过滤后.mp4')
      await writeFile(clip, Buffer.from(await res.arrayBuffer()))
      const envelope = await waveforms.get(id + 1, '去背景音', async () => ({ path: clip, durationMs: 4000 }))
      assert.ok(envelope.rms[80] < first.rms[80] - 6)
      assert.ok(envelope.rms[300] > -32, '高音量区仍可听')
    }
    for (const id of [1, 2, 3]) await lowered(id)
  } finally {
    await server.stop()
    await tools.stop()
  }
})
