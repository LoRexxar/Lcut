import type { Copy, Delivery } from '../../../shared/ipc/publish'
export type Profile = { uid: string; nickname: string }
export type UploadInput<Options> = Copy & Partial<Delivery> & { file: string; cover: string | null; options: Options }
export interface PlatformUploader<Options> {
  reserve?(id: number): boolean
  clear?(account: number): Promise<void>
  login(account: number, signal: AbortSignal, qr: (image: string) => void): Promise<Profile>
  checkAuth(account: number, signal: AbortSignal): Promise<Profile>
  upload(
    account: number,
    input: UploadInput<Options>,
    progress: (n: number) => void,
    signal: AbortSignal,
    accepted: (id: string, url: string) => void,
    taskId: number,
    draftSaved?: () => void,
  ): Promise<void>
}
