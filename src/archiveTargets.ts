import { api } from './api.ts'
import { archiveRoot, chunkName, versionName, objectLimit, type CloudSession } from './archiveProtocol.ts'
import type { ArchiveTarget } from './archiveFormat.ts'

type Directory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }
export function chooseDirectory() {
  const win = window as Window & {
    showDirectoryPicker?: (options: { id: string; mode: string }) => Promise<FileSystemDirectoryHandle>
  }
  if (!win.showDirectoryPicker) throw Error('请使用支持目录读写的新版 Chrome、Edge 或 Windows 桌面版。')
  return win.showDirectoryPicker({ id: 'oneonset-archive', mode: 'readwrite' })
}

export async function directoryArchive(dir: FileSystemDirectoryHandle): Promise<ArchiveTarget> {
  const folder = dir.name === archiveRoot ? dir : await dir.getDirectoryHandle(archiveRoot, { create: true })
  return {
    label: dir.name === archiveRoot ? dir.name : dir.name + '/' + archiveRoot,
    cloud: false,
    async list(signal) {
      const names: string[] = []
      for await (const item of (folder as Directory).values()) {
        signal.throwIfAborted()
        if (item.kind === 'file' && (versionName.test(item.name) || chunkName.test(item.name))) {
          if ((await (item as FileSystemFileHandle).getFile()).size > 0) names.push(item.name)
        }
      }
      return names
    },
    async read(name, signal) {
      signal.throwIfAborted()
      objectLimit(name)
      return (await folder.getFileHandle(name)).getFile()
    },
    async write(name, data, signal) {
      signal.throwIfAborted()
      objectLimit(name)
      const handle = await folder.getFileHandle(name, { create: true })
      if ((await handle.getFile()).size) return // a concurrent writer won, verify before using it
      const out = await handle.createWritable()
      try {
        await out.write(data)
        signal.throwIfAborted()
        await out.close()
      } catch (e) {
        await out.abort().catch(() => {})
        throw e
      }
    },
  }
}
export async function disconnectArchive(id: string) {
  await api('archive', { action: 'disconnect', id }, AbortSignal.timeout(5000)).catch(() => {})
}
export function cloudArchive(session: CloudSession): ArchiveTarget {
  async function transfer(name: string, signal: AbortSignal, body?: Blob) {
    const limit = objectLimit(name)
    const res = await fetch('/api/archive-data', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Archive-Session': session.id,
        'X-Archive-Object': name,
        'X-Archive-Operation': body ? 'write' : 'read',
      },
      signal,
      body,
    })
    if (!res.ok) {
      const detail = await res.json().catch(() => null)
      throw Error(detail?.error || '云端传输失败，请重新连接。')
    }
    if (
      !body &&
      (res.headers.get('Content-Type') !== 'application/octet-stream' ||
        Number(res.headers.get('Content-Length')) > limit)
    )
      throw Error('云端归档格式错误。')
    return res
  }
  return {
    label: session.label + ' / ' + archiveRoot,
    cloud: true,
    list: (signal) => api<string[]>('archive', { action: 'list', id: session.id }, signal),
    async read(name, signal) {
      return (await transfer(name, signal)).blob()
    },
    async write(name, data, signal) {
      await transfer(name, signal, data)
    },
  }
}
