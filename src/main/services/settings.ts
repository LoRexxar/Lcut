import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { proxySchema, type Settings } from '../../shared/ipc'

const preferences = z
  .object({
    dataDir: z.string().refine(isAbsolute),
    tray: z.boolean(),
    autoPlayOnSelect: z.boolean().default(true),
    autoCheck: z.boolean(),
  })
  .and(proxySchema)

export class SettingsStore {
  private file: string
  private saved: z.infer<typeof preferences>
  readonly dataDir: string

  constructor(userData: string) {
    mkdirSync(userData, { recursive: true })
    this.file = join(userData, 'settings.json')
    this.saved = existsSync(this.file)
      ? preferences.parse(JSON.parse(readFileSync(this.file, 'utf8')))
      : preferences.parse({ dataDir: join(userData, 'data'), tray: true, autoCheck: true })
    this.dataDir = this.saved.dataDir
    mkdirSync(this.dataDir, { recursive: true })
  }

  read(): Settings {
    return { ...this.saved, dataDir: this.dataDir, nextDataDir: this.saved.dataDir }
  }

  save(change: Partial<z.infer<typeof preferences>>) {
    const next = preferences.parse({ ...this.saved, ...change })
    if (change.dataDir) accessSync(change.dataDir, constants.W_OK)
    writeFileSync(this.file + '.tmp', JSON.stringify(next), 'utf8')
    renameSync(this.file + '.tmp', this.file)
    this.saved = next
    return this.read()
  }
}
