import { qrImage, readLimited, type Bucket } from './archiveTransport.ts'

const authorize = 'https://api.oplist.org/alicloud/'
const provider = 'https://openapi.alipan.com'
const notReady = 'OpenList 在线授权暂时不可用，请重试或使用客户端文件夹。'

// This is the public alicloud_qr flow. Never reuse browser cookies or return the SID,
// OAuth code, callback URL, or drive tokens to the renderer.
export async function beginOpenListLogin(
  link: (refresh: string, signal: AbortSignal) => Promise<Bucket>,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  async function send(url: string, s: AbortSignal, cookie?: string) {
    try {
      return await request(url, {
        redirect: 'error',
        cache: 'no-store',
        headers: cookie ? { Cookie: cookie } : undefined,
        signal: AbortSignal.any([s, AbortSignal.timeout(25000)]),
      })
    } catch {
      s.throwIfAborted()
      throw Error(notReady)
    }
  }
  async function json(response: Response) {
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      if (response.status === 429) throw Error('扫码请求过于频繁，请稍后再试。')
      throw Error(notReady)
    }
    try {
      const obj = JSON.parse((await readLimited(response.body, 131072)).toString('utf8'))
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>
    } catch {
      /* Never surface provider error payloads. */
    }
    throw Error(notReady)
  }
  const login = await send(
    authorize + 'requests?client_uid=&client_key=&driver_txt=alicloud_qr&server_use=true&server_set=true',
    signal,
  )
  const cookies = login.headers
    .getSetCookie()
    .map((line) => line.split(';')[0])
    .filter((line) => /^(?:server_use|driver_txt)=[^;\s]{1,160}$/.test(line))
    .join('; ')
  const { sid, text } = await json(login)
  const url = typeof text === 'string' && URL.parse(text)
  if (
    !url ||
    !['https://openapi.alipan.com', 'https://openapi.aliyundrive.com'].includes(url.origin) ||
    url.username ||
    url.password ||
    typeof sid !== 'string' ||
    !/^[a-z0-9_-]{1,512}$/i.test(sid) ||
    !cookies
  )
    throw Error('OpenList 未返回可用的阿里云盘授权码，请重新获取。')
  const qr = await qrImage(await send(url.href, signal))
  let redeemed = false
  return {
    qr,
    async poll(s: AbortSignal) {
      if (redeemed) throw Error('此二维码已经使用，请重新获取。')
      const state = await json(await send(provider + '/oauth/qrcode/' + sid + '/status', s))
      if (state.status === 'ScanSuccess') return { scanned: true }
      if (state.status === 'WaitLogin' || state.status === 'Waiting') return { scanned: false }
      if (state.status !== 'LoginSuccess') throw Error('二维码已过期或授权已取消，请重新获取。')
      redeemed = true
      s.throwIfAborted()
      const query = new URLSearchParams({
        client_id: '',
        client_secret: '',
        server_use: 'true',
        grant_type: 'authorization_code',
        code: sid,
        sid,
      })
      const result = await json(await send(authorize + 'callback?' + query, s, cookies))
      const refresh = result.refresh_token
      if (typeof refresh !== 'string' || !refresh.trim() || refresh.length > 16384 || /[\r\n]/.test(refresh))
        throw Error('未完成阿里云盘授权，请重新扫码。')
      s.throwIfAborted()
      return { bucket: await link(refresh, s) }
    },
  }
}
