import { app } from 'electron'
import updater from 'electron-updater'

const { autoUpdater } = updater
export function configureUpdates() {
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('error', (error) => console.error('更新失败', error.message))
}

export async function checkUpdate() {
  if (!app.isPackaged) return '开发模式，更新检查仅在安装版启用'
  const result = await autoUpdater.checkForUpdates()
  if (!result) return '当前构建不支持更新'
  if (result.isUpdateAvailable) {
    await result.downloadPromise
    return `已下载 ${result.updateInfo.version}，退出应用后安装`
  }
  return `已是最新版本 ${app.getVersion()}`
}
