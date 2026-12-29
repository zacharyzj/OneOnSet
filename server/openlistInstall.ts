import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import JSZip from 'jszip'

// Pin the release archive AND extracted Windows program. No URL, directory, digest or command
// line is taken from a browser request, a project, a downloaded manifest or the host PATH.
export const openListBuild = Object.freeze({
  version: '4.2.10',
  url: 'https://github.com/OpenListTeam/OpenList/releases/download/v4.2.10/openlist-windows-amd64.zip',
  archiveBytes: 59999218,
  archiveHash: 'e5317fb186a541558421ffebd4b0b9579d0292f9e884025f0b85994bbf6c7c81',
  exeBytes: 171722752,
  exeHash: '23578aabc8e04770fc75b705e7ad50f7391b03f6ec7f68957fa89b7b03b3761d',
})
export const binaryPath = (home: string) => join(home, 'openlist-' + openListBuild.version + '-x64.exe')

export async function trustedHome(home: string) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  if (!(await lstat(home)).isDirectory() || resolve(home) !== (await realpath(home)))
    throw Error('OpenList 组件目录不能是链接。')
}

export async function binaryState(home: string, verify = false) {
  const exe = binaryPath(home)
  try {
    const node = await lstat(exe)
    if (!node.isFile() || node.size !== openListBuild.exeBytes || (await realpath(exe)) !== exe)
      return 'invalid'
    if (verify) {
      const hash = createHash('sha256')
      for await (const data of createReadStream(exe)) hash.update(data)
      if (hash.digest('hex') !== openListBuild.exeHash) return 'invalid'
    }
    return 'installed'
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw Error('无法读取本机 OpenList 程序，请检查目录权限。')
  }
}

async function download(signal: AbortSignal, report: (n: number) => void, request: typeof fetch) {
  let url = new URL(openListBuild.url)
  for (let redirect = 0; redirect < 4; redirect++) {
    const response = await request(url.href, {
      signal,
      redirect: 'manual',
      headers: { Accept: 'application/octet-stream' },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      const next = location && URL.parse(location, url)
      if (
        !next ||
        next.protocol !== 'https:' ||
        next.port ||
        next.username ||
        next.password ||
        !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(
          next.hostname,
        )
      )
        throw Error('OpenList 下载地址不受信任，已停止安装。')
      url = next
      continue
    }
    const size = Number(response.headers.get('content-length'))
    if (response.status !== 200 || !response.body || (size && size !== openListBuild.archiveBytes)) {
      await response.body?.cancel()
      throw Error('无法获取指定版本的 OpenList 安装包，请检查 GitHub 连接。')
    }
    const bytes = Buffer.alloc(openListBuild.archiveBytes)
    let used = 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        signal.throwIfAborted()
        const item = await reader.read()
        if (item.done) break
        if (used + item.value.byteLength > bytes.length) throw Error('OpenList 安装包大小异常。')
        bytes.set(item.value, used)
        used += item.value.length
        report(used)
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (
      used !== bytes.length ||
      createHash('sha256').update(bytes).digest('hex') !== openListBuild.archiveHash
    )
      throw Error('OpenList 安装包 SHA-256 校验失败，未运行或替换程序。')
    return bytes
  }
  throw Error('OpenList 安装下载重定向过多。')
}

export async function installOpenList(
  home: string,
  signal: AbortSignal,
  report: (n: number) => void,
  request: typeof fetch = fetch,
) {
  signal.throwIfAborted()
  await trustedHome(home)
  if ((await binaryState(home, true)) === 'installed') return
  const dir = await mkdtemp(join(home, 'install-'))
  try {
    const bytes = await download(AbortSignal.any([signal, AbortSignal.timeout(600000)]), report, request)
    const entry = (await JSZip.loadAsync(bytes)).file('openlist.exe')
    if (!entry) throw Error('安装包缺少 OpenList 程序。')
    signal.throwIfAborted()
    const path = binaryPath(dir)
    // Extract only this entry to a fixed path. Never extract archive paths directly.
    await pipeline(entry.nodeStream('nodebuffer'), createWriteStream(path, { flags: 'wx', mode: 0o700 }), {
      signal,
    })
    if ((await binaryState(dir, true)) !== 'installed')
      throw Error('OpenList 程序 SHA-256 校验失败，未替换原文件。')
    signal.throwIfAborted()
    await rename(path, binaryPath(home))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
