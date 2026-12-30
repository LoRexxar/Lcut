import { randomBytes } from 'node:crypto'
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import type { Model, Api, Context, SimpleStreamOptions, AssistantMessage } from '@earendil-works/pi-ai'
import type { Store } from '../../db'
import type { Vault } from '../vault'
import { join } from 'node:path'
import {
  asrEngine,
  type AsrEngine,
  type AsrPriority,
  type AiSettings,
  type AuthSource,
  type Catalog,
  type CustomProvider,
  type ProviderLogin,
  type ProviderTest,
  type ResolvedRole,
  type RoleCheckItem,
  type RoleTestResult,
} from '../../../shared/ipc/agent'
import type { Params } from '../../../shared/ipc/media'
import { loadDeclaredAudio, modelKey } from './audio-model-config'
import { parseModelJson } from './highlight-run'

const PROBE_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAA//2Q=='

type StoredCustomProvider = Omit<CustomProvider, 'hasKey'>

type Role = 'chat' | 'background'
type Saved = Omit<AiSettings, Role | 'executionMode'> & Record<Role, { baseUrl: string; model: string }>
const defaults: Saved = {
  chat: { baseUrl: '', model: '' },
  background: { baseUrl: '', model: '' },
  autoAsr: 'offline',
  defaultAsr: 'offline',
  autoSummary: false,
  visualHighlightReview: true,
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
      visualHighlightReview: previous.visualHighlightReview ?? true,
    }
  }
  asrPriority(): AsrPriority {
    const stored = this.db.prepare("SELECT value FROM media_settings WHERE key='asr.priority'").pluck().get() as string | undefined
    if (stored) return JSON.parse(stored)
    const chain = this.legacyAsrPriority(this.read().defaultAsr)
    this.setAsrPriority(chain)
    return chain
  }
  setAsrPriority(chain: AsrPriority) {
    this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('asr.priority',?)").run(JSON.stringify(chain))
  }
  legacyAsrPriority(first: AsrEngine): AsrPriority {
    return [first, ...asrEngine.options.filter((engine) => engine !== first)]
      .map((engine) => ({ engine, enabled: engine === first || engine === 'offline' }))
  }
  executionMode(mode?: AiSettings['executionMode']): AiSettings['executionMode'] {
    if (mode) this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('agent_mode',?)").run(mode)
    return this.db.prepare("SELECT value FROM media_settings WHERE key='agent_mode'").pluck().get() === 'direct'
      ? 'direct' : 'confirm'
  }
  public(): AiSettings {
    const prefs = this.read()
    const defaultAsr = this.asrPriority().find(({ enabled }) => enabled)?.engine ?? prefs.defaultAsr
    const endpoint = (r: Role) => ({
      ...prefs[r],
      hasKey: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('ai.' + r),
    })
    return { ...prefs, defaultAsr, autoAsr: prefs.autoAsr === 'off' ? 'off' : defaultAsr,
      chat: endpoint('chat'), background: endpoint('background'), executionMode: this.executionMode() }
  }
  save(input: Params<'aiSaveSettings'>) {
    this.loading = undefined
    const old = this.read(),
      next: Saved = { ...input, defaultAsr: input.autoAsr === 'off' ? old.defaultAsr : input.autoAsr,
        visualHighlightReview: input.visualHighlightReview ?? old.visualHighlightReview }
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
  setVisualHighlightReview(enabled: boolean) {
    this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('agent',?)")
      .run(JSON.stringify({ ...this.read(), visualHighlightReview: enabled }))
  }

  private readCustomProviders(): StoredCustomProvider[] {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='lcut.custom_providers'").pluck().get() as
      | string
      | undefined
    if (!row) return []
    try {
      const parsed = JSON.parse(row) as StoredCustomProvider[]
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  private writeCustomProviders(items: StoredCustomProvider[]) {
    this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('lcut.custom_providers',?)")
      .run(JSON.stringify(items))
  }
  async saveCustomProvider(input: Params<'aiSaveCustomProvider'>): Promise<CustomProvider> {
    const existing = this.readCustomProviders()
    const id = input.id || 'custom-' + randomBytes(4).toString('hex')
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const dedup = new Map<string, { id: string; name: string; vision: boolean; reasoning: boolean }>()
    for (const m of input.models) {
      const mid = m.id.trim()
      if (!mid) continue
      dedup.set(mid, { id: mid, name: (m.name?.trim() || mid), vision: !!m.vision, reasoning: !!m.reasoning })
    }
    const models = [...dedup.values()]
    if (!models.length) throw new Error('请至少填写一个有效模型 ID')
    const entry: StoredCustomProvider = { id, name: input.name.trim(), api: input.api, baseUrl, models }
    const next = existing.some((item) => item.id === id)
      ? existing.map((item) => (item.id === id ? entry : item))
      : [...existing, entry]
    this.db.transaction(() => {
      this.writeCustomProviders(next)
      if (input.key !== undefined) {
        const vk = 'pi.provider.' + id
        if (input.key) this.vault.set(vk, input.key)
        else this.vault.remove(vk)
      }
    })()
    this.loading = undefined
    await this.models()
    return {
      ...entry,
      hasKey: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('pi.provider.' + id),
    }
  }
  async deleteCustomProvider(id: string) {
    const existing = this.readCustomProviders()
    if (!existing.some((item) => item.id === id)) throw new Error('自定义服务不存在')
    this.db.transaction(() => {
      this.writeCustomProviders(existing.filter((item) => item.id !== id))
      this.vault.remove('pi.provider.' + id)
      const disabled = this.disabledProviders()
      if (disabled.delete(id)) {
        this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('pi.disabled_providers',?)")
          .run(JSON.stringify([...disabled]))
      }
      const prefs = this.prefs()
      let changed = false
      for (const role of ['chat', 'background', 'audio'] as const) {
        if (prefs.selection[role]?.provider === id) {
          prefs.selection[role] = null
          changed = true
        }
      }
      if (changed) {
        this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('pi.selection',?)")
          .run(JSON.stringify(prefs))
      }
    })()
    this.loading = undefined
    await this.models()
  }
  async reloadCatalog(): Promise<Catalog> {
    this.loading = undefined
    return this.catalog()
  }

  private loading?: ReturnType<AgentSettings['load']>
  private async load() {
    const { ModelRuntime, ModelRegistry, getAgentDir } = await import('@earendil-works/pi-coding-agent')
    const dir = getAgentDir()
    const modelsPath = join(dir, 'models.json')
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath,
    })
    const declaredAudio = await loadDeclaredAudio(runtime, modelsPath)
    const format = (model: Model<Api>) => audioFormat(model, declaredAudio.has(modelKey(model.provider, model.id)) || undefined)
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
    const presets: Model<'openai-completions'>[] = openai ? ['gpt-audio', 'gpt-4o-audio-preview', 'gpt-4o-mini-audio-preview'].map((id) => ({
      ...spec,
      api: 'openai-completions',
      provider: 'openai',
      id,
      name: id === 'gpt-audio' ? 'GPT Audio' : id,
      baseUrl: openai.baseUrl,
    })) : []

    // 注册用户在 Lcut 中创建的自定义兼容服务
    for (const custom of this.readCustomProviders()) {
      runtime.registerProvider(custom.id, {
        name: custom.name,
        baseUrl: custom.baseUrl,
        api: custom.api,
        models: custom.models.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          input: m.vision ? (['text', 'image'] as ['text', 'image']) : (['text'] as ['text']),
          reasoning: !!m.reasoning,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8192,
          ...(custom.api === 'openai-completions'
            ? {
                compat: {
                  supportsDeveloperRole: false,
                  supportsStore: false,
                  supportsStrictMode: false,
                  maxTokensField: 'max_tokens' as const,
                },
              }
            : {}),
        })),
      })
      const savedKey = this.vault.get('pi.provider.' + custom.id)
      await runtime.setRuntimeApiKey(custom.id, savedKey || 'local')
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
    const findModel = (provider: string, id: string, audio: boolean) => registry.find(provider, id) ??
      (audio && provider === 'openai' ? presets.find((model) => model.id === id) : undefined)
    return { runtime, registry, presets, findModel, format }
  }
  private models() {
    return (this.loading ??= this.load().catch((e) => {
      this.loading = undefined
      throw e
    }))
  }
  private prefs(): Pick<Catalog, 'selection' | 'thinking' | 'highlightThinking'> {
    const row = this.db.prepare("SELECT value FROM media_settings WHERE key='pi.selection'").pluck().get() as
      | string
      | undefined
    if (row) {
      const parsed = JSON.parse(row) as Partial<Pick<Catalog, 'selection' | 'thinking' | 'highlightThinking'>>
      return {
        selection: parsed.selection ?? { chat: null, background: null, audio: null },
        thinking: parsed.thinking ?? 'off',
        highlightThinking: parsed.highlightThinking ?? 'off',
      }
    }
    const old = this.read()
    const legacy = (r: Role) => (old[r].model ? { provider: 'lcut-' + r, id: old[r].model } : null)
    return {
      selection: { chat: legacy('chat'), background: legacy('background'), audio: null },
      thinking: 'off',
      highlightThinking: 'off',
    }
  }
  setHighlightThinking(level: Catalog['thinking']) {
    const prefs = this.prefs()
    prefs.highlightThinking = level
    this.db.prepare("INSERT OR REPLACE INTO media_settings(key,value) VALUES('pi.selection',?)")
      .run(JSON.stringify(prefs))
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
  private authSourceOf(
    runtime: Awaited<ReturnType<AgentSettings['load']>>['runtime'],
    provider: string,
  ): AuthSource {
    if (this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('pi.provider.' + provider)) return 'lcut'
    if (this.readCustomProviders().some((c) => c.id === provider)) return 'none'
    if (runtime.isUsingOAuth(provider)) return 'oauth'
    if (runtime.hasConfiguredAuth(provider)) return 'pi_or_env'
    return 'none'
  }
  private sanitizeError(provider: string, raw: string) {
    const key = this.vault.get('pi.provider.' + provider)
    return (key ? raw.replaceAll(key, '***') : raw).slice(0, 600)
  }
  private suggestFix(detail: string, kind: 'stream' | 'json' | 'vision', thinking: string) {
    if (/401|403|invalid.{0,10}key|unauthori[sz]ed|authentication/i.test(detail))
      return '鉴权失败：请检查 API Key、OAuth 登录状态或该密钥对当前模型的访问权限'
    if (/404|model.{0,20}not found|does not exist|unknown model/i.test(detail))
      return '模型不存在或路径错误：请核对 Base URL（通常需含 /v1）与模型 ID 拼写'
    if (/402|429|quota|credit|balance|billing|rate.?limit/i.test(detail))
      return '额度或限流异常：请检查账户余额、配额或并发限流'
    if (/timeout|timed out|超时|aborted/i.test(detail)) {
      if (thinking !== 'off') return '请求超时：当前开启了推理思考，建议将思考档位切回「关闭」或换用更快的模型'
      return '请求超时：请检查网络代理、服务地址连通性或中转站延迟'
    }
    if (kind === 'vision')
      return '当前接口或模型不支持图像输入：建议关闭「VLM 九宫格画面复核」，或改用实际支持视觉的模型'
    if (kind === 'json')
      return '模型未能返回合法 JSON：AI 高光依赖结构化 JSON 输出，建议更换遵循指令更稳定的模型或关闭思考档位'
    if (/400|invalid.{0,15}param|unsupported|thinking|reasoning|max_tokens/i.test(detail))
      return '接口参数不兼容：请检查协议类型（OpenAI Completions / Responses / Anthropic）或关闭思考/推理开关'
    return '请检查网络代理、接口地址（Base URL）、协议类型和模型可用性'
  }
  private async probeStream(
    runtime: Awaited<ReturnType<AgentSettings['load']>>['runtime'],
    model: Model<Api>,
    context: Context,
    thinking: 'off' | 'low' | 'medium' | 'high',
    timeoutMs: number,
    maxTokens = 64,
  ) {
    const started = Date.now()
    let firstOutputMs: number | undefined
    const signal = AbortSignal.timeout(timeoutMs)
    const opts: SimpleStreamOptions = {
      signal,
      maxTokens,
      ...(model.reasoning && thinking !== 'off' ? { reasoning: thinking } : {}),
    }
    const stream = runtime.streamSimple(model, context, opts)
    for await (const event of stream) {
      if (firstOutputMs === undefined && event.type !== 'start') firstOutputMs = Date.now() - started
    }
    const reply = await stream.result()
    const durationMs = Date.now() - started
    signal.throwIfAborted()
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
      throw new Error(reply.errorMessage || '模型未完成响应')
    }
    const text = reply.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('').trim()
    return { text, durationMs, firstOutputMs: firstOutputMs ?? durationMs, stopReason: reply.stopReason }
  }
  async testProvider(provider: string): Promise<ProviderTest> {
    const started = Date.now()
    const { runtime, registry, findModel } = await this.models()
    const prefs = this.prefs()
    const preferred = [prefs.selection.chat, prefs.selection.background]
      .find((sel) => sel?.provider === provider)
    const models = registry.getAll().filter((m) => m.provider === provider && m.input.includes('text'))
    const model =
      (preferred ? findModel(preferred.provider, preferred.id, false) : undefined) ??
      models.find((m) => !m.reasoning && !/embed|image|tts|live|audio/i.test(m.id)) ??
      models[0]
    const authSource = this.authSourceOf(runtime, provider)
    const result = (ok: boolean, message: string, firstOutputMs?: number): ProviderTest => ({
      ok,
      model: model?.id ?? '',
      baseUrl: model?.baseUrl ?? '',
      api: model?.api ?? '',
      authSource,
      firstOutputMs,
      durationMs: Date.now() - started,
      message,
    })
    if (!model) return result(false, '此提供商没有可用于测试的对话模型')
    if (this.disabledProviders().has(provider)) return result(false, '请在 Lcut 中恢复启用此提供商后再测试')
    if (!runtime.hasConfiguredAuth(provider)) return result(false, '请先保存有效的 API Key 或完成 pi 授权')
    try {
      const probe = await this.probeStream(
        runtime,
        model,
        { messages: [{ role: 'user', timestamp: Date.now(), content: '回复 OK。' }] },
        'off',
        20_000,
        32,
      )
      return result(true, `流式接口已响应（首字 ${probe.firstOutputMs} ms）`, probe.firstOutputMs)
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      const detail = this.sanitizeError(provider, raw)
      return result(false, `${detail}。${this.suggestFix(detail, 'stream', 'off')}，也可在 Lcut 中停用此提供商。`)
    }
  }
  async testRole(role: Role): Promise<RoleTestResult> {
    const started = Date.now()
    const { runtime, registry, findModel } = await this.models()
    const prefs = this.prefs()
    const disabled = this.disabledProviders()
    const explicit = prefs.selection[role] ?? (role === 'background' ? prefs.selection.chat : null)
    const automatic = !explicit || disabled.has(explicit.provider)
    const thinking = role === 'background' ? prefs.highlightThinking : prefs.thinking
    let model: Model<Api> | undefined
    let resolveIssue: string | undefined
    if (explicit && disabled.has(explicit.provider)) {
      resolveIssue = `所选提供商 ${explicit.provider} 已在 Lcut 停用`
    } else if (explicit) {
      model = findModel(explicit.provider, explicit.id, false)
      if (!model) resolveIssue = `模型 ${explicit.provider}/${explicit.id} 未在当前目录中找到`
    } else {
      model = registry.getAvailable().find((m) => !disabled.has(m.provider))
      if (!model) resolveIssue = '当前没有已授权的可用模型'
    }
    if (!model) {
      return {
        ok: false,
        role,
        provider: explicit?.provider ?? '',
        model: explicit?.id ?? '',
        baseUrl: '',
        api: '',
        authSource: explicit ? this.authSourceOf(runtime, explicit.provider) : 'none',
        thinking,
        automatic,
        durationMs: Date.now() - started,
        fixAction: 'edit_provider',
        checks: [{
          id: 'stream',
          label: '连接与流式响应',
          ok: false,
          durationMs: Date.now() - started,
          detail: resolveIssue || '未解析到可用模型',
          suggestion: '请在上方重新选择已授权模型，或在下方添加/修复对应提供商配置',
        }],
      }
    }
    const authSource = this.authSourceOf(runtime, model.provider)
    const effectiveThinking = model.reasoning ? thinking : 'off'
    const checks: RoleCheckItem[] = []
    let fixAction: RoleTestResult['fixAction']

    if (!runtime.hasConfiguredAuth(model.provider)) {
      return {
        ok: false,
        role,
        provider: model.provider,
        model: model.id,
        baseUrl: model.baseUrl,
        api: model.api,
        authSource,
        thinking: effectiveThinking,
        automatic,
        durationMs: Date.now() - started,
        fixAction: 'edit_provider',
        checks: [{
          id: 'stream',
          label: '连接与流式响应',
          ok: false,
          durationMs: Date.now() - started,
          detail: `提供商 ${model.provider} 尚未配置有效密钥或登录授权`,
          suggestion: '请在下方填写并保存该提供商的 API Key 或完成登录',
        }],
      }
    }

    // 1. 真实流式链路检测（按该角色实际思考档位）
    const streamStart = Date.now()
    try {
      const probe = await this.probeStream(
        runtime,
        model,
        { messages: [{ role: 'user', timestamp: Date.now(), content: '回复 OK。' }] },
        effectiveThinking,
        effectiveThinking === 'off' ? 25_000 : 45_000,
        effectiveThinking === 'off' ? 64 : 256,
      )
      checks.push({
        id: 'stream',
        label: '连接与流式响应',
        ok: true,
        durationMs: probe.durationMs,
        firstOutputMs: probe.firstOutputMs,
        detail: `首字 ${probe.firstOutputMs} ms · 总耗时 ${probe.durationMs} ms · 结束原因 ${probe.stopReason}`,
      })
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      const detail = this.sanitizeError(model.provider, raw)
      if (/timeout|timed out|超时/i.test(detail) && effectiveThinking !== 'off' && role === 'background') fixAction = 'thinking_off'
      else fixAction = 'edit_provider'
      checks.push({
        id: 'stream',
        label: '连接与流式响应',
        ok: false,
        durationMs: Date.now() - streamStart,
        detail,
        suggestion: this.suggestFix(detail, 'stream', effectiveThinking),
      })
      return {
        ok: false,
        role,
        provider: model.provider,
        model: model.id,
        baseUrl: model.baseUrl,
        api: model.api,
        authSource,
        thinking: effectiveThinking,
        automatic,
        durationMs: Date.now() - started,
        checks,
        fixAction,
      }
    }

    // 2. 后台高光角色：实测 JSON 结构化输出（与 AI 高光一致）
    if (role === 'background') {
      const jsonStart = Date.now()
      try {
        const probe = await this.probeStream(
          runtime,
          model,
          {
            messages: [{
              role: 'user',
              timestamp: Date.now(),
              content: '只返回一个合法 JSON 对象，不要输出任何额外解释：{"ok":true,"status":"ready"}',
            }],
          },
          effectiveThinking,
          effectiveThinking === 'off' ? 25_000 : 45_000,
          effectiveThinking === 'off' ? 96 : 256,
        )
        const parsed = parseModelJson(probe.text, probe.stopReason)
        if (!parsed.ok) {
          fixAction ??= effectiveThinking !== 'off' ? 'thinking_off' : 'edit_provider'
          checks.push({
            id: 'json',
            label: '高光 JSON 输出',
            ok: false,
            durationMs: probe.durationMs,
            firstOutputMs: probe.firstOutputMs,
            detail: `返回内容无法解析为单个 JSON（${parsed.code}，结束原因 ${probe.stopReason}）`,
            suggestion: this.suggestFix(parsed.code, 'json', effectiveThinking),
          })
        } else {
          checks.push({
            id: 'json',
            label: '高光 JSON 输出',
            ok: true,
            durationMs: probe.durationMs,
            firstOutputMs: probe.firstOutputMs,
            detail: `已返回合法 JSON 对象 · ${probe.durationMs} ms`,
          })
        }
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error)
        const detail = this.sanitizeError(model.provider, raw)
        fixAction ??= /timeout|超时/i.test(detail) && effectiveThinking !== 'off' ? 'thinking_off' : 'edit_provider'
        checks.push({
          id: 'json',
          label: '高光 JSON 输出',
          ok: false,
          durationMs: Date.now() - jsonStart,
          detail,
          suggestion: this.suggestFix(detail, 'json', effectiveThinking),
        })
      }

      // 3. 若启用 VLM 九宫格画面复核，实测实际视觉模型是否真正接受图片输入
      const visual = await this.visualReviewModel()
      if (this.read().visualHighlightReview && visual) {
        const visStart = Date.now()
        try {
          const probe = await this.probeStream(
            runtime,
            visual.model,
            {
              messages: [{
                role: 'user',
                timestamp: Date.now(),
                content: [
                  { type: 'text', text: '这张测试图能否正常读取？只需回复 OK。' },
                  { type: 'image', mimeType: 'image/jpeg', data: PROBE_JPEG_BASE64 },
                ],
              }],
            },
            visual.model.reasoning ? prefs.highlightThinking : 'off',
            35_000,
            64,
          )
          checks.push({
            id: 'vision',
            label: `VLM 视觉复核（${visual.model.provider}/${visual.model.id}）`,
            ok: true,
            durationMs: probe.durationMs,
            firstOutputMs: probe.firstOutputMs,
            detail: `图像输入已通过 · 首字 ${probe.firstOutputMs} ms · 总耗时 ${probe.durationMs} ms`,
          })
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error)
          const detail = this.sanitizeError(visual.model.provider, raw)
          fixAction ??= 'disable_visual'
          checks.push({
            id: 'vision',
            label: `VLM 视觉复核（${visual.model.provider}/${visual.model.id}）`,
            ok: false,
            durationMs: Date.now() - visStart,
            detail,
            suggestion: this.suggestFix(detail, 'vision', prefs.highlightThinking),
          })
        }
      }
    }

    return {
      ok: checks.every((c) => c.ok),
      role,
      provider: model.provider,
      model: model.id,
      baseUrl: model.baseUrl,
      api: model.api,
      authSource,
      thinking: effectiveThinking,
      automatic,
      durationMs: Date.now() - started,
      checks,
      fixAction,
    }
  }
  private describeRole(
    runtime: Awaited<ReturnType<AgentSettings['load']>>['runtime'],
    registry: Awaited<ReturnType<AgentSettings['load']>>['registry'],
    findModel: Awaited<ReturnType<AgentSettings['load']>>['findModel'],
    role: Role,
    customIds: Set<string>,
  ): ResolvedRole | null {
    const prefs = this.prefs()
    const disabled = this.disabledProviders()
    const explicit = prefs.selection[role] ?? (role === 'background' ? prefs.selection.chat : null)
    const thinking = role === 'background' ? prefs.highlightThinking : prefs.thinking
    const automatic = !explicit || disabled.has(explicit.provider)
    const model = explicit && !disabled.has(explicit.provider)
      ? findModel(explicit.provider, explicit.id, false)
      : registry.getAvailable().find((m) => !disabled.has(m.provider))
    if (!model) {
      if (!explicit) return null
      return {
        provider: explicit.provider,
        id: explicit.id,
        name: explicit.id,
        baseUrl: '',
        api: '',
        authSource: this.authSourceOf(runtime, explicit.provider),
        thinking,
        vision: false,
        reasoning: false,
        automatic: false,
        ready: false,
        custom: customIds.has(explicit.provider),
        issue: disabled.has(explicit.provider) ? '提供商已停用' : '模型不在当前目录中',
      }
    }
    const authSource = this.authSourceOf(runtime, model.provider)
    const ready = !disabled.has(model.provider) && runtime.hasConfiguredAuth(model.provider)
    return {
      provider: model.provider,
      id: model.id,
      name: model.name,
      baseUrl: model.baseUrl,
      api: model.api,
      authSource,
      thinking: model.reasoning ? thinking : 'off',
      vision: model.input.includes('image'),
      reasoning: !!model.reasoning,
      automatic,
      ready,
      custom: customIds.has(model.provider),
      issue: !ready ? '未配置有效密钥或授权' : undefined,
    }
  }
  async catalog(): Promise<Catalog> {
    const { runtime, registry, presets, findModel, format } = await this.models()
    const disabled = this.disabledProviders()
    const prefs = this.prefs(),
      available = new Set(registry.getAvailable().map((m) => m.provider + '\n' + m.id))
    const customStored = this.readCustomProviders()
    const customIds = new Set(customStored.map((c) => c.id))
    const customProviders: CustomProvider[] = customStored.map((c) => ({
      ...c,
      hasKey: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('pi.provider.' + c.id),
    }))
    const allModels = registry.getAll()
    const models = allModels.map((m) => ({
      provider: m.provider,
      id: m.id,
      name: m.name,
      reasoning: !!m.reasoning,
      ready: !disabled.has(m.provider) && available.has(m.provider + '\n' + m.id),
      audio: format(m) !== undefined,
      vision: m.input.includes('image'),
    }))
    for (const preset of presets.filter((p) => !registry.find(p.provider, p.id)))
      models.push({
        provider: preset.provider,
        id: preset.id,
        name: preset.name,
        reasoning: false,
        ready: !disabled.has('openai') && runtime.hasConfiguredAuth('openai'),
        audio: true,
        vision: false,
      })
    const byProvider = new Map<string, Model<Api>[]>()
    for (const m of allModels) {
      const list = byProvider.get(m.provider)
      if (list) list.push(m)
      else byProvider.set(m.provider, [m])
    }
    const providers = runtime.getProviders().map((p) => {
      const list = byProvider.get(p.id) ?? []
      const first = list[0]
      return {
        id: p.id,
        name: registry.getProviderDisplayName(p.id),
        oauth: !!p.auth.oauth,
        signedIn: runtime.isUsingOAuth(p.id),
        disabled: disabled.has(p.id),
        ready: !disabled.has(p.id) && runtime.hasConfiguredAuth(p.id),
        local: !!this.db.prepare('SELECT 1 FROM vault_entries WHERE key=?').get('pi.provider.' + p.id),
        baseUrl: first?.baseUrl ?? '',
        api: first?.api ?? '',
        authSource: this.authSourceOf(runtime, p.id),
        modelCount: list.length,
        custom: customIds.has(p.id),
      }
    })
    const enabled = this.read().visualHighlightReview
    const visual = await this.visualReviewModel()
    const model = visual ? { provider: visual.model.provider, id: visual.model.id } : null
    const visualResolved: ResolvedRole | null = visual
      ? {
          provider: visual.model.provider,
          id: visual.model.id,
          name: visual.model.name,
          baseUrl: visual.model.baseUrl,
          api: visual.model.api,
          authSource: this.authSourceOf(runtime, visual.model.provider),
          thinking: visual.model.reasoning ? prefs.highlightThinking : 'off',
          vision: true,
          reasoning: !!visual.model.reasoning,
          automatic: false,
          ready: true,
          custom: customIds.has(visual.model.provider),
        }
      : null
    return {
      ...prefs,
      models,
      providers,
      highlightReview: { enabled, model },
      customProviders,
      runtimeError: runtime.getError() ?? null,
      resolved: {
        chat: this.describeRole(runtime, registry, findModel, 'chat', customIds),
        background: this.describeRole(runtime, registry, findModel, 'background', customIds),
        visual: visualResolved,
      },
    }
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
    const { findModel, format } = await this.models(),
      prefs = this.prefs()
    if (x.model) {
      if (this.disabledProviders().has(x.model.provider)) throw new Error('此提供商已在 Lcut 停用，请重新选择模型')
      const m = findModel(x.model.provider, x.model.id, x.role === 'audio')
      if (!m || (x.role === 'audio' && !format(m))) throw new Error('所选模型不支持此用途')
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
  private async resolve(role: Role | 'audio', requireEnabledSelection = false) {
    const { registry, runtime, findModel, format } = await this.models(),
      { selection, thinking } = this.prefs()
    const disabled = this.disabledProviders()
    const selected = selection[role] ?? (role === 'background' ? selection.chat : null)
    if (role === 'audio' && selected && disabled.has(selected.provider))
      throw new Error('所选音频模型的提供商已停用，请在设置中重新选择有效的音频模型')
    if (requireEnabledSelection && selected && disabled.has(selected.provider))
      throw new Error('所选模型的提供商已停用')
    const active = selected && !disabled.has(selected.provider) ? selected : null
    const model = active
      ? findModel(active.provider, active.id, role === 'audio')
      : role === 'audio'
        ? undefined
        : registry.getAvailable().find((m) => !disabled.has(m.provider))
    if (role === 'audio' && (!model || !format(model) || !runtime.hasConfiguredAuth(model.provider)))
      throw new Error('请选择有效且已授权的音频模型，或配置独立语音服务')
    if (!model) throw new Error('请在设置中选择已授权的模型')
    return { model, runtime, thinking, format }
  }
  async hasSubtitleReviewModel() {
    const { selection } = this.prefs()
    if (!selection.background && !selection.chat) return false
    const chosen = await this.resolve('background', true).catch(() => undefined)
    return !!chosen && chosen.runtime.hasConfiguredAuth(chosen.model.provider)
  }
  async visualReviewModel() {
    if (!this.read().visualHighlightReview) return null
    for (const role of ['background', 'chat'] as const) {
      // 所选模型失效时，继续尝试另一用途的已授权模型。
      const resolved = await this.resolve(role, true).catch(() => undefined)
      if (resolved?.model.input.includes('image') && resolved.runtime.hasConfiguredAuth(resolved.model.provider))
        return { role, model: resolved.model }
    }
    return null
  }
  async audioSelection() {
    const selection = this.prefs().selection.audio
    if (!selection) return null
    const { runtime, findModel, format } = await this.models()
    const model = findModel(selection.provider, selection.id, true)
    return {
      label: selection.provider + ' / ' + selection.id,
      ready: !!model && !!format(model) && !this.disabledProviders().has(selection.provider) &&
        runtime.hasConfiguredAuth(selection.provider),
    }
  }

  async transcribe(wav: Buffer, hotwords: string, signal: AbortSignal) {
    const { model, runtime, format } = await this.resolve('audio')
    const payloadFormat = format(model)
    return transcribeAudio(model, wav, hotwords, signal, async (context, options) => {
      if (payloadFormat === 'openai' && (model.provider === 'openai' || model.api === 'openai-responses')) {
        const auth = await (await this.models()).registry.getApiKeyAndHeaders(model)
        if (!auth.ok) throw new Error(auth.error)
        return completeAudio(
          { ...model, api: 'openai-completions', baseUrl: auth.baseUrl ?? model.baseUrl },
          context,
          { ...options, apiKey: auth.apiKey, headers: auth.headers },
        )
      }
      return runtime.completeSimple(model, context, options)
    }, payloadFormat)
  }
  async agent(role: Role, systemPrompt: string, tools: AgentTool[] = [], messages: AgentMessage[] = []) {
    return this.agentFor(await this.resolve(role), systemPrompt, tools, messages)
  }
  async highlightSession() {
    const highlightThinking = this.prefs().highlightThinking
    const background = { ...(await this.resolve('background')), thinking: highlightThinking }
    const visual = await this.visualReviewModel()
    const chat = visual?.role === 'chat' ? { ...(await this.resolve('chat', true)), thinking: highlightThinking } : background
    const describe = ({ model, thinking }: typeof background) =>
      [model.provider, model.id, model.api, model.baseUrl, model.input, model.reasoning ? thinking : 'off']
    return { visual, configuration: [describe(background), visual?.role ?? null, describe(chat), this.read().visualHighlightReview],
      agent: (role: Role, prompt: string) => this.agentFor(role === 'chat' ? chat : background, prompt, [], []) }
  }
  private async agentFor({ model, runtime, thinking }: Awaited<ReturnType<AgentSettings['resolve']>>,
    systemPrompt: string, tools: AgentTool[], messages: AgentMessage[]) {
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
export function audioFormat(m: Pick<Model<Api>, 'provider' | 'api' | 'id'> & { input?: readonly string[] }, declared = m.input?.includes('audio')) {
  if (m.provider === 'opencode' || m.provider.startsWith('opencode-')) return
  if (m.api === 'google-generative-ai' || m.api === 'google-vertex' || m.api === 'google-gemini-cli') {
    if (declared || (['google', 'google-vertex', 'google-gemini-cli'].includes(m.provider) &&
      /^gemini-[23][.\d]*-(?:pro|flash)/i.test(m.id) && !/image|tts|live|embedding/i.test(m.id))) return 'gemini'
  }
  if (m.api === 'openai-completions' || m.api === 'openai-responses') {
    if (declared || (m.provider === 'openai' && /audio/i.test(m.id)) ||
      (m.provider === 'dashscope' && /omni/i.test(m.id))) return 'openai'
  }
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
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  const result = await complete(
    { messages: [{ role: 'user', timestamp: Date.now(), content: text }] },
    {
      signal: requestSignal,
      onPayload: (raw) => {
        if (format === 'gemini') {
          type Content = { contents: { parts: unknown[] }[] }
          const p = raw as Content & { request?: Content }
          const content = p.request ?? p
          content.contents.at(-1)!.parts.push({ inlineData: { mimeType: 'audio/wav', data } })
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
  requestSignal.throwIfAborted()
  if (result.stopReason === 'error' || result.stopReason === 'aborted')
    throw new Error(result.errorMessage || '语音识别服务返回错误')
  return result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim()
}
