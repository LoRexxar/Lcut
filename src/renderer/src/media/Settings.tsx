import { Segments } from '../ui'
import { ModelPicker } from './ModelPicker'
import { useEffect, useState } from 'react'
import type { Job } from '../../../shared/ipc'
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
const engines = [
  ['offline', '内置离线模型'],
  ['audio', '大模型语音识别'],
  ['cloud', '专用云端语音'],
] as const
type Engine = (typeof engines)[number][0]
function AsrTest({ engine }: { engine?: Params<'testAsr'> }) {
  const [busy, setBusy] = useState(false)
  const [result, show] = useState<MediaResults['testAsr']>()
  const [error, fail] = useState('')
  async function run() {
    setBusy(true)
    show(undefined)
    fail('')
    try {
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
type EndpointDraft = Params<'saveConfig'>['cloud']
function EndpointFields({
  label,
  setup,
  value,
  hasKey,
  options,
  change,
}: {
  label: string
  setup: string
  value: EndpointDraft
  hasKey: boolean
  options?: string[][]
  change: (v: EndpointDraft) => void
}) {
  const preset = options?.find((p) => p[1] === value.baseUrl && p[2] === value.model)?.[0] ?? ''
  return (
    <fieldset className="wide">
      <legend>{label}</legend>
      <small>{setup}</small>
      {options && (
        <label>
          服务预设
          <select
            value={preset}
            onChange={(e) => {
              const p = options.find((x) => x[0] === e.target.value)
              if (p) change({ baseUrl: p[1], model: p[2] })
              else change({ baseUrl: '', model: '' })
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
            onChange={(e) => change({ ...value, key: e.target.checked ? '' : undefined })}
          />
          清除已存密钥
        </label>
      )}
    </fieldset>
  )
}

export function MediaSettingsPage({ jobs }: { jobs: Job[] }) {
  const [model, setModel] = useState<ModelStatus>(),
    [config, setConfig] = useState<MediaConfig>(),
    [draft, set] = useState<Params<'saveConfig'>>()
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
    let live = true
    void media('config', undefined).then(
      (c) => {
        if (live) {
          setConfig(c)
          set(c)
        }
      },
      (e) => {
        if (live) setNotice(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [refresh])
  const [active, setActive] = useState<Engine>('offline')
  const [paused, setPaused] = useState(false)
  const [piModel, setPiModel] = useState<MediaResults['asrModel']>()
  const refreshPi = () => media('asrModel', undefined).then(setPiModel, (error) => setNotice(String(error)))
  useEffect(() => {
    let live = true
    void media('aiSettings', undefined).then(
      (p) => {
        if (live) {
          setActive(p.defaultAsr)
          setPaused(p.autoAsr === 'off')
        }
      },
      (e) => setNotice(String(e)),
    )
    return () => {
      live = false
    }
  }, [])
  useEffect(() => {
    void refreshPi()
  }, [refresh])
  const audioDraft = draft?.audio
  const audioLabel =
    config?.audio.mode === 'custom'
      ? '独立配置 · ' +
        config.audio.endpoint.model +
        (config.audio.endpoint.hasKey ? ' · 已存密钥' : ' · 未存密钥')
      : piModel
        ? piModel.label + (piModel.ready ? ' · 已授权' : ' · 待授权')
        : 'pi 音频模型尚未选择'
  const summary =
    active === 'offline'
      ? 'SenseVoice-Small INT8 · ' +
        (model?.ready ? (model.bundled ? '内置已就绪' : '本地已就绪') : '检查模型状态')
      : active === 'audio'
        ? audioLabel
        : config?.cloud.model
          ? config.cloud.model + (config.cloud.hasKey ? ' · 已存密钥' : ' · 未存密钥')
          : '未配置云端语音服务'
  const task = jobs.find((j) => j.type === 'model' && ['running', 'pending'].includes(j.status))
  return (
    <div className="media-stack settings-extra">
      <section className="panel media-box media-stack" aria-label="当前生效语音识别引擎">
        <h2>当前生效语音识别引擎</h2>
        <Segments
          choices={engines}
          label="默认语音识别引擎"
          value={active}
          change={(engine) =>
            void act(async () => {
              await media('setAsrEngine', engine)
              setActive(engine)
            })
          }
        />
        <div>
          <b>{summary}</b>
          {paused && <small>自动转写已暂停。手动转写继续使用此默认引擎。</small>}
        </div>
        <AsrTest key={active + '|' + refresh} />
      </section>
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
        <AsrTest engine="offline" />
      </section>
      {draft && config && (
        <form
          className="panel media-box media-form"
          onSubmit={(e) => {
            e.preventDefault()
            void act(async () => {
              await media('saveConfig', draft)
              bump((n) => n + 1)
              setNotice('设置已保存')
            })
          }}
        >
          {audioDraft && (
            <section className="wide media-stack" aria-label="大模型语音识别">
              <h2>大模型语音识别</h2>
              <small>识别时向所选服务发送音频片段和热词。独立配置仅用于转写。</small>
              <Segments
                choices={[
                  ['pi', '从 pi 模型目录选择'],
                  ['custom', '独立配置语音大模型'],
                ]}
                label="语音大模型配置方式"
                value={audioDraft.mode}
                change={(mode) => set({ ...draft, audio: { ...audioDraft, mode } })}
              />
              {audioDraft.mode === 'pi' ? (
                <>
                  <ModelPicker role="audio" label="音频模型" onChoose={() => void refreshPi()} />
                  <small>
                    {piModel
                      ? piModel.label + ' · ' + (piModel.ready ? '已授权' : '待授权')
                      : '尚未选择 pi 音频模型'}
                  </small>
                </>
              ) : (
                <EndpointFields
                  label="独立音频模型"
                  setup="使用支持 input_audio 的 OpenAI 兼容对话接口。"
                  value={audioDraft.endpoint}
                  hasKey={config.audio.endpoint.hasKey}
                  options={audioPresets}
                  change={(endpoint) => set({ ...draft, audio: { ...audioDraft, endpoint } })}
                />
              )}
              <small>测试使用已保存的配置。</small>
              <AsrTest key={'llm' + refresh} engine="llm" />
            </section>
          )}
          <section className="wide media-stack" aria-label="专用云端语音">
            <EndpointFields
              label="专用云端语音"
              setup="通过兼容的语音转写接口发送音频段。"
              value={draft.cloud}
              hasKey={config.cloud.hasKey}
              options={presets}
              change={(cloud) => set({ ...draft, cloud })}
            />
            <AsrTest key={'cloud' + refresh} engine="cloud" />
          </section>
          <EndpointFields
            label="语义向量服务"
            setup="字幕语块会发送到此服务建立索引。"
            value={draft.embedding}
            hasKey={config.embedding.hasKey}
            change={(embedding) => set({ ...draft, embedding })}
          />
          <label>
            录像写入静默窗口（秒）
            <input
              required
              type="number"
              min="1"
              max="3600"
              value={draft.quietSeconds}
              onChange={(e) => set({ ...draft, quietSeconds: Number(e.target.value) })}
            />
          </label>
          <label className="wide">
            转写纠偏词典
            <textarea
              rows={4}
              placeholder="每行一条：原词 => 替换词"
              value={draft.hotwords}
              onChange={(e) => set({ ...draft, hotwords: e.target.value })}
            />
          </label>
          <div className="buttons wide">
            <button disabled={busy} className="primary">
              保存模型与转写设置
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
