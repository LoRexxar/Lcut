import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { Biliup } from '../../../sidecars/biliup'
import type { Vault } from '../../vault'
import type { BiliOptions } from '../../../../shared/ipc/publish'

import { ManualJobError } from '../../queue'
import type { Profile, UploadInput, PlatformUploader } from '../uploader'

export class NeedsAction extends ManualJobError {}
const auth = z.object({
  token_info: z.object({ mid: z.number().int().positive() }),
  cookie_info: z.object({ cookies: z.array(z.object({ name: z.string(), value: z.string() })) }),
})
const parsed = (raw: string) => auth.parse(JSON.parse(raw))
export const credentialKey = (id: number) => 'publish.bilibili.' + id
const units: Record<string, number> = {
  B: 1,
  KB: 1000,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KiB: 1024,
  MiB: 2 ** 20,
  GiB: 2 ** 30,
  TiB: 2 ** 40,
}
const amount = /(\d+(?:\.\d+)?)\s*(B|[KMGT]i?B)\s*\/\s*(\d+(?:\.\d+)?)\s*(B|[KMGT]i?B)/g
export function uploadArgs(input: UploadInput<BiliOptions>) {
  if (input.draftOnly) throw new NeedsAction('B站不支持自动保存平台草稿，请在创作中心手动保存')
  const b = input.options
  if (b.dtime !== null && (b.dtime <= Date.now() / 1000 + 14400 || String(b.dtime).length !== 10))
    throw new NeedsAction('定时发布需使用距离当前超过四小时的时间，请调整草稿')
  if (b.copyright === 2 && !b.source.trim()) throw new NeedsAction('转载稿件必须填写来源')
  return [
    'upload',
    '--title',
    input.title,
    '--desc',
    input.description,
    '--tid',
    String(b.tid),
    '--tag',
    [...new Set([...input.tags, ...(input.topics ?? [])])].join(','),
    '--copyright',
    String(b.copyright),
    '--limit',
    String(b.limit),
    ...(b.copyright === 2 ? ['--source', b.source] : []),
    ...(input.cover ? ['--cover', input.cover] : []),
    ...(b.dtime ? ['--dtime', String(b.dtime)] : []),
    ...(b.line ? ['--line', b.line] : []),
    '--',
    input.file,
  ]
}
export class Bilibili implements PlatformUploader<BiliOptions> {
  constructor(
    private cli: Biliup,
    private vault: Pick<Vault, 'get'>,
    private storeCredential: (id: number, uid: string, raw: string) => void,
    private request: typeof fetch = fetch,
  ) {}
  private async profile(raw: string, signal: AbortSignal): Promise<Profile> {
    const v = parsed(raw),
      sess = v.cookie_info.cookies.find((c) => c.name === 'SESSDATA')?.value
    if (!sess || /[;\r\n]/.test(sess)) throw new NeedsAction('账号缺少有效登录态，请重新扫码')
    const resp = await this.request('https://api.bilibili.com/x/web-interface/nav', {
      headers: { Cookie: 'SESSDATA=' + sess },
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      redirect: 'error',
    })
    if (!resp.ok) throw new Error('账号信息查询 HTTP ' + resp.status)
    const info = z.object({ code: z.number(), data: z.unknown() }).parse(await resp.json())
    if (info.code !== 0) throw new NeedsAction('登录态已失效（' + info.code + '），请重新扫码')
    const user = z
      .object({ isLogin: z.literal(true), uname: z.string().min(1), mid: z.number().int().positive() })
      .parse(info.data)
    if (user.mid !== v.token_info.mid) throw new NeedsAction('账号身份不一致，请重新扫码')
    return { uid: String(user.mid), nickname: user.uname }
  }
  login(id: number, signal: AbortSignal, qr: (d: string) => void) {
    return this.cli.withFile(
      undefined,
      async (file, dir, s) => {
        const done = new AbortController()
        let selected = false
        const local = new AbortController(),
          processSignal = AbortSignal.any([s, local.signal])
        let enter: ReturnType<typeof setTimeout> | undefined
        const run = this.cli
          .run(file, dir, ['login'], processSignal, (text, send) => {
            if (!selected && text.includes('扫码登录')) {
              selected = true
              send('\x1b[B')
              enter = setTimeout(() => {
                if (!processSignal.aborted && !done.signal.aborted) send('\r')
              }, 150)
            }
          })
          .finally(() => {
            clearTimeout(enter)
            done.abort()
          })
        const image = async () => {
          while (!done.signal.aborted) {
            const png = await readFile(join(dir, 'qrcode.png')).catch((e: NodeJS.ErrnoException) => {
              if (e.code !== 'ENOENT') throw e
            })
            if (png && png.length > 24 && png.subarray(-8, -4).toString() === 'IEND') {
              qr('data:image/png;base64,' + png.toString('base64'))
              break
            }
            await delay(150)
          }
        }
        const watch = image()
        const [result] = await Promise.all([run, watch]).finally(async () => {
          local.abort()
          await Promise.allSettled([run, watch])
        })
        if (result.code !== 0) throw new Error('扫码登录未完成，请刷新二维码或检查网络')
        const raw = await readFile(file, 'utf8')
        await unlink(file)
        const user = await this.profile(raw, s)
        this.storeCredential(id, user.uid, raw)
        return user
      },
      AbortSignal.any([signal, AbortSignal.timeout(180000)]),
    )
  }
  private withAccount<T>(
    id: number,
    signal: AbortSignal,
    op: (f: string, d: string, s: AbortSignal) => Promise<T>,
  ) {
    const key = credentialKey(id),
      old = this.vault.get(key)
    if (!old) throw new NeedsAction('此账号尚未登录，请先扫码')
    return this.cli.withFile(
      old,
      async (f, d, s) => {
        try {
          return await op(f, d, s)
        } finally {
          const raw = await readFile(f, 'utf8')
          if (raw !== old) {
            this.storeCredential(id, String(parsed(raw).token_info.mid), raw)
          }
        }
      },
      signal,
    )
  }
  checkAuth(id: number, signal: AbortSignal) {
    return this.withAccount(id, AbortSignal.any([signal, AbortSignal.timeout(60000)]), async (f, d, s) => {
      const { code } = await this.cli.run(f, d, ['renew'], s)
      if (code !== 0) throw new NeedsAction('登录凭据续期失败，请检查网络或重新扫码')
      return this.profile(await readFile(f, 'utf8'), s)
    })
  }
  async upload(
    id: number,
    input: UploadInput<BiliOptions>,
    progress: (n: number) => void,
    signal: AbortSignal,
    accepted: (id: string, url: string) => void,
  ) {
    const args = uploadArgs(input)
    return this.withAccount(id, signal, async (f, d, s) => {
      let last = 0,
        submitting = false
      const { code, tail } = await this.cli.run(f, d, args, s, (text) => {
        const m = [...text.matchAll(amount)].at(-1)
        if (m && Number(m[3]) > 0) {
          const n = Math.min(
            98,
            Math.floor((100 * Number(m[1]) * units[m[2]]) / (Number(m[3]) * units[m[4]])),
          )
          if (n > last) {
            last = n
            progress(n)
          }
        }
        if (!submitting && text.includes('Upload completed:')) {
          submitting = true
          progress(99)
        }
      })
      const response = tail.match(/ResponseData\s*\{\s*code:\s*(-?\d+)[^\n]*(?:\r?\n[^\n]*)?/g)?.at(-1) ?? ''
      const status = response.match(/code:\s*(-?\d+)/)?.[1]
      if (code === 0 && status === '0' && /接口投稿成功/.test(tail)) {
        const bvid = response.match(/"bvid"\s*:\s*(?:String\()?\s*"(BV[0-9A-Za-z]{10})"/)?.[1]
        const aid = response.match(/"aid"\s*:\s*(?:Number\()?\s*(\d+)/)?.[1]
        const remote = bvid || (aid ? 'av' + aid : '')
        if (remote) return accepted(remote, 'https://www.bilibili.com/video/' + remote)
      }
      if (status && ['-101', '-111', '-352', '-403'].includes(status))
        throw new NeedsAction('B站要求重新登录或人工验证（' + status + '）')
      if ((submitting && !status) || code === 0 || status === '0')
        throw new NeedsAction('平台提交结果待核对，请先到 B站创作中心确认是否已经投稿')
      throw new Error(
        status
          ? 'B站拒绝投稿（' + status + '）'
          : 'biliup 传输失败，退出码 ' + code + '；请检查文件、账号及网络',
      )
    })
  }
}
