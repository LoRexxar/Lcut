import { contextBridge, ipcRenderer } from 'electron'
import type { Channel, Desktop, Input, Job, Results, UpdateState } from '../shared/ipc'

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
  listJobs: () => invoke('list-jobs', undefined),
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
    const listener = (_event: Electron.IpcRendererEvent, jobs: Job[]) => fn(jobs)
    ipcRenderer.on('jobs-changed', listener)
    return () => {
      ipcRenderer.removeListener('jobs-changed', listener)
    }
  },
}
contextBridge.exposeInMainWorld('lcut', desktop)
