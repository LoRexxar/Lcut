import type { CreatorSite } from './web-runner'
export const channels: CreatorSite = {
  home: 'https://channels.weixin.qq.com/platform',
  upload: 'https://channels.weixin.qq.com/platform/post/create',
  entry: '发表视频',
  nickname: '.finder-nickname,.account-name,[class*="nickname"]',
  video: 'input[type=file][accept*="video"],.upload-wrap input[type=file]:not([accept*="image"])',
  title: 'input[placeholder*="短标题"]',
  description: '.input-editor[contenteditable=true],div[contenteditable=true]',
  risk: '.weui-desktop-dialog [class*="verify"],iframe[src*="secure_verify"]',
  login: 'iframe[src*="qrconnect"],iframe[src*="login-for-iframe"],img.qrcode',
  button: '发表',
  scheduleLabels: ['定时发表', '定时发布'],
  cookie: ['sessionid', 'wxuin', 'finderuin'],
  receipt:
    '^https://channels\\.weixin\\.qq\\.com/platform/post/detail\\?(?:[^#]*&)?(?:objectId|id)=([\\w-]+)',
  response: '/cgi-bin/mmfinderassistant-bin/(?:post/post_create|finderpost|post/create)/?$',
  idPaths: ['data.objectId', 'data.object.objectId', 'data.object.id'],
  link: 'https://channels.weixin.qq.com/platform/post/detail?objectId=',
  platform: 'channels',
}
