import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { trustedHome } from './openlistInstall.ts'

export const drives = new Map([
  ['resource', '资源库'],
  ['backup', '备份盘'],
  ['default', '默认盘'],
])
export type DeviceLogin = { drive: string; refresh: string }
export type DeviceStore = {
  exists(): Promise<boolean>
  load(): Promise<DeviceLogin>
  save(login: DeviceLogin): Promise<void>
  clear(): Promise<void>
}

export function validLogin(value: unknown): value is DeviceLogin {
  if (!value || typeof value !== 'object') return false
  const { drive, refresh } = value as DeviceLogin
  return (
    drives.has(drive) &&
    typeof refresh === 'string' &&
    refresh.length > 0 &&
    refresh.length <= 16384 &&
    !/[\s\x00-\x1f\x7f]/.test(refresh)
  )
}

const unavailable = '无法使用当前 Windows 用户的加密存储。'
const invalid = '本机登录记录不可用，请忘记此设备后重新扫码。'
const limit = 96 * 1024

// Windows PowerShell 5.1 is part of the OS. Only a fixed program and method name
// appear in argv. Both values travel through anonymous pipes, never through argv,
// environment variables, a shell profile, a temporary script or diagnostic output.
function dpapi(method: 'Protect' | 'Unprotect', data: Buffer, desktop: boolean) {
  const system = process.env.SystemRoot
  if (process.platform !== 'win32' || !system || !/^[a-z]:\\/i.test(system)) throw Error(unavailable)
  const exe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    "$purpose=[Text.Encoding]::UTF8.GetBytes('OneOnSet/OpenList/Aliyun/v1/" +
      (desktop ? 'desktop' : 'web') +
      "')",
    '$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$result=[System.Security.Cryptography.ProtectedData]::' + method + '($inputBytes,$purpose,$scope)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join(';')
  return new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(Error(unavailable))
    const child = execFile(
      exe,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      {
        windowsHide: true,
        encoding: 'ascii',
        timeout: 12000,
        maxBuffer: limit * 2,
        cwd: system,
        env: {
          SystemRoot: system,
          windir: system,
          PATH: join(system, 'System32'),
          USERPROFILE: process.env.USERPROFILE,
          LOCALAPPDATA: process.env.LOCALAPPDATA,
          APPDATA: process.env.APPDATA,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
        },
      },
      (err, out) => {
        if (err || !out || !/^[a-zA-Z0-9+/]+={0,2}$/.test(out)) return fail()
        const result = Buffer.from(out, 'base64')
        if (!result.length || result.length > limit) return fail()
        resolve(result)
      },
    )
    child.stdin!.on('error', fail)
    child.stdin!.end(data.toString('base64'))
  })
}

function missing(e: unknown) {
  return (e as NodeJS.ErrnoException)?.code === 'ENOENT'
}

// These paths are fixed by the application. A browser-only server cannot adopt
// (or clear) the login owned by the ticket-protected desktop.
export function deviceStore(home: string, desktop: boolean): DeviceStore {
  const path = join(home, desktop ? 'aliyun-device-v1.bin' : 'aliyun-web-v1.bin')
  async function info() {
    try {
      const entry = await lstat(path)
      if (!entry.isFile() || entry.nlink !== 1 || (await realpath(path)) !== path) throw Error(invalid)
      return entry
    } catch (e) {
      if (missing(e)) return
      throw Error(invalid)
    }
  }
  return {
    async exists() {
      return !!(await info())
    },
    async load() {
      const entry = await info()
      if (!entry || entry.size < 1 || entry.size > limit) throw Error(invalid)
      const bytes = await dpapi('Unprotect', await readFile(path), desktop)
      try {
        const item = JSON.parse(bytes.toString('utf8'))
        if (item?.version !== 1 || !validLogin(item)) throw Error(invalid)
        return { drive: item.drive, refresh: item.refresh }
      } catch {
        throw Error(invalid)
      } finally {
        bytes.fill(0)
      }
    },
    async save(login) {
      if (!validLogin(login)) throw Error(invalid)
      await trustedHome(home)
      await info()
      const plain = Buffer.from(JSON.stringify({ version: 1, drive: login.drive, refresh: login.refresh }))
      const encrypted = await dpapi('Protect', plain, desktop).finally(() => plain.fill(0))
      const tmp = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(tmp, encrypted, { flag: 'wx', mode: 0o600, flush: true })
        await rename(tmp, path)
      } finally {
        await unlink(tmp).catch(() => {})
      }
    },
    async clear() {
      if (await info()) await unlink(path)
    },
  }
}
