import { contextBridge, ipcRenderer } from 'electron'
import type { Channel, Desktop, Input, Results, UpdateState } from '../shared/ipc'

function invoke<C extends Channel>(channel: C, input: Input<C>): Promise<Results[C]> {
  return ipcRenderer.invoke(channel, input)
}
const desktop: Desktop = {
  media: (channel, input) => ipcRenderer.invoke('media:' + channel, input),
  overview: () => invoke('overview', undefined),
  settings: () => invoke('settings', undefined),
  preferences: (input) => invoke('set-preferences', input),
  setProxy: (input) => invoke('set-proxy', input),
  testUpdateConnection: () => invoke('test-update-connection', undefined),
  selectDirectory: () => invoke('select-directory', undefined),
  updateState: () => invoke('update-state', undefined),
  downloadUpdate: () => invoke('download-update', undefined),
  installUpdate: () => invoke('install-update', undefined),
  openReleases: () => invoke('open-releases', undefined),
  onUpdate(fn) {
    const listener = (_event: Electron.IpcRendererEvent, state: UpdateState) => fn(state)
    ipcRenderer.on('update-state', listener)
    return () => ipcRenderer.removeListener('update-state', listener)
  },
  checkUpdate: () => invoke('check-update', undefined),
  listJobs: (input) => invoke('list-jobs', input),
  jobActivity: () => invoke('job-activity', undefined),
  openDiagnostics: () => invoke('open-diagnostics', undefined),
  enqueueHealth: () => invoke('enqueue-health', undefined),
  retryJob: (id) => invoke('retry-job', id),
  onAgent(fn) {
    const listener = (_event: Electron.IpcRendererEvent, value: import('../shared/ipc/agent').AgentEvent) =>
      fn(value)
    ipcRenderer.on('agent-changed', listener)
    return () => {
      ipcRenderer.removeListener('agent-changed', listener)
    }
  },
  onRecordings(fn) {
    const listener = () => fn()
    ipcRenderer.on('recordings-changed', listener)
    return () => ipcRenderer.removeListener('recordings-changed', listener)
  },
  onJobs(fn) {
    const listener = (_event: Electron.IpcRendererEvent, types: string[]) => fn(types)
    ipcRenderer.on('jobs-changed', listener)
    return () => {
      ipcRenderer.removeListener('jobs-changed', listener)
    }
  },
}
contextBridge.exposeInMainWorld('lcut', desktop)
window.addEventListener('error', (event) => {
  if (typeof event.message === 'string') void invoke('renderer-fault', '脚本异常').catch(() => {})
})
window.addEventListener('unhandledrejection', () => {
  void invoke('renderer-fault', '未处理的异步异常').catch(() => {})
})
