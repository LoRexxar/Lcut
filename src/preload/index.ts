import { contextBridge, ipcRenderer } from 'electron'
import type { Channel, Desktop, Input, Job, Results } from '../shared/ipc'

function invoke<C extends Channel>(channel: C, input: Input<C>): Promise<Results[C]> {
  return ipcRenderer.invoke(channel, input)
}
const desktop: Desktop = {
  media: (channel, input) => ipcRenderer.invoke('media:' + channel, input),
  overview: () => invoke('overview', undefined),
  settings: () => invoke('settings', undefined),
  preferences: (input) => invoke('set-preferences', input),
  selectDirectory: () => invoke('select-directory', undefined),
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
  onJobs(fn) {
    const listener = (_event: Electron.IpcRendererEvent, jobs: Job[]) => fn(jobs)
    ipcRenderer.on('jobs-changed', listener)
    return () => {
      ipcRenderer.removeListener('jobs-changed', listener)
    }
  },
}
contextBridge.exposeInMainWorld('lcut', desktop)
