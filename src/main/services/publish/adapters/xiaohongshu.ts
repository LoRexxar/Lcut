import type { CreatorSite } from './web-runner'
export const xiaohongshu: CreatorSite = {
  home: 'https://creator.xiaohongshu.com/creator/home',
  upload: 'https://creator.xiaohongshu.com/publish/publish?target=video',
  nickname: '.user-name,.user-name-box,[class*="nickname"]',
  video: 'input[type=file][accept*="video"],.upload-content .upload-input',
  title: 'input[placeholder*="标题"]',
  description: '.tiptap[contenteditable=true],.ql-editor[contenteditable=true]',
  risk: '.slide-verify,[class*="captcha-modal"]',
  login: '.login-container,.login-box',
  button: '发布',
  scheduleLabels: ['定时发布', '定时发表'],
  cookie: ['web_session', 'access-token-creator'],
  responseOrigins: ['https://edith.xiaohongshu.com'],
  receipt: '^https://(?:www\\.)?xiaohongshu\\.com/(?:explore|discovery/item)/([a-fA-F0-9]+)',
  response:
    '(?:/web_api/sns/v2/note|/api/(?:galaxy/)?(?:v[0-9]+/)?(?:note|media/note)/(?:publish|create))/?$',
  idPaths: ['data.note_id', 'data.id', 'data.noteId'],
  link: 'https://www.xiaohongshu.com/explore/',
  platform: 'xiaohongshu',
}
