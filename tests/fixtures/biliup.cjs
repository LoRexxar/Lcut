// 仅在集成测试的私有目录运行，输出格式来自 v1.3.6 的 ConPTY 会话。
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const args = process.argv.slice(2),
  get = (key) => args[args.indexOf(key) + 1],
  file = get('-u')
const root = path.dirname(path.dirname(process.cwd()))
assert.equal(path.dirname(file), process.cwd())
if (args.includes('login')) {
  const uid = Number(fs.readFileSync(path.join(root, 'uid'), 'utf8'))
  fs.writeFileSync(
    file,
    JSON.stringify({
      token_info: { mid: uid },
      cookie_info: { cookies: [{ name: 'SESSDATA', value: 'fixture-' + uid }] },
    }),
  )
} else {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (args.includes('renew')) {
    raw.renewed = true
    fs.writeFileSync(file, JSON.stringify(raw))
  } else {
    const title = get('--title')
    assert.equal(args.at(-2), '--')
    assert.ok(fs.existsSync(args.at(-1)))
    assert.ok(fs.existsSync(get('--cover')))
    fs.appendFileSync(
      path.join(root, 'calls'),
      JSON.stringify({ uid: raw.token_info.mid, title, args: args.slice(4) }) + '\n',
    )
    console.log('1.00 MiB/4.00 MiB')
    if (title === '取消') {
      setInterval(() => {}, 60000)
    } else if (title === '首次失败' && !fs.existsSync(path.join(root, 'retry'))) {
      fs.writeFileSync(path.join(root, 'retry'), '1')
      process.exitCode = 1
    } else {
      console.log('Upload completed: 合成视频')
      if (title !== '回执缺失') {
        console.log(
          'ResponseData { code: 0, data: Some(Object {"aid": Number(123), "bvid": String("BV1abcdefghj")}), message: "", ttl: Some(1) }',
        )
        console.log('APP接口投稿成功')
      }
    }
  }
}
