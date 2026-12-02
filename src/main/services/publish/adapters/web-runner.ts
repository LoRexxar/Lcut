import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, session } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import type { BiliOptions, Platform } from '../../../../shared/ipc/publish'
import type { PlatformUploader, Profile, UploadInput } from '../uploader'
import { NeedsAction } from './bilibili'

export interface CreatorSite {
  platform: Exclude<Platform, 'bilibili'>
  home: string
  upload: string
  loginOrigins?: string[]
  responseOrigins?: string[]
  entry?: string
  video: string
  title: string
  description: string
  combined?: boolean
  nickname: string
  login: string
  risk: string
  button: string
  draftLabels?: string[]
  scheduleLabels?: string[]
  cookie: string[]
  receipt: string
  response: string
  idPaths: string[]
  link: string
}
type Snapshot = {
  login: boolean
  risk: boolean
  video: boolean
  form: boolean
  submit: boolean
  draftReceipt: boolean
  percent: number | null
  profile: Profile | null
  link: string
  marker: boolean
}
type Receipt = { id: string; url: string }
type Operation = { win: BrowserWindow; closed: AbortController; account: number }
// 只访问发布页同源文档，包括视频号的同源编辑器 iframe。
const domHelpers = `
const docs = [document]
for (const doc of docs) {
  for (const frame of doc.querySelectorAll('iframe')) {
    const child = frame.contentDocument
    if (child && child.location.origin === location.origin) docs.push(child)
  }
}
const all = selector => docs.flatMap(doc => Array.from(doc.querySelectorAll(selector)))
const visible = el => el.getClientRects().length > 0 &&
  el.ownerDocument.defaultView.getComputedStyle(el).visibility !== 'hidden'
const field = selector => all(selector).find(visible)
const button = label => all('button,[role=button]').find(el => visible(el) &&
  el.textContent.trim() === label && !el.disabled && el.getAttribute('aria-disabled') !== 'true')
const draftButton = () => (cfg.draftLabels || ['保存草稿', '存草稿', '存为草稿', '保存到草稿箱']).map(button).find(Boolean)
const draftReceipt = () => all('[role=status],[role=alert],.success,[class*="toast"],[class*="message"]').some(el =>
  visible(el) && /草稿保存成功|保存草稿成功|已保存(?:至|到)?草稿|草稿已保存|已存入草稿箱/.test(el.textContent))
function write(el, value) {
  el.focus()
  if (el.matches('input,textarea')) {
    const win = el.ownerDocument.defaultView
    const proto = el.tagName === 'INPUT' ? win.HTMLInputElement.prototype : win.HTMLTextAreaElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
  } else el.textContent = value
  el.dispatchEvent(new Event('input', {bubbles: true}))
  el.dispatchEvent(new Event('change', {bubbles: true}))
  el.blur()
  return (el.value ?? el.textContent) === value
}
const blocked = () => field(cfg.risk + ',iframe[src*="captcha"],[class*="captcha-dialog"],input[autocomplete="one-time-code"]') ||
  all('[role=dialog],.weui-desktop-dialog').some(el => visible(el) && /安全验证|滑块|短信验证|扫码验证|管理员.*验证|人机验证/.test(el.innerText))
`
function expression(site: CreatorSite, body: string, input: unknown = null) {
  return `(() => {
    const cfg = ${JSON.stringify(site)}, input = ${JSON.stringify(input)}
    if (location.origin !== new URL(cfg.upload).origin) return null
    ${domHelpers}
    ${body}
  })()`
}
const snapshot = String.raw`
const name = field(cfg.nickname)
const nickname = (name?.getAttribute('title') || name?.textContent || '').trim().slice(0, 120)
const uid = name?.getAttribute('data-user-id') || name?.getAttribute('data-uid')
const bar = field('progress,[role=progressbar]')
const percent = bar?.getAttribute('aria-valuenow') ??
  (bar?.tagName === 'PROGRESS' && bar.hasAttribute('value') ? 100 * bar.position :
  field('[class*="upload-progress"],[class*="uploadProgress"]')?.textContent.match(/(\d{1,3}(?:\.\d+)?)\s*%/)?.[1])
const success = all('[role=status],[role=alert],.success,.publish-success,[class*="publishSuccess"]').find(el =>
  visible(el) && /发布成功|发表成功|投稿成功|已提交审核/.test(el.textContent))
const video = all(cfg.video).length > 0
const editor = field(cfg.description)
return {
  login: !!field(cfg.login) || /\/(?:login|signin)(?:[/?#]|$)/i.test(location.pathname),
  risk: !!blocked(), video, form: !!editor && (cfg.combined || !!field(cfg.title)),
  submit: !!button(cfg.button), draftReceipt: draftReceipt(), percent: percent == null ? null : Number(percent),
  profile: nickname ? {nickname, uid: uid || 'name:' + nickname} : null,
  link: success?.querySelector('a[href]')?.href || '', marker: !!name || video || !!editor || !!button('发表视频')
}
`
const fill = String.raw`
if (blocked()) return false
const heading = field(cfg.title), editor = field(cfg.description)
if (!editor || (!cfg.combined && !heading)) return false
const description = [heading ? '' : input.title, input.description, [...new Set([...input.tags, ...input.topics])].map(tag => cfg.platform === 'xiaohongshu' ? '#' + tag + ' ' : '#' + tag).join(' ')]
return (!heading || write(heading, input.title)) && write(editor, description.filter(Boolean).join('\n'))
`

const enableSchedule = String.raw`
if (blocked()) return false
const fields = () => field('input[type="datetime-local"]') ||
  (field('input[type="date"]') && field('input[type="time"]'))
if (!fields()) {
  const labels = cfg.scheduleLabels || ['定时发布', '定时发表', '定时投稿']
  const choice = all('label,button,[role=radio],[role=switch]').find(el => visible(el) &&
    labels.includes(el.textContent.trim()) && !el.disabled)
  if (!choice) return false
  if (choice.getAttribute('aria-checked') !== 'true' && !choice.querySelector('input:checked')) choice.click()
}
return true
`
const setSchedule = String.raw`
if (blocked()) return false
const dt = field('input[type="datetime-local"]')
if (dt) return write(dt, input)
const date = field('input[type="date"]'), time = field('input[type="time"]')
return !!date && !!time && write(date, input.slice(0, 10)) && write(time, input.slice(11))
`
const verifySchedule = String.raw`
if (blocked()) return false
const dt = field('input[type="datetime-local"]')
if (dt) return dt.value === input
return field('input[type="date"]')?.value === input.slice(0, 10) &&
  field('input[type="time"]')?.value === input.slice(11)
`

export class WebRunner implements PlatformUploader<BiliOptions> {
  private operations = new Set<Operation>()
  private held = new Map<number, Operation>()
  private diagnosing = new Map<number, { op: Operation; alias?: string }>()
  constructor(
    readonly site: CreatorSite,
    private expected: (account: number) => string | null,
  ) {}
  // 同一 Windows 用户切换录像数据目录时，仍须为新账号保留独立的 Chromium 分区。
  reserve(id: number) {
    const partitions = join(app.getPath('sessionData'), 'Partitions')
    mkdirSync(partitions, { recursive: true })
    try {
      mkdirSync(join(partitions, 'platform_' + this.site.platform + '_' + id))
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw e
    }
  }
  private partition(id: number) {
    return session.fromPartition('persist:platform_' + this.site.platform + '_' + id)
  }
  private readonly denyDownload = (event: Electron.Event) => event.preventDefault()
  private create(account: number, show: boolean) {
    const ses = this.partition(account)
    ses.setPermissionRequestHandler((_wc, _permission, answer) => answer(false))
    ses.setPermissionCheckHandler(() => false)
    ses.removeListener('will-download', this.denyDownload)
    ses.on('will-download', this.denyDownload)
    const win = new BrowserWindow({
      show,
      width: 1150,
      height: 820,
      autoHideMenuBar: true,
      title: 'Lcut · 创作者后台',
      webPreferences: {
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    })
    const op = { win, account, closed: new AbortController() },
      wc = win.webContents
    this.operations.add(op)
    const origins = [new URL(this.site.home).origin, ...(this.site.loginOrigins ?? [])]
    const trusted = (url: string) => {
      try {
        return origins.includes(new URL(url).origin)
      } catch {
        return false
      }
    }
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', (event) => {
      if (!trusted(event.url)) event.preventDefault()
    })
    wc.on('will-redirect', (event) => {
      if (event.isMainFrame && !trusted(event.url)) event.preventDefault()
    })
    win.on('closed', () => {
      op.closed.abort()
      this.operations.delete(op)
      for (const [id, held] of this.held) if (held === op) this.held.delete(id)
    })
    return op
  }
  private dispose(op: Operation) {
    if (!op.win.isDestroyed()) {
      const dbg = op.win.webContents.debugger
      if (dbg.isAttached()) dbg.detach()
      op.win.destroy()
    }
  }
  private show(op: Operation) {
    op.win.setAlwaysOnTop(true)
    op.win.show()
    op.win.focus()
    op.win.once('blur', () => {
      if (!op.win.isDestroyed()) op.win.setAlwaysOnTop(false)
    })
  }
  private async state(op: Operation): Promise<Snapshot> {
    const wc = op.win.webContents
    const result = (await wc.executeJavaScriptInIsolatedWorld(1001, [
      { code: expression(this.site, snapshot) },
    ])) as Snapshot | null
    if (!result)
      return {
        login: true,
        risk: false,
        video: false,
        form: false,
        submit: false,
        draftReceipt: false,
        percent: null,
        profile: null,
        link: '',
        marker: false,
      }
    return result
  }
  private async authenticated(op: Operation, s: Snapshot, alias?: string) {
    if (s.login || s.risk || !s.marker) return null
    const cookies = await this.partition(op.account).cookies.get({ url: this.site.home })
    if (!cookies.some((c) => this.site.cookie.includes(c.name) && !!c.value)) return null
    return s.profile ?? (alias ? { uid: 'name:' + alias, nickname: alias } : null)
  }
  async confirm(id: number, alias: string) {
    const d = this.diagnosing.get(id)
    if (!d) throw new Error('登录窗口已关闭')
    d.alias = alias
    const s = await this.state(d.op)
    if (s.login || s.risk) throw new Error('请先在创作者窗口完成登录验证')
    if (!s.marker) await d.op.win.loadURL(this.site.upload)
  }
  private async inspect(account: number, signal: AbortSignal, visible: boolean) {
    const op = this.create(account, visible),
      combined = AbortSignal.any([signal, op.closed.signal, AbortSignal.timeout(visible ? 300000 : 25000)])
    const close = () => this.dispose(op)
    combined.addEventListener('abort', close, { once: true })
    if (visible) this.diagnosing.set(account, { op })
    try {
      combined.throwIfAborted()
      await op.win.loadURL(this.site.home)
      for (;;) {
        const s = await this.state(op)
        if (!visible && s.login) throw new NeedsAction('创作者后台要求登录，请重新扫码')
        const previous = this.expected(account)
        const user = await this.authenticated(
          op,
          s,
          this.diagnosing.get(account)?.alias ??
            (previous?.startsWith('name:') ? previous.slice(5) : undefined),
        )
        if (user) return user
        await delay(500, undefined, { signal: combined })
      }
    } finally {
      this.diagnosing.delete(account)
      combined.removeEventListener('abort', close)
      close()
    }
  }
  login(id: number, s: AbortSignal) {
    return this.inspect(id, s, true)
  }
  checkAuth(id: number, s: AbortSignal) {
    return this.inspect(id, s, false)
  }
  private async inject(op: Operation, selector: string, path: string) {
    const dbg = op.win.webContents.debugger
    const { frameTree } = await dbg.sendCommand('Page.getFrameTree')
    const { executionContextId } = await dbg.sendCommand('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'lcut-files',
    })
    const { result } = await dbg.sendCommand('Runtime.evaluate', {
      contextId: executionContextId,
      expression: expression(
        this.site,
        'return !blocked()&&all(input).find(e=>e.tagName==="INPUT"&&e.type==="file")',
        selector,
      ),
      objectGroup: 'lcut-input',
    })
    if (!result.objectId) return false
    try {
      await dbg.sendCommand('DOM.setFileInputFiles', { objectId: result.objectId, files: [path] })
      return true
    } finally {
      await dbg.sendCommand('Runtime.releaseObjectGroup', { objectGroup: 'lcut-input' })
    }
  }
  private receipt(url: string): Receipt | null {
    const id = url.match(new RegExp(this.site.receipt))?.[1]
    return id ? { id, url: this.site.link + encodeURIComponent(id) } : null
  }
  has(task: number) {
    return this.held.has(task)
  }
  open(task: number) {
    const op = this.held.get(task)
    if (!op) throw new Error('验证窗口已关闭，请先核对创作者后台')
    this.show(op)
  }
  close(task: number) {
    const op = this.held.get(task)
    if (op) this.dispose(op)
  }
  async clear(id: number) {
    for (const op of this.operations) if (op.account === id) this.dispose(op)
    const ses = this.partition(id)
    await ses.clearStorageData()
    await ses.clearCache()
  }
  stop() {
    for (const op of this.operations) this.dispose(op)
  }
  async upload(
    account: number,
    input: UploadInput<BiliOptions>,
    progress: (n: number) => void,
    signal: AbortSignal,
    accepted: (id: string, url: string) => void,
    task: number,
    draftSaved?: () => void,
  ) {
    const op = this.create(account, false),
      wc = op.win.webContents,
      dbg = wc.debugger,
      combined = AbortSignal.any([signal, op.closed.signal])
    const close = () => this.dispose(op)
    signal.addEventListener('abort', close, { once: true })
    const evaluate = (body: string, data?: unknown) =>
      wc.executeJavaScriptInIsolatedWorld(1001, [{ code: expression(this.site, body, data) }])
    let watching = false,
      submitted = false,
      receipt: Receipt | null = null
    const requests = new Set<string>()
    const getReceipt = async (method: string, p: any) => {
      if (!watching) return
      if (method === 'Network.requestWillBeSent') {
        requests.delete(p.requestId)
        const url = new URL(p.request.url)
        if (
          p.request.method === 'POST' &&
          [new URL(this.site.upload).origin, ...(this.site.responseOrigins ?? [])].includes(url.origin) &&
          new RegExp(this.site.response).test(url.pathname)
        )
          requests.add(p.requestId)
      } else if (
        method === 'Network.responseReceived' &&
        (p.response.status < 200 || p.response.status >= 300)
      )
        requests.delete(p.requestId)
      else if (method === 'Network.loadingFinished' && requests.delete(p.requestId)) {
        const body = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId })
        const json = JSON.parse(body.base64Encoded ? Buffer.from(body.body, 'base64').toString() : body.body)
        const status = json.status_code ?? json.errCode ?? json.errcode ?? json.code ?? json.baseResp?.errCode
        if (
          json.success === false ||
          !(status === 0 || (status == null && (json.result === 1 || json.success === true)))
        )
          return
        for (const path of this.site.idPaths) {
          const id = path.split('.').reduce((o, k) => o?.[k], json)
          if ((typeof id === 'string' || Number.isSafeInteger(id)) && /^[\w-]+$/.test(String(id))) {
            receipt = this.receipt(this.site.link + id)
            if (receipt) break
          }
        }
      }
    }
    const onMessage = (_e: unknown, method: string, p: unknown) => {
      void getReceipt(method, p).catch(() => {
        /* 页面离开后响应体可能已释放，仍可核对页面回执。 */
      })
    }
    const readReceipt = async (s: Snapshot) => {
      if (input.draftOnly) {
        if (s.draftReceipt) {
          draftSaved?.()
          return true
        }
        return false
      }
      const result = receipt ?? this.receipt(s.link)
      if (result) {
        accepted(result.id, result.url)
        return true
      }
      return false
    }
    const wait = async (check: (s: Snapshot) => boolean, timeout: number, message: string) => {
      const until = Date.now() + timeout
      let last = -1
      while (Date.now() < until) {
        combined.throwIfAborted()
        const s = await this.state(op)
        if (s.login || s.risk)
          throw new NeedsAction(
            s.login ? '登录已过期，请在验证窗口重新登录并核对账号' : '请在验证窗口完成人工验证并核对投稿',
          )
        if (s.percent !== null && Number.isFinite(s.percent) && s.percent > last) {
          last = Math.min(98, Math.floor(s.percent))
          progress(last)
        }
        if (check(s)) return s
        await delay(350, undefined, { signal: combined })
      }
      throw new NeedsAction(message)
    }
    try {
      signal.throwIfAborted()
      await op.win.loadURL(this.site.home)
      dbg.attach('1.3')
      dbg.on('message', onMessage)
      await dbg.sendCommand('Network.enable')
      const home = await wait((s) => !!s.profile || s.marker, 20000, '无法识别当前创作者账号，请人工核对身份')
      const bound = this.expected(account)
      const actual = await this.authenticated(
        op,
        home,
        bound?.startsWith('name:') ? bound.slice(5) : undefined,
      )
      if (!actual || bound !== actual.uid) throw new NeedsAction('创作者登录态或身份已变化，请核对所选账号')
      if (
        !this.site.entry ||
        !(await evaluate(
          'const b=button(input);if(blocked()||!b)return false;b.click();return true',
          this.site.entry,
        ))
      )
        await op.win.loadURL(this.site.upload)
      const s = await wait((s) => s.video, 30000, '未找到视频上传框，请在验证窗口查看页面')
      const identity = this.expected(account)
      if (s.profile && identity && s.profile.uid !== identity)
        throw new NeedsAction('当前创作者身份和所选账号不符，请人工核对')
      if (!(await this.inject(op, this.site.video, input.file)))
        throw new NeedsAction('视频上传框已变化，请人工选片')
      await wait((s) => s.form, 180000, '尚未找到投稿表单，请在窗口检查上传结果')
      if (!(await evaluate(fill, { title: input.title, description: input.description, tags: input.tags, topics: input.topics ?? [] })))
        throw new NeedsAction('文案未能完整填写，请人工检查')
      if (input.cover) {
        const cover = 'input[type=file][accept*="image"],input[type=file][accept*=".jpg"]'
        if (!(await this.inject(op, cover, input.cover))) {
          await evaluate("if(!blocked())(button('设置封面')||button('编辑封面'))?.click()")
          await delay(500, undefined, { signal: combined })
          if (!(await this.inject(op, cover, input.cover)))
            throw new NeedsAction('请在验证窗口选择并核对封面')
          await evaluate(
            "if(!blocked()){const dialog=field('[role=dialog],.weui-desktop-dialog');if(dialog?.innerText.includes('封面'))Array.from(dialog.querySelectorAll('button')).find(e=>visible(e)&&e.textContent.trim()==='确定')?.click()}",
          )
        }
      }
      let scheduled = ''
      if (input.scheduledAt) {
        const date = new Date(input.scheduledAt)
        scheduled = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
        if (!(await evaluate(enableSchedule)))
          throw new NeedsAction('请在验证窗口开启定时发布，并核对时间 ' + scheduled.replace('T', ' '))
        await delay(450, undefined, { signal: combined })
        if (!(await evaluate(setSchedule, scheduled)))
          throw new NeedsAction('请在验证窗口填写定时发布的日期和时间 ' + scheduled.replace('T', ' '))
      }
      await wait(
        (s) => (input.draftOnly || s.submit) && (s.percent === null || s.percent >= 100),
        1800000,
        '视频上传或处理超时，请人工核对',
      )
      if (scheduled && !(await evaluate(verifySchedule, scheduled)))
        throw new NeedsAction('请核对平台上的定时时间 ' + scheduled.replace('T', ' '))
      if (input.draftOnly) {
        if (!(await evaluate('const b=draftButton();if(!b||blocked())return false;b.click();return true')))
          throw new NeedsAction('表单已填写。请在打开的创作窗口手动保存草稿')
        const result = await wait((s) => s.draftReceipt, 12000, '请确认平台草稿已经保存')
        await readReceipt(result)
        return
      }
      watching = true
      submitted = await evaluate(
        'const b=button(cfg.button);if(!b||blocked())return false;b.click();return true',
      )
      if (!submitted) throw new NeedsAction('页面状态已变化，请核对发布按钮')
      const result = await wait(
        (s) => !!receipt || !!this.receipt(s.link),
        25000,
        '未收到可识别的作品编号，请先核对是否已发布',
      )
      await readReceipt(result)
    } catch (e) {
      if (signal.aborted || op.win.isDestroyed()) throw new NeedsAction('投稿窗口已关闭，请先核对创作者后台')
      this.held.set(task, op)
      this.show(op)
      watching = !input.draftOnly
      // 接管后只观察收稿结果；提交按钮仅由用户操作。
      void (async () => {
        while (!op.closed.signal.aborted) {
          await delay(800, undefined, { signal: op.closed.signal })
          if (await readReceipt(await this.state(op))) {
            close()
            return
          }
        }
      })().catch(() => {
        /* 验证窗口被关闭时保留待核对台账。 */
      })
      throw new NeedsAction(
        e instanceof NeedsAction
          ? e.message
          : input.draftOnly
            ? '请在验证窗口检查视频和文案，再手动保存草稿'
          : submitted
            ? '提交结果未知，请人工核对'
            : '创作者页面无法完成操作，请在验证窗口核对',
      )
    } finally {
      signal.removeEventListener('abort', close)
      if (!this.has(task)) close()
    }
  }
}
