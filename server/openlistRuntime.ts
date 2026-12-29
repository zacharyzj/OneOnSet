import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { binaryPath, binaryState, trustedHome } from './openlistInstall.ts'
import { validLogin } from './openlistDevice.ts'
import { readLimited } from './archiveTransport.ts'

const local = '127.0.0.1'
async function freePort() {
  const probe = createServer()
  return new Promise<number>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, local, () => {
      const address = probe.address()
      probe.close(() => {
        if (address && typeof address !== 'string') resolve(address.port)
        else reject(Error('无法分配本机端口。'))
      })
    })
  })
}
function environment(password: string) {
  const env: NodeJS.ProcessEnv = { OPENLIST_ADMIN_PASSWORD: password }
  // No model/API keys, user-supplied OpenList overrides, proxy or debug flags.
  for (const k of [
    'SystemRoot',
    'windir',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'ProgramData',
    'TEMP',
    'TMP',
    'SystemDrive',
    'NUMBER_OF_PROCESSORS',
  ]) {
    if (process.env[k]) env[k] = process.env[k]
  }
  return env
}

export type OpenListInstance = {
  readonly port: number
  readonly ended: AbortSignal
  stop: () => Promise<void>
  mount: (refresh: string, drive: string, signal: AbortSignal) => Promise<void>
  currentRefresh?: (drive: string, signal: AbortSignal) => Promise<string>
  dav: () => { endpoint: string; username: string; password: string }
}

// Only ever remove the disposable directory returned by our own mkdtemp or terminate the
// child process object we created. Never use a PID from a file, a port owner or a process name.
export async function launchOpenList(
  home: string,
  signal: AbortSignal,
  onClose: () => void,
): Promise<OpenListInstance> {
  await trustedHome(home)
  if ((await binaryState(home, true)) !== 'installed')
    throw Error('OpenList 尚未安装或文件校验失败，请重新安装。')
  const port = await freePort()
  const base = 'http://' + local + ':' + port
  const username = 'admin'
  const password = randomBytes(36).toString('hex')
  const folder = await mkdtemp(join(home, 'run-'))
  const ended = new AbortController()
  let child: ChildProcess | undefined
  let stopped: Promise<void> | undefined
  let launchFailed = false
  const cleanup = () => rm(folder, { force: true, recursive: true, maxRetries: 6, retryDelay: 100 })
  const terminate = () => {
    if (child && child.exitCode === null && !child.killed) child.kill()
  }
  async function stop() {
    terminate()
    if (stopped) await stopped
    else await cleanup()
  }
  try {
    const cfg = {
      scheme: { address: local, http_port: port, https_port: -1 },
      cors: {
        allow_origins: [base],
        allow_methods: ['GET', 'POST'],
        allow_headers: ['Content-Type', 'Authorization'],
      },
      log: { enable: false },
      force: true,
      jwt_secret: randomBytes(32).toString('hex'),
      database: { type: 'sqlite3', db_file: join(folder, 'session.db') },
      temp_dir: join(folder, 'temp'),
    }
    await writeFile(join(folder, 'config.json'), JSON.stringify(cfg), { flag: 'wx', mode: 0o600 })
    signal.throwIfAborted()
    child = spawn(binaryPath(home), ['server', '--data', folder], {
      cwd: folder,
      stdio: 'ignore',
      windowsHide: true,
      env: environment(password),
    })
    process.once('exit', terminate)
    child.once('error', () => {
      launchFailed = true
    })
    stopped = new Promise<void>((resolve, reject) => {
      child!.once('close', () => {
        process.removeListener('exit', terminate)
        ended.abort()
        onClose()
        cleanup().then(resolve, reject)
      })
    })
    void stopped.catch(() => {})
    const now = Date.now()
    while (true) {
      signal.throwIfAborted()
      if (launchFailed || ended.signal.aborted || Date.now() - now > 25000)
        throw Error('本机 OpenList 启动失败，请重试或检查安全软件。')
      try {
        const ping = await fetch(base + '/ping', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
          redirect: 'error',
        })
        await ping.body?.cancel()
        if (ping.ok) break
      } catch {
        signal.throwIfAborted()
      }
      await delay(150, undefined, { signal })
    }
    let jwt = ''
    async function admin(path: string, body: unknown, sig: AbortSignal) {
      const auth = jwt ? { Authorization: jwt } : undefined
      try {
        const result = await fetch(base + '/api/' + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'Content-Type': 'application/json', ...auth },
          redirect: 'error',
          signal: AbortSignal.any([sig, ended.signal, AbortSignal.timeout(90000)]),
          body: JSON.stringify(body),
        })
        if (!result.ok || !result.body) {
          await result.body?.cancel()
          throw Error()
        }
        const json = JSON.parse((await readLimited(result.body, 256 * 1024)).toString('utf8'))
        if (json?.code !== 200) throw Error()
        return json.data
      } catch {
        sig.throwIfAborted()
        throw Error(
          path === 'auth/login'
            ? '本机 OpenList 身份验证失败，请重新启动组件。'
            : 'OpenList 无法挂载阿里云盘，请检查授权、网盘类型及网络连接。',
        )
      }
    }
    const user = await admin('auth/login', { username, password }, signal)
    if (typeof user?.token !== 'string' || !user.token) throw Error('无法初始化本机 OpenList。')
    jwt = user.token
    let mountId: number | undefined
    const mountPath = '/OneOnSet-Ali'
    const account = { username: 'archive', password: randomBytes(32).toString('hex') }
    return {
      port,
      ended: ended.signal,
      stop,
      dav: () => ({ endpoint: base + '/dav/', ...account }),
      async currentRefresh(drive, sig) {
        // Mounting and normal DAV requests can both rotate the driver's token.
        // Query only the exact mount created by this private, pinned child.
        const failed = '未能更新本机的阿里云盘登录记录。'
        if (!mountId) throw Error(failed)
        const data = await admin('admin/storage/get?id=' + mountId, undefined, sig)
        if (
          data?.id !== mountId ||
          data.driver !== 'AliyundriveOpen' ||
          data.mount_path !== mountPath ||
          typeof data.addition !== 'string'
        )
          throw Error(failed)
        try {
          const addition = JSON.parse(data.addition)
          const refresh = addition.refresh_token
          if (addition.drive_type !== drive || !validLogin({ refresh, drive })) throw Error(failed)
          return refresh as string
        } catch {
          throw Error(failed)
        }
      },
      async mount(refresh, drive, sig) {
        const result = await admin(
          'admin/storage/create',
          {
            driver: 'AliyundriveOpen',
            mount_path: mountPath,
            cache_expiration: 0,
            webdav_policy: 'native_proxy',
            web_proxy: true,
            disable_index: true,
            addition: JSON.stringify({
              refresh_token: refresh,
              root_folder_id: 'root',
              drive_type: drive,
              alipan_type: 'default',
              use_online_api: true,
              api_url_address: 'https://api.oplist.org/alicloud/renewapi',
              remove_way: 'trash',
              rapid_upload: false,
              internal_upload: false,
              livp_download_format: 'jpeg',
            }),
          },
          sig,
        )
        if (!Number.isSafeInteger(result?.id) || result.id <= 0)
          throw Error('OpenList 未返回挂载结果，请重启组件后再试。')
        mountId = result.id
        // The pinned build uses bits 3, 8 and 9 for write content, DAV read and DAV management.
        // The temporary account has no delete/rename/share permissions and cannot leave the mount.
        await admin(
          'admin/user/create',
          {
            ...account,
            role: 0,
            base_path: mountPath,
            permission: (1 << 3) | (1 << 8) | (1 << 9),
          },
          sig,
        )
      },
    }
  } catch (e) {
    await stop().catch(() => {})
    throw e
  }
}
