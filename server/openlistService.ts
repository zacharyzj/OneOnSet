import { join } from 'node:path'
import type { CloudCommand, OpenListStatus } from '../src/archiveProtocol.ts'
import { studioHome, componentRoot } from './component-root.ts'
import { binaryState, installOpenList, openListBuild } from './openlistInstall.ts'
import { launchOpenList, type OpenListInstance } from './openlistRuntime.ts'
import { beginOpenListLogin } from './openlistAuth.ts'
import { webdavArchive } from './webdavArchive.ts'
import type { Bucket } from './archiveTransport.ts'

const home = studioHome
  ? join(studioHome, 'components', 'OpenList')
  : componentRoot
    ? join(componentRoot, '.local', 'OpenList')
    : ''
const drives = new Map([
  ['resource', '资源库'],
  ['backup', '备份盘'],
  ['default', '默认盘'],
])
const services = { launchOpenList, installOpenList, beginOpenListLogin, webdavArchive, binaryState }
export function openListService(directory: string, ops = services) {
  let child: OpenListInstance | undefined
  let drive = ''
  let change: 'starting' | 'stopping' | 'installing' | undefined
  let downloaded = 0
  let recheckIntegrity = false
  let active = 0
  let binding = false
  let starting: Promise<OpenListInstance> | undefined
  let installing: Promise<void> | undefined
  const shutdownSignal = new AbortController()
  async function status(): Promise<OpenListStatus> {
    return {
      version: openListBuild.version,
      received: downloaded,
      total: openListBuild.archiveBytes,
      phase: !directory
        ? 'unsupported'
        : (change ?? (child ? 'running' : await ops.binaryState(directory, recheckIntegrity))),
      port: child?.port,
      drive: drives.get(drive),
    }
  }
  async function control(input: CloudCommand, signal: AbortSignal) {
    const action = input.action
    if (action === 'status') return status()
    if (!directory) throw Error('托管 OpenList 支持 Windows x64，可通过 WebDAV 使用其他设备的服务。')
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
          change = 'starting'
          let exited = false
          starting = ops.launchOpenList(directory, combined, () => {
            exited = true
            child = undefined
            drive = ''
          })
          const launched = await starting
          if (exited) throw Error('OpenList 已退出，请检查后重新启动。')
          child = launched
          recheckIntegrity = false
        }
      } else if (action === 'stop') {
        if (active) throw Error('OpenList 归档正在读写，请完成后再停止。')
        change = 'stopping'
        await child?.stop()
        child = undefined
        drive = ''
      } else throw Error('不支持的 OpenList 操作。')
    } catch (e) {
      // A same-size modification is detectable only by the launch-time hash check.
      if (action === 'start') recheckIntegrity = true
      signal.throwIfAborted()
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
  function current() {
    if (!child || change || child.ended.aborted) throw Error('请先启动本机 OpenList。')
    return child
  }
  function connect(): Bucket {
    const instance = current()
    if (!drive) throw Error('请先用阿里云盘 App 扫码授权。')
    const target = ops.webdavArchive(instance.dav())
    async function scoped<T>(s: AbortSignal, run: (sig: AbortSignal) => Promise<T>) {
      if (child !== instance || instance.ended.aborted || change) throw Error('OpenList 已停止，请重新连接。')
      active++
      try {
        return await run(AbortSignal.any([s, instance.ended]))
      } finally {
        active--
      }
    }
    return {
      label: '阿里云盘 · ' + drives.get(drive) + '（OpenList）',
      list: (s) => scoped(s, (sig) => target.list(sig)),
      read: (key, s) => scoped(s, (sig) => target.read(key, sig)),
      write: (key, body, s) => scoped(s, (sig) => target.write(key, body, sig)),
    }
  }
  async function login(data: CloudCommand, signal: AbortSignal) {
    const instance = current()
    const type = data.drive ?? 'resource'
    if (typeof type !== 'string' || !drives.has(type)) throw Error('请选择有效的云盘类型。')
    if (drive || binding) throw Error('OpenList 已有关联账户，请连接已授权云盘，或停止后重新扫码。')
    const session = await ops.beginOpenListLogin(
      async (token, s) => {
        if (current() !== instance || drive || binding) throw Error('本次登录已失效，请重新扫码。')
        binding = true
        try {
          await instance.mount(token, type, s)
          s.throwIfAborted()
          if (instance.ended.aborted) throw Error('OpenList 已停止，请重新登录。')
          drive = type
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
    await live?.stop().catch(() => {})
    await installing?.catch(() => {})
  }
  return { status, control, connect, login, shutdown }
}
export const openList = openListService(process.platform === 'win32' && process.arch === 'x64' ? home : '')
