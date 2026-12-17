import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { binaries, binaryNames, encoders, type BinaryName } from '../../shared/sidecars'
import type { BinaryStatus, EncoderStatus } from '../../shared/ipc'

const exec = promisify(execFile)
export function resourceDirectory(packaged: boolean, appPath: string, resourcesPath: string) {
  return packaged ? resourcesPath : join(appPath, 'resources')
}

export class SidecarManager {
  private readonly children = new Map<ChildProcess, Promise<void>>()
  private closing = false

  constructor(readonly directory: string) {}

  private async endTree(child: ChildProcess) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') {
      try {
        await exec('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) throw error
      }
    } else child.kill('SIGTERM')
  }

  private invoke(file: string, args: readonly string[], timeout: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.closing) throw new Error('引擎管理器正在退出')
    const task = exec(join(this.directory, file), [...args], { windowsHide: true, maxBuffer: 512 * 1024 })
    const child = task.child
    const closed = new Promise<void>((resolve) => child.once('close', resolve))
    this.children.set(child, closed)
    const cancel = () => {
      void this.endTree(child).catch(console.error)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => {
      void this.endTree(child).catch(console.error)
    }, timeout)
    return task
      .then((result) => result.stdout + '\n' + result.stderr)
      .finally(() => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        this.children.delete(child)
      })
  }

  run(name: BinaryName, args: readonly string[], timeout = 15_000, signal?: AbortSignal) {
    return this.invoke(binaries[name].file, args, timeout, signal)
  }

  streamFFmpeg(args: string[], signal: AbortSignal, cwd?: string) {
    signal.throwIfAborted()
    if (this.closing) throw new Error('引擎管理器正在退出')
    const child = spawn(
      join(this.directory, binaries.ffmpeg.file),
      ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
      },
    )
    let errorText = ''
    child.stderr.setEncoding('utf8').on('data', (text) => {
      errorText = (errorText + text).slice(-8192)
    })
    const closed = new Promise<void>((resolve) => child.once('close', resolve))
    this.children.set(child, closed)
    const abort = () => {
      child.kill()
    }
    signal.addEventListener('abort', abort, { once: true })
    const done = new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => {
        if (signal.aborted) reject(signal.reason)
        else if (code !== 0) reject(new Error(errorText.trim() || 'FFmpeg 退出码 ' + code))
        else resolve()
      })
    }).finally(() => {
      signal.removeEventListener('abort', abort)
      this.children.delete(child)
    })
    return { stdout: child.stdout, done }
  }

  async inspect(): Promise<BinaryStatus[]> {
    return Promise.all(
      binaryNames.map(async (name) => {
        const bin = binaries[name]
        if (!existsSync(join(this.directory, bin.file))) return { name, ready: false, detail: '文件缺失' }
        try {
          const output =
            name === 'sherpa-onnx'
              ? await this.invoke('sherpa/sherpa-onnx-version.exe', [], 10_000)
              : await this.run(name, bin.args)
          if (name === 'sherpa-onnx') await this.run(name, ['--help'])
          const version = output.match(/\bv?(\d+\.\d+(?:\.\d+)?)(?:\b|[-+])/i)?.[1]
          const ready = version === bin.version
          return { name, ready, detail: ready ? version : `版本不匹配（${version ?? '未知'}）` }
        } catch (error) {
          return { name, ready: false, detail: String(error).split('\n')[0] }
        }
      }),
    )
  }

  async probeEncoders(ffmpegReady: boolean): Promise<EncoderStatus[]> {
    return Promise.all(
      encoders.map(async (name) => {
        if (!ffmpegReady) return { name, available: null, detail: '等待 FFmpeg' }
        try {
          await this.run('ffmpeg', [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-f',
            'lavfi',
            '-i',
            'color=size=256x256:rate=1',
            '-frames:v',
            '1',
            '-pix_fmt',
            'nv12',
            '-c:v',
            name,
            '-f',
            'null',
            '-',
          ])
          return { name, available: true, detail: '试编码通过' }
        } catch (error) {
          return { name, available: false, detail: error instanceof Error ? error.message : String(error) }
        }
      }),
    )
  }

  async stop() {
    this.closing = true
    await Promise.all(
      [...this.children].map(async ([child, closed]) => {
        await this.endTree(child)
        await closed
      }),
    )
  }
}
