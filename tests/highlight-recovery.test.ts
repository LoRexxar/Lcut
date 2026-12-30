import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../src/main/db'
import { RecordingInsights, resolveWindowCandidates } from '../src/main/services/agent/insights'
import { parseModelJson, HighlightStageError } from '../src/main/services/agent/highlight-run'
import { selectHighlights } from '../src/main/services/agent/highlight-selection'
import { Diagnostics } from '../src/main/services/diagnostics'
import { AgentSettings } from '../src/main/services/agent/runtime'
import { createMedia } from '../src/main/services/media'
import { JobQueue } from '../src/main/services/queue'
import { SidecarManager } from '../src/main/sidecars/manager'
import type { HighlightSkills } from '../src/main/services/agent/skills'
import type { HighlightRunStatus } from '../src/shared/ipc/agent'
import { Subtitles } from '../src/main/services/asr/subtitles'

const migrations = resolve('resources/migrations')
const track = [
  { startMs: 1000, endMs: 2700, text: '山路忽然塌了' },
  { startMs: 2750, endMs: 4750, text: '他推着车不肯停' },
  { startMs: 4800, endMs: 7400, text: '原来是在救桥下的人' },
  { startMs: 18000, endMs: 19900, text: '种下的树没有发芽' },
  { startMs: 20000, endMs: 22100, text: '大家以为瓷瓶破了' },
  { startMs: 22200, endMs: 24500, text: '后来发现种子竟被藏进了砖里' },
]
const stories = [
  { title: '山路上的人', reason: '待核对救人', score: 89, tags: ['故事'], startMs: 1000, endMs: 7400 },
  { title: '砖里的种子', reason: '待核对种子的去向', score: 82, tags: ['故事'], startMs: 18000, endMs: 24500 },
]
const skills = { read: async () => ({ name: 'story', body: '观察具体变化。' }) } as unknown as HighlightSkills
const context = (store: ReturnType<typeof openDatabase>) => new RecordingInsights(store.sqlite, skills,
  async () => ({ rms: [], peak: [], durationMs: 40_000 }))

function mock(options: { fault?: boolean; empty?: boolean; invalid?: boolean; cancel?: boolean } = {}) {
  const counts = { window: 0, select: 0, edit: [0, 0], review: [0, 0], blind: [0, 0] }
  const agent = async (_role: string, instruction: string) => {
    const state = { messages: [] as unknown[], model: { id: 'test' } }
    return { state, abort() {}, async prompt(payload: string) {
      const input = JSON.parse(payload)
      let reply: unknown
      if (instruction.startsWith('按时间顺序侦察')) {
        counts.window++
        if (options.cancel) await new Promise(() => {})
        reply = options.invalid ? { unrelated: true } : { summary: '两个故事', highlights: options.empty ? [] : stories }
      } else if (instruction.startsWith('选题会')) {
        counts.select++
        reply = { summary: '两个故事', events: stories.map((s, i) => ({ ids: [i + 1], title: s.title, reason: s.reason })) }
      } else if (instruction.startsWith('剪辑 Agent')) {
        const n = input.hypothesis.title === stories[0].title ? 0 : 1
        counts.edit[n]++
        const original = track.slice(n * 3, n * 3 + 3)
        reply = { action: 'edit', title: stories[n].title, segments: [{
          from: { id: n * 3 + 1, quote: original[0].text },
          to: { id: n * 3 + 3, quote: original[2].text },
        }] }
      } else if (instruction.startsWith('独立审稿')) {
        const n = input.candidate.title === stories[0].title ? 0 : 1
        counts.review[n]++
        if (n === 1 && options.fault) {
          await delay(35)
          throw new DOMException('simulate timeout', 'TimeoutError')
        }
        const [setup, turn, payoff] = track.slice(n * 3, n * 3 + 3)
          .map(({ text }, i) => ({ id: n * 3 + i + 1, quote: text }))
        reply = { verdict: 'keep', score: 84, reason: '最后一句揭晓原因。', proof: { setup, turn, payoff },
          checks: { opening: true, payoff: true, continuity: true, title: true }, changes: [] }
      } else {
        const keep = input.clips[0].parts[0].lines.at(-1)
        const n = keep.text.includes('种子') ? 1 : 0
        counts.blind[n]++
        reply = { clips: [{ clip: 1, action: 'keep', title: stories[n].title, reason: '最后一句回答了疑问。',
          proof: [{ part: 1, cue: keep.cue, quote: keep.text }] }] }
      }
      state.messages.push({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(reply) }] })
    } }
  }
  return { counts, settings: { highlightSession: async () => ({ configuration: ['test'], visual: null, agent }) } as unknown as AgentSettings }
}

function setup(store: ReturnType<typeof openDatabase>) {
  const { sqlite } = store
  sqlite.exec(`INSERT INTO recordings(id,title,duration_ms) VALUES(1,'测试录像',40000);
    INSERT INTO jobs(id,type,payload_json,status) VALUES(1,'ai_summary','{}','running');
    INSERT INTO highlights(id,recording_id,source,title,start_ms,end_ms,status,skill_name,feedback_at) VALUES
      (80,1,'ai_auto','旧稿',27000,33500,'candidate','story',NULL),
      (81,1,'ai_auto','用户删除项',33000,38500,'dismissed','story',1),
      (82,1,'favorite','收藏',33100,35500,'candidate',NULL,1);`)
  new Subtitles(sqlite, () => {}).save(1, 'sensevoice', track)
}
const runStatus = (store: ReturnType<typeof openDatabase>): HighlightRunStatus =>
  JSON.parse(String(store.sqlite.prepare('SELECT status_json FROM highlight_runs WHERE job_id=1').pluck().get()))

test('候选超时只补失败审阅，跨重启增量保留一次且成功后安全替换', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'lcut-highlight-recovery-')), 'lcut.db')
  let store = openDatabase(file, migrations)
  let incremental = false
  try {
    setup(store)
    const first = mock({ fault: true })
    await assert.rejects(context(store).summarize(1, first.settings, () => {}, new AbortController().signal, 'story',
      undefined, () => {
        if (!store.sqlite.prepare('SELECT 1 FROM highlight_runs WHERE job_id=1').get()) return
        const status = runStatus(store)
        if (status.approved === 1 && status.outcome === 'running') {
          assert.equal(store.sqlite.prepare('SELECT count(*) FROM highlights WHERE analysis_job_id=1').pluck().get(), 1)
          incremental = true
        }
      }, 1), /候选未完成 1 条/)
    assert.ok(incremental)
    assert.deepEqual(first.counts, { window: 1, select: 1, edit: [1, 1], review: [1, 2], blind: [1, 0] })
    assert.equal(runStatus(store).outcome, 'partial')
    assert.deepEqual(runStatus(store).failures.map(({ index, phase, reason }) => [index, phase, reason]), [[2, '独立文本审阅', '超时']])
    assert.ok(store.sqlite.prepare('SELECT 1 FROM highlights WHERE id=80').get())
    const kept = store.sqlite.prepare('SELECT id FROM highlights WHERE analysis_job_id=1').pluck().get()
    store.sqlite.close()

    store = openDatabase(file, migrations)
    const second = mock()
    await context(store).summarize(1, second.settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 1)
    assert.deepEqual(second.counts, { window: 0, select: 0, edit: [0, 0], review: [0, 1], blind: [0, 1] })
    assert.equal(runStatus(store).outcome, 'complete')
    assert.deepEqual(store.sqlite.prepare('SELECT id FROM highlights WHERE id IN (80,81,82) ORDER BY id').pluck().all(), [81,82])
    assert.equal(store.sqlite.prepare('SELECT count(*) FROM highlights WHERE analysis_job_id=1').pluck().get(), 2)
    assert.ok(store.sqlite.prepare('SELECT 1 FROM highlights WHERE id=?').get(kept))

    store.sqlite.exec('UPDATE transcripts SET updated_at=updated_at+1')
    await assert.rejects(context(store).summarize(1, mock().settings, () => {}, new AbortController().signal, 'story',
      undefined, undefined, 1), /从头重新分析/)
    assert.equal(runStatus(store).outcome, 'stale')
    assert.equal(store.sqlite.prepare('SELECT count(*) FROM highlights WHERE analysis_job_id=1').pluck().get(), 2)
  } finally { store.sqlite.close() }
})

test('真实零条与无效响应、取消分别收口', async () => {
  for (const options of [{ empty: true }, { invalid: true }, { cancel: true }]) {
    const store = openDatabase(':memory:', migrations)
    try {
      setup(store)
      const model = mock(options), signal = new AbortController()
      const result = context(store).summarize(1, model.settings, () => {}, signal.signal, 'story', undefined, undefined, 1)
      if (options.cancel) {
        const verify = assert.rejects(result, { name: 'AbortError' })
        await delay(25)
        signal.abort()
        await verify
      } else if (options.invalid) await assert.rejects(result, /窗口未完成/)
      else assert.deepEqual((await result).highlights, [])
      assert.equal(runStatus(store).outcome, options.empty ? 'empty' : options.cancel ? 'cancelled' : 'failed')
      assert.equal(!!store.sqlite.prepare('SELECT 1 FROM highlights WHERE id=80').get(), !options.empty)
      assert.equal(model.counts.select, 0)
    } finally { store.sqlite.close() }
  }
})

test('诊断分级解析区分空回复、截断、多对象与字段路径，不泄露字幕与原文', async () => {
  assert.deepEqual(parseModelJson('   ').ok, false)
  assert.equal((parseModelJson('   ') as { code: string }).code, 'empty_response')
  assert.equal((parseModelJson('{"summary":"未闭合') as { code: string }).code, 'truncated_json')
  assert.equal((parseModelJson('{"summary":"被截断"}', 'length') as { ok: boolean }).ok, true)
  assert.equal((parseModelJson('{"summary":"未闭合', 'length') as { code: string }).code, 'truncated_json')
  assert.equal((parseModelJson('{"a":1}{"b":2}') as { code: string }).code, 'json_parse_error')
  assert.deepEqual(parseModelJson('说明文字\n```json\n{"summary":"正常","highlights":[]}\n```'), {
    ok: true,
    value: { summary: '正常', highlights: [] },
  })

  const dir = await mkdtemp(join(tmpdir(), 'lcut-hl-diag-'))
  const log = new Diagnostics(dir, '1.20.0')
  log.install()
  const store = openDatabase(':memory:', migrations)
  try {
    setup(store)
    let call = 0
    const agent = async (_role: string, instruction: string) => {
      const listeners: ((e: { type: string }) => void)[] = []
      const state = {
        messages: [] as unknown[],
        model: { provider: 'xiaomi', id: 'mimo-v2.6-flash' },
        thinkingLevel: 'off',
      }
      return {
        state,
        abort() {},
        subscribe(fn: (e: { type: string }) => void) {
          listeners.push(fn)
          return () => {}
        },
        async prompt() {
          call++
          for (const fn of listeners) fn({ type: 'message_update' })
          if (call === 1) {
            state.messages.push({
              role: 'assistant',
              stopReason: 'length',
              providerThinkingLevel: 'off',
              usage: { input: 120, output: 40, totalTokens: 160 },
              content: [{ type: 'text', text: '{"summary":"SECRET_RAW_MODEL_TEXT","highlights":[' }],
            })
            return
          }
          assert.match(instruction, /截断/)
          state.messages.push({
            role: 'assistant',
            stopReason: 'stop',
            providerThinkingLevel: 'off',
            usage: { input: 130, output: 50, totalTokens: 180 },
            content: [{ type: 'text', text: JSON.stringify({ summary: '完整摘要', highlights: [] }) }],
          })
        },
      }
    }
    const settings = { highlightSession: async () => ({ configuration: ['test'], visual: null, agent }) } as unknown as AgentSettings
    await context(store).summarize(1, settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 1)
    await log.flush()
    const rawLog = await readFile(join(dir, '诊断.jsonl'), 'utf8')
    assert.doesNotMatch(rawLog, /SECRET_RAW_MODEL_TEXT|山路忽然塌了|瓷瓶破了/)
    const events = rawLog.trim().split('\n').map((line) => JSON.parse(line))
    const errEvent = events.find((e) => e.event === '高光请求异常')
    assert.equal(errEvent?.errorCode, 'truncated_json')
    assert.equal(errEvent?.model, 'xiaomi/mimo-v2.6-flash')
    assert.equal(errEvent?.thinking, 'off')
    assert.equal(errEvent?.stopReason, 'length')
    assert.equal(typeof errEvent?.firstOutputMs, 'number')
    assert.equal(errEvent?.usage?.totalTokens, 160)
    const status = runStatus(store)
    assert.equal(status.retries, 1)
    assert.equal(status.windowsProcessed, 1)
    assert.equal(status.scanned, 1)
  } finally {
    store.sqlite.close()
  }
})

test('分窗侦察支持字幕编号本地换算、保留合格候选并仅修复不合格项，全失败不视为空高光', async () => {
  const cues = track.map((line, i) => ({ ...line, id: i + 1 }))
  const window = { startMs: 1000, endMs: 24500 }
  const bounds = { startMs: 0, endMs: 40000 }

  // 字幕编号本地换算 + 混合有效/无效项
  const mixed = resolveWindowCandidates([
    { title: '山路救人', reason: '字幕编号换算', score: '88', segments: [{ fromCue: 1, toCue: 3 }] },
    { title: '越界候选', reason: '编号超出窗口', score: 80, segments: [{ fromCue: 99, toCue: 100 }] },
    { title: '时间越界', reason: '超出窗口结束', score: 75, segments: [{ startMs: 30000, endMs: 35000 }] },
  ], cues, window, bounds)
  assert.equal(mixed.valid.length, 1)
  assert.deepEqual(mixed.valid[0].segments, [{ startMs: 1000, endMs: 7400 }])
  assert.equal(mixed.invalid.length, 2)
  assert.equal(mixed.invalid[0].code, 'subtitle_mismatch')
  assert.equal(mixed.invalid[0].fieldPath, 'highlights.1.segments.0.fromCue')
  assert.equal(mixed.invalid[1].code, 'time_out_of_bounds')

  // 场景1：局部不合格 -> 保留合格项并定向修复不合格项
  {
    const store = openDatabase(':memory:', migrations)
    try {
      setup(store)
      let repairSawOnlyFailed = false
      const base = mock()
      const settings = {
        highlightSession: async () => ({
          configuration: ['partial-repair'],
          visual: null,
          agent: async (role: 'background' | 'chat', instruction: string) => {
            if (instruction.startsWith('按时间顺序侦察')) {
              const state = { messages: [] as unknown[], model: { id: 'test' } }
              return { state, abort() {}, async prompt() {
                state.messages.push({
                  role: 'assistant',
                  content: [{ type: 'text', text: JSON.stringify({
                    summary: '两个故事',
                    highlights: [
                      { title: stories[0].title, reason: stories[0].reason, score: 89, tags: ['故事'], segments: [{ fromCue: 1, toCue: 3 }] },
                      { title: stories[1].title, reason: stories[1].reason, score: 82, tags: ['故事'], segments: [{ fromCue: 99, toCue: 100 }] },
                    ],
                  }) }],
                })
              } }
            }
            if (instruction.startsWith('修复分窗侦察')) {
              const state = { messages: [] as unknown[], model: { id: 'test' } }
              return { state, abort() {}, async prompt(payload: string) {
                const input = JSON.parse(payload)
                repairSawOnlyFailed = input.failedItems.length === 1 && input.failedItems[0].fieldPath === 'highlights.1.segments.0.fromCue'
                state.messages.push({
                  role: 'assistant',
                  content: [{ type: 'text', text: JSON.stringify({
                    highlights: [
                      { title: stories[1].title, reason: stories[1].reason, score: 82, tags: ['故事'], segments: [{ fromCue: 4, toCue: 6 }] },
                    ],
                  }) }],
                })
              } }
            }
            return (await base.settings.highlightSession()).agent(role, instruction)
          },
        }),
      } as unknown as AgentSettings
      const res = await context(store).summarize(1, settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 1)
      assert.ok(repairSawOnlyFailed)
      assert.equal(res.highlights.length, 2)
    } finally { store.sqlite.close() }
  }

  // 场景2：窗口全部候选都失败 -> 重试收到字段路径与允许范围，最终保留未完成状态（非 empty）且保留旧高光
  {
    const store = openDatabase(':memory:', migrations)
    try {
      setup(store)
      let retryPrompt = ''
      let attempt = 0
      const agent = async (_role: string, instruction: string) => {
        const state = { messages: [] as unknown[], model: { id: 'test' } }
        return { state, abort() {}, async prompt() {
          attempt++
          if (attempt === 2) retryPrompt = instruction
          state.messages.push({
            role: 'assistant',
            content: [{ type: 'text', text: JSON.stringify({
              summary: '全越界',
              highlights: [{ title: '无效', reason: '越界', score: 80, segments: [{ fromCue: 99, toCue: 100 }] }],
            }) }],
          })
        } }
      }
      const settings = { highlightSession: async () => ({ configuration: ['all-fail'], visual: null, agent }) } as unknown as AgentSettings
      await assert.rejects(context(store).summarize(1, settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 1), /窗口未完成/)
      assert.match(retryPrompt, /highlights\.0\.segments\.0\.fromCue/)
      assert.match(retryPrompt, /1–6/)
      const status = runStatus(store)
      assert.equal(status.outcome, 'failed')
      assert.equal(status.windowsProcessed, 1)
      assert.equal(status.windowsFailed, 1)
      assert.equal(status.scanned, 0)
      assert.ok(store.sqlite.prepare('SELECT 1 FROM highlights WHERE id=80').get())
    } finally { store.sqlite.close() }
  }
})

test('选题归并按小批压缩并保留有效事件，全部无效编号时给出可用编号提示', async () => {
  const lines = track.map((line, i) => ({ ...line, id: i + 1 }))
  const makeWin = (i: number) => ({
    summary: `窗口${i}`,
    window: { startMs: 1000, endMs: 24500 },
    highlights: [{ title: `事件${i}`, reason: '待核对', score: 80, tags: [], startMs: 1000, endMs: 7400 }],
  })
  const batchSizes: number[] = []
  const res = await selectHighlights(
    [makeWin(1), makeWin(2), makeWin(3), makeWin(4)],
    lines,
    async (_instruction, input, _role, _images, check) => {
      const data = input as { clues: { id: number; title: string; reason: string }[] }
      batchSizes.push(data.clues.length)
      const raw = {
        summary: '归并摘要',
        events: [
          { ids: [data.clues[0].id], title: data.clues[0].title, reason: data.clues[0].reason },
          { ids: [9999], title: '非法编号', reason: '应被忽略' },
        ],
      }
      return check ? check.parse(raw) : raw
    },
  )
  assert.deepEqual(batchSizes, [3, 1, 2])
  assert.equal(res.shortlist.length, 1)

  await assert.rejects(
    selectHighlights([makeWin(1)], lines, async (_instruction, _input, _role, _images, check) => {
      const raw = { summary: '全部无效', events: [{ ids: [999], title: '不存在', reason: '无' }] }
      return check ? check.parse(raw) : raw
    }),
    (err: unknown) => err instanceof HighlightStageError && err.meta?.code === 'invalid_reference' && /1/.test(err.meta.retryHint ?? ''),
  )
})

test('同指纹未完成任务支持 resumable 查询、跨任务检查点继承与强制从头重跑', async () => {
  const store = openDatabase(':memory:', migrations)
  try {
    setup(store)
    const first = mock({ fault: true })
    await assert.rejects(context(store).summarize(1, first.settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 1), /候选未完成/)
    store.sqlite.exec("UPDATE jobs SET status='failed',payload_json='{\"id\":1,\"skill\":\"story\"}' WHERE id=1")

    const resumable = await context(store).resumableJobs(1, first.settings, ['story'])
    assert.equal(resumable.length, 1)
    assert.equal(resumable[0].jobId, 1)
    assert.equal(resumable[0].scanned, 1)
    assert.equal(resumable[0].approved, 1)

    // 新任务 #2 指纹一致（非 fresh）-> 自动继承 #1 已完成步骤，无需重跑窗口与选题
    store.sqlite.exec("INSERT INTO jobs(id,type,payload_json,status) VALUES(2,'ai_summary','{\"id\":1,\"skill\":\"story\"}','running')")
    const inherited = mock()
    await context(store).summarize(1, inherited.settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 2)
    assert.deepEqual(inherited.counts, { window: 0, select: 0, edit: [0, 0], review: [0, 1], blind: [0, 1] })

    // 模拟 #3 失败后，#4 使用 fresh: true -> 不继承检查点，完整从头跑
    store.sqlite.exec("INSERT INTO jobs(id,type,payload_json,status) VALUES(3,'ai_summary','{\"id\":1,\"skill\":\"story\"}','running')")
    const fail3 = mock({ fault: true })
    await assert.rejects(context(store).summarize(1, fail3.settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 3, undefined, { fresh: true }), /候选未完成/)
    store.sqlite.exec("UPDATE jobs SET status='failed' WHERE id=3")

    store.sqlite.exec("INSERT INTO jobs(id,type,payload_json,status) VALUES(4,'ai_summary','{\"id\":1,\"skill\":\"story\",\"fresh\":true}','running')")
    const fresh4 = mock()
    await context(store).summarize(1, fresh4.settings, () => {}, new AbortController().signal, 'story', undefined, undefined, 4, undefined, { fresh: true })
    assert.deepEqual(fresh4.counts, { window: 1, select: 1, edit: [1, 1], review: [1, 1], blind: [1, 1] })
  } finally { store.sqlite.close() }
})

test('后台高光思考档位独立于对话模型，aiSummary resume 模式复用同指纹失败任务', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lcut-hl-thinking-'))
  const store = openDatabase(':memory:', migrations)
  const tools = new SidecarManager(resolve('resources/bin'))
  const media = createMedia(store, root, tools, () => queue, () => null!, fetch)
  const queue = new JobQueue(store.orm, media.handlers, () => {})
  try {
    const ai = new AgentSettings(store.sqlite, { get: () => undefined, set() {}, remove() {} })
    const initial = await ai.catalog()
    assert.equal(initial.highlightThinking, 'off')
    await media.methods.setHighlightThinking('medium')
    assert.equal((await media.methods.aiCatalog(undefined)).highlightThinking, 'medium')
    await media.methods.setHighlightThinking('off')
    assert.equal((await media.methods.aiCatalog(undefined)).highlightThinking, 'off')
    await ai.stop()

    store.sqlite.exec(`INSERT INTO recordings(id,title,duration_ms) VALUES(1,'续跑测试',40000);`)
    new Subtitles(store.sqlite, () => {}).save(1, 'imported', track)
    const [freshJob] = await media.methods.aiSummary({ id: 1, skill: 'livestream-highlights', mode: 'fresh' })
    const payload = JSON.parse(String(store.sqlite.prepare('SELECT payload_json FROM jobs WHERE id=?').pluck().get(freshJob)))
    assert.equal(payload.fresh, true)
  } finally {
    await queue.stop()
    await media.stop()
    await tools.stop()
    store.sqlite.close()
  }
})

test('自定义兼容服务 CRUD、真实路径角色诊断（流式/JSON/视觉）与一键修复建议', async () => {
  let mode: 'ok' | 'reject_vision' | 'bad_json' | 'unauthorized' = 'ok'
  const seenRequests: { model: string; hasImage: boolean; auth: string }[] = []
  const sse = (text: string) =>
    `data: ${JSON.stringify({ id: 'diag', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: 'diag', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      model: string
      messages: { role: string; content: string | { type: string; text?: string }[] }[]
    }
    const last = body.messages.at(-1)!
    const hasImage = Array.isArray(last.content) && last.content.some((p) => p.type === 'image_url')
    const text = typeof last.content === 'string'
      ? last.content
      : last.content.map((p) => p.text ?? '').join('')
    seenRequests.push({ model: body.model, hasImage, auth: String(req.headers.authorization ?? '') })

    if (mode === 'unauthorized') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid secret sk-test-custom-secret-999' } }))
      return
    }
    if (hasImage && mode === 'reject_vision') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'image_url is not supported by this gateway' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (text.includes('JSON')) {
      res.end(sse(mode === 'bad_json' ? '好的，这是测试结果，并非合法 JSON。' : '{"ok":true,"status":"ready"}'))
      return
    }
    res.end(sse('OK'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}/v1`

  const store = openDatabase(':memory:', migrations)
  const testVault = {
    get: (k: string) => {
      const row = store.sqlite.prepare('SELECT ciphertext FROM vault_entries WHERE key=?').get(k) as { ciphertext: Buffer } | undefined
      return row?.ciphertext.toString('utf8')
    },
    set: (k: string, v: string) => {
      store.sqlite.prepare('INSERT OR REPLACE INTO vault_entries(key,ciphertext) VALUES(?,?)').run(k, Buffer.from(v, 'utf8'))
    },
    remove: (k: string) => {
      store.sqlite.prepare('DELETE FROM vault_entries WHERE key=?').run(k)
    },
  }
  const ai = new AgentSettings(store.sqlite, testVault)
  try {
    // 1. 新增自定义 OpenAI 兼容提供商（含视觉模型与推理模型）
    const saved = await ai.saveCustomProvider({
      name: '测试中转',
      api: 'openai-completions',
      baseUrl,
      key: 'sk-test-custom-secret-999',
      models: [
        { id: 'relay-vision', name: 'Relay Vision', vision: true, reasoning: false },
        { id: 'relay-reason', name: 'Relay Reason', vision: false, reasoning: true },
      ],
    })
    const customId = saved.id
    assert.equal(saved.hasKey, true)
    assert.equal(saved.models.length, 2)
    const afterSave = await ai.catalog()
    assert.equal(afterSave.customProviders?.length, 1)
    assert.ok(afterSave.models.some((m) => m.provider === customId && m.id === 'relay-vision' && m.vision && m.ready))

    // 2. 设为 chat 和 background，核实 catalog().resolved 精确暴露生效端点与来源
    await ai.choose({ role: 'chat', model: { provider: customId, id: 'relay-vision' } })
    await ai.choose({ role: 'background', model: { provider: customId, id: 'relay-vision' } })
    ai.setVisualHighlightReview(true)
    const cat = await ai.catalog()
    assert.equal(cat.resolved?.chat?.provider, customId)
    assert.equal(cat.resolved?.chat?.baseUrl, baseUrl)
    assert.equal(cat.resolved?.chat?.api, 'openai-completions')
    assert.equal(cat.resolved?.chat?.authSource, 'lcut')
    assert.equal(cat.resolved?.chat?.vision, true)
    assert.equal(cat.resolved?.visual?.id, 'relay-vision')

    // 3. 全部正常：chat 流式通过；background 三项（流式 + JSON + 视觉九宫格）全通过
    const chatOk = await ai.testRole('chat')
    assert.equal(chatOk.ok, true)
    assert.equal(chatOk.checks.length, 1)
    assert.equal(chatOk.checks[0].id, 'stream')
    assert.equal(typeof chatOk.checks[0].firstOutputMs, 'number')

    const bgOk = await ai.testRole('background')
    assert.equal(bgOk.ok, true)
    assert.deepEqual(bgOk.checks.map((c) => [c.id, c.ok]), [['stream', true], ['json', true], ['vision', true]])
    assert.ok(seenRequests.some((r) => r.hasImage && r.auth === 'Bearer sk-test-custom-secret-999'))

    // 4. 网关拒绝 image_url -> stream & json 通过，vision 失败，并给出 disable_visual 一键修复动作
    mode = 'reject_vision'
    const bgVisFail = await ai.testRole('background')
    assert.equal(bgVisFail.ok, false)
    assert.deepEqual(bgVisFail.checks.map((c) => [c.id, c.ok]), [['stream', true], ['json', true], ['vision', false]])
    assert.equal(bgVisFail.fixAction, 'disable_visual')

    // 关闭视觉复核后再测 -> 跳过 vision 检查并直接通过
    ai.setVisualHighlightReview(false)
    const bgNoVis = await ai.testRole('background')
    assert.equal(bgNoVis.ok, true)
    assert.deepEqual(bgNoVis.checks.map((c) => c.id), ['stream', 'json'])

    // 5. 模型输出非 JSON -> stream 通过，json 失败并指出 json_parse_error
    mode = 'bad_json'
    const bgJsonFail = await ai.testRole('background')
    assert.equal(bgJsonFail.ok, false)
    assert.equal(bgJsonFail.checks[0].ok, true)
    assert.equal(bgJsonFail.checks[1].ok, false)
    assert.match(bgJsonFail.checks[1].detail, /json_parse_error/)

    // 6. 401 鉴权失败 -> 错误信息脱敏不泄露密钥，并给出 edit_provider 修复动作
    mode = 'unauthorized'
    const chatAuthFail = await ai.testRole('chat')
    assert.equal(chatAuthFail.ok, false)
    assert.equal(chatAuthFail.fixAction, 'edit_provider')
    assert.ok(!chatAuthFail.checks[0].detail.includes('sk-test-custom-secret-999'))
    assert.match(chatAuthFail.checks[0].detail, /\*\*\*/)

    // 7. 刷新目录与删除自定义提供商（自动清理 vault key 与已选模型）
    const reloaded = await ai.reloadCatalog()
    assert.equal(reloaded.customProviders?.length, 1)
    await ai.deleteCustomProvider(customId)
    const deleted = await ai.catalog()
    assert.equal(deleted.customProviders?.length, 0)
    assert.equal(deleted.selection.chat, null)
    assert.equal(deleted.selection.background, null)
    assert.equal(store.sqlite.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('pi.provider.' + customId), undefined)
  } finally {
    server.close()
    await ai.stop()
    store.sqlite.close()
  }
})
