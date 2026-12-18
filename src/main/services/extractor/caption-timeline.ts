import type { Line, TimedWord } from '../asr/subtitles'
import type { Segment } from '../../../shared/ipc/clips'
import { exportSubtitleText, subtitleUnits } from './subtitle-boundary'

export type Caption = Line & { edited?: boolean; breakAfter?: string[] }
export type CaptionPart = { span: Segment; cues: Caption[]; heard: Line[]; offset: number }
export const captionWidth = (text: string) => [...text].reduce((n, char) =>
  n + (/[A-ZMW@%]/.test(char) ? .79 : /[\x20-\x7e]/.test(char) ? .61 : 1.03), 0)

export function captionWindows(part: Segment) {
  const windows: { span: Segment; read: Segment }[] = []
  for (let startMs = part.startMs; startMs < part.endMs; startMs += 16_000) {
    const endMs = Math.min(part.endMs, startMs + 16_000)
    windows.push({ span: { startMs, endMs },
      read: { startMs: Math.max(part.startMs, startMs - 650), endMs: Math.min(part.endMs, endMs + 650) } })
  }
  return windows
}

// 靠真实词时标定位。原句未被可靠匹配的字并入相邻词，禁止为它们均摊时间。
function locate(text: string, heard: TimedWord[]) {
  const source = subtitleUnits(text)
  let transcription = ''
  const owners: TimedWord[] = []
  for (const [i, word] of heard.entries()) {
    if (i && word.startMs - heard[i - 1].endMs >= 180) {
      transcription += ' '
      owners.push(word)
    }
    transcription += word.text
    for (let j = 0; j < word.text.length; j++) owners.push(word)
  }
  const observed = subtitleUnits(transcription).map(({ key, start, end }) => {
    const first = owners[start], last = owners[end - 1]
    return { key, word: first === last ? first : { ...first, endMs: last.endMs } }
  })
  if (!source.length || !observed.length || source.length * observed.length > 90_000) return []
  const anchor = (tail: boolean) => {
    for (let size = Math.min(source.length, 10); size >= Math.min(source.length, 4); size--) {
      const text = tail ? source.slice(-size) : source.slice(0, size)
      const matches = observed.flatMap((_, i) => i + size <= observed.length &&
        text.every(({ key }, j) => key === observed[i + j].key) ? [{ from: i, to: i + size, size }] : [])
      if (matches.length === 1) return matches[0]
    }
    return undefined
  }
  const first = anchor(false), last = anchor(true)
  const audio = observed.slice(first?.from ?? 0, last?.to)
  if (!audio.length) return []
  const scores = [Array<number>(audio.length + 1).fill(0)]
  for (const [i, unit] of source.entries()) {
    const above = scores[i], row = [i + 1]
    for (const [j, token] of audio.entries())
      row.push(Math.min(row[j] + .74, above[j + 1] + 1, above[j] + (unit.key === token.key ? 0 : 1.2)))
    scores.push(row)
  }
  let i = source.length
  const final = scores[i]
  let j = last ? audio.length : final.indexOf(Math.min(...final))
  const words: (TimedWord | undefined)[] = Array(i).fill(undefined)
  let matched = 0
  while (i && j) {
    const same = source[i - 1].key === audio[j - 1].key
    if (Math.abs(scores[i][j] - (scores[i - 1][j - 1] + (same ? 0 : 1.2))) < .001) {
      if (same) { words[i - 1] = audio[j - 1].word; matched++ }
      i--; j--
    } else if (Math.abs(scores[i][j] - (scores[i][j - 1] + .74)) < .001) j--
    else i--
  }
  if (first) for (let k = 0; k < first.size; k++) words[k] = observed[first.from + k].word
  if (last) for (let k = 0; k < last.size; k++) words[source.length - last.size + k] = observed[last.from + k].word
  return matched >= Math.max(2, Math.ceil(source.length * .52)) ? words : []
}

const punctuation = /[。！？!?；;]/u
const punctuationOrPause = /[，、,:：。！？!?；;]/u
const fill = /^[嗯呃额唔啊诶哦哎欸]+[，。、！？…!?\s]*$/u
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

export function cleanCaptionSpeech(parts: CaptionPart[]) {
  const restart = /([0-9]+(?:\.[0-9]+)?)(改到|改成|改|调到|调成|调)([0-9]+(?:\.[0-9]+)?)(变成了?|成了)(\1)(变成了?|成了)([0-9]+(?:\.[0-9]+)?)/gu
  for (const { cues, heard } of parts) for (const cue of cues) {
    if (cue.edited) continue
    for (const fragment of heard) {
      const hesitation = fragment.text.trim().match(/^([0-9零一二三四五六七八九十]{1,2}[\s，、]*[呃嗯额唔]+)[\s，、。！？…]*$/u)?.[1]
      const at = hesitation ? cue.text.indexOf(hesitation) : -1
      if (hesitation && at >= 0 && fragment.endMs - fragment.startMs <= 1100 && fragment.startMs >= cue.startMs &&
        fragment.endMs < cue.endMs && at === cue.text.lastIndexOf(hesitation) &&
        /^[，、\s]*[0-9零一二三四五六七八九十]/u.test(cue.text.slice(at + hesitation.length)))
        cue.text = cue.text.replace(hesitation, '，').replace(/[，,]{2,}/gu, '，')
    }
    cue.text = cue.text.replace(restart, (matched, start, edit, wanted, _said, _repeat, actual, value, pos: number, sentence: string) => {
      const next = sentence[pos + matched.length] ?? ''
      const separator = /\p{Script=Han}/u.test(next) && !/[元秒分时年月日号岁倍个层级帧]/u.test(next) ? '，' : ''
      return start + edit + wanted + '，' + actual + value + separator
    })
  }
}
function canBreak(text: string, index: number) {
  const previous = text[index - 1] ?? '', next = text[index] ?? ''
  return !(/[的了着过吗呢吧]$/u.test(next)) && !(/(?:改成|变成|调整|如果|或者)$/u.test(text.slice(0, index))) &&
    !(/[\w.%+\-]/.test(previous) && /[\w.%+\-]/.test(next)) &&
    !(/[\d零〇一二两三四五六七八九十百千]/u.test(previous) && /[%％元秒分小时年月日号岁倍个层级帧]/u.test(next))
}

function splitCue(cue: Caption, heard: Line[]): Line[] {
  const text = cue.text
  const audio = heard.flatMap((line) => line.words ?? []).filter((word) =>
    word.startMs < cue.endMs + 380 && word.endMs > cue.startMs - 380)
  const atoms = subtitleUnits(text), words = locate(text, audio)
  if (!words.length) return [cue]
  const joints = new Set([...segmenter.segment(text)].map(({ index }) => index))
  const boundaries: { to: number; startMs: number; endMs: number; value: number }[] = []
  let previous: TimedWord | undefined, previousIndex = -1
  for (const [index, word] of words.entries()) {
    if (!word || word === previous) continue
    if (previous && previousIndex === index - 1) {
      const between = text.slice(atoms[index - 1].end, atoms[index].start)
      const pause = word.startMs - previous.endMs
      if (joints.has(atoms[index].start) && canBreak(text, atoms[index].start)) boundaries.push({
        to: atoms[index].start, startMs: word.startMs, endMs: previous.endMs,
        value: pause >= 480 ? 10 : punctuation.test(between) ? 8 : punctuationOrPause.test(between) ? 6 :
          cue.breakAfter?.some((phrase) => text.slice(0, atoms[index].start).trimEnd().endsWith(phrase)) ? 6 : pause >= 200 ? 5 : pause >= 85 ? 2 : 0,
      })
    }
    previous = word
    previousIndex = index
  }
  for (const [i, line] of heard.entries()) {
    const prior = heard[i - 1]
    if (!prior || !line.words?.length || line.startMs <= cue.startMs + 500 || line.startMs >= cue.endMs - 450 ||
      line.startMs - prior.endMs < 330) continue
    const prefix = subtitleUnits(line.text).slice(0, 10)
    for (let length = prefix.length; length >= 4; length--) {
      const positions = atoms.flatMap((_, j) => j && prefix.slice(0, length).every(({ key }, k) =>
        atoms[j + k]?.key === key) ? [j] : [])
      if (positions.length !== 1) continue
      const index = positions[0], to = atoms[index].start
      const preceding = words.slice(0, index).findLast((word) => word && word.endMs <= line.startMs - 300)
      if (preceding && joints.has(to) && canBreak(text, to)) {
        const duplicate = boundaries.findIndex((item) => item.to === to)
        if (duplicate >= 0) boundaries.splice(duplicate, 1)
        boundaries.push({ to, startMs: line.startMs, endMs: preceding.endMs, value: 12 })
      }
      break
    }
  }
  boundaries.sort((a, b) => a.to - b.to)
  const first = words.find((word) => word)!
  const last = words.findLast((word) => word)!
  const result: Line[] = []
  let from = 0, startMs = Math.max(cue.startMs, first.startMs)
  while (from < text.length) {
    const rest = captionWidth(text.slice(from))
    const candidates = boundaries.filter((item) => item.to > from && (item.endMs - startMs >= 550 || item.value >= 10) &&
      captionWidth(text.slice(item.to)) >= 4)
    const options = candidates.map((item) => ({ ...item, width: captionWidth(text.slice(from, item.to)) }))
      .filter((item) => item.width <= 19 && (item.width >= 7 || item.value >= 6))
    const best = options.sort((a, b) => b.value - a.value || Math.abs(a.width - 14) - Math.abs(b.width - 14))[0]
    const edge = best && (best.value >= 10 || rest > 19 || best.value >= 6 && rest > 16 || last.endMs - startMs > 4600) ? best :
      rest > 25 ? candidates.find((item) => captionWidth(text.slice(from, item.to)) >= 13) : undefined
    const endMs = Math.min(cue.endMs, edge ? Math.min(edge.startMs, edge.endMs + 115) : last.endMs + 260)
    result.push({ startMs, endMs, text: exportSubtitleText(text.slice(from, edge?.to)) })
    if (!edge) break
    from = edge.to
    startMs = Math.max(startMs, edge.startMs)
  }
  return result.filter((line) => line.endMs > line.startMs && line.text)
}

export function captionTimeline(parts: CaptionPart[]) {
  return parts.flatMap(({ span, cues, heard, offset }) => {
    const lines = cues.flatMap((cue) => {
      if (!cue.edited && fill.test(cue.text.trim()) && cue.endMs - cue.startMs < 950) return []
      return splitCue(cue, heard.filter((row) => row.startMs < cue.endMs + 380 && row.endMs > cue.startMs - 380))
    })
    const result: Line[] = []
    for (const [i, line] of lines.entries()) {
      const previous = result.at(-1)
      const brief = (row: Line) => (row.endMs - row.startMs < 660 || captionWidth(row.text) < 4) && captionWidth(row.text) < 7
      if (previous && (brief(line) || brief(previous)) && line.startMs - previous.endMs <= 550 &&
        captionWidth(previous.text + line.text) <= 23) {
        const separator = /[A-Za-z0-9]$/.test(previous.text) && /^[A-Za-z0-9]/.test(line.text) ? ' ' :
          punctuationOrPause.test(previous.text.at(-1) ?? '') ? '' : '，'
        previous.text += separator + line.text
        previous.endMs = line.endMs
      } else if (line.startMs < line.endMs) {
        const next = lines[i + 1]
        if (next && line.endMs > next.startMs) line.endMs = Math.max(line.startMs, next.startMs)
        result.push({ ...line })
      }
    }
    return result.map((line) => ({ startMs: Math.max(line.startMs, span.startMs) - span.startMs + offset,
      endMs: Math.min(line.endMs, span.endMs) - span.startMs + offset, text: line.text }))
      .filter((line) => line.endMs > line.startMs)
  })
}
