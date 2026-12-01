import type { Store } from '../../db'
import type { Vault } from '../vault'
import type { MediaConfig, Params } from '../../../shared/ipc/media'

type Service = 'cloud' | 'embedding'
type Saved = Omit<MediaConfig, Service | 'audio'> &
  Record<Service, Endpoint> & { audio: { mode: 'pi' | 'custom'; endpoint: Endpoint } }
type Endpoint = { baseUrl: string; model: string }
const defaults: Saved = {
  quietSeconds: 20,
  audio: { mode: 'pi', endpoint: { baseUrl: '', model: '' } },
  hotwords: '',
  cloud: { baseUrl: '', model: '' },
  embedding: { baseUrl: '', model: '' },
}

export class MediaSettings {
  constructor(
    private db: Store['sqlite'],
    private vault: Pick<Vault, 'set' | 'get' | 'remove'>,
  ) {}
  read(): Saved {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='preferences'").get() as
      | { value: string }
      | undefined
    return row ? { ...defaults, ...JSON.parse(row.value) } : defaults
  }
  public(): MediaConfig {
    const settings = this.read()
    const endpoint = (kind: Service | 'audio', value: Endpoint) => ({
      ...value,
      hasKey: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('media.' + kind),
    })
    return {
      ...settings,
      cloud: endpoint('cloud', settings.cloud),
      embedding: endpoint('embedding', settings.embedding),
      audio: { ...settings.audio, endpoint: endpoint('audio', settings.audio.endpoint) },
    }
  }
  save(input: Params<'saveConfig'>) {
    const old = this.read()
    for (const line of input.hotwords.split(/\r?\n/).filter((line) => line.trim())) {
      if (line.indexOf('=>') < 1 || !line.split('=>')[0].trim())
        throw new Error('纠偏词典每行使用「原词 => 替换词」')
    }
    const next: Saved = { ...input, audio: old.audio }
    this.db.transaction(() => {
      for (const kind of ['cloud', 'embedding'] as const) {
        const { baseUrl, model, key } = input[kind]
        if (!!baseUrl !== !!model) throw new Error('请同时填写服务地址与模型名')
        next[kind] = { baseUrl: baseUrl.replace(/\/+$/, ''), model }
        if (key) this.vault.set('media.' + kind, key)
        else if (key === '' || old[kind].baseUrl !== next[kind].baseUrl) this.vault.remove('media.' + kind)
      }
      if (input.audio) {
        const {
          mode,
          endpoint: { baseUrl, model, key },
        } = input.audio
        if ((mode === 'custom' && (!baseUrl || !model)) || !!baseUrl !== !!model)
          throw new Error('请填写独立语音服务地址和模型 ID')
        const url = baseUrl.replace(/\/+$/, '')
        next.audio = { mode, endpoint: { baseUrl: url, model } }
        if (key && url) this.vault.set('media.audio', key)
        else if (key === '' || old.audio.endpoint.baseUrl !== url) this.vault.remove('media.audio')
      }
      this.db
        .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('preferences',?)")
        .run(JSON.stringify(next))
    })()
    return JSON.stringify(old.embedding) !== JSON.stringify(next.embedding)
  }
  audioKey() {
    return this.vault.get('media.audio')
  }
  auth(kind: Service): Record<string, string> {
    const key = this.vault.get('media.' + kind)
    return key ? { Authorization: 'Bearer ' + key } : {}
  }
}
