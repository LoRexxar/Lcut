import { z } from 'zod'
import type { Line } from '../asr/subtitles'
import { segmentsOf, type Segment } from '../../../shared/ipc/clips'
import type { highlightSchema } from '../../../shared/ipc/agent'
import type { AudioPeak } from './highlight-analysis'
import { inside } from './highlight-analysis'
import type { makeContactSheet } from './contact-sheet'
import type { SelectionAnchor } from './highlight-selection'
import type { ReviewedCut } from './highlight-audience'
import { checked, HighlightStageError, type Ask } from './highlight-run'

type Finding = z.infer<typeof highlightSchema>
export type Evidence = Line & { id: number; edited?: boolean }
export type HighlightTrace = (phase: string, details: unknown) => void
type ReadLocal = (spans: Segment[], signal: AbortSignal) => Promise<Line[][]>
const overlaps = (a: Segment, b: Segment) => a.endMs > b.startMs && a.startMs < b.endMs
const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const frameTime = (ms: number) => new Date(ms).toISOString().slice(11, 23)

// 引用原字幕，重转文本可能有少量近音改写。只用唯一近似匹配定位发音，审稿仍读实际重转原句。
export function findSpokenQuote(text: string, quote: string, last = false) {
  const exact = last ? text.lastIndexOf(quote) : text.indexOf(quote)
  if (exact >= 0) return { start: exact, end: exact + quote.length }
  const limit = Math.min(4, Math.floor(quote.length / 6))
  if (!limit) return undefined
  const numbers = quote.match(/\d+/g)?.join(',') ?? ''
  let closest: { start: number; end: number } | undefined
  let best = limit + 1, tied = false
  for (let start = 0; start + quote.length - limit <= text.length; start++) {
    let row = Array.from({ length: quote.length + 1 }, (_, i) => i)
    for (let size = 1; size <= quote.length + limit && start + size <= text.length; size++) {
      const next = [size]
      for (let i = 1; i <= quote.length; i++)
        next[i] = Math.min(row[i] + 1, next[i - 1] + 1, row[i - 1] + Number(text[start + size - 1] !== quote[i - 1]))
      row = next
      const edits = row[quote.length]
      if (size < quote.length - limit || edits > best || edits > limit ||
        (text.slice(start, start + size).match(/\d+/g)?.join(',') ?? '') !== numbers) continue
      if (edits === best) {
        tied ||= last ? closest?.end !== start + size : closest?.start !== start
        continue
      }
      best = edits
      tied = false
      closest = { start, end: start + size }
    }
  }
  return tied ? undefined : closest
}

const lookup = z.discriminatedUnion('type', [
  z.object({ type: z.literal('search'), terms: z.array(z.string().trim().min(1).max(40)).min(1).max(12), afterMs: z.number().int().optional() }),
  z.object({ type: z.literal('context'), atMs: z.number().int().nonnegative() }),
])
const reference = z.object({ id: z.coerce.number().int().positive(), quote: z.string().min(2).max(180) })
const storyProof = z.object({ setup: reference, turn: reference, payoff: reference })
const storyOutline = storyProof.extend({ focus: z.string().min(1).max(240), details: z.array(reference).max(7).default([]) })
const outlineAnswer = z.union([storyOutline, z.strictObject({})])
const outlinePrompt = `原句核证。选题可能把相邻但不同题材误连。只选一个实际发生的具体事件或一条有明确反差的观点链，先逐组检查 episodes 中相隔较远的原句，定位同事件最晚且新增解释、态度、回应或疑问的原话，再回找足以听懂的铺垫和转折。已有趣味的中段仍可当转折；只要后段说明了此前没有交代的原因或疑虑，就用后段作落点。只有同游戏场景、同一主播、情绪类似或反复说同一句都不能作为理由。问句、设想和转述保持原意。把能解释人与物、数字、话题为何后来被重提的原句列入 details，短片删掉插话。只使用下方 cues 里能逐字核对的原句，按原片顺序填 setup、turn、payoff。实在找不到有效新回收可返回空对象。只输出 JSON 对象 {"focus":"原句可支持的主题","setup":{"id":1,"quote":"前提原话"},"turn":{"id":2,"quote":"转折原话"},"payoff":{"id":3,"quote":"同一件事后来新增的原话"},"details":[{"id":4,"quote":"值得保留的具体细节"}]}。`
const editorAnswer = z.discriminatedUnion('action', [
  z.object({ action: z.literal('search'), requests: z.array(lookup).min(1).max(4) }),
  z.object({ action: z.literal('drop'), reason: z.string() }),
  z.object({ action: z.literal('edit'), title: z.string().trim().min(1).max(160), tags: z.array(z.string().trim().max(24)).max(8).default([]),
    segments: z.array(z.object({ from: reference, to: reference })).min(1).max(8) }),
])
const reviewAnswer = z.object({
  verdict: z.enum(['keep', 'revise', 'reject']),
  score: z.coerce.number().min(0).max(100),
  reason: z.string().trim().min(1).max(2400),
  proof: storyProof.optional(),
  checks: z.object({ opening: z.boolean(), payoff: z.boolean(), continuity: z.boolean(), title: z.boolean() }),
  changes: z.array(z.string().max(400)).max(8).default([]),
  repairEvidence: z.array(reference).max(8).default([]),
  outsideDisposition: z.array(z.object({ id: z.coerce.number().int().positive(), verdict: z.enum(['unrelated', 'repeated', 'required']),
    reason: z.string().trim().min(5).max(300) })).max(16).default([]),
})
const editorPrompt = `剪辑 Agent。把候选剪成能单独播放的一条短片。开头让观众知道事件前提，中间有具体反差、笑点、洞见或可核实的场面，结尾在片内呈现结果、态度变化或观点落点。先用原句决定故事讲的是什么，选题假设可能错，尤其可能错认人物、时间、谁打给谁或事件是否发生。与原句冲突时改名并删掉那条推断。先从可独立理解的最小前提切入，必要的后段原话可在其自然位置补足背景。后面若增加解释、态度、问句或疑虑，把它作为候选回收。对已出现的不同前提，保留理解冲突所需的数字和动作。别把重复的自嘲或同一句观点当作新变化。开头直接进入事件前提，切掉话题残尾；结尾出现问答、条件或猜测时，保留说话者表达不确定性的那句话。跨段有歧义就读原句前后，不能把分窗索引或审稿建议里的推断写进标题。只有惊呼、疑问、例行叙述、峰值、歌词或礼物就放弃。保留语气和自然气口，删去插话与冷场。相隔数分钟的回收可以跳剪。选题标题和关联理由都是待核实假设。不能根据推断补角色、事实或因果，标题应使用原话能支持的表述。严格区分谁说、谁做、谁收到。若原句核证给出有效回收，剪片要包含它及其必要细节；剪掉插播时用分段保留，不能拿别的话题来补前提。若发现核证提纲实质误拼，可以按原话更正。后续若延续前因并新增反应、解释或不确定性，应从那段的完整引子开始保留，不能选到孤立的半句。已经接上更有力回收时，删掉和主线无关的前史。
可请求本录像的原句证据，返回 {"action":"search","requests":[{"type":"search","terms":["事件独有词","可能再出现的原词"],"afterMs":0},{"type":"context","atMs":12345}]}。多种关键词合并在同一请求，每组最多八个，只搜两批，每批最多四项。afterMs 可省略。分窗摘要 index 和后续字幕索引 later 是检索线索，优先查找同一话题在插话后的续段。只有 cues 中已读的原句能用于剪辑。可查次数耗尽后直接编辑或放弃。
编辑只返回 {"action":"edit","title":"标题","tags":["题材"],"segments":[{"from":{"id":123,"quote":"实际开头短语"},"to":{"id":124,"quote":"实际末尾短语"}}]}。原片顺序，每段引用已读取的字幕编号和原句。引用的开头和末尾应是实际想保留的第一句和最后一句的完整短语，优先用已校时的完整小句。若一个编号混有两个话题，只引想要保留一侧的确切短语，可按发音定位。区间内的中间台词都将保留；相邻段之间夹了歌声、游戏闲聊或不相干对话就跳剪。不要切入未说完的句子或延伸到下个话题。成片通常 15–100 秒，只有内容成立才做长片。需要放弃时仅输出 {"action":"drop","reason":"具体原因"}。`
const criticPrompt = `独立审稿 Agent。kept 是观众能看到和听到的成片证据。omitted、queriedOutside、episodeOutside 和 linkedTail 是段外原句，不能用于通过的 proof。linkedTail 是选题阶段经原话关联但还在片外的后续，逐条按 cue ID 在 outsideDisposition 判为 required（同事件的新解释或反应）、unrelated（无关，说明原句指向的其他对象）、repeated（已经听到了，说明对应哪句）。若需补剪，把段外原句 ID 和短语放进 repairEvidence，供下一轮直接使用。先对比段外有无同一个事件的新解释或后续反应，再判成片是否遗漏关键回收。若关联只有同一游戏或相似措辞，不要强接。一个新解释或明确的担忧、条件、反问也能构成真实落点，保留说话者的疑问语气。逐项检查前提、独立看点、片内回收、跳剪连贯和标题忠实。单纯把事说完、惊呼疑问无结果、用响度替代看点、误认画面或把推测写成事实，均不能通过。观点类可在具体论据之后，以有锋芒的判断回收。文字证据完整时可在无图条件下通过，禁止猜测画面。先检查观众听到的第一句。承接另一句的代词、感叹或话题残句需要前提，不能拿更后面的台词证明第一句话清楚。若主体、数字或来由就在段前，需补入。把收到的行为写成主动行为时必须返工。若段外有明确属于同一事件的回收，当前成片因此显得未完，请指出应查找的原句与位置。
仅输出 JSON {"verdict":"keep 或 revise 或 reject","score":0,"reason":"具体通过理由或可执行的修改","proof":{"setup":{"id":123,"quote":"前提原句"},"turn":{"id":124,"quote":"转折原句"},"payoff":{"id":125,"quote":"最后兑现的新原句"}},"checks":{"opening":true,"payoff":true,"continuity":true,"title":true},"changes":[],"repairEvidence":[{"id":456,"quote":"需要补入的原话"}],"outsideDisposition":[{"id":456,"verdict":"required","reason":"为何是同事件的新信息"}]}。checks 的四项分别表示前提充分且无外题残句、独立看点与回收都在片内、跳剪连贯、标题忠实。任何必改问题列入 changes 并给 revise 或 reject。禁止凭截断句判断事情已经发生。凡包含询问、转述、推测、否定或条件，必须核对前后完整话语。返工意见请指向原句或时间，须保持有待核实的语义。若标题宣称已发生，但证据只是担心或问句，必须判标题不忠实并要求改写。通过理由直接给观众看，两句话以内，点出看点及片内依据。不要描述隔了多久。即使最后确有新话，前面若留下同一包袱的重复讲法，也应删去复述，只保留走向新信息的最短版本。keep 必须四项全真、无必改问题、至少 72 分，由 proof 逐项引用能在成片里听到的前提、意外和新增回收。三项须按成片顺序，同句不同短语可以分别作前提与转折，重复同一句不能同时充当转折与回收。段外新信息属于同一事件且影响片内理解时，指出其证据和必要的返工。可以修复的剪法或标题问题用 revise，根本缺少看点或结果用 reject。不要返回新切点。`

export function storyGrounded(proof: z.infer<typeof storyProof>, lines: Evidence[]) {
  const positions = [proof.setup, proof.turn, proof.payoff].map(({ id, quote }) => {
    const phrase = normalize(quote)
    const line = lines.findIndex((cue) => cue.id === id && normalize(cue.text).includes(phrase))
    return { line, phrase, offset: line < 0 ? -1 : normalize(lines[line].text).indexOf(phrase) }
  })
  const [setup, turn, payoff] = positions
  const repeated = payoff.phrase.length < 2 || [setup.phrase, turn.phrase].some((phrase) =>
    phrase.length < 2 || phrase.includes(payoff.phrase) || payoff.phrase.includes(phrase))
  return !repeated && setup.line >= 0 && (setup.line < turn.line || setup.line === turn.line && setup.offset <= turn.offset)
    && (turn.line < payoff.line || turn.line === payoff.line && turn.offset < payoff.offset)
}

export async function editHighlight({ candidate, seeds, links, lines, endMs, index, peaks, preferenceMemory, ask, trace,
  visual, sheet, readLocal, signal }: {
  candidate: Finding; seeds: Finding[]; links: SelectionAnchor[]; lines: Evidence[]; endMs: number; index: object[]; peaks: AudioPeak[]; preferenceMemory: unknown
  ask: Ask; trace?: HighlightTrace; visual?: 'background' | 'chat'
  sheet?: ((segments: Segment[], signal: AbortSignal) => ReturnType<typeof makeContactSheet>) | null
  readLocal?: ReadLocal; signal: AbortSignal
}): Promise<ReviewedCut[]> {
  const evidence = new Map<number, Evidence>()
  const calibrated = new Map<number, Evidence[]>()
  const triedEdges = new Set<number>()
  const queries = new Set<string>()
  const normalizedText = new Map<number, string>()
  let nextId = lines.length + 1
  let calibrationBudget = 110_000
  let searchBudget = 24_000
  const maxCueUnits = 8500
  let evidenceSize = 0
  const remember = (items: Evidence[]) => {
    for (const item of items) {
      if (evidence.has(item.id) || evidenceSize + item.text.length + 50 > maxCueUnits) continue
      evidence.set(item.id, item)
      evidenceSize += item.text.length + 50
    }
  }
  const context = (span: Segment, radius: number) => lines.filter((line) =>
    line.startMs < span.endMs + radius && line.endMs > span.startMs - radius)
  const request = async (items: Evidence[], maxLocalMs: number, purpose: string) => {
    let remaining = maxLocalMs
    const coarse: Evidence[] = []
    for (const line of items) {
      const length = line.endMs - line.startMs + 800
      if (!readLocal || line.edited || line.endMs - line.startMs < 4500 ||
        calibrated.has(line.id) && (purpose !== '拟剪入出点' || calibrated.get(line.id)!.length > 0 || triedEdges.has(line.id)) ||
        length > Math.min(calibrationBudget, remaining) || coarse.length >= 7) continue
      if (purpose === '拟剪入出点') triedEdges.add(line.id)
      calibrated.set(line.id, [])
      coarse.push(line)
      calibrationBudget -= length
      remaining -= length
    }
    if (coarse.length) {
      const results = await readLocal!(coarse.map((line) => ({
        startMs: Math.max(0, line.startMs - 400), endMs: Math.min(endMs, line.endMs + 400),
      })), signal).catch(() => {
        signal.throwIfAborted()
        return []
      })
      for (const [i, result] of results.entries()) {
        const line = coarse[i]
        const source = normalize(line.text)
        const terms = [...new Set(source.match(/.{2}/gu) ?? [])]
        const within = result.filter((item) => {
          const phrase = normalize(item.text)
          return phrase.length >= 2 && item.startMs >= line.startMs - 280 && item.endMs <= line.endMs + 280 &&
            (source.includes(phrase) || (phrase.match(/.{2}/gu) ?? []).filter((word) => source.includes(word)).length /
              Math.floor(phrase.length / 2) >= .55)
        })
        const words = within.map((item) => normalize(item.text)).join('')
        if (terms.length && terms.filter((term) => words.includes(term)).length / terms.length >= .65)
          calibrated.set(line.id, within.map((item) => ({ ...item, id: nextId++ })))
      }
      trace?.('校时', { candidate: candidate.title, purpose, remainingMs: calibrationBudget, requested: coarse.map(({ id }) => id),
        calibrated: coarse.flatMap(({ id }) => calibrated.get(id) ?? []).length })
    }
    return items.flatMap((item) => calibrated.get(item.id)?.length ? calibrated.get(item.id)! : [item])
  }
  const get = (ref: z.infer<typeof reference>, pool: Map<number, Evidence>) => {
    const cue = pool.get(ref.id)
    const quote = normalize(ref.quote)
    return cue && quote.length >= 2 && normalize(cue.text).includes(quote) ? cue : undefined
  }
  const seed = new Map<number, Evidence>()
  const episodeRows = seeds.map((clue) => ({ clue, anchors: segmentsOf(clue).flatMap((part) => {
    // 复现线索经常落在反应句上，完整问句可能出现在它之前。
    return context({ startMs: part.startMs - 24_000, endMs: part.endMs + 16_000 }, 0)
      .filter((row) => overlaps(row, { startMs: part.startMs - 24_000, endMs: part.startMs + 12_000 }) ||
        overlaps(row, { startMs: part.endMs - 12_000, endMs: part.endMs + 16_000 }))
  }) }))
  for (const { anchors } of episodeRows) for (const row of anchors) seed.set(row.id, row)
  for (const part of segmentsOf(candidate))
    for (const row of context(part, 11_000)) seed.set(row.id, row)
  remember([...seed.values()].slice(0, 76))
  const topic = [candidate.title, candidate.reason, ...seeds.map(({ title }) => title)].map(normalize)
  const terms = [...new Set(topic.flatMap((text) => Array.from({ length: Math.max(0, text.length - 1) },
    (_, i) => text.slice(i, i + 2))))].filter((term) => !/^\d{2}$/.test(term))
  const normalized = lines.map((line) => normalize(line.text))
  const topical = terms.map((term) => ({ term, count: normalized.filter((text) => text.includes(term)).length }))
    .filter(({ count }) => count > 0 && count <= 8)
  const weights = normalized.map((text) => topical.reduce((score, { term, count }) => score + (text.includes(term) ? 1 / count : 0), 0))
  const ranked = (items: Evidence[]) => [...items].sort((a, b) => weights[b.id - 1] - weights[a.id - 1])
  const related = ranked(lines.filter((line) => !seed.has(line.id) && weights[line.id - 1] >= .75))
  const leadRows = [...related.filter((line) => line.startMs >= candidate.endMs).slice(0, 5), ...related.slice(0, 5)]
  const plusNeighbors = (items: Evidence[]) => items.flatMap((line) => lines.slice(Math.max(0, line.id - 2), line.id + 1))
  const linked = [...new Map(plusNeighbors(leadRows).map((line) => [line.id, line])).values()]
  remember(linked)
  trace?.('跨窗线索', { candidate: candidate.title, cues: linked })
  const later = Array.from({ length: 8 }, (_, bucket) => {
    const startMs = candidate.endMs + bucket * 60_000
    const rows = context({ startMs, endMs: startMs + 60_000 }, 0)
    return [...new Map([...ranked(rows).slice(0, 3), rows[Math.floor(rows.length / 2)]].filter(Boolean)
      .map((line) => [line.id, line])).values()]
      .sort((a, b) => a.startMs - b.startMs).map(({ id, startMs, text }) => ({ id, startMs, excerpt: text.slice(0, 100) }))
  }).flat()
  const queried: Evidence[][] = []
  const view = (items: Iterable<Evidence>) => [...new Map([...items].flatMap((item) => calibrated.get(item.id)?.length
    ? calibrated.get(item.id)! : [item]).map((item) => [item.id, item])).values()]
  const brief = (items: Evidence[]) => items.map(({ words: _words, ...item }) => item)
  const locate = (cue: Evidence, ref: z.infer<typeof reference>, edge: 'startMs' | 'endMs') => {
    const adjusted = calibrated.get(cue.id)
    const words = adjusted?.length ? adjusted.flatMap((line) => line.words ?? []) : cue.words
    if (words?.length) {
      const text = normalize(words.map((word) => word.text).join(''))
      const quote = normalize(ref.quote)
      const match = findSpokenQuote(text, quote, edge === 'endMs')
      if (!match) return undefined
      const target = edge === 'startMs' ? match.start : match.end - 1
      let offset = 0
      for (const word of words) {
        offset += normalize(word.text).length
        if (target < offset) return { time: word[edge], timed: true }
      }
    }
    if (adjusted?.length) return undefined
    const text = normalize(cue.text), quote = normalize(ref.quote)
    if (!cue.edited && cue.endMs - cue.startMs >= 4500 && (edge === 'startMs'
      ? text.indexOf(quote) > 4 : text.length - text.lastIndexOf(quote) - quote.length > 4)) return undefined
    return { time: cue[edge], timed: false }
  }
  const initial = view(evidence.values()).sort((a, b) => a.startMs - b.startMs)
  let outline: z.infer<typeof storyOutline> | undefined
  if (seeds.length > 1 || candidate.endMs - candidate.startMs >= 30_000) {
    const note = storyOutline.safeParse(await ask(outlinePrompt, {
      topic: candidate.title, episodes: episodeRows.map(({ clue, anchors }) => ({
        hypothesis: clue.title, atMs: clue.startMs, cues: brief(view(anchors).filter((cue) => evidence.has(cue.id))).slice(0, 26),
      })), cues: brief(initial), later,
    }, undefined, undefined, checked(outlineAnswer, '原句核证')))
    if (note.success && storyGrounded(note.data, initial)) {
      outline = note.data
      const proposed = [outline.setup, outline.payoff, ...outline.details, outline.turn]
      const anchors = [...new Map(proposed.flatMap((ref) => {
        const cue = get(ref, evidence)
        return cue ? [[cue.id, cue] as const] : []
      })).values()].sort((a, b) => (a.endMs - a.startMs) - (b.endMs - b.startMs))
      remember(await request(anchors, 18_000, '叙事短句校时'))
    }
    trace?.('原句核证', { title: candidate.title, outline: outline ?? null })
  }
  let feedback: string | undefined
  let previous: object | undefined
  let repairCues: Evidence[] = []
  let searches = 2
  let remindBudget = true, repairTiming = true
  let failedEvidence: HighlightStageError | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    let proposal: z.infer<typeof editorAnswer>
    for (;;) {
      const raw = await ask(editorPrompt, {
        candidate: { segments: segmentsOf(candidate), startMs: candidate.startMs, endMs: candidate.endMs },
        hypothesis: { title: candidate.title, reason: candidate.reason }, outline, index, later, preferenceMemory, previous,
        feedback, searchesRemaining: searches,
        episode: episodeRows.map(({ clue: { title, reason, startMs, endMs }, anchors }) => ({
          hypothesis: { title, reason }, startMs, endMs, cueIds: view(anchors).filter(({ id }) => evidence.has(id)).map(({ id }) => id),
        })),
        cues: brief(view([...evidence.values(), ...repairCues]).sort((a, b) => a.startMs - b.startMs)),
        repairCueIds: repairCues.map(({ id }) => id), audioPeaks: peaks,
      }, undefined, undefined, checked(editorAnswer, '剪辑提案与查证', attempt + 1, {
        hint: () => '上一轮返回格式无效。action 必须为 search、edit 或 drop；edit 时须给出非空 title 和 1–8 条按顺序排列的 segments（每段含 from/to 的 id 与原句短语）。',
      }))
      const answer = editorAnswer.safeParse(raw)
      if (!answer.success) {
        trace?.('剪辑格式', { title: candidate.title, error: answer.error.issues.map((issue) => issue.path), raw })
        throw new HighlightStageError('剪辑提案与查证', '响应格式无效', attempt + 1)
      }
      proposal = answer.data
      if (proposal.action !== 'search') break
      if (searches <= 0) {
        if (remindBudget) {
          remindBudget = false
          feedback = [feedback, '两批查证已结束。只从已读原句剪辑或放弃，请输出 action=edit 或 action=drop。']
            .filter(Boolean).join('\n')
          continue
        }
        throw new HighlightStageError('剪辑提案与查证', '查证额度耗尽仍未给出剪辑决定', attempt + 1)
      }
      searches--
      const found = new Map<number, Evidence>()
      for (const item of proposal.requests) {
        const key = JSON.stringify(item)
        if (queries.has(key)) continue
        queries.add(key)
        if (item.type === 'context') {
          for (const cue of context({ startMs: item.atMs, endMs: item.atMs }, 13_000)
            .sort((a, b) => Math.abs(a.startMs - item.atMs) - Math.abs(b.startMs - item.atMs)).slice(0, 18)) found.set(cue.id, cue)
        } else {
          const terms = item.terms.map(normalize).filter((term) => term.length >= 2).slice(0, 8)
          let matches = 0
          for (const cue of lines) {
            if (cue.endMs < (item.afterMs ?? 0)) continue
            let text = normalizedText.get(cue.id)
            if (text === undefined) { text = normalize(cue.text); normalizedText.set(cue.id, text) }
            if (!terms.some((term) => text.includes(term))) continue
            for (const neighbor of lines.slice(Math.max(0, cue.id - 2), cue.id + 1)) found.set(neighbor.id, neighbor)
            if (++matches === 18) break
          }
        }
      }
      const sourceRows = [...found.values()].slice(0, 40)
      const budgetBefore = calibrationBudget
      const rows = await request(sourceRows, Math.min(searchBudget, 14_000), '主动查证')
      searchBudget -= budgetBefore - calibrationBudget
      queried.push([...sourceRows, ...rows])
      const before = evidence.size
      remember(rows)
      trace?.('查证', { candidate: candidate.title, requests: proposal.requests, added: evidence.size - before })
      if (evidence.size === before) feedback = [feedback, '该批查证没有新增证据，请使用已读取台词。'].filter(Boolean).join(' ')
    }
    if (proposal.action === 'drop') {
      trace?.('淘汰', { title: candidate.title, reason: proposal.reason })
      return []
    }
    const visible = new Map([...evidence.values(), ...repairCues, ...view([...evidence.values(), ...repairCues])].map((cue) => [cue.id, cue]))
    const endpoints = proposal.segments.flatMap(({ from, to }) => [from, to])
      .flatMap((ref) => { const cue = get(ref, visible); return cue ? [cue] : [] })
    const updated = await request(endpoints, attempt === 0 ? Math.max(0, calibrationBudget - 29_000) : calibrationBudget, '拟剪入出点')
    remember(updated)
    const transcript = view(lines)
    const segments: Segment[] = []
    let invalid: object | undefined
    for (const { from, to } of proposal.segments) {
      const first = get(from, visible), last = get(to, visible)
      const start = first && locate(first, from, 'startMs'), end = last && locate(last, to, 'endMs')
      if (!start || !end || end.time <= start.time || start.time < (segments.at(-1)?.endMs ?? 0) - 350) {
        invalid = { from, to, resolved: { start, end } }
        break
      }
      const gapBefore = transcript.reduce((ms, line) => line.endMs <= start.time ? Math.max(ms, line.endMs) : ms, 0)
      const gapAfter = transcript.reduce((ms, line) => line.startMs >= end.time ? Math.min(ms, line.startMs) : ms, endMs)
      const startMs = start.timed ? start.time : Math.max(gapBefore, start.time - 150)
      const endMsCut = end.timed ? end.time : Math.min(gapAfter, end.time + 220)
      if (!inside({ startMs, endMs: endMsCut }, { startMs: 0, endMs })) { invalid = { from, to }; break }
      const previous = segments.at(-1)
      if (previous && startMs <= previous.endMs) previous.endMs = Math.max(previous.endMs, endMsCut)
      else segments.push({ startMs, endMs: endMsCut })
    }
    const total = segments.reduce((duration, part) => duration + part.endMs - part.startMs, 0)
    if (invalid || total < 5000 || total > 180_000) {
      failedEvidence = new HighlightStageError('剪辑切点校验', '原句引用、语音切点或时长未能核验', attempt + 1)
      previous = { title: proposal.title, segments: proposal.segments }
      const failed = invalid as { from?: { id: number }; to?: { id: number }; resolved?: { start?: object; end?: object } } | undefined
      const replacements = failed?.resolved ? [!failed.resolved.start ? failed.from?.id : undefined,
        !failed.resolved.end ? failed.to?.id : undefined].flatMap((id) => id ? calibrated.get(id) ?? [] : []) : []
      const timingMessage = '引用与校时后的原话或时间边界未能匹配。修正无效切点时仍须执行原有审稿意见，保留其余已选段。' +
        '请按当前字幕编号返回完整 JSON，区间升序且总长 5 到 180 秒。' +
        (invalid ? '\n无效切点：' + JSON.stringify(invalid) : '') +
        (replacements.length ? '\n已校时可用小句：' + JSON.stringify(brief(replacements)) : '')
      trace?.('切点未定位', { title: proposal.title, proposed: proposal.segments, reason: timingMessage })
      if (repairTiming) {
        repairTiming = false
        feedback = [feedback, timingMessage].filter(Boolean).join('\n')
        attempt--
      }
      continue
    }
    failedEvidence = undefined
    const reviewedParts = segments.map((part) => ({
      ...part,
      cues: transcript.filter((line) => overlaps(line, part)).flatMap((line) => {
        if (inside(line, part)) return [{ ...line, partial: false }]
        if (!line.words?.length) return [{ ...line, partial: true }]
        const words = line.words.filter((word) => word.startMs >= part.startMs && word.endMs <= part.endMs)
        return words.length ? [{ ...line, partial: false, startMs: words[0].startMs,
          endMs: words.at(-1)!.endMs, text: words.map((word) => word.text).join('').trim(), words }] : []
      }),
    }))
    const kept = reviewedParts.map(({ cues, ...part }) => ({ ...part, cues: cues.map(({ words: _words, ...line }) => line) }))
    const keptLimit = visual && sheet ? 14_000 : 18_000
    if (JSON.stringify(kept).length > keptLimit) {
      feedback = '成片字幕密集，请压缩到能逐句复核的长度。'
      trace?.('返工', { title: proposal.title, reason: feedback })
      continue
    }
    const distanceToSegments = (line: Evidence) => Math.min(...segments.map((part) =>
      line.endMs < part.startMs ? part.startMs - line.endMs : line.startMs > part.endMs ? line.startMs - part.endMs : 0))
    const omitted = transcript.filter((line) => !segments.some((part) => overlaps(line, part)) &&
      segments.some((part) => overlaps(line, { startMs: part.startMs - 12_000, endMs: part.endMs + 12_000 })))
      .sort((a, b) => distanceToSegments(a) - distanceToSegments(b) || a.startMs - b.startMs)
      .slice(0, 12)
      .sort((a, b) => a.startMs - b.startMs)
    const image = await sheet?.(segments, signal)
    signal.throwIfAborted()
    const outside = (items: Evidence[], limit: number) => brief(view(items).filter((line) => !segments.some((part) => overlaps(part, line))))
      .slice(0, limit).map(({ id, startMs, endMs, text }) => ({ id, startMs, endMs, text: text.slice(0, 140) }))
    const linkedTail = links.flatMap(({ cue }) => {
      const original = lines[cue - 1]
      return original && original.startMs > segments.at(-1)!.endMs ? [original] : []
    })
    const tailContext = linkedTail.flatMap((cue) => context({ startMs: cue.startMs - 19_000, endMs: cue.endMs + 7000 }, 0))
    const queriedFlat = [...new Map(queried.flat().map((line) => [line.id, line])).values()]
    const input = { candidate: { title: proposal.title, segments }, kept,
      omitted: omitted.map(({ id, startMs, endMs, text }) => ({ id, startMs, endMs, text: text.slice(0, 140) })),
      linkedTail: linkedTail.map(({ id, startMs, endMs, text }) => ({ id, startMs, endMs, text: text.slice(0, 160) })),
      linkedTailContext: outside(tailContext, 10),
      queriedOutside: outside(queriedFlat, 12),
      episodeOutside: episodeRows.slice(0, 4).map(({ clue, anchors }) => ({ startMs: clue.startMs, endMs: clue.endMs,
        nearby: outside(anchors, 10) })),
      crossWindowLeads: outside(plusNeighbors(leadRows), 8),
      outlineOutside: outline ? outside([outline.setup, outline.turn, outline.payoff, ...outline.details]
        .flatMap(({ id }) => evidence.get(id) ?? []), 8) : [], preferenceMemory }
    const phase = image ? '独立视觉审阅' : '独立文本审阅'
    const verify = checked(reviewAnswer, phase, attempt + 1, {
      hint: () => '上一轮审稿结果格式无效。必须返回 {"verdict":"keep|revise|reject","score":0-100,"reason":"...","checks":{"opening":bool,"payoff":bool,"continuity":bool,"title":bool},"changes":[...]}，verdict=keep 时须附带引用 kept 字幕编号的 proof。',
    })
    const raw = image ? await ask(criticPrompt, { ...input, frames: {
      order: '从左到右、从上到下，时间为原片位置', times: image.times.map((ms, i) => '格' + (i + 1) + '=' + frameTime(ms)),
    } }, visual, image.image, verify) : await ask(criticPrompt, input, undefined, undefined, verify)
    const review = reviewAnswer.safeParse(raw)
    if (!review.success) trace?.('审稿格式', { title: proposal.title, error: review.error.issues.map((issue) => issue.path), raw })
    const eligible = kept.flatMap(({ cues }) => cues.filter((cue) => !cue.partial))
    const proof = review.success && review.data.proof
    const grounded = proof && storyGrounded(proof, eligible)
    const claimsTime = review.success && /(?:[0-9一二两三四五六七八九十百半几]+\s*(?:个)?(?:分钟|秒钟?|小时))/.test(review.data.reason + proposal.title)
    const laterReview = review.success ? review.data.outsideDisposition : []
    const unresolved = linkedTail.filter((cue) => !laterReview.some((item) => item.id === cue.id && item.verdict !== 'required'))
    const openingFragment = /^然后呢[，、。\s]/.test(eligible[0]?.text ?? '')
    const approved = review.success && review.data.verdict === 'keep' && review.data.score >= 72 &&
      Object.values(review.data.checks).every(Boolean) && review.data.changes.length === 0 &&
      grounded && !claimsTime && !unresolved.length && !openingFragment
    trace?.('审稿', { title: proposal.title, attempt: attempt + 1, review: review.success ? review.data : '输出结构无效',
      approved, segments, kept, visual: !!image })
    if (approved && review.success)
      return [{ parts: reviewedParts, sheet: image, turn: proof ? proof.turn.id : undefined, highlight: { title: proposal.title,
        reason: review.data.reason.match(/[^。！？]+[。！？]?/g)?.slice(0, 2).join('').trim() ?? review.data.reason,
        tags: proposal.tags, score: review.data.score,
        startMs: segments[0].startMs, endMs: segments.at(-1)!.endMs, segments } }]
    if (!review.success) {
      failedEvidence = new HighlightStageError(phase, '响应格式无效', attempt + 1)
      previous = { title: proposal.title, segments: proposal.segments }
      feedback = '独立审稿输出无法核验。若切点已满足开头、回收和标题检查，请提交同一版以重审。'
      continue
    }
    if (review.data.verdict === 'reject') return []
    if (review.data.verdict === 'keep' && !grounded)
      failedEvidence = new HighlightStageError(phase, '通过结论缺少能核验的片内原句', attempt + 1)
    const requested = review.data.repairEvidence.flatMap((ref) => {
      const cue = transcript.find((line) => line.id === ref.id && normalize(line.text).includes(normalize(ref.quote)))
      return cue ? [cue] : []
    })
    const quotes = [review.data.reason, ...review.data.changes].flatMap((str) => [...str.matchAll(/[「“『]([^」”』]{4,100})[」”』]/g)]
      .map((item) => normalize(item[1])))
    const cited = transcript.filter((cue) => !segments.some((part) => overlaps(part, cue)) &&
      quotes.some((quote) => quote.length >= 3 && normalize(cue.text).includes(quote)))
    const citedNeighbors = cited.flatMap((cue) => cue.id <= lines.length ? plusNeighbors([lines[cue.id - 1]]) : [cue])
    const openingNeighbors = openingFragment ? transcript.filter((cue) => cue.startMs < segments[0].startMs &&
      cue.endMs > segments[0].startMs - 8000).slice(-5) : []
    repairCues = view([...requested, ...openingNeighbors, ...tailContext, ...citedNeighbors]).slice(0, 22)
    trace?.('返工交接', { title: proposal.title, omitted: unresolved, openingFragment, cues: brief(repairCues) })
    previous = { title: proposal.title, segments: proposal.segments }
    feedback = [review.data.reason, ...review.data.changes, repairCues.length ? '审稿指出的原句已在 repairCueIds 中给出，可以直接剪入，无需新查证。' : '',
      unresolved.length ? '选题阶段已有原句关联到较晚的续段，应核对这些话是否带来新解释或疑虑，保留原有的条件与问句。' : '',
      openingFragment ? '第一句是承接式残句，请补它前面的具体事由或从一条有明确主体和背景的原话开始。' : '', !grounded && review.data.verdict === 'keep'
      ? '前提、转折和新增回收需要分别引用成片真话。成片需按顺序保留，不能用同样的短语当作重复回收。' : '', claimsTime ? '理由里不要估算经过时长。' : ''].filter(Boolean).join('\n')
    trace?.('返工', { title: proposal.title, reason: feedback })
  }
  if (failedEvidence) throw failedEvidence
  return []
}
