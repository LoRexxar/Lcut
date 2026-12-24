import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { JobQueue } from '../src/main/services/queue'
import { createMedia } from '../src/main/services/media'
import { SidecarManager } from '../src/main/sidecars/manager'
import { formatSubtitles, Subtitles } from '../src/main/services/asr/subtitles'
import { askHighlightJson, boundedOrdered, RecordingInsights } from '../src/main/services/agent/insights'
import { findSpokenQuote, storyGrounded } from '../src/main/services/agent/highlight-editor'
import { selectHighlights } from '../src/main/services/agent/highlight-selection'
import { reviewAudience, type ReviewedCut } from '../src/main/services/agent/highlight-audience'
import { localLines } from '../src/main/services/asr/transcribe'
import { modelEndpoint } from './agent-provider'
import { audioEmptyMessage, readyModels } from '../src/renderer/src/media/modelChoices'
import type { Catalog } from '../src/shared/ipc/agent'
import type { DirectoryPriority, DuplicateGroup, LibraryGroup } from '../src/shared/ipc/management'
import { autoHighlightSkills } from '../src/main/services/library/groups'
import { HighlightSkills } from '../src/main/services/agent/skills'
import { AgentSettings, audioFormat } from '../src/main/services/agent/runtime'
import { analysisWindows, energyPeaks, extractProsodySignals, refineHighlights, snapHighlight } from '../src/main/services/agent/highlight-analysis'
import { contactSheetTimes, makeContactSheet } from '../src/main/services/agent/contact-sheet'

test('高光窗口有空槽就继续，取消脱离无响应的模型', async () => {
  let release!: () => void
  const slow = new Promise<void>((resolve) => { release = resolve })
  const callbacks: number[] = []
  const result = boundedOrdered([0,1,2,3], async (item) => {
    callbacks.push(item)
    if (!item) await slow
    return item
  })
  await delay(5)
  assert.deepEqual(callbacks, [0,1,2,3])
  release()
  assert.deepEqual(await result, [0,1,2,3])
  let aborts = 0
  const stuck = { prompt: () => new Promise(() => {}), abort: () => { aborts++ } }
  const model = { agent: async () => stuck } as unknown as AgentSettings
  const controller = new AbortController()
  const request = askHighlightJson(model, '测试输出', {}, controller.signal)
  const checked = assert.rejects(request, { name: 'AbortError' })
  await delay(10)
  controller.abort()
  await checked
  assert.equal(aborts, 1)
})

test('观众盲审仅使用本片局部证据，删句留在原审过的段内', async () => {
  const cue = (text: string, startMs: number, endMs: number) =>
    ({ text, startMs, endMs, partial: false, words: [{ text, startMs, endMs: endMs - 100 }] })
  const clip: ReviewedCut = {
    highlight: { title: '原题', reason: '初选假设', score: 90, tags: ['偏好'], startMs: 1000, endMs: 24_000 },
    parts: [
      { startMs: 1000, endMs: 10_000, cues: [cue('原先以为会输', 1000, 4500), cue('原先以为会输', 4600, 9800)] },
      { startMs: 15_000, endMs: 24_000, cues: [cue('最后抽中免单', 15_200, 21_000), cue('讲完了就这样', 21_100, 24_000)] },
    ],
    sheet: { image: { type: 'image', data: 'AA==', mimeType: 'image/jpeg' }, times: [9000, 19_000] },
  }
  const signal = new AbortController().signal
  const ranges = [{ part: 1, from: 1, to: 1 }, { part: 2, from: 1, to: 1 }]
  const decision = { clip: 1, action: 'keep', title: '抽中免单', reason: '结果意外反转。',
    proof: [{ part: 2, cue: 1, quote: '抽中免单' }, { frame: 2 }], ranges }
  const output = await reviewAudience([clip], async (_, input, images) => {
    assert.equal(images.length, 1)
    assert.doesNotMatch(JSON.stringify(input), /原题|初选假设|偏好|startMs|score/)
    return { clips: [decision] }
  }, signal)
  assert.deepEqual(output.highlights[0].segments, [{ startMs: 1000, endMs: 4400 }, { startMs: 15_000, endMs: 20_900 }])
  assert.equal(output.highlights[0].title, '抽中免单')
  clip.parts[0].cues[1].id = 20
  clip.turn = 20
  const protectedTurn = await reviewAudience([clip], async () => ({ clips: [decision] }), signal)
  assert.equal(protectedTurn.highlights[0].segments?.[0].endMs, 10_000)
  clip.turn = undefined
  await assert.rejects(reviewAudience([clip], async () => ({ clips: [{ ...decision, proof: [{ frame: 1 }] }] }), signal), /保留原有/)
  await assert.rejects(reviewAudience([clip], async () => ({ clips: [{ ...decision, clip: 2 }] }), signal), /保留原有/)
})

test('成片证据必须有按顺序出现的新回收', () => {
  const lines = ['本事未定', '消息突然变化', '本事未定', '意料之外的结果'].map((text, i) => ({ id: i + 1, startMs: i * 1000, endMs: (i + 1) * 1000, text }))
  const ref = ({ id, text }: typeof lines[number]) => ({ id, quote: text })
  const proof = { setup: ref(lines[0]), turn: ref(lines[1]), payoff: ref(lines[3]) }
  assert.ok(storyGrounded(proof, lines))
  assert.ok(!storyGrounded({ ...proof, payoff: ref(lines[2]) }, lines))
  assert.ok(!storyGrounded(proof, lines.slice(0, 3)))
  assert.deepEqual(findSpokenQuote('无关的前句核对了3个位置再接下文', '核对的3个位置'), { start: 5, end: 12 })
  assert.equal(findSpokenQuote('核对了8个位置', '核对的3个位置'), undefined)
})

test('选题复核把可核验的弱后续接到已选事件', async () => {
  const start = { title: '站务员暂停发车', reason: '反常决定', startMs: 1000, endMs: 5000, score: 90, tags: [] }
  const tail = { title: '有人找到失物', reason: '车下有异物', startMs: 90_000, endMs: 94_000, score: 45, tags: [] }
  const unrelated = { ...tail, title: '下一班延误', startMs: 130_000, endMs: 134_000 }
  const lines = [
    { id: 1, startMs: 1000, endMs: 5000, text: '不要发车，站台下面有东西。' },
    { id: 2, startMs: 90_000, endMs: 94_000, text: '站台下面是小朋友刚才掉的书包。' },
    { id: 3, startMs: 130_000, endMs: 134_000, text: '下一班因为检修晚点。' },
  ]
  const selected = await selectHighlights([{ summary: '发车现场', window: { startMs: 0, endMs: 150_000 },
    highlights: [start, tail, unrelated] }], lines, async (instruction) => instruction.startsWith('选题会')
    ? { summary: '发车决定', events: [{ ids: [1], title: start.title, reason: start.reason }] }
    : { links: [
      { group: 4, leadCue: 1, leadQuote: '站台下面有东西', hint: 3, cue: 3, quote: '站台下面是书包' },
      { group: 4, leadCue: 1, leadQuote: '站台下面有东西', hint: 2, cue: 2, quote: '小朋友刚才掉的书包' },
    ] })
  assert.equal(selected.shortlist.length, 1)
  assert.deepEqual(selected.shortlist[0].seeds, [start, tail])
  assert.deepEqual(selected.shortlist[0].links, [{ cue: 2, quote: '小朋友刚才掉的书包' }])
})

test('全窗侦察响应无效时保留已有高光', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-scout-'))
  const { sqlite: db } = openDatabase(':memory:', resolve('resources/migrations'))
  try {
    db.prepare("INSERT INTO recordings(id,title,duration_ms) VALUES(1,'原录像',8000)").run()
    new Subtitles(db, () => {}).save(1, 'imported', [{ startMs: 0, endMs: 8000, text: '真实字幕' }])
    const insights = new RecordingInsights(db, new HighlightSkills(db, root, resolve('resources/skills')),
      async () => ({ durationMs: 8000, peak: [], rms: [] }))
    insights.write(1, 'ai_auto', [{ title: '旧高光', reason: '已审稿', startMs: 0, endMs: 6000, score: 88, tags: [] }], 'livestream-highlights')
    const settings = { agent: async () => ({
      prompt: async () => {}, abort: () => {}, state: { messages: [{ role: 'assistant', content: [{ type: 'text', text: '{"summary":"字段缺失"}' }] }] },
    }) } as unknown as AgentSettings
    await assert.rejects(insights.summarize(1, settings, () => {}, new AbortController().signal), /保留原有高光/)
    assert.equal((await insights.get(1)).highlights[0].title, '旧高光')
  } finally {
    db.close()
  }
})

test('模型选择仅列出适合当前用途的已授权模型，授权状态更新立即生效', () => {
  const models = [
    { provider: 'openai', id: 'gpt-audio', name: 'GPT Audio', ready: true, audio: true, vision: false, reasoning: false },
    { provider: 'google', id: 'gemini-pro', name: 'Gemini Pro', ready: false, audio: true, vision: true, reasoning: true },
    { provider: 'anthropic', id: 'claude', name: 'Claude', ready: true, audio: false, vision: true, reasoning: true },
  ]
  assert.deepEqual(readyModels(models, 'chat').map((m) => m.id), ['claude'])
  assert.deepEqual(readyModels(models, 'background').map((m) => m.id), ['claude'])
  assert.deepEqual(readyModels(models, 'audio').map((m) => m.id), ['gpt-audio'])
  models[1].ready = true
  assert.deepEqual(readyModels(models, 'audio').map((m) => m.id), ['gemini-pro', 'gpt-audio'])
  models[0].ready = models[1].ready = false
  assert.deepEqual(readyModels(models, 'audio'), [])
  const catalog: Catalog = { models, selection: { chat: null, background: null, audio: null }, thinking: 'off', highlightThinking: 'off', providers: [],
    highlightReview: { enabled: true, model: null } }
  assert.match(audioEmptyMessage(catalog), /配置提供商授权/)
  catalog.providers.push({ id: 'anthropic', name: 'Anthropic', ready: true, disabled: false, signedIn: false, local: false, oauth: false })
  assert.match(audioEmptyMessage(catalog), /当前已授权的大模型暂不支持原生音频输入/)
  for (const provider of ['google', 'google-vertex', 'google-gemini-cli']) {
    const api = provider === 'google-vertex' ? 'google-vertex' : 'google-generative-ai'
    assert.equal(audioFormat({ provider, api, id: 'gemini-2.5-flash' }), 'gemini')
    assert.equal(audioFormat({ provider, api, id: 'gemini-3-pro-image-preview' }), undefined)
  }
  assert.equal(audioFormat({ provider: 'opencode-go', api: 'google-generative-ai', id: 'gemini-3-flash', input: ['audio'] }), undefined)
  assert.equal(audioFormat({ provider: 'openai', api: 'openai-responses', id: 'gpt-4o-mini-audio-preview' }), 'openai')
  assert.equal(audioFormat({ provider: 'dashscope', api: 'openai-completions', id: 'qwen3-omni-flash' }), 'openai')
  assert.equal(audioFormat({ provider: 'custom', api: 'openai-completions', id: 'sound', input: ['text', 'audio'] }), 'openai')
  assert.equal(audioFormat({ provider: 'openrouter', api: 'openai-completions', id: 'qwen3-omni-flash' }), undefined)
})

test('SenseVoice 情绪和声音事件独立落库，局部韵律能识别音量与语速突增', () => {
  const loud = localLines({ text: '<|zh|><|HAPPY|><|Laughter|><|withitn|><|Speech|>这下真的把整个比赛局势彻底逆转回来了！' },
    30_000, 35_000)
  const applause = localLines({ text: '<|en|><|NEUTRAL|>', event: '<|Applause|>' }, 35_000, 36_000)
  const lines = [...Array.from({ length: 12 }, (_, i) => ({ startMs: i * 5000, endMs: i * 5000 + 4000, text: '继续' }))
    .filter((cue) => cue.startMs !== 30_000), ...loud, ...applause].sort((a, b) => a.startMs - b.startMs)
  assert.deepEqual(loud[0].events, ['HAPPY', 'Laughter'])
  assert.deepEqual(localLines({ text: '看这里。接下句。', tokens: ['看', '这', '里', '。', '接', '下', '句', '。'],
    timestamps: [.2, .4, .6, 3, 4.2, 4.4, 4.6, 8] }, 10000, 19000).map(({ startMs, endMs, text }) =>
    [startMs, endMs, text]), [[10200, 10880, '看这里。'], [14200, 14880, '接下句。']])
  assert.deepEqual(applause[0].events, ['Applause'])
  assert.doesNotMatch(formatSubtitles([...loud, ...applause], 'srt'), /<\||Applause|\n2\n/)
  const rms = Array<number>(60).fill(-31)
  rms[31] = -12
  const signals = extractProsodySignals({ durationMs: 60_000, rms, peak: rms }, lines)
  assert.deepEqual(signals.filter((item) => item.type === 'local_surge'),
    [{ type: 'local_surge', startMs: 31_000, endMs: 32_000, dbAboveBaseline: 19 }])
  assert.ok(signals.some((item) => item.type === 'pace_surge' && item.startMs === 30_000))
  assert.deepEqual(signals.find((item) => item.type === 'emotion_event'),
    { type: 'emotion_event', startMs: 30_000, endMs: 36_000, events: ['HAPPY', 'Laughter', 'Applause'] })
  const { sqlite } = openDatabase(':memory:', resolve('resources/migrations'))
  try {
    sqlite.exec("INSERT INTO recordings(id,title) VALUES(1,'声音事件验收')")
    const subtitles = new Subtitles(sqlite, () => {})
    subtitles.save(1, 'offline', [...loud, ...applause])
    assert.deepEqual(sqlite.prepare('SELECT audio_events FROM transcript_segments ORDER BY seq').pluck().all(),
      ['["HAPPY","Laughter"]', '["Applause"]'])
    assert.deepEqual(subtitles.list(1).map((cue) => cue.text), [loud[0].text])
    assert.equal(formatSubtitles(subtitles.list(1), 'txt'), loud[0].text + '\n')
  } finally { sqlite.close() }
})

test('原生 Skill 发现按自定义、pi、内置取舍并持久化默认策略', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-skills-'))
  const { sqlite } = openDatabase(':memory:', resolve('resources/migrations'))
  const data = join(root, '数据'), pi = join(root, 'pi'), name = 'livestream-highlights'
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = pi
  try {
    const skills = new HighlightSkills(sqlite, data, resolve('resources/skills'))
    const catalog = await skills.catalog()
    assert.equal(catalog.selected, name)
    assert.equal(catalog.skills.length, 4)
    assert.ok(catalog.skills.every((s) => s.source === 'builtin' && s.path.endsWith('SKILL.md')))
    for (const [home, label, source] of [[pi, '本机高光', 'pi'], [data, '自定义高光', 'custom']] as const) {
      const path = join(home, 'skills', name)
      await mkdir(path, { recursive: true })
      await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: 测试高光策略\n---\n# ${label}\n保留因果完整的片段。\n`)
      const found = await skills.read(name)
      assert.equal(found.source, source)
      assert.equal(found.label, label)
      assert.match(found.content, /保留因果/)
    }
    sqlite.prepare("INSERT INTO media_settings(key,value) VALUES('highlight_skill',?)").run('semantic-chapter-clipper')
    assert.deepEqual(await skills.enabledNames(), ['semantic-chapter-clipper'])
    const enabled = ['semantic-chapter-clipper', name]
    assert.deepEqual((await skills.setEnabled([...enabled, name])).enabled, enabled)
    await assert.rejects(skills.setEnabled([]))
    await assert.rejects(skills.setEnabled(['不存在']))
    assert.deepEqual(await new HighlightSkills(sqlite, data, resolve('resources/skills')).enabledNames(), enabled)
    assert.equal((await new HighlightSkills(sqlite, data, resolve('resources/skills')).read()).name, 'semantic-chapter-clipper')
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    sqlite.close()
  }
})

test('高光窗口交叠、能量尖峰合并、句边界留白和高分去重', () => {
  const line = (startMs: number, endMs: number) => ({ startMs, endMs, text: '赛事反转' })
  const lines = [line(0, 1000), ...Array.from({ length: 30 }, (_, i) => line(1_700_000 + i * 1000, 1_700_800 + i * 1000)), line(1_805_000, 1_815_000)]
  const windows = analysisWindows(lines)
  assert.equal(windows.length, 2)
  assert.equal(windows[1].length, 26)
  assert.deepEqual(windows[1].slice(0, -1), windows[0].slice(-25))

  const rms = Array(60).fill(-65) as number[]
  rms[6] = -23
  rms[9] = -28
  rms[45] = -17
  const peaks = energyPeaks({ durationMs: 60_000, rms, peak: rms.map((db) => db + 5) })
  assert.deepEqual(peaks.map((p) => [p.startMs, p.endMs, p.peakDb, p.rmsDb]), [[6000, 10000, -18, -23], [45000, 46000, -12, -17]])

  const cues = [line(100, 3800), line(4200, 6800), line(8200, 9000)]
  assert.deepEqual(snapHighlight({ startMs: 500, endMs: 6100 }, cues, 6900), { startMs: 0, endMs: 6900 })
  assert.deepEqual(snapHighlight({ startMs: 8100, endMs: 8800 }, cues, 30_000), { startMs: 7950, endMs: 9350 })
  const draft = { title: '反转', startMs: 500, endMs: 6150, score: 71, tags: [], reason: '赛点前后反差' }
  const ranked = refineHighlights([draft, { ...draft, startMs: 1200, score: 94 }], cues, 25_000)
  assert.deepEqual(ranked.map((p) => [p.startMs, p.endMs, p.score]), [[0, 7150, 94]])
  assert.equal(refineHighlights([draft], cues, 30_000).length, 0)
  const timeline = [line(0, 10000), line(11000, 20000), line(30000, 60000), line(90000, 100000), line(110000, 365000), line(366000, 395000)]
  const segments = [timeline[0], timeline[1], timeline[3]]
  const refined = refineHighlights([{ ...draft, segments }, { ...draft, ...timeline[2] }], timeline, 400000)
  assert.deepEqual(refined[0].segments, [{ startMs: 0, endMs: 20350 }, { startMs: 89750, endMs: 100350 }])
  assert.equal(refined.length, 2)
  const [long] = refineHighlights([{ ...draft, startMs: 0, endMs: 395000 }], timeline, 400000)
  assert.equal(long.endMs, 100000)
})

test('多目录高光按可用副本优先级选策略，关闭最后一个目录仅取消自动任务', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-highlight-scope-'))
  const store = openDatabase(':memory:', resolve('resources/migrations'))
  const db = store.sqlite
  const tools = new SidecarManager(resolve('resources/bin'))
  const media = createMedia(store, root, tools, () => queue, () => null!, fetch)
  const queue = new JobQueue(store.orm, media.handlers, () => {})
  const api = media.methods
  try {
    db.exec(`INSERT INTO library_groups(id,name,highlight_skill) VALUES(2,'解说','semantic-chapter-clipper');
      INSERT INTO storage_directories(id,name,kind,path,group_id,priority,auto_highlights) VALUES
        (1,'原片','local','D:/原片',1,10,1),(2,'归档','local','D:/归档',2,20,1);
      INSERT INTO recordings(id,title) VALUES(1,'决赛');
      INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(1,1,'决赛.mp4'),(1,2,'决赛.mp4');`)
    const fallback = ['livestream-highlights']
    const selected = () => autoHighlightSkills(db, 1, fallback)
    assert.deepEqual(selected(), ['semantic-chapter-clipper'])
    const transcript = new Subtitles(db, () => {}).save(1, 'imported', [{ startMs: 0, endMs: 1000, text: '开场' }])
    const automatic = queue.enqueue('ai_summary', { id: 1, transcript, skill: fallback[0], automatic: true }, 2)
    const [manual] = await api.aiSummary({ id: 1, skill: fallback[0] })
    assert.equal(manual, automatic, '已有同策略任务时升级为手动任务，避免重复分析')
    const unclaimed = queue.enqueue('ai_summary', { id: 1, transcript, skill: 'semantic-chapter-clipper', automatic: true }, 1)
    const status = (id: number) => queue.list().find((job) => job.id === id)?.status
    await api.saveLibraryGroup({ id: 2, autoHighlights: false })
    assert.deepEqual(selected(), fallback)
    assert.equal(status(automatic), 'pending')
    await api.setDirectoryAutoHighlights({ id: 1, autoHighlights: false })
    assert.deepEqual(selected(), [])
    assert.equal(status(unclaimed), 'cancelled')
    assert.equal(status(manual), 'pending')
    new Subtitles(db, () => {}).save(1, 'imported', [{ startMs: 0, endMs: 1500, text: '新字幕' }])
    const [newVersion] = await api.aiSummary({ id: 1, skill: fallback[0] })
    assert.notEqual(newVersion, manual, '字幕版本变化后可提交新分析，不复用旧排队任务')
  } finally {
    await queue.stop()
    await media.stop()
    await tools.stop()
    db.close()
  }
})

test('真实 pi 工具循环、可恢复草案、确认提取及长字幕后台归并', { timeout: 100000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-pi-')),
    videos = join(root, '录像')
  await mkdir(videos)
  const http = await modelEndpoint(),
    tools = new SidecarManager(resolve('resources/bin'))
  const store = openDatabase(join(root, 'lcut.db'), resolve('resources/migrations')),
    db = store.sqlite
  let queue: JobQueue
  const services = () =>
    createMedia(
      store,
      root,
      tools,
      () => queue,
      () => null!,
      fetch,
    )
  const media = services(),
    m = media.methods
  queue = new JobQueue(store.orm, media.handlers, () => {})
  const wait = async (fn: () => boolean, attempts = 300) => {
    for (let i = 0; i < attempts; i++) {
      if (fn()) return
      await delay(70)
    }
    assert.fail(JSON.stringify(queue.list().map((j) => [j.type, j.status, j.lastError])))
  }
  try {
    const pi = join(root, 'pi')
    await mkdir(pi)
    process.env.PI_CODING_AGENT_DIR = pi
    await writeFile(
      join(pi, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: http.url,
            api: 'openai-completions',
            models: [{ id: 'chat' }, { id: 'cheap' }, { id: 'test-vision', input: ['text', 'image'] },
              { id: 'test-audio', input: ['text', 'audio'] }],
          },
          'fixture-expired': {
            baseUrl: http.url, api: 'openai-completions', models: [{ id: 'chat' }],
          },
        },
      }),
    )
    await writeFile(
      join(pi, 'auth.json'),
      JSON.stringify({
        fixture: { type: 'api_key', key: 'fixture-key' },
        'fixture-expired': { type: 'api_key', key: 'expired-fixture-key' },
      }),
    )
    const c = await m.aiCatalog(undefined)
    const formerAudio = c.models.find((x) => x.provider === 'opencode' && x.id.includes('gemini'))
    assert.ok(formerAudio)
    assert.ok(c.models.filter((x) => /^opencode/.test(x.provider) && x.id.includes('gemini')).every((x) => !x.audio))
    db.prepare("INSERT INTO media_settings(key,value) VALUES('pi.selection',?)").run(JSON.stringify({
      selection: { chat: null, background: null, audio: { provider: formerAudio.provider, id: formerAudio.id } },
      thinking: 'off',
    }))
    assert.equal((await m.asrModel(undefined))?.ready, false)
    await assert.rejects(async () => m.testAsr('llm'), /请选择有效且已授权的音频模型/)
    const good = await m.aiTestProvider('fixture')
    assert.equal(good.ok, true, good.message)
    assert.equal(good.model, 'chat')
    const expired = await m.aiTestProvider('fixture-expired')
    assert.equal(expired.ok, false)
    assert.match(expired.message, /401.*Fixture key expired/s)
    await m.aiDisableProvider({ provider: 'fixture', disabled: true })
    const filtered = await m.aiCatalog(undefined)
    assert.equal(filtered.providers.find((p) => p.id === 'fixture')?.disabled, true)
    assert.ok(!readyModels(filtered.models, 'chat').some((x) => x.provider === 'fixture'))
    const reopened = new AgentSettings(db, { get: () => undefined, set() {}, remove() {} })
    const fallback = await reopened.agent('chat', '')
    assert.notEqual(fallback.state.model?.provider, 'fixture')
    await reopened.stop()
    await m.aiDisableProvider({ provider: 'fixture', disabled: false })
    assert.deepEqual(
      c.models
        .filter((x) => x.provider === 'fixture' && x.ready)
        .map((x) => x.id)
        .sort(),
      ['chat', 'cheap', 'test-audio', 'test-vision'],
    )
    for (const [role, id] of [
      ['chat', 'chat'],
      ['background', 'cheap'],
      ['audio', 'test-audio'],
    ] as const)
      await m.aiChoose({ role, model: { provider: 'fixture', id } })
    await m.automation({ autoAsr: 'audio' })
    await m.saveConfig({
      cloud: { baseUrl: http.url, model: 'asr' },
      embedding: { baseUrl: '', model: '' },
      hotwords: '星河 => 星河',
      quietSeconds: 1,
    })
    await tools.run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x90:d=6',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=6',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      join(videos, '比赛.mp4'),
    ])
    await m.saveDirectory({
      name: '节目',
      path: videos,
      defaultStreamer: '',
      defaultCategory: '',
      watchEnabled: false,
      enabled: true,
    })
    const local = (await m.directories(undefined))[0].id,
      share = join(root, '归档')
    await mkdir(share)
    const nas = await m.nasSave({
      name: '已挂载共享',
      smbHost: share,
      smbShare: '',
      webdavUrl: '',
      preferProtocol: 'smb_only',
    })
    await m.nasDirSave({
      name: '归档',
      connectionId: nas,
      path: '',
      defaultStreamer: '',
      defaultCategory: '',
      indexOnly: true,
      enabled: true,
    })
    await m.ruleSave({
      name: '归档并释放',
      mode: 'upload_backup',
      sourceDirId: local,
      targetDirId: (await m.nasDirs(undefined))[0].id,
      trigger: 'after_ready',
      preserveSubdirs: true,
      evictLocalAfterVerify: true,
      bwlimitMbps: null,
      enabled: true,
    })
    assert.equal((await m.directories(undefined))[0].autoHighlights, false)
    await m.setDirectoryAutoHighlights({ id: local, autoHighlights: true })
    queue.start()
    await m.scan(local)
    await wait(() => queue.list().some((j) => j.type === 'ai_summary' && j.status === 'succeeded'))
    assert.ok(queue.list().some((j) => j.type === 'ai_summary' && JSON.parse(j.payloadJson).automatic === true))
    assert.equal((await m.insights(1)).summary, '全场逆转摘要')
    assert.equal(http.summaries[0].strategy, 'livestream-highlights')
    await wait(() =>
      queue
        .list()
        .some(
          (j) => j.type === 'sync' && JSON.parse(j.payloadJson).action === 'rule' && j.status === 'succeeded',
        ),
    )
    assert.equal((await m.recordings({}))[0].syncStatus, 'nas_only')
    const s = await m.aiCreate(undefined)
    await m.aiSend({ id: s.id, text: '检索逆转并建议提取' })
    const result = await m.aiLoad(s.id),
      calls = result.items.filter((m) => m.kind === 'tool')
    assert.deepEqual(
      calls.map((c) => c.name),
      [
        'lcut_search_subtitles',
        'lcut_read_transcript_window',
        'lcut_save_highlights',
        'lcut_propose_extract_clips',
      ],
    )
    assert.equal(JSON.parse(calls[0].result!)[0].recordingId, 1)
    assert.match(calls[1].result!, /星河逆转/)
    assert.ok(!(await m.insights(1)).highlights.some((h) => h.source === 'pi_agent'))
    const highlightCard = calls[2].card!
    await m.aiDecide({ session: s.id, card: highlightCard.id, confirm: true })
    assert.ok((await m.insights(1)).highlights.some((h) => h.source === 'pi_agent'))
    assert.equal(queue.list().filter((j) => j.type === 'extract').length, 0)
    assert.equal(http.calls.find((c) => c.model === 'chat')!.tools.length, 19)
    const restored = services(),
      other = restored.methods
    const card = (await other.aiLoad(s.id)).items.at(-2)!.card!
    assert.equal(card.status, 'pending')
    const decision = { session: s.id, card: card.id, confirm: true }
    const yes = await other.aiDecide(decision)
    assert.deepEqual((await other.aiDecide(decision)).jobs, yes.jobs)
    await wait(() => queue.list().some((j) => j.id === yes.jobs[0] && j.status === 'succeeded'))
    const clip = (await m.clips(1))[0]
    assert.ok((await stat(clip.path)).size > 0)
    await m.aiSend({ id: s.id, text: '从极空间拉取' })
    const pullCard = (await m.aiLoad(s.id)).items.findLast((i) => i.card)!.card!
    assert.equal(queue.list().filter((j) => j.type === 'pull').length, 0)
    const approved = await m.aiDecide({ session: s.id, card: pullCard.id, confirm: true })
    await wait(() => queue.list().some((j) => j.id === approved.jobs[0] && j.status === 'succeeded'))
    assert.equal((await m.recordings({}))[0].syncStatus, 'synced')
    await m.aiSend({ id: s.id, text: '准备平台文案' })
    const draft = (await m.aiLoad(s.id)).items.findLast((i) => i.card)!.card!
    await m.aiDecide({ session: s.id, card: draft.id, confirm: true })
    assert.equal((await m.aiDrafts(undefined)).length, 1)
    await m.aiSend({ id: s.id, text: '批量治理测试', recordingIds: [1] })
    const batch = (await m.aiLoad(s.id)).items.findLast(
      (i) => i.card?.proposal.kind === 'batch_manage',
    )!.card!
    assert.notEqual((await m.recordings({}))[0].category, 'AI 验收分类')
    const approvedBatch = await m.aiDecide({ session: s.id, card: batch.id, confirm: true })
    await wait(() => queue.list().some((j) => j.id === approvedBatch.jobs[0] && j.status === 'succeeded'))
    const batchResult = await m.aiDecide({ session: s.id, card: batch.id, confirm: true })
    assert.deepEqual(batchResult.jobs, approvedBatch.jobs)
    assert.equal(batchResult.result?.succeeded, 1)
    assert.equal((await m.recordings({}))[0].category, 'AI 验收分类')
    await m.aiSend({ id: s.id, text: '仅检查删除建议' })
    assert.equal(
      (await m.aiLoad(s.id)).items.filter((i) => i.card?.proposal.kind === 'batch_manage').length,
      1,
    )
    await m.aiSend({ id: s.id, text: '检查并清理重复副本' })
    const refused = (await m.aiLoad(s.id)).items.findLast(
      (i) => i.card?.proposal.kind === 'dedupe_cleanup',
    )!.card!
    assert.equal((await m.aiDecide({ session: s.id, card: refused.id, confirm: false })).status, 'ignored')
    assert.equal((await m.aiDecide({ session: s.id, card: refused.id, confirm: true })).status, 'ignored')
    assert.equal((await m.recordings({}))[0].syncStatus, 'synced')
    await m.aiSend({ id: s.id, text: '检查并清理重复副本' })
    const cleanup = (await m.aiLoad(s.id)).items.findLast(
      (i) => i.card?.proposal.kind === 'dedupe_cleanup',
    )!.card!
    const executed = await m.aiDecide({ session: s.id, card: cleanup.id, confirm: true })
    await wait(() => queue.list().some((j) => j.id === executed.jobs[0] && j.status === 'succeeded'))
    assert.equal((await m.aiDecide({ session: s.id, card: cleanup.id, confirm: true })).result?.succeeded, 1)
    assert.equal((await m.recordings({}))[0].syncStatus, 'local_only')
    const advertised = http.calls.find((c) => c.model === 'chat')!.tools
    assert.deepEqual(
      [...new Set(http.calls.filter((c) => c.step.startsWith('lcut_')).map((c) => c.step))].sort(),
      [...advertised].filter((name) => !['scan_library','run_asr','extract_clips','manage_favorites','manage_files','create_publish_draft','read_skill','get_audio_peaks'].some((tool) => name === 'lcut_' + tool)).sort(),
    )
    assert.equal(db.prepare('SELECT count(*) FROM publish_tasks').pluck().get(), 0)
    await m.aiSend({ id: s.id, text: '确认模式验收' })
    const awaiting = (await m.aiLoad(s.id)).items.findLast((i) => i.card?.proposal.kind === 'operation')!.card!
    assert.equal(awaiting.status, 'pending')
    assert.notEqual((await m.recordings({}))[0].title, '已确认改名')
    await m.aiDecide({ session: s.id, card: awaiting.id, confirm: true })
    assert.equal((await m.recordings({}))[0].title, '已确认改名')

    await m.aiMode('direct')
    assert.equal((await other.aiSettings(undefined)).executionMode, 'direct')
    await m.aiSend({ id: s.id, text: '直控验收成片' + clip.id })
    const executedCards = (await other.aiLoad(s.id)).items.filter((i) => i.card?.execution).slice(-4).map((i) => i.card!)
    assert.ok(executedCards.length === 4 && executedCards.every((c) => c.status === 'confirmed'))
    assert.equal((await m.recordings({}))[0].title, 'AI 直控改名')
    const paths = executedCards.find((c) => c.execution?.paths)?.execution?.paths
    assert.ok(paths?.length)
    await wait(() => queue.list().some((j) => j.status === 'succeeded' && j.id === paths[0].job))
    assert.ok((await stat(paths[0].file)).size > 0)
    const platformDrafts = (await m.pubOverview(undefined)).tasks
    assert.equal(platformDrafts.length, 2)
    assert.ok(platformDrafts.every((t) => t.status === 'draft' && t.jobId === null))
    assert.ok(platformDrafts.some((t) => t.draftOnly && t.topics.includes('星河杯') && !!t.scheduledAt))
    await m.aiSend({ id: s.id, text: '直控删除验收，删除录像文件' })
    const protectedCard = (await m.aiLoad(s.id)).items.findLast((item) =>
      item.card?.proposal.kind === 'batch_manage' && item.card.proposal.input.action.type === 'delete',
    )?.card
    assert.equal(protectedCard?.status, 'pending')
    assert.equal((await m.recordings({})).length, 1)
    const mounted = (await m.nasDirs(undefined))[0]
    const addVariant = async (format: string) => {
      const rel = '去重验收.' + format
      const file = join(share, rel)
      await writeFile(file, '不同后缀副本 ' + format)
      const { size, mtimeMs } = await stat(file)
      const recording = Number(db.prepare('INSERT INTO recordings(title,file_size) VALUES(?,?)')
        .run('去重验收', size).lastInsertRowid)
      const replica = Number(db.prepare(`INSERT INTO recording_locations(recording_id,directory_id,relative_path,observed_size,observed_mtime,verified_at)
        VALUES(?,?,?,?,?,?)`).run(recording, mounted.id, rel, size, mtimeMs, Date.now()).lastInsertRowid)
      return { recording, replica, file }
    }
    const mp4 = await addVariant('mp4'), flv = await addVariant('flv')
    new Subtitles(db, () => {}).save(flv.recording, 'imported', [{ startMs: 0, endMs: 400, text: '合并到 MP4' }])
    const scopedRequest = '检查归档的同文件夹不同后缀副本，保留 MP4 清理 FLV，请制定去重清理方案'
    const analyze = async () => {
      await m.aiSend({ id: s.id, text: scopedRequest })
      return (await m.aiLoad(s.id)).items.filter((item) => item.kind === 'tool').slice(-3)
    }
    const [status, scan, proposal] = await analyze()
    const library = JSON.parse(status.result!) as { groups: LibraryGroup[]; directories: DirectoryPriority[] }
    assert.ok(library.groups.some((group) => group.id === mounted.groupId))
    assert.deepEqual(library.directories.find((dir) => dir.id === mounted.id),
      (await m.directoryPriorities(undefined)).find((dir) => dir.id === mounted.id))
    assert.equal(library.directories.find((dir) => dir.id === mounted.id)?.autoAsr, false)
    const scanResult = JSON.parse(scan.result!) as { total: number; groups: (DuplicateGroup & { groupId: string })[] }
    assert.equal(scanResult.total, 1)
    assert.equal(scanResult.groups[0].sameDirectory, true)
    assert.deepEqual(new Set(scanResult.groups[0].copies.map((copy) => copy.id)), new Set([mp4.replica, flv.replica]))
    const scoped = proposal.card!
    assert.equal(scoped.status, 'pending')
    assert.match(scoped.snapshot!, /^[0-9a-f]{64}$/)
    assert.ok(await stat(flv.file))
    db.prepare('UPDATE recording_locations SET observed_mtime=observed_mtime-1 WHERE id=?').run(flv.replica)
    const stale = await m.aiDecide({ session: s.id, card: scoped.id, confirm: true })
    await wait(() => queue.list().some((j) => j.id === stale.jobs[0] && j.status === 'succeeded'))
    assert.equal((await m.aiDecide({ session: s.id, card: scoped.id, confirm: true })).result?.failed, 1)
    assert.ok(await stat(flv.file))
    const fresh = (await analyze())[2].card!
    const approvedScoped = await m.aiDecide({ session: s.id, card: fresh.id, confirm: true })
    await wait(() => queue.list().some((j) => j.id === approvedScoped.jobs[0] && j.status === 'succeeded'))
    assert.equal((await m.aiDecide({ session: s.id, card: fresh.id, confirm: true })).result?.succeeded, 1)
    assert.equal((await m.transcript(mp4.recording))[0].text, '合并到 MP4')
    await assert.rejects(stat(flv.file), { code: 'ENOENT' })
    const paused = m.aiSend({ id: s.id, text: '停止测试' })
    await wait(() => http.calls.some((c) => c.step === 'abort'))
    await m.aiAbort(s.id)
    await paused
    assert.ok((await m.aiLoad(s.id)).items.some((i) => i.text === '已停止生成'))
    const id = Number(
      db.prepare("INSERT INTO recordings(title,duration_ms) VALUES('一小时赛事',3610000)").run()
        .lastInsertRowid,
    )
    new Subtitles(db, () => {}).save(
      id,
      'imported',
      [0, 1750000, 1790000, 1800000, 3600000].map((t) => ({ startMs: t + 100, endMs: t + (t === 1750000 ? 20000 : 6900),
        text: t === 1790000 ? '跨窗逆转' : t === 1750000 ? '绝境铺垫' : '逆转' })),
    )
    const rms = Array(1200).fill(-64)
    const durationMs = 3610000
    rms[Math.floor(1792000 * rms.length / durationMs)] = -12
    await mkdir(join(root, 'waveforms'), { recursive: true })
    const revision = db.prepare('SELECT recorded_at, fast_fingerprint, file_size FROM recordings WHERE id=?').get(id)
    await writeFile(join(root, 'waveforms', id + '.json'), JSON.stringify({
      revision: JSON.stringify(revision), waveform: { durationMs, rms, peak: rms.map((n) => n + 4) },
    }))
    // 该小时录像是只有字幕的测试数据。精校在下方的实际媒体夹具单独验证。
    await m.clipAutoPolish(false)
    const before = http.calls.length,
      traceStart = http.summaries.length,
      [job] = await m.aiSummary({ id, skill: 'semantic-chapter-clipper' })
    await wait(() => queue.list().some((j) => j.id === job && j.status === 'succeeded'))
    assert.deepEqual(
      http.calls.slice(before).map((c) => [c.model, c.step]),
      [
        ['cheap', 'recall'],
        ['cheap', 'recall'],
        ['cheap', 'recall'],
        ['cheap', 'selection'],
        ['cheap', 'outline'],
        ['cheap', 'editor'],
        ['cheap', 'critic'],
        ['cheap', 'audience'],
      ],
    )
    const traces = http.summaries.slice(traceStart)
    assert.ok(traces.every((r) => r.strategy === 'semantic-chapter-clipper' && /停在下一独立主题之前/.test(r.instruction)))
    assert.equal(traces.filter((r) => r.instruction.startsWith('按时间顺序侦察') && r.cueStarts.includes(1790100) && r.peakStarts.length).length, 1)
    assert.equal(traces.at(-1)?.image, undefined)
    assert.ok(traces.some((trace) => trace.instruction.startsWith('独立审稿') && trace.cueStarts.includes(1800100)),
      '独立复审应读取候选尾部之后的字幕')
    const findings = (await m.insights(id)).highlights
    assert.deepEqual(findings.filter((h) => h.startMs < 1790100 && h.endMs > 1796900).map((h) => [h.score, h.source]), [[97, 'ai_auto']])
    const multi = findings.find((h) => h.segments?.length === 2)!
    assert.deepEqual(JSON.parse(db.prepare('SELECT segments_json FROM highlights WHERE id=?').pluck().get(multi.id) as string), multi.segments)
    assert.deepEqual((await m.allHighlights({})).items.find((h) => h.id === multi.id)?.segments, multi.segments)
    await m.aiSend({ id: s.id, text: '高光工具验收 录像' + id })
    const readOnly = (await m.aiLoad(s.id)).items.filter((i) => i.kind === 'tool').slice(-3)
    assert.deepEqual(readOnly.map((i) => i.name), ['lcut_read_skill', 'lcut_get_audio_peaks', 'lcut_read_transcript_window'])
    assert.match(readOnly[0].result!, /语义章节与完整观点切片/)
    assert.match(readOnly[1].result!, /"peakDb":-8/)
    assert.match(readOnly[2].result!, /跨窗逆转/)
    assert.deepEqual((await m.insights(id)).highlights, findings)
    const secondSkill = 'gaming-clutch-moments'
    await m.setHighlightSkills(['semantic-chapter-clipper', secondSkill])
    const jobs = await m.aiSummary(id)
    assert.equal(jobs.length, 2)
    await wait(() => jobs.every((job) => queue.list().some((j) => j.id === job && j.status === 'succeeded')))
    const all = (await m.insights(id)).highlights
    assert.equal(all.length, findings.length * 2)
    const game = all.filter((h) => h.skillName === secondSkill)
    assert.equal(game.length, findings.length)
    assert.ok(game.every((h) => h.skillLabel === '赛事与游戏高能操作'))
    assert.ok(all.filter((h) => h.skillName !== secondSkill).every((h) => h.skillLabel === '语义章节与完整观点切片'))
    const [rerun] = await m.aiSummary({ id, skills: ['semantic-chapter-clipper'] })
    await wait(() => queue.list().some((j) => j.id === rerun && j.status === 'succeeded'))
    assert.deepEqual((await m.insights(id)).highlights.filter((h) => h.skillName === secondSkill), game)
    assert.deepEqual((await m.allHighlights({ skill: secondSkill })).items.map((h) => h.id).sort(), game.map((h) => h.id).sort())

    await m.clipAutoPolish(true)
    const file = join(videos, '画面终审.mp4')
    await tools.run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=8:d=82',
      '-f', 'lavfi', '-i', 'sine=duration=82', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-c:a', 'aac', file])
    const visualId = Number(db.prepare("INSERT INTO recordings(title,duration_ms) VALUES('画面终审',82000)").run().lastInsertRowid)
    db.prepare('INSERT INTO recording_locations(recording_id,directory_id,relative_path) VALUES(?,?,?)')
      .run(visualId, local, '画面终审.mp4')
    const segments = [{ startMs: 8000, endMs: 19000 }, { startMs: 42000, endMs: 57000 }]
    const sheet = await makeContactSheet(tools, file, segments)
    assert.ok(sheet)
    assert.deepEqual(sheet.times, contactSheetTimes(segments))
    assert.deepEqual(sheet.times, [9444, 12333, 15222, 18111, 44000, 46888, 49777, 52666, 55555])
    const jpeg = Buffer.from(sheet.image.data, 'base64')
    assert.ok(jpeg.length > 5000 && jpeg.length <= 180_000)
    assert.equal(jpeg.readUInt16BE(0), 0xffd8)
    const sheetPath = join(root, '九宫格.jpg')
    await writeFile(sheetPath, jpeg)
    assert.match(await tools.run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', sheetPath]), /960,540/)
    assert.equal(await makeContactSheet(tools, join(root, '离线.mp4'), segments), null)

    new Subtitles(db, () => {}).save(visualId, 'offline', [
      { startMs: 3000, endMs: 7100, text: '铺垫前的条件' },
      { ...segments[0], text: '绝境铺垫' },
      { ...segments[1], text: '跨窗逆转', events: ['SURPRISED', 'Laughter'] },
      { startMs: 58000, endMs: 60000, text: '终审应读到的赛后反应' },
      { startMs: 61000, endMs: 81000, text: '例行陈述' },
    ])
    const feedback = Number(db.prepare(`INSERT INTO highlights(recording_id,title,start_ms,end_ms,source,reason)
      VALUES(?,'重复口播',61000,81000,'ai_auto','没有变化')`).run(visualId).lastInsertRowid)
    await m.markHighlight({ id: feedback, status: 'dismissed' })
    await m.favoriteSave({ recordingId: visualId, range: { title: '绝境操作', startMs: 8200, endMs: 18000 } })
    await m.aiChoose({ role: 'chat', model: { provider: 'fixture', id: 'test-vision' } })
    assert.deepEqual((await m.aiCatalog(undefined)).highlightReview, { enabled: true, model: { provider: 'fixture', id: 'test-vision' } })
    const firstVisualCall = http.calls.length
    const firstVisualTrace = http.summaries.length
    const [visualJob] = await m.aiSummary({ id: visualId, skill: secondSkill })
    await wait(() => queue.list().some((j) => j.id === visualJob && j.status === 'succeeded'), 600)
    assert.deepEqual(http.calls.slice(firstVisualCall).map((call) => [call.model, call.step]).sort(),
      [['cheap', 'recall'], ['cheap', 'selection'], ['cheap', 'outline'], ['cheap', 'editor'], ['cheap', 'editor'], ['test-vision', 'critic'],
        ['test-vision', 'critic'], ['cheap', 'editor'], ['test-vision', 'critic'], ['test-vision', 'audience'], ['cheap', 'subtitle-review']].sort())
    const [recall, revise, reject, keep] = http.summaries.slice(firstVisualTrace).filter((trace, i) => i === 0 || trace.image)
    assert.ok(revise.image)
    assert.ok(recall.events.includes('SURPRISED'))
    assert.match(keep.image!, /^data:image\/jpeg;base64,\/9j\//)
    assert.match(reject.image!, /^data:image\/jpeg;base64,\/9j\//)
    assert.equal(keep.times?.length, 9)
    assert.ok(keep.cueStarts.includes(3000) && keep.cueStarts.includes(58000))
    assert.ok(keep.preferences?.positive.includes('绝境操作'))
    assert.ok(keep.preferences?.negative.some((item) => item.title === '重复口播' && item.reason === '没有变化'))
    const final = await m.insights(visualId)
    assert.deepEqual(final.highlights.map((h) => [h.title, h.score, h.segments]),
      [['逆转', 97, [{ startMs: 7850, endMs: 19220 }, { startMs: 41850, endMs: 57220 }]]])
    assert.match(final.highlights[0].reason, /计分条变色/)
    const cut = final.highlights[0]
    assert.equal((await m.clipSubtitleDraft({ recordingId: visualId, range: cut, polish: false })).state, 'reviewed')
    const previousReviews = http.calls.filter((call) => call.step === 'subtitle-review').length
    await m.clipSubtitleDraft({ recordingId: visualId, range: cut, polish: true })
    assert.equal(http.calls.filter((call) => call.step === 'subtitle-review').length, previousReviews)
    await m.editCue({ id: (await m.transcript(visualId))[1].id, text: '人工校对的前提' })
    assert.equal((await m.clipSubtitleDraft({ recordingId: visualId, range: cut, polish: false })).state, 'original')
    await m.setVisualHighlightReview(false)
    assert.deepEqual((await m.aiCatalog(undefined)).highlightReview, { enabled: false, model: null })
    assert.equal((await m.aiSettings(undefined)).visualHighlightReview, false)

    await other.aiDelete(s.id)
    assert.equal((await m.aiList(undefined)).length, 0)
    assert.equal((await m.aiDrafts(undefined)).length, 1)
    console.log(
      '自动扫描 → pi 音频大模型转写 → 摘要；四轮工具调用、重开会话、确认导出字节',
      (await stat(clip.path)).size,
      '；长字幕分窗召回、摘要归并、视觉与纯文本终审',
    )
  } finally {
    await queue.stop()
    await media.stop()
    await tools.stop()
    http.close()
    db.close()
  }
})
