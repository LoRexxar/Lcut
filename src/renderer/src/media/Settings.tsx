import { Pill, Segments } from '../ui'
import { AudioModelHelp, ModelPicker, useModelCatalog } from './ModelPicker'
import { readyModels } from './modelChoices'
import { AsrRefresh, asrLabels } from './AsrRefresh'
import { useEffect, useRef, useState } from 'react'
import { createSaveQueue, useAutoSave } from '../autoSave'
import { configChanges, fromConfig, type ConfigDraft } from './configDraft'
import type { Job } from '../../../shared/ipc'
import type { AsrPriority } from '../../../shared/ipc/agent'
import type { DirectoryPriority } from '../../../shared/ipc/management'
import type { MediaConfig, ModelStatus, Params, MediaResults } from '../../../shared/ipc/media'
import { media, changedJobs, useActions } from './common'

const presets = [
  ['硅基流动 SenseVoice', 'https://api.siliconflow.cn/v1', 'FunAudioLLM/SenseVoiceSmall'],
  ['OpenAI GPT-4o 转写', 'https://api.openai.com/v1', 'gpt-4o-transcribe'],
  ['OpenAI Whisper', 'https://api.openai.com/v1', 'whisper-1'],
  ['Groq Whisper Turbo', 'https://api.groq.com/openai/v1', 'whisper-large-v3-turbo'],
]
const audioPresets = [
  ['通义千问 Omni', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-omni-flash'],
  ['OpenAI GPT Audio', 'https://api.openai.com/v1', 'gpt-audio'],
]
const saveQueue = createSaveQueue()
const incompleteText = '当前项尚未填写完整，补全后自动保存'

function AutoAsrDirectories() {
  const [rows, setRows] = useState<DirectoryPriority[]>()
  const [saved, setSaved] = useState(false)
  const { act, busy } = useActions()
  const refresh = async () => setRows(await media('directoryPriorities', undefined))
  useEffect(() => { void act(refresh) }, [])

  const save = (changes: { id: number; autoAsr: boolean }[]) => void act(async () => {
    setSaved(false)
    try {
      for (const change of changes) await media('setDirectoryAutoAsr', change)
      setSaved(true)
    } finally {
      await refresh()
    }
  })
  const apply = (mode: 'all' | 'local' | 'none') => {
    const changes = (rows ?? []).flatMap((dir) => {
      const autoAsr = mode === 'all' || (mode === 'local' && dir.kind === 'local')
      return autoAsr === dir.autoAsr ? [] : [{ id: dir.id, autoAsr }]
    })
    save(changes.sort((a, b) => Number(b.autoAsr) - Number(a.autoAsr)))
  }
  return (
    <section className="panel media-box media-stack auto-asr-directories" aria-label="自动转写目录范围">
      <div className="media-row">
        <h2>自动转写目录范围</h2>
        {rows && <Pill tone="info">已开启 {rows.filter((dir) => dir.autoAsr).length} / {rows.length} 个目录</Pill>}
      </div>
      <small>全局开启自动转写后，仅下方勾选的目录在新增录像时会自动转写。其他目录仍可随时手动转写或按需初始化。</small>
      {!!rows?.length && <div className="buttons">
        <button disabled={busy} onClick={() => apply('all')}>全部开启</button>
        <button disabled={busy} onClick={() => apply('local')}>仅本地目录</button>
        <button disabled={busy} onClick={() => apply('none')}>全部关闭</button>
        <span role="status">{busy ? '正在保存…' : saved ? '已自动保存' : ''}</span>
      </div>}
      {rows?.length === 0 && <small>请先在录像目录管理中挂载目录。</small>}
      {rows?.map((dir) => <div className="media-row" key={dir.id}>
        <div>
          <b>{dir.name}</b>{' '}
          <Pill tone={dir.kind === 'local' ? 'neutral' : 'info'}>{dir.kind === 'local' ? '本地' : '极空间'}</Pill>
          <small>{dir.groupName ?? '未分组'} · {dir.path || '根目录'}{dir.enabled ? '' : ' · 已停用'}</small>
        </div>
        <label className="inline">
          <input type="checkbox" aria-label={dir.name + ' 自动转写'} checked={dir.autoAsr} disabled={busy}
            onChange={(e) => save([{ id: dir.id, autoAsr: e.target.checked }])} />
          自动转写
        </label>
      </div>)}
    </section>
  )
}
function AsrTest({ engine, beforeTest }: { engine?: Params<'testAsr'>; beforeTest?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [result, show] = useState<MediaResults['testAsr']>()
  const [error, fail] = useState('')
  async function run() {
    setBusy(true)
    show(undefined)
    fail('')
    try {
      await beforeTest?.()
      show(await media('testAsr', engine))
    } catch (error) {
      fail((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="wide asr-test">
      <button type="button" disabled={busy} onClick={() => void run()}>
        {busy ? '正在识别内置样音…' : '测试语音识别'}
      </button>
      <div aria-live="polite">
        {result && (
          <div className="asr-test-result">
            <b>
              {result.modelLabel} · {result.durationMs.toLocaleString('zh-CN')} 毫秒
            </b>
            <p>{result.text}</p>
          </div>
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </div>
  )
}
type EndpointDraft = ConfigDraft['cloud']
function EndpointFields({
  label,
  setup,
  value,
  hasKey,
  options,
  change,
  incomplete,
}: {
  label: string
  setup: string
  value: EndpointDraft
  hasKey: boolean
  options?: string[][]
  change: (v: EndpointDraft, immediate?: boolean) => void
  incomplete?: boolean
}) {
  const preset = options?.find((p) => p[1] === value.baseUrl && p[2] === value.model)?.[0] ?? ''
  return (
    <fieldset className="wide">
      <legend>{label}</legend>
      <small className="wide">{setup}</small>
      {options && (
        <label className="wide">
          服务预设
          <select
            value={preset}
            onChange={(e) => {
              const p = options.find((x) => x[0] === e.target.value)
              if (p) change({ baseUrl: p[1], model: p[2] }, true)
              else change({ baseUrl: '', model: '' }, true)
            }}
          >
            <option value="">自定义兼容接口</option>
            {options.map((p) => (
              <option key={p[0]}>{p[0]}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        Base URL
        <input
          type="url"
          placeholder="https://…/v1"
          value={value.baseUrl}
          onChange={(e) => change({ ...value, baseUrl: e.target.value })}
        />
      </label>
      <label>
        模型 ID
        <input value={value.model} onChange={(e) => change({ ...value, model: e.target.value })} />
      </label>
      <label>
        独立 API Key
        <input
          type="password"
          autoComplete="new-password"
          value={value.key ?? ''}
          placeholder={hasKey ? '已加密保存，留空保持不变' : '接口需要认证时填写'}
          onChange={(e) => change({ ...value, key: e.target.value || undefined })}
        />
      </label>
      {hasKey && (
        <label>
          <input
            type="checkbox"
            checked={value.key === ''}
            onChange={(e) => change({ ...value, key: e.target.checked ? '' : undefined }, true)}
          />
          清除已存密钥
        </label>
      )}
      {incomplete && <small className="wide form-error">{incompleteText}</small>}
    </fieldset>
  )
}

export function MediaSettingsPage({ jobs, openAuth }: { jobs: Job[]; openAuth: () => void }) {
  const [model, setModel] = useState<ModelStatus>(),
    [config, setConfig] = useState<MediaConfig>(),
    [draft, set] = useState<ConfigDraft>()
  const current = useRef<ConfigDraft>(undefined)
  const saved = useRef<MediaConfig>(undefined)
  const previous = useRef<Params<'saveConfig'>>({})
  const mounted = useRef(false)
  const { schedule, flush, flushQuietly, saving, error } = useAutoSave(saveQueue)
  const [refresh, bump] = useState(0),
    { act, setNotice, busy } = useActions()
  const revision = changedJobs(jobs, ['model'])
  useEffect(() => {
    let live = true
    void media('model', undefined).then(
      (m) => {
        if (live) setModel(m)
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [refresh, revision])
  useEffect(() => {
    mounted.current = true
    let live = true
    void saveQueue.wait().then(() => media('config', undefined)).then(
      (c) => {
        if (live) {
          setConfig(saved.current = c)
          set(current.current = fromConfig(c))
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
      mounted.current = false
    }
  }, [])
  function change(update: Partial<ConfigDraft>, immediate = false) {
    if (!current.current) return
    set(current.current = { ...current.current, ...update })
    schedule(async () => {
      const { patch } = configChanges(current.current!, saved.current!, previous.current)
      if (!Object.keys(patch).length) return
      const result = await media('saveConfig', patch)
      saved.current = result
      previous.current = { ...previous.current, ...patch }
      if (mounted.current) setConfig(result)
    }, immediate)
  }
  const changes = draft && config ? configChanges(draft, config, previous.current) : undefined
  const incomplete = changes?.incomplete ?? new Set<keyof ConfigDraft>()
  const pendingSave = saving || !!(changes && Object.keys(changes.patch).length)
  const saveStatus = (className?: string) => config && (
    <span className={className} role="status">
      <Pill tone={error ? 'bad' : incomplete.size ? 'warn' : 'neutral'}>
        {error ? '保存失败' : pendingSave ? '正在保存…' : incomplete.size ? '有待补全项' : '已自动保存'}
      </Pill>
    </span>
  )
  async function beforeTest(kind?: 'audio' | 'cloud') {
    await flush()
    if (!current.current || !saved.current) return
    const pending = configChanges(current.current, saved.current, previous.current).incomplete
    if ((kind && pending.has(kind)) || pending.has('hotwords')) throw new Error(incompleteText)
  }
  const [chain, setChain] = useState<AsrPriority>()
  const [paused, setPaused] = useState(false)
  const [refreshHistory, setRefreshHistory] = useState(false)
  const modelCatalog = useModelCatalog()
  const piSelection = modelCatalog.catalog?.selection.audio
  const piModel = modelCatalog.catalog?.models.find((m) => m.provider === piSelection?.provider && m.id === piSelection.id)
  useEffect(() => {
    let live = true
    void Promise.all([media('aiSettings', undefined), media('asrPriority', undefined)]).then(
      ([p, priority]) => {
        if (live) {
          setChain(priority)
          setPaused(p.autoAsr === 'off')
        }
      },
      (e) => setNotice(String(e)),
    )
    return () => {
      live = false
    }
  }, [])
  const audioDraft = draft?.audio
  const noAudio = modelCatalog.catalog && !readyModels(modelCatalog.catalog.models, 'audio').length
  const selectCustom = () => { if (audioDraft) change({ audio: { ...audioDraft, mode: 'custom' } }, true) }
  const readiness = {
    offline: model?.ready,
    cloud: config && !!config.cloud.baseUrl && !!config.cloud.model,
    audio: audioDraft?.mode === 'custom'
      ? config && !!config.audio.endpoint.baseUrl && !!config.audio.endpoint.model && !incomplete.has('audio')
      : modelCatalog.catalog && !!piModel?.ready && piModel.audio,
  }
  const details = {
    offline: 'SenseVoice-Small INT8',
    cloud: config?.cloud.model,
    audio: audioDraft?.mode === 'custom' ? config?.audio.endpoint.model : piModel?.ready ? piModel.id : undefined,
  }
  const enabled = chain?.filter((item) => item.enabled).map((item) => item.engine) ?? []
  const savePriority = (next: AsrPriority) => void act(async () => {
    await media('setAsrPriority', next)
    setChain(next)
  })
  function move(index: number, step: -1 | 1) {
    if (!chain) return
    const next = [...chain]
    const item = next[index]
    next.splice(index, 1)
    next.splice(index + step, 0, item)
    savePriority(next)
  }
  const task = jobs.find((j) => j.type === 'model' && ['running', 'pending'].includes(j.status))
  return (
    <div className="media-stack settings-extra">
      <section className="panel media-box media-stack" aria-label="转写引擎优先级与兜底策略">
        <h2>转写引擎优先级与兜底策略</h2>
        {chain?.map(({ engine, enabled }, index) => <div className="media-row" key={engine}>
          <div>
            <b>{index + 1}. {asrLabels[engine]}</b>
            {details[engine] && <small>{details[engine]}</small>}
          </div>
          <div className="buttons">
            <Pill tone={readiness[engine] === undefined ? 'neutral' : readiness[engine] ? 'good' : 'warn'}>
              {readiness[engine] === undefined ? '检查中…' : readiness[engine] ? '已就绪' : '未就绪'}
            </Pill>
            <label className="inline"><input type="checkbox" aria-label={'启用' + asrLabels[engine]}
              checked={enabled} disabled={busy} onChange={(e) => savePriority(chain.map((item) =>
                item.engine === engine ? { ...item, enabled: e.target.checked } : item))} />启用</label>
            <button disabled={busy || !index} aria-label={'上移' + asrLabels[engine]} onClick={() => move(index, -1)}>上移</button>
            <button disabled={busy || index === chain.length - 1} aria-label={'下移' + asrLabels[engine]} onClick={() => move(index, 1)}>下移</button>
          </div>
        </div>)}
        {chain && <small>{enabled.length ? '转写优先使用 ' + asrLabels[enabled[0]] +
          (enabled.length > 1 ? '，未就绪或失败时依次尝试 ' + enabled.slice(1).map((engine) => asrLabels[engine]).join('、') + '。' : '。') : '请启用至少一个引擎以使用优先级转写。'}</small>}
        <div className="buttons">
          <label className="inline"><input type="checkbox" checked={!paused} disabled={busy || !chain} onChange={(e) => {
            const checked = e.target.checked
            void act(async () => { await media('setAutoAsr', checked); setPaused(!checked) })
          }} />新增录像自动转写</label>
          <button onClick={() => setRefreshHistory(true)}>刷新历史字幕</button>
        </div>
      </section>
      <AutoAsrDirectories />
      {refreshHistory && <AsrRefresh close={() => setRefreshHistory(false)}
        initialEngine={enabled.find((engine) => engine !== 'offline')} />}
      <section className="panel media-box">
        <h2>离线语音模型</h2>
        <small>随安装包提供。首次使用时自动校验模型与词表。</small>
        <div className="media-row">
          <div>
            <b>SenseVoice-Small INT8</b>
            <small>
              {task
                ? '下载进度 ' + task.progress + '%'
                : model?.ready
                  ? model.bundled
                    ? '内置已就绪 · 可直接离线转写'
                    : '本地模型已就绪'
                  : model
                    ? '已下载 ' +
                      Math.round(model.bytes / 1048576) +
                      ' / ' +
                      Math.ceil(model.total / 1048576) +
                      ' MiB'
                    : '检查中…'}
            </small>
          </div>
          {!model?.bundled && (
            <div className="buttons">
              {task ? (
                <button
                  onClick={() =>
                    void act(async () => {
                      await media('cancel', task.id)
                    })
                  }
                >
                  取消下载
                </button>
              ) : (
                <button
                  disabled={busy || model?.ready}
                  onClick={() =>
                    void act(async () => {
                      await media('download', undefined)
                    })
                  }
                >
                  下载模型
                </button>
              )}
              <button
                className="danger"
                disabled={!!task || busy || !model?.bytes}
                onClick={() =>
                  void act(async () => {
                    if (window.confirm('删除本地离线模型与未完成的下载？')) {
                      await media('removeModel', undefined)
                      bump((n) => n + 1)
                    }
                  })
                }
              >
                删除模型
              </button>
            </div>
          )}
        </div>
        {model && (
          <progress
            aria-label="离线模型下载进度"
            max={100}
            value={task?.progress ?? (model.ready ? 100 : (100 * model.bytes) / model.total)}
          />
        )}
        <AsrTest engine="offline" beforeTest={beforeTest} />
      </section>
      {draft && config && (
        <form
          className="panel media-box media-form"
          noValidate
          onBlur={flushQuietly}
          onSubmit={(e) => {
            e.preventDefault()
            flushQuietly()
          }}
        >
          {audioDraft && (
            <section className="wide media-stack" aria-label="大模型语音识别">
              <header className="media-row">
                <h2>大模型语音识别</h2>
                {saveStatus('media-save-status')}
              </header>
              {error && <small className="form-error">{error}</small>}
              <small>识别时向所选服务发送音频片段和热词。独立配置仅用于转写。</small>
              <Segments
                choices={[
                  ['pi', '从 pi 模型目录选择'],
                  ['custom', '独立配置语音大模型'],
                ]}
                label="语音大模型配置方式"
                value={audioDraft.mode}
                change={(mode) => change({ audio: { ...audioDraft, mode } }, true)}
              />
              {audioDraft.mode === 'pi' ? (
                noAudio && modelCatalog.catalog
                  ? <AudioModelHelp catalog={modelCatalog.catalog} onOpenAuth={openAuth} onCustomAudio={selectCustom} />
                  : <ModelPicker role="audio" label="音频模型" {...modelCatalog} onOpenAuth={openAuth} onCustomAudio={selectCustom} />
              ) : (
                <EndpointFields
                  label="独立音频模型"
                  setup="使用支持 input_audio 的 OpenAI 兼容对话接口。"
                  value={audioDraft.endpoint}
                  hasKey={config.audio.endpoint.hasKey}
                  options={audioPresets}
                  incomplete={incomplete.has('audio')}
                  change={(endpoint, immediate) => change({ audio: { ...audioDraft, endpoint } }, immediate)}
                />
              )}
              <AsrTest engine="llm" beforeTest={() => beforeTest('audio')} />
            </section>
          )}
          <section className="wide media-stack" aria-label="专用云端语音">
            <EndpointFields
              label="专用云端语音"
              setup="通过兼容的语音转写接口发送音频段。"
              value={draft.cloud}
              hasKey={config.cloud.hasKey}
              options={presets}
              incomplete={incomplete.has('cloud')}
              change={(cloud, immediate) => change({ cloud }, immediate)}
            />
            <AsrTest engine="cloud" beforeTest={() => beforeTest('cloud')} />
          </section>
          <EndpointFields
            label="语义向量服务"
            setup="字幕语块会发送到此服务建立索引。"
            value={draft.embedding}
            hasKey={config.embedding.hasKey}
            incomplete={incomplete.has('embedding')}
            change={(embedding, immediate) => change({ embedding }, immediate)}
          />
          <label>
            录像写入静默窗口（秒）
            <input
              type="number"
              min="1"
              max="3600"
              value={draft.quietSeconds}
              onChange={(e) => change({ quietSeconds: e.target.value })}
            />
            {incomplete.has('quietSeconds') && <small className="form-error">{incompleteText}</small>}
          </label>
          <label className="wide">
            转写纠偏词典
            <textarea
              rows={4}
              placeholder="每行一条：原词 => 替换词"
              value={draft.hotwords}
              onChange={(e) => change({ hotwords: e.target.value })}
            />
            {incomplete.has('hotwords') && <small className="form-error">{incompleteText}</small>}
          </label>
          <div className="buttons wide">
            <button disabled={saving || busy} className="primary">
              立即保存
            </button>
            <button
              type="button"
              disabled={busy || !config.embedding.baseUrl}
              onClick={() =>
                void act(async () => {
                  const id = await media('rebuild', undefined)
                  setNotice('向量重建任务 #' + id + ' 已入队')
                })
              }
            >
              重建向量索引
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
