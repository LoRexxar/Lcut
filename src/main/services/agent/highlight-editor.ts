import type { ImageContent } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { Line } from '../asr/subtitles'
import { segmentsOf, type Segment } from '../../../shared/ipc/clips'
import type { highlightSchema } from '../../../shared/ipc/agent'
import type { AudioPeak } from './highlight-analysis'
import { inside } from './highlight-analysis'
import type { makeContactSheet } from './contact-sheet'

type Finding = z.infer<typeof highlightSchema>
export type Evidence = Line & { id: number; edited?: boolean }
export type HighlightTrace = (phase: string, details: unknown) => void
type ReadLocal = (spans: Segment[], signal: AbortSignal) => Promise<Line[][]>
type Ask = (instruction: string, input: object, role?: 'background' | 'chat', image?: ImageContent) => Promise<unknown>
const overlaps = (a: Segment, b: Segment) => a.endMs > b.startMs && a.startMs < b.endMs
const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const frameTime = (ms: number) => new Date(ms).toISOString().slice(11, 23)

const lookup = z.discriminatedUnion('type', [
  z.object({ type: z.literal('search'), terms: z.array(z.string().trim().min(1).max(40)).min(1).max(12), afterMs: z.number().int().optional() }),
  z.object({ type: z.literal('context'), atMs: z.number().int().nonnegative() }),
])
const reference = z.object({ id: z.coerce.number().int().positive(), quote: z.string().min(2).max(180) })
const editorAnswer = z.discriminatedUnion('action', [
  z.object({ action: z.literal('search'), requests: z.array(lookup).min(1).max(4) }),
  z.object({ action: z.literal('drop'), reason: z.string() }),
  z.object({ action: z.literal('edit'), title: z.string().trim().min(1).max(160), tags: z.array(z.string().trim().max(24)).max(8).default([]),
    segments: z.array(z.object({ from: reference, to: reference })).min(1).max(8) }),
])
const reviewAnswer = z.object({
  verdict: z.enum(['keep', 'revise', 'reject']),
  score: z.number().min(0).max(100),
  reason: z.string().trim().min(1).max(2400),
  evidence: z.array(reference).max(12).default([]),
  checks: z.object({ opening: z.boolean(), payoff: z.boolean(), continuity: z.boolean(), title: z.boolean() }),
  changes: z.array(z.string().max(400)).max(8),
})
const editorPrompt = `剪辑 Agent。把候选剪成能单独播放的一条短片。开头让观众知道事件前提，中间有具体反差、笑点、洞见或可核实的场面，结尾在片内呈现结果、态度变化或观点落点。优先检查跨窗线索中同一事件的后续回应、疑虑或态度，尤其当前结尾只到中间转折时。开头直接进入事件前提，切掉话题残尾；结尾出现问答、条件或猜测时，保留说话者表达不确定性的那句话。跨段有歧义就读原句前后，不能把分窗索引或审稿建议里的推断写进标题。只有惊呼、疑问、例行叙述、峰值、歌词或礼物就放弃。保留语气和自然气口，删去插话与冷场。相隔数分钟的回收可以跳剪。标题只能写片内成立的内容，疑虑或猜测不可写成事实，严格区分谁说、谁做、谁收到；当因果还不明时只描述片内可直接听到的问答或反差。
可请求本录像的原句证据，返回 {"action":"search","requests":[{"type":"search","terms":["事件独有词","可能再出现的原词"],"afterMs":0},{"type":"context","atMs":12345}]}。多种关键词合并在同一请求，每组最多八个，只搜两批，每批最多四项。afterMs 可省略。分窗摘要 index 和后续字幕索引 later 是检索线索，优先查找同一话题在插话后的续段。只有 cues 中已读的原句能用于剪辑。可查次数耗尽后直接编辑或放弃。
编辑只返回 {"action":"edit","title":"标题","tags":["题材"],"segments":[{"from":{"id":123,"quote":"实际开头短语"},"to":{"id":124,"quote":"实际末尾短语"}}]}。原片顺序，每段引用已读取的字幕编号和原句。整条引用字幕构成切点，优先选已校时编号，包含的中间台词都将保留。引用同一字幕可为同一段。不要切入未说完的句子或延伸到下个话题。成片通常 15–100 秒，只有内容成立才做长片。需要放弃时仅输出 {"action":"drop","reason":"具体原因"}。`
const criticPrompt = `独立审稿 Agent。只根据成片保留的有序台词、跳剪和可用的九宫格判分。段外证据只用于判断缺漏或歧义，不能算作观众看到的内容。逐项检查前提、独立看点、片内回收、跳剪连贯和标题忠实。单纯把事说完、惊呼疑问无结果、用响度替代看点、误认画面或把推测写成事实，均不能通过。观点类可在具体论据之后，以有锋芒的判断回收。文字证据完整时可在无图条件下通过，禁止猜测画面。开头有上一话题的残句或将收到的行为写成主动行为时，即使主事件精彩也必须返工。若段外有明确属于同一事件的回收，当前成片因此显得未完，请指出应查找的原句与位置。
仅输出 JSON {"verdict":"keep 或 revise 或 reject","score":0,"reason":"具体通过理由或可执行的修改","evidence":[{"id":123,"quote":"成片内的原句"}],"checks":{"opening":true,"payoff":true,"continuity":true,"title":true},"changes":[]}。checks 的四项分别表示前提充分且无外题残句、独立看点与回收都在片内、跳剪连贯、标题忠实。任何必改问题列入 changes 并给 revise 或 reject。禁止凭截断句判断事情已经发生。凡包含询问、转述、推测、否定或条件，必须核对前后完整话语。返工意见请指向原句或时间，须保持有待核实的语义。若标题宣称已发生，但证据只是担心或问句，必须判标题不忠实并要求改写。通过理由直接给观众看，两句话以内，点出看点及片内依据。keep 必须四项全真、无必改问题、至少 72 分，至少引用一条能说明看点或回收的可核验成片原句。可以修复的剪法或标题问题用 revise，根本缺少看点或结果用 reject。不要返回新切点。`

export async function editHighlight({ candidate, lines, endMs, index, peaks, preferenceMemory, ask, trace,
  visual, sheet, readLocal, signal }: {
  candidate: Finding; lines: Evidence[]; endMs: number; index: object[]; peaks: AudioPeak[]; preferenceMemory: unknown
  ask: Ask; trace?: HighlightTrace; visual?: 'background' | 'chat'
  sheet?: ((segments: Segment[], signal: AbortSignal) => ReturnType<typeof makeContactSheet>) | null
  readLocal?: ReadLocal; signal: AbortSignal
}): Promise<Finding[]> {
  const evidence = new Map<number, Evidence>()
  const calibrated = new Map<number, Evidence[]>()
  const queries = new Set<string>()
  let nextId = lines.length + 1
  let calibrationBudget = 100_000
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
  const request = async (items: Evidence[], maxLocalMs = calibrationBudget) => {
    let remaining = maxLocalMs
    const coarse: Evidence[] = []
    for (const line of items) {
      const length = line.endMs - line.startMs + 800
      if (!readLocal || line.edited || line.endMs - line.startMs < 6000 ||
        calibrated.has(line.id) || length > Math.min(calibrationBudget, remaining) || coarse.length >= 7) continue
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
      trace?.('校时', { candidate: candidate.title, requested: coarse.map(({ id }) => id),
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
  for (const part of segmentsOf(candidate)) {
    const rows = context(part, 11_000)
    for (const row of [...rows.filter((line) => overlaps(line, part)), ...rows]) seed.set(row.id, row)
  }
  const nearby = [...seed.values()].slice(0, 58)
  remember(await request(nearby, 63_000))
  // 候选主题的低频词组可在后续窗口召回当时没有达到入围标准的续段。
  const topic = [candidate.title, candidate.reason].map(normalize)
  const terms = [...new Set(topic.flatMap((text) => Array.from({ length: Math.max(0, text.length - 1) },
    (_, i) => text.slice(i, i + 2))))].filter((term) => !/^\d{2}$/.test(term))
  const normalized = lines.map((line) => normalize(line.text))
  const topical = terms.map((term) => ({ term, count: normalized.filter((text) => text.includes(term)).length }))
    .filter(({ count }) => count > 0 && count <= 8)
  const related = lines.flatMap((line, i) => {
    if (seed.has(line.id)) return []
    const weight = topical.reduce((score, { term, count }) => score + (normalized[i].includes(term) ? 1 / count : 0), 0)
    return weight >= .75 ? [{ line, weight }] : []
  }).sort((a, b) => b.weight - a.weight)
  const late = related.filter(({ line }) => line.startMs >= candidate.endMs)
  const leads = [...new Map([...late.slice(0, 4), ...related.slice(0, 5)].map(({ line }) => [line.id, line])).values()]
  const neighbors = [...new Map(leads.flatMap((line) => lines.slice(Math.max(0, line.id - 2), line.id + 1))
    .map((line) => [line.id, line])).values()]
  const linked = await request([...new Map([...leads, ...neighbors].map((line) => [line.id, line])).values()], 33_000)
  remember(linked)
  trace?.('跨窗线索', { candidate: candidate.title, cues: linked })
  const later = lines.filter((line) => line.startMs >= candidate.endMs + 12_000 && line.startMs <= candidate.endMs + 330_000)
    .slice(0, 36).map(({ startMs, text }) => ({ startMs, excerpt: text.slice(0, 88) }))
  let feedback: string | undefined
  let previous: object | undefined
  let searches = 2
  let repairFormat = true
  for (let attempt = 0; attempt < 2; attempt++) {
    let proposal: z.infer<typeof editorAnswer>
    for (;;) {
      const raw = await ask(editorPrompt, {
        candidate, index, later, preferenceMemory, previous, feedback, searchesRemaining: searches,
        cues: [...evidence.values()].sort((a, b) => a.startMs - b.startMs), audioPeaks: peaks,
      })
      const answer = editorAnswer.safeParse(raw)
      if (!answer.success) {
        trace?.('剪辑格式', { title: candidate.title, error: answer.error.issues.map((issue) => issue.path), raw })
        if (repairFormat) {
          repairFormat = false
          feedback = [feedback, '上一轮 JSON 字段不合规格。请严格使用 action=edit/search/drop 三种之一，并按说明提供引用对象。']
            .filter(Boolean).join('\n')
          continue
        }
        trace?.('淘汰', { title: candidate.title, reason: '剪辑输出结构无效' })
        return []
      }
      proposal = answer.data
      if (proposal.action !== 'search') break
      if (searches-- <= 0) {
        trace?.('淘汰', { title: candidate.title, reason: '超过查证预算' })
        return []
      }
      const found = new Map<number, Evidence>()
      for (const item of proposal.requests) {
        const key = JSON.stringify(item)
        if (queries.has(key)) continue
        queries.add(key)
        if (item.type === 'context') {
          for (const cue of context({ startMs: item.atMs, endMs: item.atMs }, 13_000).slice(0, 18)) found.set(cue.id, cue)
        } else {
          const terms = item.terms.map(normalize).filter((term) => term.length >= 2).slice(0, 8)
          const matches = lines.filter((cue) => cue.endMs >= (item.afterMs ?? 0) &&
            terms.some((term) => normalize(cue.text).includes(term)))
          for (const cue of matches.filter(({ id }) => !evidence.has(id) && !calibrated.has(id)).slice(0, 18))
            for (const neighbor of lines.slice(Math.max(0, cue.id - 2), cue.id + 1)) found.set(neighbor.id, neighbor)
        }
      }
      const rows = await request([...found.values()].slice(0, 40))
      const before = evidence.size
      remember(rows)
      trace?.('查证', { candidate: candidate.title, requests: proposal.requests, added: evidence.size - before })
      if (evidence.size === before) feedback = [feedback, '该批查证没有新增证据，请使用已读取台词。'].filter(Boolean).join(' ')
    }
    if (proposal.action === 'drop') {
      trace?.('淘汰', { title: candidate.title, reason: proposal.reason })
      return []
    }
    const segments: Segment[] = []
    let previousEnd = 0, valid = true
    for (const { from, to } of proposal.segments) {
      const first = get(from, evidence), last = get(to, evidence)
      if (!first || !last || last.startMs < first.startMs || first.startMs < previousEnd) { valid = false; break }
      const transcript = lines.flatMap((line) => calibrated.get(line.id)?.length ? calibrated.get(line.id)! : [line])
      const gapBefore = transcript.reduce((end, line) => line.endMs <= first.startMs ? Math.max(end, line.endMs) : end, 0)
      const gapAfter = transcript.reduce((start, line) => line.startMs >= last.endMs ? Math.min(start, line.startMs) : start, endMs)
      const startMs = Math.max(gapBefore, first.startMs - 150), end = Math.min(gapAfter, last.endMs + 220)
      if (!inside({ startMs, endMs: end }, { startMs: 0, endMs }) || end <= startMs) { valid = false; break }
      const previous = segments.at(-1)
      if (previous && startMs <= previous.endMs) previous.endMs = Math.max(previous.endMs, end)
      else segments.push({ startMs, endMs: end })
      previousEnd = last.endMs
    }
    const total = segments.reduce((duration, part) => duration + part.endMs - part.startMs, 0)
    if (!valid || total < 5000 || total > 180_000) {
      feedback = '引用须逐字对应已提供的编号，区间升序且不重叠，总长 5 到 180 秒。请修正或放弃。'
      trace?.('返工', { title: proposal.title, reason: feedback })
      continue
    }
    const transcript = lines.flatMap((line) => calibrated.get(line.id)?.length ? calibrated.get(line.id)! : [line])
    const kept = segments.map((part) => ({
      ...part,
      cues: transcript.filter((line) => overlaps(line, part)).map((line) => ({
        ...line, partial: !inside(line, part),
      })),
    }))
    if (JSON.stringify(kept).length > 18_000) {
      feedback = '成片字幕密集，请压缩到能逐句复核的长度。'
      trace?.('返工', { title: proposal.title, reason: feedback })
      continue
    }
    const omitted = transcript.filter((line) => !segments.some((part) => overlaps(line, part)) &&
      segments.some((part) => overlaps(line, { startMs: part.startMs - 12_000, endMs: part.endMs + 12_000 }))).slice(0, 24)
    const image = await sheet?.(segments, signal)
    signal.throwIfAborted()
    const input = { candidate: { title: proposal.title, segments }, kept, omitted,
      crossWindowLeads: linked.filter((line) => !segments.some((part) => overlaps(part, line)))
        .sort((a, b) => a.startMs - b.startMs).slice(0, 25), preferenceMemory }
    const raw = image ? await ask(criticPrompt, { ...input, frames: {
      order: '从左到右、从上到下，时间为原片位置', times: image.times.map((ms, i) => '格' + (i + 1) + '=' + frameTime(ms)),
    } }, visual, image.image) : await ask(criticPrompt, input)
    const review = reviewAnswer.safeParse(raw)
    if (!review.success) trace?.('审稿格式', { title: proposal.title, error: review.error.issues.map((issue) => issue.path), raw })
    const eligible = new Map(kept.flatMap(({ cues }) => cues.filter((cue) => !cue.partial).map((cue) => [cue.id, cue])))
    const approved = review.success && review.data.verdict === 'keep' && review.data.score >= 72 &&
      Object.values(review.data.checks).every(Boolean) && review.data.changes.length === 0 &&
      review.data.evidence.length > 0 && review.data.evidence.every((ref) => get(ref, eligible))
    trace?.('审稿', { title: proposal.title, attempt: attempt + 1, review: review.success ? review.data : '输出结构无效',
      approved, segments, kept, visual: !!image })
    if (approved && review.success)
      return [{ title: proposal.title, reason: review.data.reason.match(/[^。！？]+[。！？]?/g)?.slice(0, 2).join('').trim() ?? review.data.reason,
        tags: proposal.tags, score: review.data.score,
        startMs: segments[0].startMs, endMs: segments.at(-1)!.endMs, segments }]
    if (!review.success) {
      previous = { title: proposal.title, segments: proposal.segments }
      feedback = '独立审稿输出无法核验。若切点已满足开头、回收和标题检查，请提交同一版以重审。'
      continue
    }
    if (review.data.verdict === 'reject') return []
    previous = { title: proposal.title, segments: proposal.segments }
    feedback = [review.data.reason, ...review.data.changes].join('\n')
    trace?.('返工', { title: proposal.title, reason: feedback })
  }
  return []
}
