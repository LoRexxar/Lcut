import type { Platform } from '../../../shared/ipc/publish'

const hosts: Record<Platform, string[]> = {
  bilibili: ['bilibili.com', 'b23.tv'],
  douyin: ['douyin.com'],
  xiaohongshu: ['xiaohongshu.com', 'xhslink.com'],
  channels: ['channels.weixin.qq.com', 'weixin.qq.com'],
  kuaishou: ['kuaishou.com'],
}
export function workUrl(platform: Platform, value: string) {
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !hosts[platform].some((h) => url.hostname === h || url.hostname.endsWith('.' + h))
  )
    throw new Error('作品链接须属于目标平台并使用 HTTPS')
  return url.href
}
