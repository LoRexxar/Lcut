import { ModelPicker } from './ModelPicker'
import { useEffect, useState } from 'react'
import type { Job } from '../../../shared/ipc'
import type { MediaConfig, ModelStatus, Params } from '../../../shared/ipc/media'
import { media, changedJobs, useActions } from './common'

const presets = [
  ['硅基流动 SenseVoice', 'https://api.siliconflow.cn/v1', 'FunAudioLLM/SenseVoiceSmall'],
  ['OpenAI GPT-4o 转写', 'https://api.openai.com/v1', 'gpt-4o-transcribe'],
  ['OpenAI Whisper', 'https://api.openai.com/v1', 'whisper-1'],
  ['Groq Whisper Turbo', 'https://api.groq.com/openai/v1', 'whisper-large-v3-turbo'],
]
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
  const task = jobs.find((j) => j.type === 'model' && ['running', 'pending'].includes(j.status))
  return (
    <div className="media-stack settings-extra">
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
      </section>
      <section className="panel media-box">
        <h2>大模型语音识别</h2>
        <small>选用此引擎时会将音频片段与热词发送至所选模型。</small>
        <ModelPicker role="audio" label="音频模型" />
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
          {(['cloud', 'embedding'] as const).map((kind) => (
            <fieldset className="wide" key={kind}>
              <legend>{kind === 'cloud' ? '云端语音转写' : '语义向量服务'}</legend>
              <small className="wide">
                {kind === 'cloud'
                  ? '选择云端转写后，音频段会发送到此服务。'
                  : '配置后，历史与新增字幕的语块会发往此服务建立索引。'}
              </small>
              {kind === 'cloud' && (
                <label>
                  服务预设
                  <select
                    aria-label="云端语音预设"
                    value={
                      presets.find((p) => p[1] === draft.cloud.baseUrl && p[2] === draft.cloud.model)?.[0] ??
                      ''
                    }
                    onChange={(e) => {
                      const p = presets.find((x) => x[0] === e.target.value)
                      set({ ...draft, cloud: { baseUrl: p?.[1] ?? '', model: p?.[2] ?? '' } })
                    }}
                  >
                    <option value="">自定义兼容接口</option>
                    {presets.map((p) => (
                      <option key={p[0]}>{p[0]}</option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Base URL
                <input
                  type="url"
                  value={draft[kind].baseUrl}
                  placeholder="https://…/v1"
                  onChange={(e) => set({ ...draft, [kind]: { ...draft[kind], baseUrl: e.target.value } })}
                />
              </label>
              <label>
                模型名
                <input
                  value={draft[kind].model}
                  onChange={(e) => set({ ...draft, [kind]: { ...draft[kind], model: e.target.value } })}
                />
              </label>
              <label>
                API Key
                <input
                  type="password"
                  autoComplete="new-password"
                  value={draft[kind].key ?? ''}
                  placeholder={config[kind].hasKey ? '已加密保存' : '选填'}
                  onChange={(e) =>
                    set({ ...draft, [kind]: { ...draft[kind], key: e.target.value || undefined } })
                  }
                />
              </label>
              {config[kind].hasKey && (
                <label>
                  <input
                    type="checkbox"
                    checked={draft[kind].key === ''}
                    onChange={(e) =>
                      set({ ...draft, [kind]: { ...draft[kind], key: e.target.checked ? '' : undefined } })
                    }
                  />{' '}
                  清除已存密钥
                </label>
              )}
            </fieldset>
          ))}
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
