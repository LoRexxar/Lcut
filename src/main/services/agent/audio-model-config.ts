import { readFile } from 'node:fs/promises'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'

type ProviderConfig = Parameters<ModelRuntime['registerProvider']>[1]
type ChatModel = Extract<NonNullable<ProviderConfig['models']>[number], { reasoning: boolean }>
type CustomModel = Omit<Partial<ChatModel>, 'input'> & { id: string; input?: string[] }
type CustomProvider = Omit<ProviderConfig, 'models' | 'oauth'> & { models?: CustomModel[]; oauth?: 'radius' }

export const modelKey = (provider: string, id: string) => provider + '\n' + id

export async function loadDeclaredAudio(runtime: ModelRuntime, path: string) {
  const declared = new Set<string>()
  // pi 1.7 只接受 text 和 image，含 audio 的定义通过内存注册，保留原文件。
  if (!runtime.getError()?.startsWith('Invalid models.json schema:')) return declared
  const raw = await readFile(path, 'utf8')
  if (!raw.includes('"audio"')) return declared
  const json = raw.replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*/g,
    (token) => token.startsWith('"') ? token : '').replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
    (token, end) => end ?? token)
  const providers = Object.entries((JSON.parse(json) as { providers: Record<string, CustomProvider> }).providers ?? {})
  if (!providers.some(([, config]) => config.models?.some((model) => model.input?.includes('audio')))) return declared
  for (const [provider, { models, oauth, ...config }] of providers) {
    if (oauth) continue
    runtime.registerProvider(provider, { ...config, models: models?.map((model) => {
      if (model.input?.includes('audio')) declared.add(modelKey(provider, model.id))
      const input = model.input?.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image')
      return { name: model.id, reasoning: false, contextWindow: 128_000, maxTokens: 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...model, input: input?.length ? input : ['text'] }
    }) })
  }
  await runtime.refresh({ allowNetwork: false })
  return declared
}
