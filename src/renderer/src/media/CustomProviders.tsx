import { useEffect, useState } from 'react'
import { Plus, Trash2, Pencil, CheckCircle2 } from 'lucide-react'
import type { Catalog, CustomProvider, CustomProviderApi, ProviderTest } from '../../../shared/ipc/agent'
import { Pill } from '../ui'
import { media, useActions } from './common'

type Draft = {
  id?: string
  name: string
  api: CustomProviderApi
  baseUrl: string
  key: string
  modelsText: string
  vision: boolean
  reasoning: boolean
  hasKey: boolean
}

const emptyDraft: Draft = {
  name: '',
  api: 'openai-completions',
  baseUrl: '',
  key: '',
  modelsText: '',
  vision: false,
  reasoning: false,
  hasKey: false,
}

const apiLabels: Record<CustomProviderApi, string> = {
  'openai-completions': 'OpenAI Completions (/chat/completions)',
  'openai-responses': 'OpenAI Responses (/responses)',
  'anthropic-messages': 'Anthropic Messages (/messages)',
}

export function CustomProviders({
  catalog,
  reload,
  editId,
  onClearEdit,
}: {
  catalog: Catalog | undefined
  reload: () => Promise<void>
  editId?: string
  onClearEdit?: () => void
}) {
  const items = catalog?.customProviders ?? []
  const { act, busy, setNotice } = useActions()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const [testingId, setTestingId] = useState<string>()
  const [tests, setTests] = useState<Record<string, ProviderTest>>({})

  const openEdit = (item: CustomProvider) => {
    setDraft({
      id: item.id,
      name: item.name,
      api: item.api,
      baseUrl: item.baseUrl,
      key: '',
      modelsText: item.models.map((m) => m.id).join('\n'),
      vision: item.models.some((m) => m.vision),
      reasoning: item.models.some((m) => m.reasoning),
      hasKey: item.hasKey,
    })
    setEditing(true)
  }

  useEffect(() => {
    if (!editId) return
    const target = items.find((item) => item.id === editId)
    if (target) {
      openEdit(target)
      document.getElementById('custom-providers')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      onClearEdit?.()
    }
  }, [editId, items, onClearEdit])

  const submit = () =>
    void act(async () => {
      const modelIds = draft.modelsText
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (!draft.name.trim()) throw new Error('请填写服务名称')
      if (!draft.baseUrl.trim()) throw new Error('请填写接口地址（Base URL）')
      if (!modelIds.length) throw new Error('请至少填写一个模型 ID')
      const saved = await media('aiSaveCustomProvider', {
        id: draft.id,
        name: draft.name.trim(),
        api: draft.api,
        baseUrl: draft.baseUrl.trim(),
        key: draft.key.trim() ? draft.key.trim() : draft.id ? undefined : '',
        models: modelIds.map((id) => ({
          id,
          name: id,
          vision: draft.vision,
          reasoning: draft.reasoning,
        })),
      })
      await reload()
      setEditing(false)
      setDraft(emptyDraft)
      setNotice(`已保存自定义服务「${saved.name}」`)
    })

  const runTest = (id: string) =>
    void act(async () => {
      setTestingId(id)
      try {
        const res = await media('aiTestProvider', id)
        setTests((prev) => ({ ...prev, [id]: res }))
      } finally {
        setTestingId(undefined)
      }
    })

  const applyAs = (providerId: string, modelId: string, role: 'chat' | 'background') =>
    void act(async () => {
      await media('aiChoose', { role, model: { provider: providerId, id: modelId } })
      await reload()
      setNotice(role === 'chat' ? `已设为主对话模型：${modelId}` : `已设为后台模型：${modelId}`)
    })

  return (
    <section id="custom-providers" className="panel media-box media-stack" tabIndex={-1}>
      <header className="provider-heading">
        <h2>自定义兼容接口</h2>
        <div className="buttons">
          <Pill tone={items.length ? 'good' : 'neutral'}>已配置 {items.length} 个</Pill>
          {!editing && (
            <button
              type="button"
              className="sm"
              disabled={busy}
              onClick={() => {
                setDraft(emptyDraft)
                setEditing(true)
              }}
            >
              <Plus size={14} /> 添加自定义服务
            </button>
          )}
        </div>
      </header>
      <small>
        支持中转站、企业网关、Ollama、vLLM 等兼容接口。可随时修改地址、协议、密钥、模型 ID 以及视觉/推理声明，保存后立即可在上方选用。
      </small>

      {editing && (
        <div className="custom-provider-form">
          <div className="provider-fields">
            <label>
              服务名称
              <input
                placeholder="例如：中转站 / 本地 Ollama"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              接口协议
              <select
                value={draft.api}
                onChange={(e) => setDraft({ ...draft, api: e.target.value as CustomProviderApi })}
              >
                {(Object.keys(apiLabels) as CustomProviderApi[]).map((api) => (
                  <option key={api} value={api}>{apiLabels[api]}</option>
                ))}
              </select>
            </label>
            <label className="wide">
              接口地址（Base URL）
              <input
                placeholder="例如：https://api.example.com/v1 或 http://127.0.0.1:11434/v1"
                value={draft.baseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
              />
            </label>
            <label className="wide">
              API Key（本地服务可留空）
              <input
                type="password"
                autoComplete="new-password"
                placeholder={draft.hasKey ? '已加密保存（留空保持不变，输入新密钥将覆盖）' : '输入 API Key，本地免密接口可留空'}
                value={draft.key}
                onChange={(e) => setDraft({ ...draft, key: e.target.value })}
              />
            </label>
            <label className="wide">
              模型 ID（多个模型用换行或逗号分隔）
              <textarea
                placeholder={'例如：\nqwen2.5-vl-72b-instruct\ndeepseek-chat'}
                value={draft.modelsText}
                onChange={(e) => setDraft({ ...draft, modelsText: e.target.value })}
              />
            </label>
          </div>
          <div className="buttons">
            <label>
              <input
                type="checkbox"
                checked={draft.vision}
                onChange={(e) => setDraft({ ...draft, vision: e.target.checked })}
              />
              支持图像/视觉输入（用于 VLM 九宫格复核）
            </label>
            <label>
              <input
                type="checkbox"
                checked={draft.reasoning}
                onChange={(e) => setDraft({ ...draft, reasoning: e.target.checked })}
              />
              属于推理思考模型
            </label>
          </div>
          <div className="buttons">
            <button type="button" className="primary" disabled={busy} onClick={submit}>
              {draft.id ? '保存修改' : '添加并启用'}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setDraft(emptyDraft)
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="custom-provider-list">
          {items.map((item) => {
            const test = tests[item.id]
            const firstModel = item.models[0]?.id
            return (
              <div key={item.id} className="custom-provider-item">
                <div className="media-row">
                  <div>
                    <div className="dir-title">
                      <b>{item.name}</b>
                      <Pill>{item.api}</Pill>
                      <Pill tone={item.hasKey ? 'good' : 'neutral'}>{item.hasKey ? '已存密钥' : '无密钥/本地'}</Pill>
                    </div>
                    <code>{item.baseUrl}</code>
                    <small>
                      模型：{item.models.map((m) => m.id + (m.vision ? ' [视觉]' : '') + (m.reasoning ? ' [推理]' : '')).join('、')}
                    </small>
                  </div>
                  <div className="buttons">
                    {firstModel && (
                      <button
                        type="button"
                        className="sm"
                        disabled={busy}
                        onClick={() => applyAs(item.id, firstModel, 'chat')}
                      >
                        <CheckCircle2 size={14} /> 设为主模型
                      </button>
                    )}
                    <button
                      type="button"
                      className="sm"
                      disabled={busy || testingId === item.id}
                      onClick={() => runTest(item.id)}
                    >
                      {testingId === item.id ? '测试中…' : '测试连接'}
                    </button>
                    <button type="button" className="sm" disabled={busy} onClick={() => openEdit(item)}>
                      <Pencil size={14} /> 编辑
                    </button>
                    <button
                      type="button"
                      className="sm danger"
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          if (!window.confirm(`删除自定义服务「${item.name}」？`)) return
                          await media('aiDeleteCustomProvider', item.id)
                          await reload()
                          setNotice('已删除自定义服务')
                        })
                      }
                    >
                      <Trash2 size={14} /> 删除
                    </button>
                  </div>
                </div>
                {test && (
                  <div className="role-check-detail">
                    <Pill tone={test.ok ? 'good' : 'bad'}>{test.ok ? '连接正常' : '连接失败'}</Pill>
                    <code>{test.model}</code>
                    <small className={test.ok ? undefined : 'form-error'}>{test.message}</small>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
