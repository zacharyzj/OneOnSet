import { createHash } from 'node:crypto'
import { openAsBlob, createReadStream } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { inspectFinalCut, validSource, maxCutBytes, type LocalCut } from '../src/finalCutInfo.ts'
import { componentRoot } from './component-root.ts'
import type { CloudCommand } from '../src/archiveProtocol.ts'

const changed = '找不到所选定稿，文件可能已移动或修改。请重新选取成片工程。'
function version(title: string) {
  const match = title.match(/(?:^|[^a-z0-9])v(\d+(?:\.\d+){0,4})(?![\d.])/i)
  return match?.[1].split('.').map(Number) ?? []
}
function latest(a: LocalCut, b: LocalCut) {
  const x = version(a.title),
    y = version(b.title)
  if (x.length && y.length)
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const diff = (y[i] ?? 0) - (x[i] ?? 0)
      if (diff) return diff
    }
  if (!!x.length !== !!y.length) return y.length ? 1 : -1
  return b.modified - a.modified || a.name.localeCompare(b.name)
}

// Only enumerate self-contained exports in the registered studio's release directory.
// Resolve the opaque key again at read time. No paths come from a project or the request.
export function finalCutFiles(base: string) {
  const dir = base ? resolve(base, 'release') : ''
  async function files() {
    if (!dir) return []
    try {
      const node = await lstat(dir)
      if (!node.isDirectory() || node.isSymbolicLink() || (await realpath(dir)) !== dir) return []
      return (await readdir(dir, { withFileTypes: true }))
        .filter((item) => item.isFile() && !item.name.startsWith('.') && /\.muxucut$/i.test(item.name))
        .map((item) => item.name)
    } catch {
      return []
    }
  }
  async function candidate(name: string, source: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const path = join(dir, name)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxCutBytes || (await realpath(path)) !== path)
      return
    const meta = await inspectFinalCut(await openAsBlob(path), source)
    const key = createHash('sha256')
      .update(JSON.stringify([name, stat.mtimeMs, stat.ctimeMs, stat.ino, meta.digest]))
      .digest('hex')
    return { ...meta, key, name, modified: Math.trunc(stat.mtimeMs) }
  }
  async function list(source: unknown, signal: AbortSignal): Promise<LocalCut[]> {
    if (!validSource(source)) return []
    const found: LocalCut[] = []
    for (const name of await files()) {
      signal.throwIfAborted()
      const cut = await candidate(name, source, signal).catch(() => undefined)
      if (cut) found.push(cut)
    }
    signal.throwIfAborted()
    return found.sort(latest)
  }
  async function locate(input: CloudCommand, signal: AbortSignal) {
    const { sourceId, key } = input
    if (!validSource(sourceId) || typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw Error(changed)
    const item = (await list(sourceId, signal)).find((c) => c.key === key)
    if (!item) throw Error(changed)
    return { path: join(dir, item.name), bytes: item.fileBytes }
  }
  async function stream(input: CloudCommand, signal: AbortSignal, res: ServerResponse) {
    const file = await locate(input, signal)
    signal.throwIfAborted()
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(file.bytes),
      'Cache-Control': 'no-store',
    })
    try {
      await pipeline(createReadStream(file.path), res, { signal })
    } catch {
      res.destroy()
    }
  }
  return { list, locate, stream }
}
export const cutFiles = finalCutFiles(componentRoot)
