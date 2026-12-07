import type { Playback } from '../../../shared/ipc/clips'

function until(target: EventTarget, event: string, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const clean = () => {
      target.removeEventListener(event, ok)
      target.removeEventListener('error', fail)
      signal.removeEventListener('abort', fail)
    }
    const ok = () => {
      clean()
      resolve()
    }
    const fail = () => {
      clean()
      reject(signal.reason ?? new Error('浏览器无法解码此媒体流'))
    }
    target.addEventListener(event, ok)
    target.addEventListener('error', fail)
    signal.addEventListener('abort', fail, { once: true })
  })
}

// 每次远距离定位都建立新流，保留原片时间轴，只缓冲播放位置附近的数据。
export async function streamPlayback(
  video: HTMLVideoElement,
  media: Playback,
  start: number,
  signal: AbortSignal,
  ready: () => void,
) {
  const codecs: Record<string, string> = {
    h264: 'avc1.42E01E',
    hevc: 'hev1.1.6.L93.B0',
    av1: 'av01.0.05M.08',
    vp9: 'vp09.00.10.08',
    mpeg4: 'mp4v.20.9',
  }
  const nativeAudio: Record<string, string> = { aac: 'mp4a.40.2', mp3: 'mp4a.6B', opus: 'opus' }
  const mimeFor = (audio: string) =>
    'video/mp4; codecs="' + [codecs[media.videoCodec], ...(media.audioCodec ? [audio] : [])].join(',') + '"'
  const audio = nativeAudio[media.audioCodec ?? '']
  const copy = !!audio && MediaSource.isTypeSupported(mimeFor(audio))
  const mime = mimeFor(copy ? audio : 'mp4a.40.2')
  if (!codecs[media.videoCodec] || !MediaSource.isTypeSupported(mime))
    throw new Error('当前播放器不支持原片视频编码 ' + media.videoCodec + '；仍可按时间提取')
  // 无索引的 TS 可能先读到目标之后的关键帧。扩大预读直到覆盖指定位置。
  for (let lead = 2; ; lead *= 2) {
    const offset = Math.max(0, start - lead)
    const attempt = new AbortController()
    try {
      if (
        await readStream(video, media, start, offset, mime, copy, AbortSignal.any([signal, attempt.signal]), ready)
      )
        return
    } finally {
      attempt.abort()
    }
  }
}

async function readStream(
  video: HTMLVideoElement,
  media: Playback,
  start: number,
  offset: number,
  mime: string,
  copy: boolean,
  signal: AbortSignal,
  ready: () => void,
) {
  const source = new MediaSource(),
    url = URL.createObjectURL(source)
  try {
    const opened = until(source, 'sourceopen', signal)
    video.src = url
    await opened
    const buffer = source.addSourceBuffer(mime)
    source.duration = media.durationMs / 1000
    video.currentTime = start
    const response = await fetch(media.url + '&start=' + offset + (copy ? '' : '&audio=aac'), { signal })
    if (!response.ok || !response.body) throw new Error('读取本地播放流失败（' + response.status + '）')
    const reader = response.body.getReader()
    let placed = false
    for (;;) {
      signal.throwIfAborted()
      const ranges = buffer.buffered,
        now = video.currentTime
      if (ranges.length && ranges.end(ranges.length - 1) > now + 35 && placed) {
        await until(video, 'timeupdate', signal)
        continue
      }
      if (ranges.length && now - ranges.start(0) > 40) {
        const updated = until(buffer, 'updateend', signal)
        buffer.remove(0, now - 15)
        await updated
      }
      const { value, done } = await reader.read()
      if (done) break
      buffer.appendBuffer(value as Uint8Array<ArrayBuffer>)
      await until(buffer, 'updateend', signal)
      if (!placed && buffer.buffered.length && buffer.buffered.end(0) >= start) {
        if (offset && buffer.buffered.start(0) > start + 0.08) return false
        video.currentTime = Math.max(start, buffer.buffered.start(0))
        placed = true
        ready()
      }
    }
    if (!placed && offset) return false
    if (source.readyState === 'open') source.endOfStream()
    return true
  } finally {
    URL.revokeObjectURL(url)
  }
}
