// The archive backends only ever see these flat, content-addressed names.
export const archiveRoot = 'OneOnSet-Archives-v1'
export const blockBytes = 8 * 1024 * 1024
export const receiptLimit = 64 * 1024
export const versionName = /^v-(\d{13})-([a-f0-9]{64})\.json$/
export const chunkName = /^b-([a-f0-9]{64})\.bin$/
export function objectHash(name: string) {
  const hash = chunkName.exec(name)?.[1] ?? versionName.exec(name)?.[2]
  if (!hash) throw Error('无效的归档文件名。')
  return hash
}
export function objectLimit(name: string) {
  objectHash(name)
  return name.startsWith('v-') ? receiptLimit : blockBytes
}
export type CloudKind = 'alipan' | 'oss' | 's3' | 'openlist' | 'webdav'
export type OpenListPhase =
  | 'unsupported'
  | 'missing'
  | 'invalid'
  | 'installing'
  | 'installed'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'restoring'
  | 'saving'
export type OpenListStatus = {
  version: string
  phase: OpenListPhase
  received: number
  total: number
  port?: number
  drive?: string
  canRemember?: boolean
  remembered?: boolean
  notice?: string
}
export type CloudSession = { id: string; label: string; kind: CloudKind; notice?: string }
export type ScanLogin = { id: string; qr: string }
export type ScanResult = { connected?: CloudSession; scanned?: boolean }
export type CloudCommand = Record<string, unknown>
