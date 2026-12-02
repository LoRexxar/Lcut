import { useEffect, useRef, useState } from 'react'
import { Drawer, Segments } from '../ui'
import type { PubAsset } from '../../../shared/ipc/publish'
import { media, useActions } from './common'

const dimensions = { '16:9': [1920, 1080], '3:4': [1440, 1920], '9:16': [1080, 1920] } as const
type Ratio = keyof typeof dimensions
const positions = { top: .18, center: .5, bottom: .82 }

export function CoverEditor({ asset, close, saved }: { asset: PubAsset; close: () => void; saved: () => Promise<void> }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState<Ratio>('16:9')
  const [ms, setMs] = useState(0)
  const [source, setSource] = useState<'frame' | 'image'>('frame')
  const [imported, setImported] = useState<string>()
  const [frame, setFrame] = useState<string>()
  const [framePending, setFramePending] = useState(true)
  const [image, setImage] = useState<HTMLImageElement>()
  const [title, setTitle] = useState('')
  const [size, setSize] = useState(88)
  const [color, setColor] = useState('#ffffff')
  const [position, setPosition] = useState<keyof typeof positions>('bottom')
  const [decoration, setDecoration] = useState('outline')
  const [crop, setCrop] = useState({ zoom: 1, x: 0, y: 0 })
  const { act, busy, setNotice } = useActions()
  const maxMs = Math.max(0, (asset.durationMs ?? 0) - 1)
  useEffect(() => {
    if (source !== 'frame') return
    let alive = true
    setFramePending(true)
    const timer = setTimeout(async () => {
      try {
        const data = await media('pubCoverSource', { asset: asset.id, ms })
        if (alive && data) setFrame(data)
      } catch (e) {
        if (alive) setNotice(String(e))
      } finally {
        if (alive) setFramePending(false)
      }
    }, 240)
    return () => { alive = false; clearTimeout(timer) }
  }, [asset.id, ms, source])
  useEffect(() => {
    const url = source === 'frame' ? frame : imported
    if (!url) return
    const img = new window.Image()
    img.onload = () => setImage(img)
    img.onerror = () => setNotice('无法读取封面底图')
    img.src = url
    return () => { img.onload = null; img.onerror = null }
  }, [source, frame, imported])
  useEffect(() => {
    const [w, h] = dimensions[ratio]
    const target = canvas.current!
    target.width = w
    target.height = h
    const ctx = target.getContext('2d')!
    ctx.fillStyle = '#121720'
    ctx.fillRect(0, 0, w, h)
    if (!image) return
    const scale = Math.max(w / image.naturalWidth, h / image.naturalHeight) * crop.zoom
    const iw = image.naturalWidth * scale, ih = image.naturalHeight * scale
    ctx.drawImage(image, (w - iw) * (crop.x + 100) / 200, (h - ih) * (crop.y + 100) / 200, iw, ih)
    if (!title.trim()) return
    ctx.font = '700 ' + size + 'px "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const lines: string[] = ['']
    for (const char of title) {
      if (char === '\n' || ctx.measureText(lines.at(-1) + char).width > w * .87) lines.push(char === '\n' ? '' : char)
      else lines[lines.length - 1] += char
    }
    const spacing = size * 1.22
    const textHeight = Math.min(lines.length, 4) * spacing
    const y = Math.max(textHeight / 2 + 16, Math.min(h - textHeight / 2 - 16, h * positions[position]))
    if (decoration === 'gradient') {
      const band = ctx.createLinearGradient(0, y - textHeight, 0, y + textHeight)
      band.addColorStop(0, '#0000')
      band.addColorStop(.35, '#000a')
      band.addColorStop(.65, '#000a')
      band.addColorStop(1, '#0000')
      ctx.fillStyle = band
      ctx.fillRect(0, y - textHeight, w, textHeight * 2)
    }
    ctx.fillStyle = color
    ctx.strokeStyle = color === '#171717' ? '#ffffff' : '#121720'
    ctx.lineWidth = size * .08
    ctx.lineJoin = 'round'
    lines.slice(0, 4).forEach((line, i) => {
      const row = y - textHeight / 2 + spacing * (i + .5)
      if (decoration === 'outline') ctx.strokeText(line, w / 2, row, w * .87)
      ctx.fillText(line, w / 2, row, w * .87)
    })
  }, [ratio, image, crop, title, size, decoration, position, color])

  return (
    <Drawer wide title="快捷编辑封面" close={close}>
      <div className="cover-edit">
        <div className="cover-edit-stage">
          <canvas ref={canvas} aria-label="编辑后的封面预览" />
          <small>{framePending && source === 'frame' ? '正在截取预览帧…' : dimensions[ratio].join(' × ') + ' PNG'}</small>
        </div>
        <div className="media-form">
          <div className="buttons wide">
            <button disabled={source === 'frame'} onClick={() => setSource('frame')}>视频截帧</button>
            <button disabled={busy} onClick={() => void act(async () => {
              const data = await media('pubCoverSource', { asset: asset.id })
              if (data) { setImported(data); setSource('image') }
            })}>导入图片</button>
          </div>
          {source === 'frame' && <label className="wide">视频截帧时间
            <div className="buttons cover-time">
              <input aria-label="封面截帧滑块" type="range" min={0} max={maxMs} step={1} value={ms} onChange={(e) => setMs(+e.target.value)} />
              <input aria-label="封面截帧秒数" type="number" min={0} max={maxMs / 1000} step={.1} value={ms / 1000}
                onChange={(e) => setMs(Math.max(0, Math.min(maxMs, Math.round(+e.target.value * 1000))))} /> 秒
            </div>
          </label>}
          <div className="wide"><Segments label="封面画幅" value={ratio} change={setRatio}
            choices={[['16:9','16:9 横屏'],['3:4','3:4 图文'],['9:16','9:16 竖屏']]} /></div>
          {(['zoom', 'x', 'y'] as const).map((key, i) => <label className={i === 0 ? 'wide' : ''} key={key}>{['缩放', '水平偏移', '垂直偏移'][i]}
            <input type="range" min={i ? -100 : 1} max={i ? 100 : 4} step={i ? 1 : .01} value={crop[key]}
              onChange={(e) => setCrop({ ...crop, [key]: +e.target.value })} />
          </label>)}
          <label className="wide">封面标题
            <input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <button className="sm wide" onClick={() => setTitle(asset.title.slice(0, 100))}>填入成片标题</button>
          <label>字号 <input type="number" min={28} max={180} value={size} onChange={(e) => setSize(Math.min(180, Math.max(28, +e.target.value)))} /></label>
          <label>文字颜色
            <select value={color} onChange={(e) => setColor(e.target.value)}>
              <option value="#ffffff">白色</option><option value="#ffd658">黄色</option><option value="#171717">黑色</option>
            </select>
          </label>
          <label>位置
            <select value={position} onChange={(e) => setPosition(e.target.value as keyof typeof positions)}>
              <option value="top">顶部</option><option value="center">居中</option><option value="bottom">底部</option>
            </select>
          </label>
          <label>文字背景
            <select value={decoration} onChange={(e) => setDecoration(e.target.value)}>
              <option value="outline">描边</option><option value="gradient">渐变底条</option><option value="none">无</option>
            </select>
          </label>
          <div className="buttons wide submit-bar">
            <button onClick={close}>取消</button>
            <button className="primary" disabled={!image || busy || (source === 'frame' && framePending)}
              onClick={() => void act(async () => {
                await media('pubCoverSave', { asset: asset.id, png: canvas.current!.toDataURL('image/png').split(',')[1] })
                await saved()
                close()
              })}>保存封面</button>
          </div>
        </div>
      </div>
    </Drawer>
  )
}
