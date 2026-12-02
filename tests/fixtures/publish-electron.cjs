const { app, nativeImage } = require('electron')
require('tsx/cjs')
const assert = require('node:assert/strict'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  pty = require('node-pty')
const { setTimeout: delay } = require('node:timers/promises')
const { openDatabase } = require('../../src/main/db'),
  { Vault } = require('../../src/main/services/vault'),
  { Biliup } = require('../../src/main/sidecars/biliup'),
  { Bilibili, credentialKey } = require('../../src/main/services/publish/adapters/bilibili'),
  { Accounts } = require('../../src/main/services/publish/accounts'),
  { PublishAssets } = require('../../src/main/services/publish/assets'),
  { Publishing, defaultBili } = require('../../src/main/services/publish'),
  { JobQueue } = require('../../src/main/services/queue'),
  { SidecarManager } = require('../../src/main/sidecars/manager'),
  { Extractor } = require('../../src/main/services/extractor')
async function wait(fn) {
  for (let i = 0; i < 300; i++) {
    const x = fn()
    if (x) return x
    await delay(50)
  }
  throw Error('等待任务结果超时')
}
async function verify() {
  const root = app.getPath('userData'),
    dir = path.join(root, '凭据'),
    file = path.join(root, '成片.mp4')
  const store = openDatabase(path.join(root, 'lcut.db'), path.resolve('resources/migrations')),
    db = store.sqlite,
    vault = new Vault(store.orm)
  const endpoint = await require('../agent-provider').modelEndpoint(),
    ai = new (require('../../src/main/services/agent/runtime').AgentSettings)(db, vault)
  ai.save({
    chat: { baseUrl: endpoint.url, model: 'chat' },
    background: { baseUrl: '', model: '' },
    autoAsr: 'off',
    autoSummary: false,
  })
  const tools = new SidecarManager(path.resolve('resources/bin')),
    extractor = new Extractor(db, root, tools, async () => file),
    assets = new PublishAssets(db, root, tools, extractor, ai)
  const cli = new Biliup(
    require('node:child_process')
      .execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' })
      .trim(),
    dir,
    (exe, args, cwd) =>
      pty.spawn(exe, [path.join(__dirname, 'biliup.cjs'), ...args], {
        cwd,
        env: process.env,
        cols: 256,
        rows: 80,
      }),
  )
  const adapter = new Bilibili(
    cli,
    vault,
    (id, uid, raw) => accounts.storeCredential(id, uid, raw),
    async (_url, init) => {
      const mid = Number(init.headers.Cookie.split('-')[1])
      return Response.json({ code: 0, data: { isLogin: true, mid, uname: '测试账号' + mid } })
    },
  )
  const accounts = new Accounts(db, vault, () => adapter),
    svc = new Publishing(
      db,
      assets,
      accounts,
      () => adapter,
      () => queue,
    )
  const progress = new Set(),
    queue = new JobQueue(
      store.orm,
      {
        publish: {
          concurrency: 1,
          run: (j, p, s) =>
            svc.run(
              j,
              (n) => {
                progress.add(n)
                p(n)
              },
              s,
            ),
        },
      },
      () => {},
    )
  try {
    await tools.run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x96:d=1',
      '-c:v',
      'libx264',
      file,
    ])
    const asset = await assets.import(file)
    assert.equal(assets.get(asset).durationMs, 1000)
    await assets.cover(asset, 300)
    const base = await assets.coverSource(asset, 100)
    const original = path.join(root, '导入底图.webp')
    await tools.run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', original])
    const imported = await assets.coverSource(asset, original)
    assert.deepEqual(nativeImage.createFromDataURL(imported).getSize(), { width: 160, height: 96 })
    const png = nativeImage.createFromDataURL(base).toPNG().toString('base64')
    const cover = await assets.saveCover(asset, png)
    assert.equal(assets.get(asset).cover, cover)
    assert.match(await assets.preview(asset), /^data:image\/jpeg;base64,/)
    await assert.rejects(assets.saveCover(asset, Buffer.from('不是 PNG').toString('base64')), /PNG/)

    const texts = await assets.generate(asset, ['bilibili', 'douyin'])
    assert.deepEqual(
      texts.map((t) => t.platform),
      ['bilibili', 'douyin'],
    )
    assert.deepEqual(texts[0].topics, ['星河杯'])
    const ids = []
    for (const uid of [103, 107]) {
      await fs.writeFile(path.join(root, 'uid'), String(uid))
      const id = accounts.add()
      ids.push(id)
      accounts.login(id)
      await wait(() => accounts.status(id).state !== 'waiting')
      assert.equal(accounts.status(id).state, 'ready', accounts.status(id).message)
      await accounts.check(id)
      assert.equal(accounts.get(id).uid, String(uid))
      assert.equal(JSON.parse(vault.get(credentialKey(id))).renewed, true)
      const cipher = db
        .prepare('SELECT ciphertext FROM vault_entries WHERE key=?')
        .pluck()
        .get(credentialKey(id))
      assert.equal(cipher.includes(Buffer.from('fixture-' + uid)), false)
    }
    const bili = {
      ...defaultBili,
      copyright: 2,
      source: '验收来源',
      line: 'tx',
      dtime: Math.floor(Date.now() / 1000) + 21600,
      limit: 4,
    }
    const make = (title, account = ids[0]) => ({
      account,
      platform: 'bilibili',
      copy: { title, description: '简介', tags: ['验收'], topics: ['星河杯'] },
    })
    const [draftOnly] = svc.create({ asset, bili, submit: false, targets: [
      { ...make('仅平台草稿'), delivery: { scheduledAt: Date.now() + 21600000, draftOnly: true } },
    ] })
    assert.equal(svc.task(draftOnly).draftOnly, true)
    assert.deepEqual(svc.task(draftOnly).topics, ['星河杯'])
    assert.throws(() => svc.submit(draftOnly), /手动保存草稿/)
    assert.throws(() => svc.create({ asset, bili, submit: true, targets: [
      { ...make('未来时间不足'), delivery: { scheduledAt: Date.now() + 90000, draftOnly: false } },
    ] }), /四小时/)
    assert.equal(queue.list().length, 0)
    queue.start()
    const [one, two, draft] = svc.create({
      asset,
      submit: true,
      bili,
      targets: [
        make('首次失败'),
        make('第二个账号', ids[1]),
        { ...make('其他平台'), account: null, platform: 'douyin' },
      ],
    })
    await wait(() => svc.task(two).status === 'published')
    assert.equal(svc.task(one).remoteId, 'BV1abcdefghj')
    assert.equal(svc.task(draft).status, 'draft')
    const calls = (await fs.readFile(path.join(root, 'calls'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(
      calls.map((x) => x.uid),
      [103, 103, 107],
    )
    assert.ok(progress.has(25))
    assert.ok(calls[0].args.includes('--dtime'))
    assert.ok(calls[0].args.includes('验收,星河杯'))
    assert.equal(svc.task(one).scheduledAt, bili.dtime * 1000)
    assert.equal(svc.task(draft).scheduledAt, null)
    assert.ok(calls[0].args.includes('验收来源'))
    const [missing] = svc.create({ asset, submit: true, bili, targets: [make('回执缺失')] })
    await wait(() => svc.task(missing).status === 'needs_user_action')
    assert.throws(() => svc.retry(svc.task(missing).jobId))
    assert.equal(queue.list().find((j) => j.id === svc.task(missing).jobId).attempts, 1)
    const [stop] = svc.create({ asset, submit: true, bili, targets: [make('取消')] })
    await wait(() => queue.list().some((j) => j.id === svc.task(stop).jobId && j.progress === 25))
    queue.cancel(svc.task(stop).jobId)
    await wait(() => queue.list().find((j) => j.id === svc.task(stop).jobId).status === 'cancelled')
    assert.equal(svc.task(stop).status, 'needs_user_action')
    assert.deepEqual(await fs.readdir(dir), [])
    await accounts.remove(ids[0])
    assert.equal(vault.get(credentialKey(ids[0])), undefined)
    assert.equal(svc.task(one).nickname, '测试账号103')
    assert.equal(svc.task(one).account, null)
  } finally {
    endpoint.close()
    await queue.stop()
    await accounts.stop()
    await cli.stop()
    await tools.stop()
    db.close()
  }
}
app
  .whenReady()
  .then(verify)
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e)
      app.exit(1)
    },
  )
