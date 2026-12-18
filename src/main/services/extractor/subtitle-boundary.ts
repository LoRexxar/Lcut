import type { Line } from '../asr/subtitles'
import type { Segment } from '../../../shared/ipc/clips'

const digits = '零一二三四五六七八九'
const digit = (char: string) => String(digits.indexOf(char === '〇' ? '零' : char === '两' ? '二' : char))
const numeric = /[零〇一二两三四五六七八九十百千]+(?:点[零〇一二两三四五六七八九]+)?|[\d０-９]+(?:[.．][\d０-９]+)?|[\p{L}\p{N}]/gu

function numberKey(value: string) {
  if (!/^[零〇一二两三四五六七八九十百千]/u.test(value)) return value.normalize('NFKC').toLowerCase()
  const [whole, fraction] = value.split('点')
  const scale: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
  let sum = 0, pending = ''
  for (const char of whole) {
    const unit = scale[char]
    if (!unit) pending += digit(char)
    else {
      sum += (pending ? Number(pending) : 1) * unit
      pending = ''
    }
  }
  const integer = sum ? String(sum + Number(pending)) : pending
  return fraction ? integer + '.' + [...fraction].map(digit).join('') : integer
}

export const subtitleUnits = (text: string) => [...text.matchAll(numeric)].map((match) => ({
  key: numberKey(match[0]), start: match.index, end: match.index + match[0].length,
}))
type Unit = ReturnType<typeof subtitleUnits>[number]

export function exportSubtitleText(text: string) {
  return text.trim().replace(/^[，,、；;：:\s]+/u, '')
    .replace(/([？?！!])[。]+/gu, '$1').replace(/。+([？?！!])/gu, '$1')
    .replace(/([。，、；,;])\1+/gu, '$1')
}

function boundary(source: Unit[], heard: Unit[], side: 'start' | 'end') {
  const longest = Math.min(14, source.length, heard.length)
  for (const mismatch of [0, 1]) {
    for (let length = longest; length >= (mismatch ? 8 : 4); length--) {
      const anchor = side === 'start' ? heard.slice(0, length) : heard.slice(-length)
      const matches: number[] = []
      for (let i = 0; i + length <= source.length; i++) {
        let differences = 0
        for (let j = 0; j < length && differences <= mismatch; j++) {
          if (source[i + j].key === anchor[j].key) continue
          // 数值不能当作能容忍的识别错字。
          differences += /^\d/u.test(source[i + j].key) || /^\d/u.test(anchor[j].key) ? 2 : 1
        }
        if (differences <= mismatch) matches.push(side === 'start' ? i : i + length)
      }
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) break
    }
  }
  return undefined
}

export function alignExportSubtitle(line: Line, span: Segment, recognized: Line[]): Line | undefined {
  const spoken = recognized.filter((row) => row.startMs < span.endMs && row.endMs > span.startMs && subtitleUnits(row.text).length)
  if (!spoken.length) return undefined
  // 只识别实际保留的声音，以识别文本找字界，再从现有字幕取字。
  const heard = subtitleUnits(spoken.map((row) => row.text).join(' ')), source = subtitleUnits(line.text)
  const first = span.startMs > line.startMs ? boundary(source, heard, 'start') : 0
  const last = span.endMs < line.endMs ? boundary(source, heard, 'end') : source.length
  if (first === undefined || last === undefined || first >= last) return undefined
  let text = exportSubtitleText(line.text.slice(first ? source[first].start : 0, source[last]?.start))
  if (last < source.length) {
    text = text.replace(/[，,、；;：:\s]+$/u, '')
    // 原句使用逗号或没有标点时，只补局部识别明确给出的问号或叹号。
    const mark = exportSubtitleText(spoken.at(-1)!.text).match(/[？?！!]+$/u)
    if (mark && /[\p{L}\p{N}]$/u.test(text)) text += mark[0]
  }
  return {
    startMs: Math.max(span.startMs, spoken[0].startMs),
    endMs: Math.min(span.endMs, spoken.at(-1)!.endMs),
    text,
  }
}
