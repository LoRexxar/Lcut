import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

test('真实 Electron 更新源检查、进度、重入、失败恢复与安装前清理', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'lcut-update-test-'))
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  await promisify(execFile)(
    process.execPath,
    ['--user-data-dir=' + profile, resolve('tests/fixtures/updates-electron.cjs')],
    { env, windowsHide: true, timeout: 25_000 },
  )
})
