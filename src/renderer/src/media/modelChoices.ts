import type { Catalog } from '../../../shared/ipc/agent'

export function readyModels(models: Catalog['models'], role: keyof Catalog['selection']) {
  return models
    .filter((model) => model.ready && (role === 'audio' ? model.audio : !(model.provider === 'openai' && model.id === 'gpt-audio')))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name))
}
