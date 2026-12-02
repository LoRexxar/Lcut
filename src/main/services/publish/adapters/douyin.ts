import type { CreatorSite } from './web-runner'
export const douyin: CreatorSite = {
  home: 'https://creator.douyin.com/creator-micro/home',
  upload: 'https://creator.douyin.com/creator-micro/content/upload',
  nickname: '[class*="nickname"],[class*="userName"],[class*="user-name"]',
  video: 'input.upload-btn-input,input[type=file][accept*="video"],input.upload-input',
  title: 'input[placeholder*="作品标题"],input[placeholder*="填写标题"]',
  description: 'div.zone-container[contenteditable=true],[contenteditable=true][data-placeholder*="描述"]',
  risk: '[id*="captcha_container"],.captcha_verify_container',
  login: '[class*="login-panel"],[class*="qrcode-login"]',
  button: '发布',
  scheduleLabels: ['定时发布', '预约发布'],
  cookie: ['sessionid', 'sessionid_ss'],
  receipt: '^https://(?:www\\.)?douyin\\.com/video/(\\d+)',
  response: '(?:/web/api/media/aweme/create(?:_v2)?|/aweme/v1/(?:web/)?(?:aweme/)?create)/?$',
  idPaths: ['item_id', 'aweme.aweme_id', 'data.item_id'],
  link: 'https://www.douyin.com/video/',
  platform: 'douyin',
}
