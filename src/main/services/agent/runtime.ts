import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import type { Model } from '@earendil-works/pi-ai'
import type { Store } from '../../db'
import type { Vault } from '../vault'
import type { AiSettings } from '../../../shared/ipc/agent'
import type { Params } from '../../../shared/ipc/media'

type Role = 'chat' | 'background'
type Saved = Omit<AiSettings, Role> & Record<Role, { baseUrl: string; model: string }>
const defaults: Saved = {
  chat: { baseUrl: '', model: '' },
  background: { baseUrl: '', model: '' },
  autoAsr: 'off',
  autoSummary: false,
}

export class AgentSettings {
  constructor(
    private db: Store['sqlite'],
    private vault: Pick<Vault, 'get' | 'set' | 'remove'>,
  ) {}
  read(): Saved {
    const saved = this.db.prepare("SELECT value FROM media_settings WHERE key='agent'").pluck().get() as
      | string
      | undefined
    return saved ? JSON.parse(saved) : defaults
  }
  public(): AiSettings {
    const prefs = this.read()
    const endpoint = (r: Role) => ({
      ...prefs[r],
      hasKey: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('ai.' + r),
    })
    return { ...prefs, chat: endpoint('chat'), background: endpoint('background') }
  }
  save(input: Params<'aiSaveSettings'>) {
    const old = this.read(),
      next: Saved = { ...input }
    this.db.transaction(() => {
      for (const role of ['chat', 'background'] as const) {
        const { key, model, baseUrl } = input[role]
        if (!!baseUrl !== !!model) throw new Error('请同时填写模型地址与名称')
        next[role] = { baseUrl: baseUrl.replace(/\/+$/, ''), model }
        if (key && baseUrl) this.vault.set('ai.' + role, key)
        else if (key === '' || old[role].baseUrl !== next[role].baseUrl) this.vault.remove('ai.' + role)
      }
      this.db
        .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('agent',?)")
        .run(JSON.stringify(next))
    })()
  }
  async agent(role: Role, systemPrompt: string, tools: AgentTool[] = [], messages: AgentMessage[] = []) {
    const prefs = this.read(),
      r = role === 'background' && !prefs.background.model ? 'chat' : role
    const { baseUrl, model: id } = prefs[r]
    if (!id) throw new Error('请先在设置中配置 AI 模型')
    const key = this.vault.get('ai.' + r) || 'local'
    const [{ Agent }, { streamSimple }] = await Promise.all([
      import('@earendil-works/pi-agent-core'),
      import('@earendil-works/pi-ai/api/openai-completions'),
    ])
    const model: Model<'openai-completions'> = {
      id,
      name: id,
      api: 'openai-completions',
      provider: 'lcut',
      baseUrl,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 4096,
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
        supportsStrictMode: false,
        maxTokensField: 'max_tokens',
      },
    }
    return new Agent({
      initialState: { model, systemPrompt, tools, messages },
      toolExecution: 'sequential',
      streamFn: (_model, ctx, opts) => streamSimple(model, ctx, { ...opts, apiKey: key }),
    })
  }
}
