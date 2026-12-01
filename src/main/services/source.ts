import { extname } from 'node:path'
export type RemoteSource = {
  url: string
  authorization: string
  file: string
  cache: (folder: string, signal?: AbortSignal) => Promise<string>
}

export type Source = string | RemoteSource
export function sourceExtension(source: Source) {
  return extname(typeof source === 'string' ? source : source.file).toLowerCase()
}
export function sourceInput(source: Source): string[] {
  return typeof source === 'string'
    ? [source]
    : ['-headers', 'Authorization: ' + source.authorization + '\r\n', source.url]
}
