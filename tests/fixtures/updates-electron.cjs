const assert = require('node:assert/strict')
const { createHash, randomBytes, randomUUID } = require('node:crypto')
const { writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { app } = require('electron')
const { NsisUpdater } = require('electron-updater')
require('tsx/cjs')
const { Updates } = require('../../src/main/services/updates')

const installer = randomBytes(2 * 1024 * 1024)
const hash = createHash('sha512').update(installer).digest('base64')
const manifest = JSON.stringify({
  version: '99.0.0',
  files: [{ url: 'fixture.exe', sha512: hash, size: installer.length }],
})
let checks = 0
let downloads = 0
let mode = 'ok'
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname
  if (pathname === '/latest.yml') {
    checks++
    const status = mode
    if (status === 'stall') await wait(1600)
    if (status === 'error') res.writeHead(503)
    res.end(manifest)
  } else if (pathname === '/fixture.exe') {
    downloads++
    res.writeHead(200, { 'Content-Length': installer.length })
    res.write(installer.subarray(0, installer.length / 2))
    await wait(1300)
    res.end(installer.subarray(installer.length / 2))
  } else {
    res.writeHead(404).end()
  }
})

async function verify() {
  await app.whenReady()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  const cache = 'lcut-updater-test-' + randomUUID()
  const config = join(app.getPath('userData'), 'fixture.yml')
  writeFileSync(config, 'provider: generic\nurl: ' + url + '\nupdaterCacheDirName: ' + cache + '\n')
  const states = []
  let cleaned = false
  let installs = 0
  const makeUpdater = () => {
    const source = new NsisUpdater()
    source.forceDevUpdateConfig = true
    source.updateConfigPath = config
    source.disableDifferentialDownload = true
    source.logger = null
    source.setFeedURL({ provider: 'generic', url })
    source.quitAndInstall = (silent, restart) => {
      assert.equal(source.autoInstallOnAppQuit, true)
      source.autoInstallOnAppQuit = false
      assert.ok(cleaned)
      assert.deepEqual([silent, restart], [false, true])
      installs++
    }
    return source
  }
  const updates = new Updates(
    app.getVersion(),
    true,
    (s) => states.push(s),
    async () => {
      await wait(5)
      cleaned = true
    },
    makeUpdater,
    800,
  )
  const checking = updates.check()
  assert.equal((await updates.check()).status, 'checking')
  assert.equal((await checking).status, 'available', updates.read().message)
  assert.equal(checks, 1)
  assert.equal(downloads, 0)

  mode = 'error'
  assert.match((await updates.check()).message, /503/)
  mode = 'stall'
  assert.match((await updates.check()).message, /超时/)
  mode = 'ok'
  assert.equal((await updates.check()).status, 'available', updates.read().message)
  assert.equal(updates.download().status, 'downloading')
  assert.equal(updates.download().status, 'downloading')
  assert.equal((await updates.check()).status, 'downloading')
  for (let i = 0; i < 120 && updates.read().status === 'downloading'; i++) await wait(25)
  assert.equal(updates.read().status, 'downloaded', JSON.stringify(updates.read()))
  assert.equal(downloads, 1)
  assert.ok(
    states.some(
      (s) =>
        s.status === 'downloading' &&
        s.percent > 0 &&
        s.percent < 100 &&
        s.transferred > 0 &&
        s.total === installer.length &&
        s.bytesPerSecond > 0,
    ),
  )
  await Promise.all([updates.install(), updates.install()])
  assert.equal(installs, 1)
}

verify().then(
  () => app.exit(0),
  (error) => {
    console.error(error)
    app.exit(1)
  },
)
