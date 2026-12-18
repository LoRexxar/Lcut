import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

export async function modelEndpoint() {
  const calls: { model: string; tools: string[]; step: string }[] = []
  const summaries: { strategy: string; cueStarts: number[]; peakStarts: number[]; instruction: string;
    events: string[]; image?: string; times?: string[]; preferences?: { positive: string[]; negative: { title: string; reason: string }[] } }[] = []
  const server = createServer(async (req, res) => {
    const body: Buffer[] = []
    for await (const part of req) body.push(part)
    if (req.url?.endsWith('/audio/transcriptions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ text: '星河逆转' }))
      return
    }
    const { model, tools = [], messages } = JSON.parse(Buffer.concat(body).toString())
    const last = messages.findLastIndex((m: { role: string }) => m.role === 'user')
    const content = messages[last].content
    const prompt =
      typeof content === 'string' ? content : content.map((p: { text: string }) => p.text).join('')
    const names = tools.map((t: { function: { name: string } }) => t.function.name)
    const highlight = {
      title: '逆转',
      startMs: 100,
      endMs: 900,
      reason: '字幕记录了逆转',
      score: 91,
      tags: ['高光'],
    }
    let answer = '',
      name = '',
      args: unknown,
      step = ''
    if (prompt === '回复 OK。') {
      if (req.headers.authorization === 'Bearer expired-fixture-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Fixture key expired' } }))
        return
      }
      step = 'probe'
      answer = 'OK'
    } else if (model === 'test-audio') {
      const part = content.find((x: { type: string }) => x.type === 'input_audio')
      if (
        Buffer.from(part.input_audio.data, 'base64').toString('ascii', 0, 4) !== 'RIFF' ||
        !prompt.includes('星河')
      ) {
        res.writeHead(400)
        res.end()
        return
      }
      step = 'audio'
      answer = '星河逆转'
    } else if (!names.length && Array.isArray(JSON.parse(prompt.startsWith('{') ? prompt : '{}').lines)) {
      step = 'subtitle-review'
      answer = JSON.stringify({ edits: [], breaks: [] })
    } else if (!names.length && Array.isArray(JSON.parse(prompt.startsWith('{') ? prompt : '{}').clips)) {
      step = 'audience'
      const request = JSON.parse(prompt) as { clips: { clip: number; grid?: number;
        parts: { part: number; lines: { cue: number; text: string }[] }[] }[] }
      answer = JSON.stringify({ clips: request.clips.map(({ clip, parts, grid }) => {
        const last = parts.at(-1)!
        return { clip, action: 'keep', title: '逆转', reason: grid ? '计分条变色。' : '片内出现实际逆转。',
          proof: grid ? [{ frame: 9 }] : [{ part: last.part, cue: last.lines.at(-1)!.cue, quote: last.lines.at(-1)!.text }] }
      }) })
    } else if (!names.length && JSON.parse(prompt.startsWith('{') ? prompt : '{}').platforms) {
      const request = JSON.parse(prompt)
      step = 'publish'
      answer = JSON.stringify(
        request.platforms.map((p: { platform: string; name: string }) => ({
          platform: p.platform,
          title: p.name + ' · ' + request.title,
          description: '成片回顾',
          tags: ['回顾'],
          topics: ['星河杯'],
        })),
      )
    } else if (!names.length) {
      const data = JSON.parse(prompt)
      step = data.kept ? 'critic' : data.candidate ? 'editor' : data.topic && data.episodes ? 'outline' : data.cues ? 'recall' : data.clues ? 'selection' : 'summary'
      const image = Array.isArray(content) ? content.find((p: { type: string }) => p.type === 'image_url')?.image_url.url : undefined
      summaries.push({
        strategy: data.strategy,
        cueStarts: (data.cues ?? [...(data.kept ?? []).flatMap((part: { cues: unknown[] }) => part.cues), ...(data.omitted ?? [])])
          .map((c: { startMs: number }) => c.startMs),
        peakStarts: (data.audioPeaks ?? []).map((p: { startMs: number }) => p.startMs),
        instruction: messages[0].content,
        events: (data.cues ?? []).flatMap((c: { events?: string[] }) => c.events ?? []),
        image,
        times: data.frames?.times,
        preferences: data.preferenceMemory,
      })
      if (step === 'critic') {
        const plain = data.candidate.title === '例行陈述'
        const revise = data.candidate.title === '未核实的逆转'
        const cues = data.kept.flatMap((part: { cues: { id: number; text: string }[] }) => part.cues)
        const ref = (cue: { id: number; text: string }) => ({ id: cue.id, quote: cue.text })
        answer = JSON.stringify({ verdict: plain ? 'reject' : revise ? 'revise' : 'keep',
          score: plain ? 49 : 97, reason: plain ? '只是例行陈述。' : revise ? '标题需要忠实。' :
            '「跨窗逆转」回收了此前的绝境铺垫。' + (image ? '计分条变色。' : ''),
          checks: { opening: !plain, payoff: !plain, title: !revise, continuity: true },
          changes: revise ? ['改用字幕支持的标题'] : [],
          proof: { setup: ref(cues[0]), turn: ref(cues[0]), payoff: ref(cues.at(-1)) } })
      } else if (step === 'editor') {
        const segments = ((data.candidate.segments ?? [data.candidate]) as { startMs: number; endMs: number }[]).map((part) => {
          const cue = data.cues.find((line: { startMs: number; endMs: number }) =>
            line.startMs === part.startMs && line.endMs === part.endMs)
          const ref = { id: cue.id, quote: cue.text }
          return { from: ref, to: ref }
        })
        const title = data.hypothesis.title === '逆转' && data.cues.some((cue: { text: string }) => cue.text === '铺垫前的条件')
          && !data.feedback ? '未核实的逆转' : data.hypothesis.title
        answer = JSON.stringify({ action: 'edit', title, tags: ['赛事'], segments })
      } else if (step === 'outline') answer = '{}'
      else if (step === 'selection') answer = JSON.stringify({ summary: '全场逆转摘要',
        events: data.clues.map(({ id, title, reason }: { id: number; title: string; reason: string }) => ({ ids: [id], title, reason })) })
      else if (step === 'summary') answer = JSON.stringify({ summary: '全场逆转摘要' })
      else {
        const cues = data.cues as { startMs: number; endMs: number; text: string }[]
        const climax = cues.find((cue) => cue.text === '跨窗逆转')
        const setup = cues.find((cue) => cue.text === '绝境铺垫')
        const plain = cues.find((cue) => cue.text === '例行陈述')
        const ranged = (cue: typeof cues[number]) => ({ startMs: cue.startMs, endMs: cue.endMs })
        const highlights = [
          ...(climax && setup ? [{ ...highlight, segments: [ranged(setup), ranged(climax)] }, { title: '缺少时间的候选' }] : []),
          ...(plain ? [{ ...highlight, ...ranged(plain), title: plain.text, score: 89 }] : []),
        ]
        answer = JSON.stringify({ summary: '全场逆转摘要', highlights })
      }
    } else if (prompt === '停止测试') {
      step = 'abort'
    } else {
      const responses = messages.slice(last + 1).filter((m: { role: string }) => m.role === 'tool')
      const textResult = (m: { content: unknown }) =>
        typeof m.content === 'string'
          ? m.content
          : (m.content as { text: string }[]).map((c) => c.text).join('')
      const usingSkills = prompt.includes('高光工具验收')
      const verificationId = Number(/录像(\d+)/.exec(prompt)?.[1])
      const turns: [string, unknown][] = usingSkills
        ? [
            ['read_skill', { name: 'semantic-chapter-clipper' }],
            ['get_audio_peaks', { recordingId: verificationId }],
            ['read_transcript_window', { recordingId: verificationId, startMs: 1789000, endMs: 1798000 }],
          ]
        : prompt.includes('直控验收成片')
        ? [
            ['manage_files', { op: 'rename', recordingId: 1, title: 'AI 直控改名' }],
            ['extract_clips', { recordingId: 1, ranges: [{ title: 'AI 直控片段', startMs: 100, endMs: 950 }] }],
            ['create_publish_draft', { op: 'publish_draft', asset: Number(/成片(\d+)/.exec(prompt)?.[1]), targets: [
              { platform: 'douyin', account: null, copy: { title: '直控平台草稿', description: '回顾', tags: ['剪辑'], topics: ['星河杯'] }, delivery: { draftOnly: true, scheduledAt: Date.now() + 3600000 } },
              { platform: 'xiaohongshu', account: null, copy: { title: '直控平台草稿', description: '回顾', tags: ['剪辑'] } },
            ] }],
            ['scan_library', {}],
          ]
        : prompt.includes('直控删除验收')
          ? [['propose_batch_manage', { recordingIds: [1], action: { type: 'delete', mode: 'files' } }]]
        : prompt.includes('确认模式验收')
          ? [['manage_files', { op: 'rename', recordingId: 1, title: '已确认改名' }]]
        : prompt.includes('批量治理测试')
        ? [
            ['query_recordings', { limit: 60, sort: 'newest' }],
            [
              'propose_batch_manage',
              { recordingIds: [1], action: { type: 'metadata', category: 'AI 验收分类', addTags: ['赛事'] } },
            ],
          ]
        : prompt.includes('制定去重清理方案')
          ? (() => {
            const status = responses[0] && JSON.parse(textResult(responses[0]))
            const explicitId = Number(/directoryId=(\d+)/.exec(prompt)?.[1])
            const directory = status?.directories.find((dir: { id: number; name: string }) =>
              explicitId ? dir.id === explicitId : prompt.includes(dir.name))
            const scope = { groupId: directory?.groupId, directoryId: directory?.id, sameDirectoryOnly: true }
            const scan = responses[1] && JSON.parse(textResult(responses[1]))
            return [
              ['get_library_status', {}],
              ['scan_duplicates', { ...scope, kind: 'format_variant' }],
              ['propose_dedupe_cleanup', {
                ...scope,
                groups: scan?.groups.map((g: { copies: { id: number; format: string }[] }) => ({
                  kind: 'format_variant',
                  keepLocationId: g.copies.find((c) => c.format === 'mp4')?.id,
                  deleteLocationIds: g.copies.filter((c) => c.format === 'flv').map((c) => c.id),
                })),
              }],
            ]
          })()
        : prompt.includes('清理重复副本')
          ? [
              ['scan_duplicates', {}],
              [
                'propose_dedupe_cleanup',
                {
                  groups: responses.length
                    ? JSON.parse(textResult(responses[0])).groups
                        .filter((g: { kind: string }) => g.kind === 'exact')
                        .slice(0, 1)
                        .map((g: { copies: { id: number; kind: string }[] }) => {
                          const keep = g.copies.find((c) => c.kind !== 'zspace')!
                          return {
                            kind: 'exact',
                            keepLocationId: keep.id,
                            deleteLocationIds: g.copies.filter((c) => c.kind === 'zspace').map((c) => c.id),
                          }
                        })
                    : [],
                },
              ],
            ]
          : prompt.includes('仅检查删除建议')
            ? [['propose_batch_manage', { recordingIds: [1], action: { type: 'delete', mode: 'records' } }]]
            : prompt.includes('文案')
              ? [
                  [
                    'propose_publish_drafts',
                    {
                      recordingId: 1,
                      drafts: [
                        {
                          platform: 'bilibili',
                          title: '逆转时刻',
                          description: '一起回看这次逆转。',
                          tags: ['赛事'],
                        },
                      ],
                    },
                  ],
                ]
              : prompt.includes('拉取')
                ? [
                    ['get_library_status', { recordingId: 1 }],
                    ['propose_nas_pull', { recordingId: 1 }],
                  ]
                : [
                    ['search_subtitles', { query: '逆转', mode: 'keyword' }],
                    ['read_transcript_window', { recordingId: 1, startMs: 0, endMs: 1500 }],
                    ['save_highlights', { recordingId: 1, highlights: [highlight] }],
                    [
                      'propose_extract_clips',
                      {
                        recordingId: 1,
                        ranges: [{ title: '逆转', startMs: 100, endMs: 900 }],
                        subtitles: true,
                      },
                    ],
                  ]
      if (responses.length < turns.length) {
        ;[name, args] = turns[responses.length]
        name = 'lcut_' + name
        step = name
      } else {
        answer = usingSkills ? '根据编导策略、音频与字幕，跨窗逆转位于 00:29:50。' : '已整理草案，请确认。'
        step = 'done'
      }
    }
    if (step !== 'probe') calls.push({ model, tools: names, step })
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const chunk = (delta: unknown, finish_reason: string | null = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'chat-test',
            object: 'chat.completion.chunk',
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    chunk({ role: 'assistant' })
    if (step === 'abort') {
      chunk({ content: '等待停止' })
      return
    }
    if (name)
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_' + name,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      })
    else {
      chunk({ content: answer.slice(0, 3) })
      chunk({ content: answer.slice(3) })
    }
    chunk({}, name ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    calls,
    summaries,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}
