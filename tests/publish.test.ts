import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
async function desktop(fixture: string) {
  const root = await mkdtemp(join(tmpdir(), 'lcut-publish-')),
    env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  await promisify(execFile)(
    process.execPath,
    ['--user-data-dir=' + root, resolve('tests/fixtures', fixture)],
    { env, windowsHide: true, timeout: 100000 },
  )
}
test('桌面 DPAPI 多账号隔离、真实截帧、批量投稿回执、重试与取消清理', () => desktop('publish-electron.cjs'))
test('隔离创作者窗口、文件注入、人工接管回执及外部插件进程树', () => desktop('creator-electron.cjs'))
