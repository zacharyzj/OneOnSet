import { SaxesParser } from 'saxes'
import {
  archiveRoot,
  chunkName,
  versionName,
  objectLimit,
  type CloudCommand,
} from '../src/archiveProtocol.ts'
import { field, readLimited, type Bucket } from './archiveTransport.ts'

type Entries = { folders: string[]; keys: string[] }
type Credentials = { url: URL; username: string; password: string }
type Request = typeof fetch
const propfind =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>'
const formatError = '无法解析 WebDAV 目录，请检查地址是否为 WebDAV 服务入口。'
function validSegment(s: string) {
  return !!s && s.length <= 512 && !/^[.]{1,2}$|[/\\\x00-\x1f\x7f]/.test(s)
}
function pathParts(path: string) {
  const parts = path.split('/').filter(Boolean)
  if (parts.length > 64 || parts.some((p) => !validSegment(p))) throw Error('WebDAV 目录路径不正确。')
  return parts
}
export function davSettings(input: CloudCommand): Credentials {
  const raw = field(input, 'endpoint', 2048)
  const url = URL.parse(raw)
  if (
    !url ||
    !/^https?:\/\//i.test(raw) ||
    /[\\?#]/.test(raw) ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  ) {
    throw Error('请使用 HTTPS 地址，只有本机回环地址可使用 HTTP。地址中不能包含凭据、查询或片段。')
  }
  let base: string[]
  try {
    const rawPath = raw.slice(raw.indexOf('://') + 3).replace(/^[^/]*/, '')
    base = rawPath
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s))
    if (base.some((s) => !validSegment(s))) throw Error()
  } catch {
    throw Error('请检查 WebDAV 地址中的目录名称和编码。')
  }
  const sub = input.path ?? ''
  if (typeof sub !== 'string' || sub.length > 2048) throw Error('WebDAV 目录路径不正确。')
  const parts = [...base, ...pathParts(sub)]
  if (parts.length > 64) throw Error('WebDAV 目录层级过多。')
  url.pathname = '/' + parts.map(encodeURIComponent).join('/') + (parts.length ? '/' : '')
  const username = field(input, 'username', 256)
  const password = input.password
  if (
    username.includes(':') ||
    typeof password !== 'string' ||
    !password.length ||
    password.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(password)
  )
    throw Error('请填写有效的 WebDAV 用户名和密码。')
  return { url, username, password }
}

// Only accept immediate children of this exact collection. Never request a server-provided href.
function childName(parent: URL, href: string) {
  const url = URL.parse(href, parent)
  if (!url || url.origin !== parent.origin || url.username || url.password || url.search || url.hash) return
  try {
    const split = (x: URL) =>
      x.pathname
        .split('/')
        .filter(Boolean)
        .map((s) => decodeURIComponent(s))
    const a = split(parent),
      b = split(url)
    const leaf = b.at(-1)
    if (b.length === a.length + 1 && a.every((s, i) => b[i] === s) && leaf && validSegment(leaf)) return leaf
  } catch {
    /* ignore malformed records */
  }
}

export async function davEntries(response: Response, parent: URL, signal: AbortSignal): Promise<Entries> {
  if (!response.body) throw Error(formatError)
  const reader = response.body.getReader()
  const parser = new SaxesParser({ xmlns: true })
  const names = new Set<string>(),
    folders = new Set<string>()
  const stack: string[] = []
  let root = false,
    href = '',
    status = '',
    folder = false,
    bad = false,
    propertyGroup = false,
    hasGoodGroup = false,
    groupFolder = false,
    groupStatus = '',
    total = 0,
    count = 0
  parser.on('doctype', () => {
    throw Error(formatError)
  })
  parser.on('opentag', (tag) => {
    const item = tag.uri === 'DAV:' ? tag.local : ''
    stack.push(item)
    if (stack.length === 1) root = item === 'multistatus'
    if (!root || stack.length > 32) throw Error(formatError)
    if (stack.length === 2 && item === 'response') {
      if (++count > 250000) throw Error(formatError)
      href = ''
      folder = false
      bad = false
      propertyGroup = false
      hasGoodGroup = false
    }
    if (item === 'status') status = ''
    if (stack.length === 3 && item === 'propstat') {
      propertyGroup = true
      groupFolder = false
      groupStatus = ''
    }
    if (item === 'collection' && stack.at(-2) === 'resourcetype' && stack[2] === 'propstat')
      groupFolder = true
  })
  function text(s: string) {
    if (stack[1] !== 'response') return
    if (stack.length === 3 && stack[2] === 'href') href += s
    if (stack.at(-1) === 'status') status += s
    if (href.length > 8192 || status.length > 2048) throw Error(formatError)
  }
  parser.on('text', text)
  parser.on('cdata', text)
  parser.on('closetag', () => {
    const item = stack.pop()
    if (item === 'status' && stack.length === 2 && !/\s2\d\d(?:\s|$)/.test(status)) bad = true
    if (item === 'status' && stack.length === 3 && stack[2] === 'propstat') groupStatus = status
    // A multistatus can contain a mix of allowed and rejected properties.
    if (item === 'propstat' && stack.length === 2 && /\s2\d\d(?:\s|$)/.test(groupStatus)) {
      hasGoodGroup = true
      if (groupFolder) folder = true
    }
    if (item !== 'response' || stack.length !== 1 || bad || (propertyGroup && !hasGoodGroup)) return
    const key = childName(parent, href.trim())
    if (!key) return
    if (folder) folders.add(key)
    else if (chunkName.test(key) || versionName.test(key)) names.add(key)
  })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      total += value.length
      if (total > 96 * 1024 * 1024) throw Error(formatError)
      parser.write(decoder.decode(value, { stream: true }))
    }
    parser.write(decoder.decode()).close()
    if (!root) throw Error(formatError)
    return { folders: [...folders].sort((a, b) => a.localeCompare(b, 'zh-CN')), keys: [...names] }
  } catch {
    await reader.cancel().catch(() => {})
    signal.throwIfAborted()
    throw Error(formatError)
  } finally {
    reader.releaseLock()
  }
}

function fail(code: number): never {
  if (code === 401 || code === 403)
    throw Error('WebDAV 拒绝访问，请检查账号、应用密码、目录和 WebDAV 读写权限。')
  if (code === 404) throw Error('找不到 WebDAV 目录或文件，请检查路径和挂载状态。')
  if (code === 507) throw Error('WebDAV 可用空间不足。')
  if (code >= 300 && code < 400)
    throw Error('WebDAV 返回重定向。请使用最终目录地址，并在 OpenList 中选择本机代理。')
  if (code === 429) throw Error('WebDAV 访问过于频繁，请稍后重试。')
  if (code === 405 || code === 501) throw Error('服务不支持此 WebDAV 操作，请检查地址及创建目录、上传权限。')
  throw Error('WebDAV 请求失败（' + code + '），请检查挂载和读写权限。')
}
function davClient(input: CloudCommand, request: Request) {
  const { url, username, password } = davSettings(input)
  const auth = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  async function send(at: URL, method: string, signal: AbortSignal, body?: Uint8Array, depth?: string) {
    signal.throwIfAborted()
    const headers: Record<string, string> = { Authorization: auth, 'Cache-Control': 'no-cache' }
    if (depth !== undefined)
      Object.assign(headers, { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' })
    if (body)
      Object.assign(headers, {
        'If-None-Match': '*',
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.byteLength),
      })
    try {
      return await request(at.href, {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
        body: body ? new Uint8Array(body) : depth === undefined ? undefined : propfind,
      })
    } catch {
      signal.throwIfAborted()
      throw Error('无法连接 WebDAV，请检查服务地址、网络及 HTTPS 证书。')
    }
  }
  async function list(at: URL, signal: AbortSignal, zero = false) {
    const res = await send(at, 'PROPFIND', signal, undefined, zero ? '0' : '1')
    if (res.status === 207) return davEntries(res, at, signal)
    await res.body?.cancel()
    if (res.status === 404) return undefined
    fail(res.status)
  }
  return { url, send, list }
}
export async function browseDav(input: CloudCommand, signal: AbortSignal, request: Request = fetch) {
  const { url, list } = davClient(input, request)
  const result = await list(url, signal)
  if (!result) fail(404)
  if (result.folders.length > 10000) throw Error('子目录太多，请输入更具体的目录路径。')
  return result.folders
}

export function webdavArchive(input: CloudCommand, request: Request = fetch): Bucket {
  const { url, send, list } = davClient(input, request)
  const isRoot = url.pathname.endsWith('/' + archiveRoot + '/')
  const root = isRoot ? url : new URL(archiveRoot + '/', url)
  let ready = false
  return {
    label:
      'WebDAV · ' +
      url.host +
      decodeURIComponent(url.pathname)
        .replace(/\/$/, '')
        .replace(/\/OneOnSet-Archives-v1$/, ''),
    async list(signal) {
      const out = await list(root, signal)
      ready = !!out
      if (out) return out.keys
      // Browsing or connecting must never create files. Defer MKCOL to the first write.
      if (isRoot || !(await list(url, signal, true))) fail(404)
      return []
    },
    async read(name, signal) {
      const max = objectLimit(name)
      const res = await send(new URL(name, root), 'GET', signal)
      if (res.status !== 200 || !res.body || Number(res.headers.get('content-length')) > max) {
        await res.body?.cancel()
        if (res.status !== 200) fail(res.status)
        throw Error('WebDAV 归档文件大小异常。')
      }
      try {
        return await readLimited(res.body, max)
      } catch {
        signal.throwIfAborted()
        throw Error('WebDAV 归档文件读取不完整，请重新校验。')
      }
    },
    async write(name, bytes, signal) {
      objectLimit(name)
      if (!ready) {
        const made = await send(root, 'MKCOL', signal)
        await made.body?.cancel()
        if (!made.ok && !(made.status === 405 && (await list(root, signal, true)))) fail(made.status)
        ready = true
      }
      const res = await send(new URL(name, root), 'PUT', signal, bytes)
      await res.body?.cancel()
      // 412 means the immutable key already exists. The caller verifies it by reading it back.
      if (![200, 201, 204, 412].includes(res.status)) fail(res.status)
    },
  }
}
