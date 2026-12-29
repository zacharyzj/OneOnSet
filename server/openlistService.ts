import { isSea } from 'node:sea'
import { join } from 'node:path'
import type { CloudCommand, OpenListStatus } from '../src/archiveProtocol.ts'
import { studioHome, componentRoot } from './component-root.ts'
import { binaryState, installOpenList, openListBuild } from './openlistInstall.ts'
import { launchOpenList, type OpenListInstance } from './openlistRuntime.ts'
import { beginOpenListLogin } from './openlistAuth.ts'
import { webdavArchive } from './webdavArchive.ts'
import { deviceStore, drives, validLogin, type DeviceStore } from './openlistDevice.ts'
import type { Bucket } from './archiveTransport.ts'

const home = studioHome
  ? join(studioHome, 'components', 'OpenList')
  : componentRoot
    ? join(componentRoot, '.local', 'OpenList')
    : ''
const services = { launchOpenList, installOpenList, beginOpenListLogin, webdavArchive, binaryState }
export function openListService(directory: string, ops = services, device?: DeviceStore) {
  let child: OpenListInstance | undefined
  let drive = ''
  let change: 'starting' | 'restoring' | 'stopping' | 'installing' | 'saving' | undefined
  let downloaded = 0
  let recheckIntegrity = false
  let active = 0
  let binding = false
  let starting: Promise<OpenListInstance> | undefined
  let installing: Promise<void> | undefined
  const shutdownSignal = new AbortController()
  let remembered = false
  let lastRefresh = ''
  let notice = ''
  let checked: Promise<void> | undefined
  let saving = Promise.resolve()
  const retry = '未能恢复阿里云盘登录。请检查网络后重试。若授权已过期，请忘记此设备再扫码。'
  const notSaved = '未能保存登录，当前连接仍可使用。请检查 Windows 用户和目录权限后重试。'
  function checkDevice() {
    return (checked ??= (async () => {
      if (!device) return
      try {
        remembered = await device.exists()
      } catch {
        // Never overwrite an unreadable record with a different account.
        remembered = true
        notice = '无法读取设备登录记录，请检查组件目录权限。'
      }
    })())
  }
  // Serialize rotated refresh tokens. A slow earlier save must not resurrect
  // an account after logout or overwrite a newer credential.
  function sync(instance: OpenListInstance) {
    saving = saving
      .then(async () => {
        if (
          !device ||
          !instance.currentRefresh ||
          instance !== child ||
          !drive ||
          instance.ended.aborted ||
          shutdownSignal.signal.aborted
        )
          throw Error(notSaved)
        const selected = drive
        const refresh = await instance.currentRefresh(
          selected,
          AbortSignal.any([instance.ended, AbortSignal.timeout(5000)]),
        )
        if (instance !== child || instance.ended.aborted || !validLogin({ drive: selected, refresh }))
          throw Error(notSaved)
        if (lastRefresh !== refresh) await device.save({ drive: selected, refresh })
        lastRefresh = refresh
        remembered = true
        notice = ''
      })
      .catch(() => {
        notice = notSaved
      })
    return saving
  }
  async function forget() {
    await saving
    if (device && remembered) {
      try {
        await device.clear()
      } catch {
        throw Error('无法删除本机登录记录，请检查目录权限后重试。')
      }
    }
    remembered = false
    lastRefresh = ''
    notice = ''
  }
  async function status(): Promise<OpenListStatus> {
    if (device) await checkDevice()
    return {
      version: openListBuild.version,
      received: downloaded,
      total: openListBuild.archiveBytes,
      phase: !directory
        ? 'unsupported'
        : (change ?? (child ? 'running' : await ops.binaryState(directory, recheckIntegrity))),
      port: child?.port,
      drive: drives.get(drive),
      canRemember: !!device,
      remembered,
      notice: notice || undefined,
    }
  }
  async function control(input: CloudCommand, signal: AbortSignal) {
    const action = input.action
    if (action === 'status') return status()
    if (!directory) throw Error('托管 OpenList 支持 Windows x64，可通过 WebDAV 使用其他设备的服务。')
    if (device) await checkDevice()
    if (change || binding) throw Error('OpenList 正在处理其他操作，请稍后再试。')
    signal.throwIfAborted()
    const combined = AbortSignal.any([signal, shutdownSignal.signal])
    combined.throwIfAborted()
    try {
      if (action === 'install') {
        if (child) throw Error('请先停止托管的 OpenList。')
        change = 'installing'
        downloaded = 0
        installing = ops.installOpenList(directory, combined, (n) => {
          downloaded = n
        })
        await installing
        recheckIntegrity = false
      } else if (action === 'start') {
        if (!child) {
          change = remembered ? 'restoring' : 'starting'
          notice = ''
          const login = remembered ? await device?.load() : undefined
          combined.throwIfAborted()
          if (remembered && !validLogin(login)) throw Error(retry)
          let exited = false
          starting = ops.launchOpenList(directory, combined, () => {
            exited = true
            child = undefined
            drive = ''
            lastRefresh = ''
          })
          const launched = await starting
          if (exited) throw Error('OpenList 已退出，请检查后重新启动。')
          child = launched
          recheckIntegrity = false
          if (login) {
            try {
              await launched.mount(login.refresh, login.drive, combined)
              combined.throwIfAborted()
              if (launched.ended.aborted || child !== launched) throw Error(retry)
              drive = login.drive
              lastRefresh = login.refresh
              await sync(launched)
            } catch {
              await launched.stop().catch(() => {})
              throw Error(retry)
            }
          }
        }
      } else if (action === 'remember') {
        if (!device || !drive) throw Error('请先在本机 OpenList 登录阿里云盘。')
        if (active) throw Error('OpenList 归档正在读写，请完成后再保存登录。')
        const instance = current()
        change = 'saving'
        await sync(instance)
        if (notice) throw Error(notice)
      } else if (action === 'stop' || action === 'forget') {
        if (active) throw Error('OpenList 归档正在读写，请完成后再停止。')
        change = 'stopping'
        await forget()
        await child?.stop()
        child = undefined
        drive = ''
      } else throw Error('不支持的 OpenList 操作。')
    } catch (e) {
      // A same-size modification is detectable only by the launch-time hash check.
      if (action === 'start') {
        recheckIntegrity = true
        if (remembered) notice = retry
      }
      signal.throwIfAborted()
      if (action === 'start' && remembered) throw Error(retry)
      if (e instanceof Error && /^[\u4e00-\u9fff]|^OpenList /.test(e.message)) throw e
      throw Error(
        action === 'install'
          ? '安装 OpenList 失败，请检查 GitHub 连接、可用空间和目录权限。'
          : action === 'stop'
            ? 'OpenList 停止或临时文件清理失败，请检查目录权限。'
            : 'OpenList 未能启动，请重新安装或检查组件目录。',
      )
    } finally {
      change = undefined
      starting = undefined
      installing = undefined
    }
    return status()
  }
  // Invoked once when this workspace has actually bound its local port.
  async function restore() {
    await checkDevice()
    if (!remembered || child || change || shutdownSignal.signal.aborted) return
    await control({ action: 'start' }, AbortSignal.timeout(120000)).catch(() => {
      notice = retry
    })
  }
  function current() {
    if (!child || change || child.ended.aborted) throw Error('请先启动本机 OpenList。')
    return child
  }
  function connect(): Bucket {
    const instance = current()
    if (!drive) throw Error('请先用阿里云盘 App 扫码授权。')
    const target = ops.webdavArchive(instance.dav())
    const label = '阿里云盘 · ' + drives.get(drive) + '（OpenList）'
    async function scoped<T>(s: AbortSignal, run: (sig: AbortSignal) => Promise<T>) {
      if (child !== instance || instance.ended.aborted || change) throw Error('OpenList 已停止，请重新连接。')
      active++
      try {
        return await run(AbortSignal.any([s, instance.ended]))
      } finally {
        if (remembered && child === instance && !shutdownSignal.signal.aborted) await sync(instance)
        active--
      }
    }
    return {
      get label() {
        return label + (remembered && !notice ? ' · 已记住此设备' : '')
      },
      get notice() {
        return notice || undefined
      },
      list: (s) => scoped(s, (sig) => target.list(sig)),
      read: (key, s) => scoped(s, (sig) => target.read(key, sig)),
      write: (key, body, s) => scoped(s, (sig) => target.write(key, body, sig)),
    }
  }
  async function login(data: CloudCommand, signal: AbortSignal) {
    const instance = current()
    const type = data.drive ?? 'resource'
    if (data.remember !== undefined && typeof data.remember !== 'boolean') throw Error('无效的设备登录选项。')
    const persist = data.remember === true
    if (persist && !device) throw Error('当前环境不支持记住此设备。')
    if (typeof type !== 'string' || !drives.has(type)) throw Error('请选择有效的云盘类型。')
    if (drive || binding || remembered)
      throw Error('OpenList 已有关联账户，请连接已授权云盘，或停止后重新扫码。')
    const session = await ops.beginOpenListLogin(
      async (token, s) => {
        if (current() !== instance || drive || binding) throw Error('本次登录已失效，请重新扫码。')
        binding = true
        try {
          await instance.mount(token, type, s)
          s.throwIfAborted()
          if (instance.ended.aborted) throw Error('OpenList 已停止，请重新登录。')
          drive = type
          if (persist) {
            await sync(instance)
            if (s.aborted || instance.ended.aborted || instance !== child) {
              await forget()
              throw Error('本次登录已取消。')
            }
          }
          return connect()
        } catch (e) {
          // A failed mount can still create a database entry. Retire this isolated instance.
          await instance.stop().catch(() => {})
          throw e
        } finally {
          binding = false
        }
      },
      AbortSignal.any([signal, instance.ended]),
    )
    return {
      qr: session.qr,
      async poll(s: AbortSignal) {
        if (instance.ended.aborted || child !== instance) throw Error('OpenList 已停止，请重新登录。')
        return session.poll(AbortSignal.any([s, instance.ended]))
      },
    }
  }
  async function shutdown() {
    shutdownSignal.abort()
    const live = child ?? (await starting?.catch(() => undefined))
    await Promise.all([saving, live?.stop().catch(() => {}), installing?.catch(() => {})])
  }
  return { status, control, connect, login, restore, shutdown }
}
const directory = process.platform === 'win32' && process.arch === 'x64' ? home : ''
export const openList = openListService(
  directory,
  services,
  directory ? deviceStore(directory, isSea() && process.argv.includes('--desktop')) : undefined,
)
