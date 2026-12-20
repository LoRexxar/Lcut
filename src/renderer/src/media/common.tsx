import { notify } from '../ui'
import { useState } from 'react'
import type { Job } from '../../../shared/ipc'
export const media = window.lcut.media
export const statusName: Record<string, string> = {
  pending: '待转写',
  queued: '排队中',
  running: '转写中',
  waiting: '等待录制结束',
  ready: '已生成',
  failed: '失败',
  ignored: '已忽略失败',
}
export const time = (n: number) =>
  [Math.floor(n / 3600000), Math.floor(n / 60000) % 60, Math.floor(n / 1000) % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':')
export function useActions() {
  const [busy, setBusy] = useState(false)
  async function act(fn: () => Promise<void>) {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      notify(String(e), 'bad')
    } finally {
      setBusy(false)
    }
  }
  return { setNotice: (s: string) => notify(s, /^(Error|错误)|失败/.test(s) ? 'bad' : 'good'), busy, act }
}
export function changedJobs(jobs: Job[], types: string[]) {
  return jobs
    .filter((j) => types.includes(j.type))
    .map((j) => j.id + j.status)
    .join('|')
}
