import type { ExtractInput, Segment } from '../../../shared/ipc/clips'
import type { Line } from '../asr/subtitles'
import { captionWidth } from './caption-timeline'
import type { MusicMood } from './caption-review'
import type { Arrangement } from './music-library'

export const soundtracks = {
  comic: { title: 'Kiddie Thief · 喜剧反差', file: 'kiddie-thief.ogg', artist: 'John Bartmann',
    page: 'https://freemusicarchive.org/music/John_Bartmann/hide-and-sneak/kiddie-thief/', license: 'CC0 1.0' },
  suspense: { title: 'Sneaky Detective · 低音悬念', file: 'sneaky-detective.ogg', artist: 'John Bartmann',
    page: 'https://freemusicarchive.org/music/John_Bartmann/hide-and-sneak/sneaky-detective/', license: 'CC0 1.0' },
  jazzy: { title: 'Jazzy Detective · 轻松吐槽', file: 'jazzy-detective.ogg', artist: 'John Bartmann',
    page: 'https://freemusicarchive.org/music/John_Bartmann/Royalty-Free_Soundtrack_Music_Album_Two/jazzy-detective/', license: 'CC0 1.0' },
  action: { title: 'Last Light Charge · 紧张推进', file: 'last-light-charge.ogg', artist: 'WSOS Live Studio',
    page: 'https://wsos.app/media/music/LICENSES.json', license: 'CC0 1.0' },
} satisfies Record<MusicMood, { title: string; file: string; artist: string; page: string; license: string }>
export type MusicMoment = { mood: MusicMood; startMs: number; endMs: number }
export type MusicMix = Omit<NonNullable<ExtractInput['music']>, 'track'> &
  { path?: string; moment?: MusicMoment; arrangement?: Arrangement; trackMs?: number; fadeInMs?: number; fadeOutMs?: number }

export function pickMoment(lines: Line[], parts: Segment[], duration: number): MusicMoment {
  const candidates = lines.map((line, i) => ({ line, score:
    2 * Number(/[。！？?!]$/u.test(line.text)) + Math.min(1.2, ((lines[i + 1]?.startMs ?? duration) - line.endMs) / 650) -
    Math.abs(line.startMs / duration - .8) * 7 - Number(line.text.length < 5),
  })).filter(({ line }) => line.startMs > duration * .37 && line.endMs < duration + 1)
  const hit = candidates.sort((a, b) => b.score - a.score)[0]?.line
  const fallback = parts.length > 1 && parts.at(-1)!.endMs - parts.at(-1)!.startMs < duration * .48 ?
    duration - (parts.at(-1)!.endMs - parts.at(-1)!.startMs) : duration * .77
  const questions = lines.filter((line) => /[？?]/u.test(line.text)).length
  const remarks = lines.filter((line) => /[！!]/u.test(line.text)).length
  const mood = remarks >= 3 ? 'action' : questions >= 2 && hit ? 'comic' : lines.length > 1 ? 'jazzy' : 'suspense'
  return { mood, startMs: hit?.startMs ?? fallback, endMs: hit?.endMs ?? Math.min(duration, fallback + 1100) }
}

const assTime = (ms: number) => {
  const cs = Math.round(ms / 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return Math.floor(cs / 360000) + ':' + pad(Math.floor(cs / 6000) % 60) + ':' +
    pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100)
}

const captionWords = new Intl.Segmenter('zh', { granularity: 'word' })
const captionGlyphs = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const closingMarks = /^[，。！？、；：,.!?;:）》】〕」』〉”’…％%]/u
const openingMarks = /[（(《【〔「『〈“‘]$/u

export function layoutCaption(text: string, budget: number) {
  text = text.trim()
  if (captionWidth(text) <= budget) return text
  const glyphs = [...captionGlyphs.segment(text)]
  const edges = glyphs.map(({ index }) => index).concat(text.length)
  const widths = [0]
  for (const { segment } of glyphs) widths.push(widths.at(-1)! + captionWidth(segment))
  const wordEnds = new Set([...captionWords.segment(text)].map(({ index }) => index))
  const locked = new Set<number>()
  for (const { 0: term, index } of text.matchAll(/\p{Script=Han}?[A-Z][A-Z0-9]{0,4}(?![A-Za-z0-9])|[A-Za-z０-９0-9]+(?:[.．+-][A-Za-z０-９0-9]+)*[%％]?/gu)) {
    if (captionWidth(term) > budget && !/[0-9０-９][.．][0-9０-９]/u.test(term)) continue
    for (let i = index + 1; i < index + term.length; i++) locked.add(i)
  }
  const last = glyphs.length
  const legal = edges.map((edge, i) => i === last || !locked.has(edge) &&
    !closingMarks.test(text.slice(edge).trimStart()) && !openingMarks.test(text.slice(0, edge).trimEnd()))
  const best: { next: number; rows: number; cost: number }[] = []
  best[last] = { next: last, rows: 0, cost: 0 }
  for (let from = last - 1; from >= 0; from--) {
    for (let to = from + 1; to <= last; to++) {
      if (!legal[to]) continue
      const width = widths[to] - widths[from]
      if (width > budget + .001 && best[from]) break
      const rows = best[to].rows + 1
      const cost = best[to].cost + width ** 2 + (to < last && !wordEnds.has(edges[to]) ? 24 : 0)
      if (!best[from] || rows < best[from].rows || rows === best[from].rows && cost < best[from].cost)
        best[from] = { next: to, rows, cost }
      if (width > budget + .001) break
    }
  }
  const rows: string[] = []
  for (let from = 0; from < last; from = best[from].next)
    rows.push(text.slice(edges[from], edges[best[from].next]).trim())
  return rows.filter(Boolean).join('\\N')
}

export function subtitleAss(cues: Line[], style: NonNullable<ExtractInput['burn']>, width = 1280, height = 720) {
  const playWidth = Math.max(260, Math.round(720 * width / height)), margin = Math.ceil(playWidth * .085)
  const font = playWidth >= 850 ? 40 : 36
  const budget = (playWidth - 2 * margin - 16) / font
  const border = style === 'box' ? '3,5' : '1,3'
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playWidth}
PlayResY: 720
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: 中文字幕,Microsoft YaHei,${font},&H00FFFFFF,&H00FFFFFF,&H48000000,&H70000000,-1,0,0,0,100,100,0,0,${border},0,2,${margin},${margin},52,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
  const events = cues.flatMap(({ startMs, endMs, text }) => {
    const safe = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replaceAll('\\', '＼').replaceAll('{', '｛').replaceAll('}', '｝').trim()
    if (!safe || endMs - startMs < 20) return []
    let size = font
    let layout = layoutCaption(safe, budget)
    const rowCount = () => layout.split('\\N').length
    if (rowCount() > 2) {
      size = Math.round(font * .86)
      layout = layoutCaption(safe, budget * font / size)
    }
    const widest = Math.max(...layout.split('\\N').map(captionWidth))
    if (widest > budget * font / size) {
      size = Math.max(1, Math.floor(budget * font / widest))
      layout = layoutCaption(safe, budget * font / size)
    }
    while (rowCount() * size * 1.25 > 530 && size > 1) {
      size = Math.max(1, Math.floor(size * .84))
      layout = layoutCaption(safe, budget * font / size)
    }
    return ['Dialogue: 0,' + assTime(startMs) + ',' + assTime(endMs) + ',中文字幕,,0,0,0,,' +
      (size === font ? '' : '{\\fs' + size + '}') + layout]
  })
  return header + events.join('\n') + '\n'
}

export function audioInputs(input: string[], parts: Segment[]) {
  return parts.flatMap((part) => ['-ss', String(part.startMs / 1000),
    '-t', String((part.endMs - part.startMs) / 1000 + .5), '-threads', '2', ...input])
}

export function audioConcat(parts: Segment[]) {
  const filters = parts.map((part, i) => `[${i}:a:0]atrim=duration=${(part.endMs - part.startMs) / 1000},asetpts=PTS-STARTPTS[a${i}]`)
  return [...filters, parts.map((_, i) => '[a' + i + ']').join('') + 'concat=n=' + parts.length + ':v=0:a=1[a]']
}

export function musicOffset(mix: MusicMix, offset: number) {
  const span = mix.trackMs ?? 0
  const start = (mix.arrangement?.sourceMs ?? 0) + offset * 1000 - (mix.arrangement?.enterMs ?? 0)
  return span ? ((start % span + span) % span) / 1000 : 0
}

export function musicFilters(track: number, seconds: number, mix: MusicMix, original: boolean, offset = 0, total = seconds) {
  const time = '(t+' + offset + ')'
  const fade = Math.min(1.1, total / 3)
  const bound = (value: string) => 'clip(' + value + ',0,1)'
  const edge = mix.fade ? `*min(${bound(time + '/' + fade)},${bound('(' + total + '-' + time + ')/' + fade)})` : ''
  let shape = ''
  if (mix.arrangement) {
    const { enterMs, endMs, dip, gain } = mix.arrangement
    const enter = enterMs / 1000, end = endMs / 1000
    const ramp = Math.min(mix.fade ? .72 : .035, (end - enter) / 3)
    const rampIn = mix.fadeInMs === undefined ? ramp : Math.max(.005, mix.fadeInMs / 1000)
    const rampOut = mix.fadeOutMs === undefined ? ramp : Math.max(.005, mix.fadeOutMs / 1000)
    shape = '*' + gain + '*min(' + bound('(' + time + '-' + enter + ')/' + rampIn) + ',' + bound('(' + end + '-' + time + ')/' + rampOut) + ')'
    if (dip) shape += '*(1-0.78*min(' + bound('(' + time + '-' + dip.startMs / 1000 + ')/0.22') + ',' +
      bound('(' + dip.endMs / 1000 + '-' + time + ')/0.22') + '))'
  } else if (mix.smart && mix.moment) {
    const hit = mix.moment.startMs / 1000, tail = Math.min(total, mix.moment.endMs / 1000)
    const before = mix.moment.mood === 'comic' ? .66 : .35
    const gain = mix.moment.mood === 'comic' ? .45 : .27
    shape = `*(0.53+0.16*${bound(time + '/' + Math.max(.8, hit))}-(0.50*${bound('(' + time + '-' + (hit - before) + ')/' + before)})+${gain}*${bound('(' + time + '-' + tail + ')/0.32')})`
  }
  const source = musicOffset(mix, offset), loop = (mix.trackMs ?? 0) / 1000
  if (loop > .35) {
    const phase = 'mod(t+' + source + ',' + loop + ')'
    shape += '*min(' + bound(phase + '/0.045') + ',' + bound('(' + loop + '-' + phase + ')/0.045') + ')'
  }
  const filters = [`[${track}:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=start=${source}:duration=${seconds},asetpts=PTS-STARTPTS,volume='${mix.volume}${edge}${shape}':eval=frame[${original ? 'music' : 'outa'}]`]
  if (original && mix.duck) {
    filters.push('[a]asplit[original][side]',
      '[music][side]sidechaincompress=threshold=0.043:ratio=4:attack=30:release=420[duck]',
      '[original][duck]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.98:level=0:latency=1[outa]')
  } else if (original) {
    filters.push('[a][music]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.98:level=0:latency=1[outa]')
  }
  return filters
}
