import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { objectLimit, type CloudCommand, type CloudSession } from '../src/archiveProtocol.ts'
import { beginAlipan } from './alipan.ts'
import { checkBytes, field, readLimited, type Bucket } from './archiveTransport.ts'
import { extraEndpoint, s3Archive } from './s3Archive.ts'
import { browseDav, webdavArchive } from './webdavArchive.ts'
import { openList } from './openlistService.ts'

type Login = Awaited<ReturnType<typeof beginAlipan>>
type Session = {
  kind: CloudSession['kind']
  pending?: Login
  checking?: boolean
  bucket?: Bucket
  expiry: number
}
const hour = 3600_000
export function archiveGateway(
  services = { beginAlipan, s3Archive },
  now = () => Date.now(),
  other = { openList, webdavArchive, browseDav },
) {
  const sessions = new Map<string, Session>()
  function disconnect(id: string) {
    sessions.get(id)?.bucket?.close?.()
    sessions.delete(id)
  }
  function expire() {
    for (const [id, value] of sessions) if (now() > value.expiry) disconnect(id)
  }
  function get(id: string) {
    expire()
    const session = sessions.get(id)
    if (!session) throw Error('归档连接已过期，请重新连接。')
    if (session.bucket) session.expiry = now() + hour
    return session
  }
  function storage(id: string) {
    const bucket = get(id).bucket
    if (!bucket) throw Error('请先完成阿里云盘授权。')
    return bucket
  }
  function connected(id: string): CloudSession {
    const { label, notice } = storage(id)
    return { id, kind: get(id).kind, label, ...(notice ? { notice } : {}) }
  }
  async function command(data: CloudCommand, signal: AbortSignal) {
    expire()
    signal.throwIfAborted()
    if (data.action === 'target') return { endpoint: extraEndpoint() }
    if (data.action === 'browse' && data.kind === 'webdav') return other.browseDav(data, signal)
    if (data.action === 'connect') {
      if (sessions.size >= 16) throw Error('连接数已达上限，请先断开其他归档连接。')
      const id = randomUUID()
      const kind = data.kind
      if (kind === 'alipan' || (kind === 'openlist' && data.login === true)) {
        const pending =
          kind === 'alipan'
            ? await services.beginAlipan(data, signal)
            : await other.openList.login(data, signal)
        signal.throwIfAborted()
        sessions.set(id, { kind, pending, expiry: now() + 180000 })
        return { id, qr: pending.qr }
      }
      if (kind !== 's3' && kind !== 'oss' && kind !== 'webdav' && kind !== 'openlist')
        throw Error('不支持的云存储。')
      const bucket =
        kind === 'openlist'
          ? other.openList.connect()
          : kind === 'webdav'
            ? other.webdavArchive(data)
            : services.s3Archive(data)
      sessions.set(id, { kind, bucket, expiry: now() + hour })
      try {
        const keys = await bucket.list(signal)
        signal.throwIfAborted()
        return { connected: connected(id), keys }
      } catch (e) {
        disconnect(id)
        throw e
      }
    }
    const id = field(data, 'id', 64)
    if (data.action === 'disconnect') {
      disconnect(id)
      return true
    }
    if (data.action === 'poll') {
      const session = get(id)
      if (session.bucket) return { connected: connected(id) }
      if (!session.pending || session.checking) throw Error('授权状态已变化，请重新连接。')
      session.checking = true
      try {
        const result = await session.pending.poll(signal)
        if (result.bucket) {
          signal.throwIfAborted()
          session.bucket = result.bucket
          session.pending = undefined
          return { connected: connected(id) }
        }
        return { scanned: !!result.scanned }
      } catch (e) {
        disconnect(id)
        throw e
      } finally {
        session.checking = false
      }
    }
    if (data.action === 'list') return storage(id).list(signal)
    throw Error('不支持的归档操作。')
  }
  async function transfer(
    id: string,
    op: string,
    name: string,
    body: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ) {
    const limit = objectLimit(name)
    const bucket = storage(id)
    if (op === 'read') {
      const bytes = await bucket.read(name, signal)
      checkBytes(name, bytes)
      return bytes
    }
    if (op !== 'write') throw Error('无效的归档传输操作。')
    const bytes = await readLimited(body, limit)
    checkBytes(name, bytes)
    signal.throwIfAborted()
    await bucket.write(name, bytes, signal)
  }
  return { expire, command, transfer }
}
export const archives = archiveGateway()
setInterval(archives.expire, 60000).unref()

export async function archiveData(req: IncomingMessage, res: ServerResponse) {
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  res.setHeader('Cache-Control', 'no-store')
  try {
    const bytes = await archives.transfer(
      String(req.headers['x-archive-session'] ?? ''),
      String(req.headers['x-archive-operation'] ?? ''),
      String(req.headers['x-archive-object'] ?? ''),
      req,
      AbortSignal.any([controller.signal, AbortSignal.timeout(240000)]),
    )
    if (bytes) res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes)
    else res.writeHead(204).end()
  } catch (e) {
    // Never serialize SDK requests, signed links, credentials or remote messages.
    if (!res.destroyed)
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error:
            e instanceof Error && /^(?:[\u4e00-\u9fff]|WebDAV |OpenList )/.test(e.message)
              ? e.message
              : '归档传输失败，请检查连接后重试。',
        }),
      )
  }
}
