import { endpoint } from '../../../shared/ipc/endpoint'
import { hotwordRules, mediaInputs, type MediaConfig, type Params } from '../../../shared/ipc/media'

type Endpoint = Params<'saveConfig'>['cloud']
export type ConfigDraft = {
  cloud: NonNullable<Endpoint>
  embedding: NonNullable<Endpoint>
  audio: { mode: 'pi' | 'custom'; endpoint: NonNullable<Endpoint> }
  quietSeconds: string
  hotwords: string
}

export const fromConfig = (config: MediaConfig): ConfigDraft => ({
  cloud: { ...config.cloud },
  embedding: { ...config.embedding },
  audio: { mode: config.audio.mode, endpoint: { ...config.audio.endpoint } },
  quietSeconds: String(config.quietSeconds),
  hotwords: config.hotwords,
})

function validEndpoint(value: NonNullable<Endpoint>, required = false) {
  const parsed = endpoint.safeParse({ ...value, baseUrl: value.baseUrl.trim().replace(/\/+$/, '') })
  if (!parsed.success) return
  const { baseUrl, model, key } = parsed.data
  if (baseUrl && model || !required && !baseUrl && !model && !key) return parsed.data
}

export function configChanges(draft: ConfigDraft, saved: MediaConfig, previous: Params<'saveConfig'> = {}) {
  const patch: Params<'saveConfig'> = {}
  const incomplete = new Set<keyof ConfigDraft>()
  function changeEndpoint(value: NonNullable<Endpoint>, old: MediaConfig['cloud'], key?: string) {
    return value.baseUrl !== old.baseUrl || value.model !== old.model || (value.key !== undefined && value.key !== key)
  }
  for (const kind of ['cloud', 'embedding'] as const) {
    const value = validEndpoint(draft[kind])
    if (!value) incomplete.add(kind)
    else if (changeEndpoint(value, saved[kind], previous[kind]?.key)) patch[kind] = value
  }
  const value = validEndpoint(draft.audio.endpoint, draft.audio.mode === 'custom')
  if (!value && draft.audio.mode === 'custom') incomplete.add('audio')
  else if (draft.audio.mode !== saved.audio.mode ||
    (value && changeEndpoint(value, saved.audio.endpoint, previous.audio?.endpoint.key))) {
    patch.audio = { mode: draft.audio.mode, endpoint: value ?? saved.audio.endpoint }
  }
  const quiet = Number(draft.quietSeconds)
  if (!mediaInputs.saveConfig.shape.quietSeconds.safeParse(quiet).success) incomplete.add('quietSeconds')
  else if (quiet !== saved.quietSeconds) patch.quietSeconds = quiet
  if (!hotwordRules.safeParse(draft.hotwords).success) incomplete.add('hotwords')
  else if (draft.hotwords !== saved.hotwords) patch.hotwords = draft.hotwords
  return { patch, incomplete }
}
