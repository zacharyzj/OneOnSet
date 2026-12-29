import { setTimeout as delay } from 'node:timers/promises'
import {
  archiveRoot,
  chunkName,
  objectLimit,
  versionName,
  type CloudCommand,
} from '../src/archiveProtocol.ts'
import { field, readLimited, qrImage, type Bucket } from './archiveTransport.ts'

const origin = 'https://openapi.alipan.com'
const files = '/adrive/v1.0/openFile/'
type Fields = Record<string, unknown>
type Options = { request?: typeof fetch; now?: () => number }
type DriveItem = { type: string; name: string; file_id: string }

function safeLink(raw: unknown) {
  const url = URL.parse(String(raw))
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !/(?:^|\.)(?:alipan\.com|aliyundrive\.(?:com|net)|aliyuncs\.com|alicdn\.com|alicloudccp\.com)$/.test(
      url.hostname,
    )
  )
    throw Error('阿里云盘未返回受支持的临时链接。')
  return url.href
}

function required(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\r\n]/.test(value))
    throw Error('阿里云盘返回数据不完整，请检查应用权限。')
  return value
}

// Only this process gets OAuth codes, refresh tokens and signed object URLs.
// An upload part always contains a complete, individually verifiable OneOnSet block.
export async function beginAlipan(input: CloudCommand, signal: AbortSignal, options: Options = {}) {
  const request = options.request ?? fetch
  const now = options.now ?? Date.now
  const credentials = {
    client_id: field(input, 'clientId', 256),
    client_secret: field(input, 'clientSecret', 512),
  }
  let access = ''
  let refresh = ''
  let expires = 0
  async function fetchSafe(url: string, init: RequestInit, s: AbortSignal) {
    const deadline = AbortSignal.any([s, AbortSignal.timeout(120000)])
    try {
      const res = await request(url, { ...init, redirect: 'error', signal: deadline })
      return res
    } catch {
      s.throwIfAborted()
      throw Error('连接阿里云盘失败，请检查网络并重试。')
    }
  }
  async function json(path: string, body: Fields | null, s: AbortSignal, token = ''): Promise<Fields> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchSafe(
        origin + path,
        {
          method: body ? 'POST' : 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        s,
      )
      if (res.status === 429 && attempt < 3) {
        await res.body?.cancel()
        await delay(1000 * 2 ** attempt, undefined, { signal: s })
        continue
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel()
        if (res.status === 401 || res.status === 403)
          throw Error('阿里云盘授权失效或缺少文件权限，请重新扫码。')
        if (res.status === 409) throw Error('云盘文件已存在，请刷新版本后再试。')
        throw Error('阿里云盘请求失败（' + res.status + '），请检查应用凭据、权限和可用空间。')
      }
      const bytes = await readLimited(res.body, 4 * 1024 * 1024)
      let out: Fields
      try {
        out = JSON.parse(bytes.toString('utf8'))
      } catch {
        throw Error('阿里云盘返回格式异常。')
      }
      if (!out || typeof out !== 'object' || Array.isArray(out) || (out.code && out.code !== 'Success'))
        throw Error('阿里云盘未完成操作，请检查应用权限、授权状态和可用空间。')
      return out
    }
  }
  const login = await json(
    '/oauth/authorize/qrcode',
    {
      ...credentials,
      scopes: ['user:base', 'file:all:read', 'file:all:write'],
      width: 240,
      height: 240,
    },
    signal,
  )
  const sid = encodeURIComponent(required(login.sid))
  const img = await fetchSafe(safeLink(login.qrCodeUrl), {}, signal)
  const qr = await qrImage(img)
  async function exchange(grant: Fields, s: AbortSignal) {
    const out = await json('/oauth/access_token', { ...credentials, ...grant }, s)
    access = required(out.access_token)
    if (out.refresh_token) refresh = required(out.refresh_token)
    expires = now() + Math.max(30, (Number(out.expires_in) || 7200) - 90) * 1000
  }
  let refreshing: Promise<void> | undefined
  async function api(path: string, body: Fields, s: AbortSignal) {
    if (now() >= expires) {
      if (!refresh) throw Error('授权已过期，请重新连接阿里云盘。')
      refreshing ??= exchange({ grant_type: 'refresh_token', refresh_token: refresh }, s).finally(() => {
        refreshing = undefined
      })
      await refreshing
    }
    return json(path, body, s, access)
  }
  async function connect(s: AbortSignal): Promise<Bucket> {
    const info = await api('/adrive/v1.0/user/getDriveInfo', {}, s)
    const drive = required(info.resource_drive_id || info.default_drive_id || info.backup_drive_id)
    const call = (path: string, args: Fields, sig: AbortSignal) =>
      api(files + path, { drive_id: drive, ...args }, sig)
    const ids = new Map<string, string>()
    let folder = ''
    async function* contents(parent: string, sig: AbortSignal) {
      let marker = ''
      const seen = new Set<string>()
      do {
        if (seen.has(marker) || seen.size >= 2000) throw Error('云盘分页异常，请重新连接。')
        seen.add(marker)
        const page = await call('list', { parent_file_id: parent, marker, limit: 100 }, sig)
        if (!Array.isArray(page.items)) throw Error('无法读取云盘目录。')
        for (const item of page.items as DriveItem[]) yield item
        marker = page.next_marker ? required(page.next_marker) : ''
      } while (marker)
    }
    async function load(sig: AbortSignal) {
      const next = new Map<string, string>()
      if (!folder) {
        for await (const item of contents('root', sig)) {
          if (item.name !== archiveRoot) continue
          if (item.type !== 'folder') throw Error('云盘根目录中已有同名文件，无法使用归档目录。')
          folder = required(item.file_id)
          break
        }
      }
      if (folder) {
        for await (const item of contents(folder, sig)) {
          if (item.type === 'file' && (versionName.test(item.name) || chunkName.test(item.name)))
            next.set(item.name, required(item.file_id))
        }
      }
      ids.clear()
      for (const [name, id] of next) ids.set(name, id)
      return [...ids.keys()]
    }
    return {
      label:
        '阿里云盘 · ' +
        (drive === info.resource_drive_id ? '资源库' : drive === info.backup_drive_id ? '备份盘' : '默认盘'),
      list: load,
      async read(name, sig) {
        const limit = objectLimit(name)
        if (!ids.has(name)) await load(sig)
        const id = ids.get(name)
        if (!id) throw Error('云端缺少归档文件，请确认上传已完成。')
        const link = await call('getDownloadUrl', { file_id: id, expire_sec: 900 }, sig)
        const res = await fetchSafe(safeLink(link.url), {}, sig)
        if (!res.ok || !res.body) throw Error('阿里云盘无法下载归档文件，请检查下载权限后重试。')
        return readLimited(res.body, limit)
      },
      async write(name, bytes, sig) {
        objectLimit(name)
        if (!folder) {
          const dir = await call(
            'create',
            {
              parent_file_id: 'root',
              name: archiveRoot,
              type: 'folder',
              check_name_mode: 'refuse',
            },
            sig,
          )
          folder = required(dir.file_id)
        }
        const parts = [{ part_number: 1 }]
        const item = await call(
          'create',
          {
            parent_file_id: folder,
            name,
            type: 'file',
            size: bytes.byteLength,
            check_name_mode: 'refuse',
            part_info_list: parts,
          },
          sig,
        )
        const file_id = required(item.file_id)
        if (item.rapid_upload !== true && item.exist !== true) {
          const upload_id = required(item.upload_id)
          const urls =
            Array.isArray(item.part_info_list) && item.part_info_list[0]?.upload_url
              ? item
              : await call('getUploadUrl', { file_id, upload_id, part_info_list: parts }, sig)
          const part = Array.isArray(urls.part_info_list) && urls.part_info_list[0]
          const res = await fetchSafe(
            safeLink(part?.upload_url),
            {
              method: 'PUT',
              body: new Uint8Array(bytes),
            },
            sig,
          )
          await res.body?.cancel()
          if (!res.ok) throw Error('阿里云盘分块上传失败，请重新归档以续传已完成的分块。')
          const done = await call('complete', { file_id, upload_id }, sig)
          if (done.file_id && done.file_id !== file_id) throw Error('云盘上传结果异常。')
        }
        ids.set(name, file_id)
      },
    }
  }
  return {
    qr,
    async poll(s: AbortSignal) {
      const res = await json('/oauth/qrcode/' + sid + '/status', null, s)
      if (res.status === 'LoginSuccess' || res.status === 'success') {
        await exchange({ grant_type: 'authorization_code', code: required(res.authCode) }, s)
        return { bucket: await connect(s) }
      }
      if (
        ['QRCodeExpired', 'LoginCanceled', 'LoginCancelled', 'failed', 'expired'].includes(String(res.status))
      )
        throw Error('二维码已失效或授权已取消，请重新获取。')
      return { scanned: res.status === 'ScanSuccess' }
    },
  }
}
