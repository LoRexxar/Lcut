import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import type { Model, Api, Context, SimpleStreamOptions, AssistantMessage } from '@earendil-works/pi-ai'
import type { Store } from '../../db'
import type { Vault } from '../vault'
import { join } from 'node:path'
import type { AiSettings, Catalog, ProviderLogin, ProviderTest } from '../../../shared/ipc/agent'
import type { Params } from '../../../shared/ipc/media'

type Role = 'chat' | 'background'
type Saved = Omit<AiSettings, Role | 'executionMode'> & Record<Role, { baseUrl: string; model: string }>
const defaults: Saved = {
  chat: { baseUrl: '', model: '' },
  background: { baseUrl: '', model: '' },
  autoAsr: 'offline',
  defaultAsr: 'offline',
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
    if (!saved) return defaults
    const previous = JSON.parse(saved) as Saved
    return {
      ...previous,
      defaultAsr: previous.defaultAsr ?? (previous.autoAsr === 'off' ? 'offline' : previous.autoAsr),
    }
  }
  executionMode(mode?: AiSettings['executionMode']): AiSettings['executionMode'] {
    if (mode) this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('agent_mode',?)").run(mode)
    return this.db.prepare("SELECT value FROM media_settings WHERE key='agent_mode'").pluck().get() === 'direct'
      ? 'direct' : 'confirm'
  }
  public(): AiSettings {
    const prefs = this.read()
    const endpoint = (r: Role) => ({
      ...prefs[r],
      hasKey: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('ai.' + r),
    })
    return { ...prefs, chat: endpoint('chat'), background: endpoint('background'), executionMode: this.executionMode() }
  }
  save(input: Params<'aiSaveSettings'>) {
    this.loading = undefined
    const old = this.read(),
      next: Saved = { ...input, defaultAsr: input.autoAsr === 'off' ? old.defaultAsr : input.autoAsr }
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
  private loading?: ReturnType<AgentSettings['load']>
  private async load() {
    const { ModelRuntime, ModelRegistry, getAgentDir } = await import('@earendil-works/pi-coding-agent')
    const dir = getAgentDir()
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: join(dir, 'models.json'),
    })
    const registry = new ModelRegistry(runtime)
    const spec = {
      input: ['text'] as ['text'],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000,
      maxTokens: 4096,
    }
    if (!runtime.getProvider('dashscope'))
      runtime.registerProvider('dashscope', {
        name: '通义千问 · 百炼',
        api: 'openai-completions',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: process.env.DASHSCOPE_API_KEY ? '${DASHSCOPE_API_KEY}' : undefined,
        models: [{ ...spec, id: 'qwen3-omni-flash', name: 'Qwen3 Omni Flash' }],
      })
    const openai = runtime.getModels('openai')[0]
    const preset: Model<'openai-completions'> | undefined = openai && {
      ...spec,
      api: 'openai-completions',
      provider: 'openai',
      id: 'gpt-audio',
      name: 'GPT Audio',
      baseUrl: openai.baseUrl,
    }

    for (const { key } of this.db
      .prepare("SELECT key FROM vault_entries WHERE key LIKE 'pi.provider.%'")
      .all() as { key: string }[])
      await runtime.setRuntimeApiKey(key.slice(12), this.vault.get(key)!)
    // 保留升级前已配置的私有服务，仍由 pi 统一处理鉴权、协议和流式输出。
    for (const role of ['chat', 'background'] as const) {
      const { model: id, baseUrl } = this.read()[role]
      if (id) {
        runtime.registerProvider('lcut-' + role, {
          baseUrl,
          api: 'openai-completions',
          models: [
            {
              id,
              name: id,
              input: ['text'],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32768,
              maxTokens: 4096,
              compat: {
                supportsDeveloperRole: false,
                supportsStore: false,
                supportsStrictMode: false,
                maxTokensField: 'max_tokens',
              },
            },
          ],
        })
        await runtime.setRuntimeApiKey('lcut-' + role, this.vault.get('ai.' + role) || 'local')
      }
    }
    return { runtime, registry, preset }
  }
  private models() {
    return (this.loading ??= this.load().catch((e) => {
      this.loading = undefined
      throw e
    }))
  }
  private prefs(): Pick<Catalog, 'selection' | 'thinking'> {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='pi.selection'").pluck().get() as
      | string
      | undefined
    if (row) return JSON.parse(row)
    const old = this.read()
    const legacy = (r: Role) => (old[r].model ? { provider: 'lcut-' + r, id: old[r].model } : null)
    return {
      selection: { chat: legacy('chat'), background: legacy('background'), audio: null },
      thinking: 'off',
    }
  }
  automation(input: Params<'automation'>) {
    this.db
      .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('agent',?)")
      .run(
        JSON.stringify({
          ...this.read(),
          ...input,
          defaultAsr: input.defaultAsr ?? (input.autoAsr === 'off' ? this.read().defaultAsr : input.autoAsr),
        }),
      )
  }
  private disabledProviders(): Set<string> {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='pi.disabled_providers'").pluck().get() as
      | string
      | undefined
    return new Set(row ? JSON.parse(row) : [])
  }
  async disableProvider({ provider, disabled }: Params<'aiDisableProvider'>) {
    const { runtime } = await this.models()
    if (!runtime.getProvider(provider)) throw new Error('提供商不存在')
    const providers = this.disabledProviders()
    if (disabled) providers.add(provider)
    else providers.delete(provider)
    this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('pi.disabled_providers',?)")
      .run(JSON.stringify([...providers]))
  }
  async testProvider(provider: string): Promise<ProviderTest> {
    const started = Date.now()
    const { runtime, registry } = await this.models()
    const models = registry.getAll().filter((m) => m.provider === provider && m.input.includes('text'))
    const model = models.find((m) => !m.reasoning && !/embed|image|tts|live|audio/i.test(m.id)) ?? models[0]
    const result = (ok: boolean, message: string): ProviderTest =>
      ({ ok, model: model?.id ?? '', durationMs: Date.now() - started, message })
    if (!model) return result(false, '此提供商没有可用于测试的对话模型')
    if (this.disabledProviders().has(provider)) return result(false, '请在 Lcut 中恢复启用此提供商后再测试')
    if (!runtime.hasConfiguredAuth(provider)) return result(false, '请先保存有效的 API Key 或完成 pi 授权')
    const signal = AbortSignal.timeout(15_000)
    try {
      const reply = await runtime.completeSimple(model, {
        messages: [{ role: 'user', timestamp: Date.now(), content: '回复 OK。' }],
      }, { signal, maxTokens: 16 })
      signal.throwIfAborted()
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted')
        throw new Error(reply.errorMessage || '提供商未完成请求')
      return result(true, '提供商已响应')
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      const detail = signal.aborted ? '请求超过 15 秒。' + raw : raw
      const suggestion = /401|403|invalid.{0,10}key|unauthori[sz]ed/i.test(detail)
        ? '请更新 API Key 或检查模型访问权限'
        : /402|429|quota|credit|balance|billing/i.test(detail)
          ? '请检查余额、配额和请求限流'
          : '请检查网络代理、服务地址和模型可用性'
      const key = this.vault.get('pi.provider.' + provider)
      return result(false, (key ? detail.replaceAll(key, '***') : detail) +
        '。' + suggestion + '，也可在 Lcut 中停用此提供商。')
    }
  }
  async catalog(): Promise<Catalog> {
    const { runtime, registry, preset } = await this.models()
    const disabled = this.disabledProviders()
    const prefs = this.prefs(),
      available = new Set(registry.getAvailable().map((m) => m.provider + '\n' + m.id))
    const models = registry.getAll().map((m) => ({
      provider: m.provider,
      id: m.id,
      name: m.name,
      reasoning: !!m.reasoning,
      ready: !disabled.has(m.provider) && available.has(m.provider + '\n' + m.id),
      audio: audioFormat(m) !== undefined,
    }))
    if (preset && !models.some((m) => m.provider === preset.provider && m.id === preset.id))
      models.push({
        provider: preset.provider,
        id: preset.id,
        name: preset.name,
        reasoning: false,
        ready: !disabled.has('openai') && runtime.hasConfiguredAuth('openai'),
        audio: true,
      })
    const providers = runtime.getProviders().map((p) => ({
      id: p.id,
      name: registry.getProviderDisplayName(p.id),
      oauth: !!p.auth.oauth,
      signedIn: runtime.isUsingOAuth(p.id),
      disabled: disabled.has(p.id),
      ready: !disabled.has(p.id) && runtime.hasConfiguredAuth(p.id),
      local: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('pi.provider.' + p.id),
    }))
    return { ...prefs, models, providers }
  }
  private loginFlow?: {
    view: ProviderLogin
    control: AbortController
    url?: string
    answer?: (value: string) => void
    done?: Promise<void>
  }
  loginState() {
    return this.loginFlow?.view ?? null
  }
  loginUrl() {
    const url = this.loginFlow?.url
    if (!url || new URL(url).protocol !== 'https:') throw new Error('暂无可用的授权页面')
    return url
  }
  answer(value: string) {
    if (!this.loginFlow?.answer) throw new Error('授权流程未等待输入')
    this.loginFlow.answer(value)
  }
  cancelLogin() {
    this.loginFlow?.control.abort()
  }
  async stop() {
    this.cancelLogin()
    await this.loginFlow?.done
    if (this.loading) await (await this.loading).runtime.settleCredentialWrites()
  }
  async logout(provider: string) {
    const { runtime } = await this.models()
    await runtime.logout(provider)
  }
  async login(provider: string) {
    const { runtime } = await this.models()
    if (!runtime.getProvider(provider)?.auth.oauth) throw new Error('此提供商没有 pi OAuth 登录流程')
    if (this.loginFlow?.view.status === 'working') throw new Error('请先完成或取消正在进行的登录')
    const control = new AbortController()
    const flow: NonNullable<AgentSettings['loginFlow']> = {
      control,
      view: { provider, status: 'working', message: '正在连接提供商…', link: false },
    }
    this.loginFlow = flow
    flow.done = runtime
      .login(provider, 'oauth', {
        signal: control.signal,
        notify: (event) => {
          if (event.type === 'auth_url' || event.type === 'device_code') {
            flow.url = event.type === 'auth_url' ? event.url : event.verificationUri
            flow.view.link = true
            flow.view.code = event.type === 'device_code' ? event.userCode : undefined
            flow.view.message =
              event.type === 'auth_url' ? event.instructions || '请在浏览器完成授权' : '在授权页输入设备码'
          } else flow.view.message = event.message
        },
        prompt: (p) =>
          new Promise<string>((resolve, reject) => {
            const signal = p.signal ? AbortSignal.any([control.signal, p.signal]) : control.signal
            signal.throwIfAborted()
            flow.view.prompt = {
              label: p.message,
              secret: p.type === 'secret' || p.type === 'manual_code',
              options: p.type === 'select' ? [...p.options] : undefined,
            }
            const clear = () => {
              flow.answer = undefined
              delete flow.view.prompt
              signal.removeEventListener('abort', abort)
            }
            const abort = () => {
              clear()
              reject(signal.reason)
            }
            signal.addEventListener('abort', abort, { once: true })
            flow.answer = (value) => {
              clear()
              resolve(value)
            }
          }),
      })
      .then(
        () => {
          flow.view = { provider, status: 'done', message: 'pi 登录已完成', link: false }
        },
        (e) => {
          flow.view = {
            provider,
            status: 'error',
            message: control.signal.aborted ? '登录已取消' : String(e),
            link: false,
          }
        },
      )
  }
  async choose(x: Params<'aiChoose'>) {
    const { registry, preset } = await this.models(),
      prefs = this.prefs()
    if (x.model) {
      if (this.disabledProviders().has(x.model.provider)) throw new Error('此提供商已在 Lcut 停用，请重新选择模型')
      const m =
        registry.find(x.model.provider, x.model.id) ??
        (x.role === 'audio' && x.model.provider === preset?.provider && x.model.id === preset.id
          ? preset
          : undefined)
      if (!m || (x.role === 'audio' && !audioFormat(m))) throw new Error('所选模型不支持此用途')
    }
    prefs.selection[x.role] = x.model
    if (x.thinking) prefs.thinking = x.thinking
    this.db
      .prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('pi.selection',?)")
      .run(JSON.stringify(prefs))
  }
  async providerKey(x: Params<'aiProviderKey'>) {
    const { runtime } = await this.models()
    if (!runtime.getProvider(x.provider)) throw new Error('提供商不存在')
    const k = 'pi.provider.' + x.provider
    if (x.key) {
      await runtime.setRuntimeApiKey(x.provider, x.key)
      this.vault.set(k, x.key)
    } else {
      await runtime.removeRuntimeApiKey(x.provider)
      this.vault.remove(k)
    }
  }
  private async resolve(role: Role | 'audio') {
    const { registry, runtime, preset } = await this.models(),
      { selection, thinking } = this.prefs()
    const disabled = this.disabledProviders()
    const selected = selection[role] ?? (role === 'background' ? selection.chat : null)
    if (role === 'audio' && selected && disabled.has(selected.provider))
      throw new Error('所选音频模型的提供商已停用，请在设置中重新选择有效的音频模型')
    const active = selected && !disabled.has(selected.provider) ? selected : null
    const model = active
      ? (registry.find(active.provider, active.id) ??
        (role === 'audio' && active.provider === preset?.provider && active.id === preset.id
          ? preset
          : undefined))
      : role === 'audio'
        ? undefined
        : registry.getAvailable().find((m) => !disabled.has(m.provider))
    if (role === 'audio' && (!model || !audioFormat(model) || !runtime.hasConfiguredAuth(model.provider)))
      throw new Error('请选择有效且已授权的音频模型，或配置独立语音服务')
    if (!model) throw new Error('请在设置中选择已授权的模型')
    return { model, runtime, thinking }
  }
  async audioSelection() {
    const selection = this.prefs().selection.audio
    if (!selection) return null
    const { runtime, registry, preset } = await this.models()
    const model = registry.find(selection.provider, selection.id) ??
      (selection.provider === preset?.provider && selection.id === preset.id ? preset : undefined)
    return {
      label: selection.provider + ' / ' + selection.id,
      ready: !!model && !!audioFormat(model) && !this.disabledProviders().has(selection.provider) &&
        runtime.hasConfiguredAuth(selection.provider),
    }
  }

  async transcribe(wav: Buffer, hotwords: string, signal: AbortSignal) {
    const { model, runtime } = await this.resolve('audio')
    return transcribeAudio(model, wav, hotwords, signal, async (context, options) => {
      if (model.provider === 'openai' && model.id === 'gpt-audio') {
        const auth = await (await this.models()).registry.getApiKeyAndHeaders(model)
        if (!auth.ok) throw new Error(auth.error)
        return completeAudio(
          { ...model, api: 'openai-completions', baseUrl: auth.baseUrl ?? model.baseUrl },
          context,
          { ...options, apiKey: auth.apiKey, headers: auth.headers },
        )
      }
      return runtime.completeSimple(model, context, options)
    })
  }
  async agent(role: Role, systemPrompt: string, tools: AgentTool[] = [], messages: AgentMessage[] = []) {
    const { model, runtime, thinking } = await this.resolve(role)
    const { Agent } = await import('@earendil-works/pi-agent-core')
    return new Agent({
      initialState: {
        model,
        systemPrompt,
        tools,
        messages,
        thinkingLevel: model.reasoning ? thinking : 'off',
      },
      toolExecution: 'sequential',
      streamFn: (m, ctx, opts) => runtime.streamSimple(m, ctx, opts),
    })
  }
}
function audioFormat(m: Model<Api>) {
  if (
    (m.api === 'google-generative-ai' || m.api === 'google-vertex') &&
    (m.provider === 'google' || m.provider === 'google-vertex') &&
    /^gemini-(?:[23][.\d]*-)(?:pro|flash)/i.test(m.id) &&
    !/image|tts|live|embedding/i.test(m.id)
  )
    return 'gemini'
  if (m.api === 'openai-completions' && /(?:audio|omni)/i.test(m.id)) return 'openai'
}

async function completeAudio(
  model: Model<'openai-completions'>,
  context: Context,
  options: SimpleStreamOptions,
) {
  const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions')
  const { normalizeContext } = await import('@earendil-works/pi-ai')
  return streamSimple(model, normalizeContext(context), options).result()
}

export function independentAudio(
  baseUrl: string,
  id: string,
  key: string | undefined,
  wav: Buffer,
  hotwords: string,
  signal: AbortSignal,
) {
  const model: Model<'openai-completions'> = {
    id,
    name: id,
    provider: 'lcut-audio',
    api: 'openai-completions',
    baseUrl,
    input: ['text'],
    reasoning: false,
    contextWindow: 32000,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  return transcribeAudio(
    model,
    wav,
    hotwords,
    signal,
    (context, options) => completeAudio(model, context, { ...options, apiKey: key || 'local' }),
    'openai',
  )
}

async function transcribeAudio(
  model: Model<Api>,
  wav: Buffer,
  hotwords: string,
  signal: AbortSignal,
  complete: (context: Context, options: SimpleStreamOptions) => Promise<AssistantMessage>,
  format = audioFormat(model),
) {
  if (!format) throw new Error('所选模型无法接收音频')
  const data = wav.toString('base64')
  const text = '逐字转写这段语音，只输出原文，无人声时输出空文本。以下是拼写参考：' + hotwords
  const result = await complete(
    { messages: [{ role: 'user', timestamp: Date.now(), content: text }] },
    {
      signal,
      onPayload: (raw) => {
        if (format === 'gemini') {
          const p = raw as { contents: { parts: unknown[] }[] }
          p.contents.at(-1)!.parts.push({ inlineData: { mimeType: 'audio/wav', data } })
        } else {
          const p = raw as { messages: { content: unknown }[] }
          p.messages.at(-1)!.content = [
            { type: 'text', text },
            {
              type: 'input_audio',
              input_audio: {
                data:
                  /dashscope\./i.test(model.baseUrl) || model.provider === 'dashscope'
                    ? 'data:audio/wav;base64,' + data
                    : data,
                format: 'wav',
              },
            },
          ]
        }
        return raw
      },
    },
  )
  signal.throwIfAborted()
  if (result.stopReason === 'error') throw new Error(result.errorMessage || '语音识别服务返回错误')
  return result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim()
}
