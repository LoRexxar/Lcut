import { ModelManager } from '../src/main/services/asr/model'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, renameSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

type FileSpec = [member: string, installed: string, sha256: string]
type Release = { repo: string; tag: string; archive: string; digest: string; files: FileSpec[] }

const ff = 'ffmpeg-8.0.1-essentials_build'
const rc = 'rclone-v1.72.1-windows-amd64'
const sh = 'sherpa-onnx-v1.12.23-win-x64-static-MT-MinSizeRel-no-tts'
const bi = 'biliupR-v1.3.6-x86_64-windows'
const releases: Release[] = [
  {
    repo: 'GyanD/codexffmpeg',
    tag: '8.0.1',
    archive: ff + '.zip',
    digest: 'e2aaeaa0fdbc397d4794828086424d4aaa2102cef1fb6874f6ffd29c0b88b673',
    files: [
      [
        ff + '/bin/ffmpeg.exe',
        'ffmpeg.exe',
        '5af82a0d4fe2b9eae211b967332ea97edfc51c6b328ca35b827e73eac560dc0d',
      ],
      [
        ff + '/bin/ffprobe.exe',
        'ffprobe.exe',
        '192a1d6899059765ac8c39764fc3148d4e6049955956dc2029f81f4bd6a8972d',
      ],
      [ff + '/LICENSE', 'ffmpeg/LICENSE', '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'],
    ],
  },
  {
    repo: 'rclone/rclone',
    tag: 'v1.72.1',
    archive: rc + '.zip',
    digest: 'ab532febe55e4dd1229588a7ff1d22d76df390de729379da1e6d5c5ea5ae4c32',
    files: [
      [rc + '/rclone.exe', 'rclone.exe', '44959138b2c9b295d7d558e229f0b7495a5af446ab0fe472b8dc982b070e5a7b'],
    ],
  },
  {
    repo: 'k2-fsa/sherpa-onnx',
    tag: 'v1.12.23',
    archive: sh + '.tar.bz2',
    digest: 'd8a6e2509a37c6d912ff3537c6c80923ec4a388bd88b9a236caa3b3d03b4d5b4',
    files: [
      [
        sh + '/bin/sherpa-onnx-offline.exe',
        'sherpa/sherpa-onnx-offline.exe',
        'c57b9e7e46520661c40f2c50ed845ef97e7548ef115c858a29fd264bd2eb2f67',
      ],
      [
        sh + '/bin/sherpa-onnx-version.exe',
        'sherpa/sherpa-onnx-version.exe',
        'abff4168b98e71001c9be2f64d682dbc62cf9120a46fc8bdcb0a8842cd02fb29',
      ],
    ],
  },
  {
    repo: 'biliup/biliup',
    tag: 'v1.3.6',
    archive: bi + '.zip',
    digest: '37d0ff42212a23a29804760ab69ed342ba46eab6890681cc48b660edaae13976',
    files: [
      [bi + '/biliup.exe', 'biliup.exe', '56f9ec483afb9076c84758fa59eeffb84291048c3af2e10a02e2005b68170036'],
      [
        bi + '/THIRD-PARTY-NOTICES.txt',
        'biliup/THIRD-PARTY-NOTICES.txt',
        '3efde568858866ea305eaaa5b7ed17fec0d36eba8441e757b331f62d5a7977f8',
      ],
    ],
  },
]

const directory = resolve('resources/bin')
const cache = resolve('.cache/sidecars')
async function matches(file: string, digest: string) {
  if (!existsSync(file)) return false
  const hash = createHash('sha256')
  for await (const block of createReadStream(file)) hash.update(block)
  return hash.digest('hex') === digest
}

async function main() {
  const checkOnly = process.argv.includes('--check')
  for (const release of releases) {
    const pending: FileSpec[] = []
    for (const file of release.files) {
      if (!(await matches(join(directory, file[1]), file[2]))) pending.push(file)
    }
    if (!pending.length) {
      console.log(`${release.repo} ${release.tag} 已就绪`)
      continue
    }
    if (checkOnly) {
      console.error('缺失或校验失败：', pending.map((f) => f[1]).join('、'))
      process.exitCode = 1
      continue
    }
    mkdirSync(cache, { recursive: true })
    const archive = join(cache, release.archive)
    if (!(await matches(archive, release.digest))) {
      const url = `https://github.com/${release.repo}/releases/download/${release.tag}/${release.archive}`
      execFileSync('curl.exe', ['--fail', '--location', '--retry', '3', '--output', archive + '.part', url], {
        stdio: 'inherit',
      })
      if (!(await matches(archive + '.part', release.digest)))
        throw new Error(`压缩包校验失败：${release.archive}`)
      renameSync(archive + '.part', archive)
    }
    // 只解包清单里的成员。校验通过后才替换应用实际使用的文件。
    for (const [member, target, digest] of pending) {
      const staging = join(cache, release.tag)
      mkdirSync(staging, { recursive: true })
      execFileSync('tar.exe', [
        '-xf',
        archive,
        '-C',
        staging,
        '--strip-components',
        String(member.split('/').length - 1),
        member,
      ])
      const staged = join(staging, basename(member))
      if (!(await matches(staged, digest))) throw new Error(`引擎校验失败：${target}`)
      const installed = join(directory, target)
      mkdirSync(dirname(installed), { recursive: true })
      renameSync(staged, installed)
    }
    console.log(`${release.repo} ${release.tag} 安装完成`)
  }
  const model = new ModelManager(resolve('resources'), fetch)
  if (!checkOnly) await model.download(() => {}, new AbortController().signal)
  if (!(await model.status()).ready) throw new Error('内置 SenseVoice 模型缺失或 SHA256 校验失败')
  console.log('SenseVoice-Small INT8 模型与词表已校验')
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
