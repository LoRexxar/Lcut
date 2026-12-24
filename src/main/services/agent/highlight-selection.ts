import { z } from 'zod'
import { segmentsOf } from '../../../shared/ipc/clips'
import type { highlightSchema } from '../../../shared/ipc/agent'
import type { Span } from './highlight-analysis'
import type { Evidence, HighlightTrace } from './highlight-editor'
import { checked, formatIssuePaths, HighlightStageError, type Ask } from './highlight-run'

type Finding = z.infer<typeof highlightSchema>
type Window = { summary: string; window: Span; highlights: Finding[] }
export type SelectionAnchor = { cue: number; quote: string }
type Clue = { id: number; title: string; reason: string; seeds: Finding[]; links?: SelectionAnchor[] }

const linkItem = z.object({
  id: z.coerce.number().int().positive(),
  cue: z.coerce.number().int().positive(),
  quote: z.string().trim().min(2),
})
const event = z.object({
  ids: z.array(z.coerce.number().int().positive()).min(1).max(16),
  title: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  links: z.array(z.unknown()).max(16).default([]).transform((items) =>
    items.flatMap((item) => {
      const parsed = linkItem.safeParse(item)
      return parsed.success ? [parsed.data] : []
    })),
})
const electionEnvelope = z.object({
  summary: z.string().trim().min(1).max(12000),
  events: z.array(z.unknown()).max(40),
})
const prompt = `选题会。先按原片顺序关联线索，再决定送剪和排序。初选线索不含评分。把同一具体事件的起因、冲突、后来新增的解释、结果或悬念合在一组，即使中间有人插话或后续单独不精彩。线索可能互相重复，也可能把猜测写成事实，暂保留疑问语气，由后续剪辑核对原句。同一窗、同一游戏或同一职业不构成关联。逐个核对 snippets 原句，证明说的是同一人、对象或具体事件。新信息可以是追加解释、时间后来出现的疑虑或回应，禁止把同一个副本里互不相关的事拼成一条。复述同一句观点不能作为第二个故事或新的回收。索引用于发现未单独列为线索的探索方向。
把最值得核实的事件按优先级列出，优先有可指明的意外、完整前情和新增后续的不同题材，拒绝靠游戏名聚类或反复推荐同一口播。不确定的弱后续保留同组以待核实，组名概括题材，不编造结果。最多选 5 组，可以为零。每组包含所有相关数字编号，每个编号最多用于一组。summary 不超过 350 字，每组 reason 不超过 140 字。只给 JSON {"summary":"按原片顺序简述各窗内容","events":[{"ids":[1,4],"title":"待核实的事件","reason":"应保留的前情和新增回收","links":[{"id":1,"cue":123,"quote":"第一条线索的真实原句"},{"id":4,"cue":246,"quote":"第二条线索新增的原句"}]}]}。多编号组的每个编号都要用 snippets 中的对应编号和不同原话支持。单编号组填空数组。`

const tailLink = z.object({
  group: z.coerce.number().int().positive(),
  leadCue: z.coerce.number().int().positive(),
  leadQuote: z.string().trim().min(2),
  hint: z.coerce.number().int().positive(),
  cue: z.coerce.number().int().positive(),
  quote: z.string().trim().min(2),
})
const tailReview = z.object({ links: z.array(tailLink).max(5) })
const tailPrompt = `复核尚未分组的晚近线索。逐个查看 hints，找是否确实补足 groups 中某件特定事件的后续、回应或解释。不要因同一节目、游戏、角色、常见词或重复说法就连接。标题和理由是待核实假设。仅使用双方 snippets 里的原句，核对是否对同一具体行为或对象增加了新信息。若后续是一种疑问或担忧，原意照留。无法核实就留下空数组。每组最多补一个。仅返回 JSON {"links":[{"group":1,"leadCue":123,"leadQuote":"组内表明具体话题的原句","hint":7,"cue":456,"quote":"后来增加信息的原句"}]}。`
const normalized = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const phrases = (text: string) => {
  const norm = normalized(text)
  return new Set(Array.from({ length: Math.max(0, norm.length - 1) }, (_, i) =>
    [norm.slice(i, i + 2), ...(i + 3 <= norm.length ? [norm.slice(i, i + 3)] : [])]).flat())
}

function uncoveredLinks(windows: Window[], lines: Evidence[], chosen: Clue[], trace?: HighlightTrace): Clue[] {
  const used = new Set(chosen.flatMap((clue) => clue.seeds))
  const pending = windows.flatMap((part) => part.highlights).filter((seed) => !used.has(seed))
    .sort((a, b) => a.startMs - b.startMs)
  if (pending.length < 2) return []
  const counts = new Map<string, number>()
  for (const line of lines) for (const phrase of phrases(line.text)) counts.set(phrase, (counts.get(phrase) ?? 0) + 1)
  const clues = pending.map((seed) => {
    const quoted = new Set<string>()
    const keywords = phrases(seed.title + ' ' + seed.reason)
    for (const line of lines) {
      if (line.startMs > seed.endMs + 20_000) break
      if (line.endMs < seed.startMs - 20_000) continue
      for (const term of phrases(line.text)) if (keywords.has(term)) quoted.add(term)
    }
    return { seed, quoted }
  })
  const pairs: { early: Finding; late: Finding; shared: string[]; strength: number }[] = []
  for (let i = 0; i < clues.length; i++) {
    const { seed: early, quoted } = clues[i]
    for (let j = i + 1; j < clues.length; j++) {
      const { seed: late, quoted: next } = clues[j]
      const gap = late.startMs - early.endMs
      if (gap > 420_000) break
      if (gap < 35_000) continue
      const shared = [...quoted].filter((term) => next.has(term) && (counts.get(term) ?? Infinity) <= 14)
      const strength = shared.reduce((sum, term) => sum + 1 / (counts.get(term) ?? 1), 0)
      if (strength >= .15 && (shared.some((term) => term.length >= 3) || shared.length >= 2))
        pairs.push({ early, late, shared, strength: strength * (1 + Math.min(gap / 240_000, 1)) })
    }
  }
  const supplemental: Clue[] = []
  for (const { early, late, shared } of pairs.sort((a, b) => b.strength - a.strength)) {
    if (used.has(early) || used.has(late)) continue
    supplemental.push({ id: -supplemental.length - 1, title: early.title, reason: '待核对沿时间出现的共同原词「' +
      shared.join('、') + '」。确认后续是否真属同一事件，并保留其中新增信息。', seeds: [early, late] })
    trace?.('补审关联', { early: early.title, late: late.title, shared })
    used.add(early)
    used.add(late)
    if (supplemental.length === 2) break
  }
  return supplemental
}

function partitionBatches<T extends { clues: Clue[] }>(items: T[], maxWindows = 3, maxClues = 10) {
  const batches: T[][] = []
  let current: T[] = []
  let count = 0
  for (const item of items) {
    if (current.length && (current.length >= maxWindows || count + item.clues.length > maxClues)) {
      batches.push(current)
      current = []
      count = 0
    }
    current.push(item)
    count += item.clues.length
  }
  if (current.length) batches.push(current)
  return batches
}

export async function selectHighlights(windows: Window[], lines: Evidence[], ask: Ask, trace?: HighlightTrace) {
  if (windows.every((part) => !part.highlights.length))
    return { summary: windows.map((part) => part.summary).join('\n').slice(0, 12000), shortlist: [] }
  let id = 0
  let level: { index: { window: Span; summary: string }[]; clues: Clue[] }[] = windows.map((part) => ({
    index: [{ window: part.window, summary: part.summary.slice(0, 260) }],
    clues: part.highlights.map((seed) => ({ id: ++id, title: seed.title, reason: seed.reason, seeds: [seed] })),
  }))
  const order = (clue: Clue) => Math.min(...clue.seeds.map((seed) => seed.startMs))
  const describe = ({ id, title, reason, seeds }: Clue, margin = 0) => {
    const spans = seeds.flatMap(segmentsOf)
    const covered = lines.filter((line) => spans.some((span) => line.endMs > span.startMs - margin && line.startMs < span.endMs + margin))
    const terms = phrases(title + reason)
    const best = covered.map((line) => ({ line, rank: [...terms].filter((term) => normalized(line.text).includes(term)).length }))
      .sort((a, b) => b.rank - a.rank).slice(0, 2).map(({ line }) => line)
    const samples = [...new Map([...covered.slice(0, 1), ...best,
      ...covered.slice(-1)].map((line) => [line.id, line])).values()].sort((a, b) => a.startMs - b.startMs).slice(0, 4)
    return { id, title, reason: reason.slice(0, 180), snippets: samples.map((line) => ({
      cue: line.id, atMs: line.startMs, text: line.text.slice(0, 100),
    })) }
  }
  const original = level.flatMap(({ clues }) => clues)
  do {
    const next: typeof level = []
    for (const batch of partitionBatches(level)) {
      const clues = batch.flatMap((part) => part.clues).sort((a, b) => order(a) - order(b))
      const index = batch.flatMap((part) => part.index)
      const byId = new Map(clues.map((clue) => [clue.id, clue]))
      const validIds = [...byId.keys()]
      const input = { clues: clues.map((clue) => describe(clue)), index }
      const snippets = new Map(input.clues.map((clue) => [clue.id, clue.snippets]))
      const phase = '选题归并'
      const parseBatch = (raw: unknown) => {
        const envelope = electionEnvelope.safeParse(raw)
        if (!envelope.success) {
          const fieldPath = formatIssuePaths(envelope.error.issues)
          throw new HighlightStageError(phase, '响应格式无效', undefined, {
            code: 'schema_error',
            fieldPath,
            retryHint: `上一轮字段 ${fieldPath} 无效。必须返回 {"summary":"中文摘要","events":[...]}，且可用线索编号为：${validIds.join(', ')}。`,
          })
        }
        const validEvents: z.infer<typeof event>[] = []
        let firstInvalid: { code: 'schema_error' | 'invalid_reference'; fieldPath: string } | undefined
        for (const [idx, rawEvent] of envelope.data.events.entries()) {
          const parsed = event.safeParse(rawEvent)
          if (!parsed.success) {
            const subPath = formatIssuePaths(parsed.error.issues)
            firstInvalid ??= { code: 'schema_error', fieldPath: `events.${idx}.${subPath === '$' ? '' : subPath}`.replace(/\.$/, '') }
            continue
          }
          const badIds = parsed.data.ids.filter((key) => !byId.has(key))
          if (badIds.length) {
            firstInvalid ??= { code: 'invalid_reference', fieldPath: `events.${idx}.ids` }
            continue
          }
          validEvents.push(parsed.data)
        }
        if (envelope.data.events.length > 0 && validEvents.length === 0) {
          const issue = firstInvalid ?? { code: 'invalid_reference' as const, fieldPath: 'events.0.ids' }
          throw new HighlightStageError(phase, '选题编号无效', undefined, {
            code: issue.code,
            fieldPath: issue.fieldPath,
            retryHint: `上一轮所有选题项均未通过校验（${issue.fieldPath}）。每组 ids 必须全部取自输入 clues 的编号：${validIds.join(', ')}。请修正并仅返回单个 JSON 对象。`,
          })
        }
        if (firstInvalid && validEvents.length > 0) {
          trace?.('选题局部保留', { kept: validEvents.length, total: envelope.data.events.length, fieldPath: firstInvalid.fieldPath })
        }
        return { summary: envelope.data.summary, events: validEvents }
      }
      const rawSelected = await ask(prompt, input, undefined, undefined, { phase, parse: parseBatch })
      const selected = parseBatch(rawSelected)
      const used = new Set<number>()
      const linked = selected.events.flatMap((finding): Clue[] => {
        const { ids, title, reason, links = [] } = finding
        const unique = [...new Set(ids)]
        const members = unique.map((entry) => byId.get(entry))
        if (!members.every((entry) => entry && !used.has(entry.id))) return []
        const sources = new Map(links.flatMap((link) => {
          const quote = normalized(link.quote)
          return quote.length >= 2 && snippets.get(link.id)?.some((line) => line.cue === link.cue && normalized(line.text).includes(quote))
            ? [[link.id, { cue: link.cue, quote }] as const] : []
        }))
        const evidence = unique.flatMap((entry) => { const source = sources.get(entry); return source ? [source] : [] })
        if (unique.length > 1 && (new Set(evidence.map((source) => source.cue)).size < unique.length ||
          new Set(evidence.map((source) => source.quote)).size < unique.length)) {
          trace?.('关联缺少原句', { ids: unique, title })
          used.add(unique[0])
          return [members[0]!]
        }
        for (const entry of unique) used.add(entry)
        return [{ id: ++id, title: title.slice(0, 160), reason: reason.slice(0, 1500),
          seeds: members.flatMap((entry) => entry!.seeds), links: [...members.flatMap((entry) => entry!.links ?? []), ...evidence].slice(0, 16) }]
      }).slice(0, 5)
      if (selected.events.length && !linked.length)
        throw new HighlightStageError(phase, '选题会没有可验证的线索编号', undefined, { code: 'invalid_reference', fieldPath: 'events' })
      next.push({ index: [{ window: { startMs: index[0].window.startMs,
        endMs: Math.max(...index.map(({ window }) => window.endMs)) }, summary: selected.summary.slice(0, 12000) }], clues: linked })
    }
    level = next
  } while (level.length > 1)
  const elected = level[0].clues
  const electedSeeds = new Set(elected.flatMap(({ seeds }) => seeds))
  const eligibleTail = (group: Clue, clue: Clue) => {
    const gap = order(clue) - Math.max(...group.seeds.map(({ endMs }) => endMs))
    return gap >= 20_000 && gap <= 420_000
  }
  const hints = original.filter((clue) => !electedSeeds.has(clue.seeds[0]) && elected.some((group) => eligibleTail(group, clue))).slice(0, 20)
  if (hints.length) {
    const input = { groups: elected.map((clue) => describe(clue, 6000)), hints: hints.map((clue) => describe(clue, 16_000)) }
    const phase = '续段复核'
    const groupIds = elected.map((c) => c.id).join(', ')
    const hintIds = hints.map((c) => c.id).join(', ')
    const result = tailReview.safeParse(await ask(tailPrompt, input, undefined, undefined, checked(tailReview, phase, undefined, {
      hint: () => `请返回 {"links":[...]}，其中 group 取自 [${groupIds}]，hint 取自 [${hintIds}]，leadCue/cue 取自对应 snippets 的 cue 编号。无法核实请返回 {"links":[]}。`,
    })))
    if (!result.success) throw new HighlightStageError(phase, '响应格式无效', undefined, { code: 'schema_error', fieldPath: 'links' })
    const used = new Set<number>()
    for (const link of result.success ? result.data.links : []) {
      const group = elected.find(({ id }) => id === link.group)
      const hint = hints.find(({ id }) => id === link.hint)
      const leadQuote = normalized(link.leadQuote), quote = normalized(link.quote)
      const grounded = (item: typeof input.groups[number] | undefined, cue: number, text: string) =>
        text.length >= 2 && item?.snippets.some((row) => row.cue === cue && normalized(row.text).includes(text))
      if (!group || !hint || !eligibleTail(group, hint) || used.has(group.id) || electedSeeds.has(hint.seeds[0]) ||
        link.leadCue === link.cue || leadQuote.includes(quote) || quote.includes(leadQuote) ||
        !grounded(input.groups.find(({ id }) => id === group.id), link.leadCue, leadQuote) ||
        !grounded(input.hints.find(({ id }) => id === hint.id), link.cue, quote)) continue
      group.seeds = [...group.seeds, ...hint.seeds]
      group.links = [...(group.links ?? []), { cue: link.cue, quote }]
      electedSeeds.add(hint.seeds[0])
      used.add(group.id)
      trace?.('复核续段', { group: group.title, hint: hint.title, leadCue: link.leadCue, cue: link.cue, quote })
    }
  }
  const supplemental = elected.length ? uncoveredLinks(windows, lines, elected, trace) : []
  return { summary: level[0].index[0].summary, shortlist: [...elected, ...supplemental].map(({ title, reason, seeds: all, links }) => {
    const ordered = [...all].sort((a, b) => a.startMs - b.startMs)
    const seeds = ordered.length <= 8 ? ordered : Array.from({ length: 8 }, (_, i) => ordered[Math.round(i * (ordered.length - 1) / 7)])
    const ranges = seeds.flatMap(segmentsOf).sort((a, b) => a.startMs - b.startMs)
    const segments: Span[] = []
    for (const range of ranges) {
      const previous = segments.at(-1)
      if (previous && range.startMs <= previous.endMs) previous.endMs = Math.max(previous.endMs, range.endMs)
      else segments.push({ ...range })
    }
    return { links: links ?? [], candidate: { ...seeds[0], title, reason, segments,
      startMs: segments[0].startMs, endMs: segments.at(-1)!.endMs }, seeds }
  }) }
}
