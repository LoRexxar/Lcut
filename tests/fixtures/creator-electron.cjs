const { app, BrowserWindow, session } = require('electron')
require('tsx/cjs')
const assert = require('node:assert/strict'),
  fs = require('node:fs/promises'),
  path = require('node:path'),
  http = require('node:http'),
  { once } = require('node:events'),
  { setTimeout: delay } = require('node:timers/promises'),
  { execFileSync } = require('node:child_process')
const { WebRunner } = require('../../src/main/services/publish/adapters/web-runner'),
  { douyin } = require('../../src/main/services/publish/adapters/douyin'),
  { Publishing, defaultBili } = require('../../src/main/services/publish'),
  { Accounts } = require('../../src/main/services/publish/accounts'),
  { PluginSettings } = require('../../src/main/services/publish/adapters/cli-plugin'),
  { JobQueue } = require('../../src/main/services/queue'),
  { openDatabase } = require('../../src/main/db'),
  { PublishAssets } = require('../../src/main/services/publish/assets')
async function wait(fn) {
  for (let i = 0; i < 250; i++) {
    const value = await fn()
    if (value) return value
    await delay(80)
  }
  throw Error('等待创作者测试结果超时')
}
async function run() {
  const root = app.getPath('userData'),
    file = path.join(root, '独立成片.mp4'),
    cover = path.join(root, '封面.jpg')
  await fs.writeFile(file, 'video-bytes')
  await fs.writeFile(cover, 'cover-bytes')
  const posts = []
  const server = http.createServer(async (req, res) => {
    const identity = req.headers.cookie?.match(/sessionid=(\w+)/)?.[1]
    if (req.url.startsWith('/signin/')) {
      res.writeHead(302, {
        'Set-Cookie': 'sessionid=' + req.url.split('/')[2] + '; Path=/; HttpOnly',
        Location: '/home',
      })
      res.end()
      return
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (!identity) {
      res.end('<main class="login-panel">请登录</main>')
      return
    }
    if (req.url === '/post') {
      const parts = []
      for await (const p of req) parts.push(p)
      posts.push({ identity, ...JSON.parse(Buffer.concat(parts)) })
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 0, data: { item_id: String(700 + posts.length) } }))
      return
    }
    const name = '<span class="nickname" data-user-id="' + identity + '">' + identity + '</span>'
    if (req.url === '/home') {
      res.end(name)
      return
    }
    res.end(
      name +
        `<input type=file accept="video/mp4" id=video><input type=file accept="image/jpeg" id=cover><input placeholder="填写作品标题" id=title><div class=zone-container contenteditable=true id=description></div><button id=publish>发布</button><script>
   let verified=false;publish.onclick=async()=>{if(title.value==='人工核对'&&!verified){const v=document.createElement('div');v.className='captcha_verify_container';v.innerHTML='<button id="manual">人工校验</button>';document.body.appendChild(v);manual.onclick=()=>{verified=true;v.remove()};return}
    await fetch('/post',{method:'POST',body:JSON.stringify({title:title.value,description:description.textContent,video:await video.files[0].text(),cover:await cover.files[0].text()})})}
  </script>`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const store = openDatabase(path.join(root, 'db.sqlite'), path.resolve('resources/migrations')),
    db = store.sqlite
  const web = new WebRunner(
    { ...douyin, home: base + '/home', upload: base + '/edit', response: '^/post$' },
    (id) => accounts.get(id).uid,
  )
  const accounts = new Accounts(db, { remove() {} }, () => web),
    assets = new PublishAssets(db, root, null, null, null)
  const plugins = new PluginSettings(db),
    svc = new Publishing(
      db,
      assets,
      accounts,
      () => web,
      () => queue,
      (id) => web.close(id),
      plugins,
    )
  const queue = new JobQueue(
    store.orm,
    { publish: { concurrency: 1, run: (j, p, s) => svc.run(j, p, s) } },
    () => {},
  )
  db.prepare(
    "INSERT INTO publish_assets(source_type,title,file_path,cover_path) VALUES('standalone','样片',?,?)",
  ).run(file, cover)
  const ids = []
  const win = (id) =>
    BrowserWindow.getAllWindows().find(
      (w) => w.webContents.session === session.fromPartition('persist:platform_douyin_' + id),
    )
  const target = (title, id) => ({
    account: id,
    platform: 'douyin',
    copy: { title, description: '测试简介', tags: ['创作'] },
  })
  try {
    for (const name of ['alpha', 'beta']) {
      const id = accounts.add('douyin')
      ids.push(id)
      accounts.login(id)
      const w = await wait(() => win(id))
      await wait(() => !w.webContents.isLoading() && w.webContents.getURL() === base + '/home')
      const prefs = w.webContents.getLastWebPreferences()
      assert.ok(prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration)
      await w.webContents.executeJavaScript(
        'localStorage.setItem("name",' +
          JSON.stringify(name) +
          ');location.href=' +
          JSON.stringify(base + '/signin/' + name),
      )
      await wait(() => accounts.status(id).state === 'ready')
      assert.equal(accounts.get(id).uid, name)
      await accounts.check(id)
    }
    const partition = session.fromPartition('persist:platform_douyin_' + ids[0])
    assert.equal((await partition.cookies.get({ name: 'sessionid' }))[0].value, 'alpha')
    queue.start()
    const [ok, manual] = svc.create({
      asset: 1,
      bili: defaultBili,
      submit: true,
      targets: [target('常规作品', ids[0]), target('人工核对', ids[1])],
    })
    await wait(() => svc.task(manual).status === 'needs_user_action')
    assert.deepEqual(posts, [
      {
        identity: 'alpha',
        title: '常规作品',
        description: '测试简介\n#创作',
        video: 'video-bytes',
        cover: 'cover-bytes',
      },
    ])
    assert.equal(svc.task(ok).remoteId, '701')
    assert.ok(web.has(manual))
    web.open(manual)
    const w = win(ids[1])
    assert.ok(w.isVisible())
    assert.equal(await w.webContents.executeJavaScript('localStorage.getItem("name")'), 'beta')
    await w.webContents.executeJavaScript('manual.click();publish.click()')
    await wait(() => svc.task(manual).status === 'published')
    assert.equal(posts[1].identity, 'beta')
    assert.equal(queue.list().find((j) => j.id === svc.task(manual).jobId).status, 'succeeded')
    await accounts.remove(ids[0])
    assert.equal((await partition.cookies.get({})).length, 0)
    const reader = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true } })
    await reader.loadURL(base + '/home')
    assert.equal(await reader.webContents.executeJavaScript('localStorage.length'), 0)
    reader.destroy()
    const exe = path.join(root, '插件.exe'),
      compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    execFileSync(
      compiler,
      [
        '/nologo',
        '/reference:System.Web.Extensions.dll',
        '/out:' + exe,
        path.join(__dirname, 'upload-plugin.cs'),
      ],
      { windowsHide: true },
    )
    plugins.set('douyin', exe)
    const [cli] = svc.create({
      asset: 1,
      bili: defaultBili,
      submit: true,
      targets: [target('plugin', ids[1])],
    })
    await wait(() => svc.task(cli).status === 'published')
    assert.equal(svc.task(cli).remoteId, '12345')
    const [stop] = svc.create({
      asset: 1,
      bili: defaultBili,
      submit: true,
      targets: [target('hold', ids[1])],
    })
    await wait(() => queue.list().some((j) => j.id === svc.task(stop).jobId && j.progress === 47))
    const pids = (await fs.readFile(file + '.pids', 'utf8')).split(',').map(Number)
    queue.cancel(svc.task(stop).jobId)
    await wait(() => queue.list().find((j) => j.id === svc.task(stop).jobId).status === 'cancelled')
    for (const pid of pids) assert.throws(() => process.kill(pid, 0))
    plugins.set('douyin', null)
    assert.equal(plugins.get('douyin'), undefined)
    console.log('真实双账号 Partition 与 CDP、人工接管收稿、清除存储及 CLI 进度与进程树取消通过')
  } finally {
    await queue.stop()
    web.stop()
    await accounts.stop()
    server.closeAllConnections()
    server.close()
    db.close()
  }
}
app.on('window-all-closed', () => {})
app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e)
      app.exit(1)
    },
  )
