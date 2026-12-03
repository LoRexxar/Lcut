import type { Catalog } from '../../../shared/ipc/agent'

export function readyModels(models: Catalog['models'], role: keyof Catalog['selection']) {
  return models
    .filter((model) => model.ready && (role === 'audio' ? model.audio : !(model.provider === 'openai' && model.audio)))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
}

export function audioEmptyMessage(catalog: Catalog) {
  return catalog.providers.some((provider) => provider.ready)
    ? '当前已授权的大模型暂不支持原生音频输入。语音识别需 Google Gemini、OpenAI Audio 或通义千问 Omni，也可切换到「独立配置语音大模型」填入兼容接口。'
    : '暂无已授权的可选模型，请先在设置中配置提供商授权。'
}
