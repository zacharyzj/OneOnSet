import { openAsBlob } from 'node:fs'
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { openListService } from '../server/openlistService.ts'
import { launchOpenList } from '../server/openlistRuntime.ts'
import { beginOpenListLogin } from '../server/openlistAuth.ts'
import { binaryState } from '../server/openlistInstall.ts'
import { deviceStore, drives } from '../server/openlistDevice.ts'
import { webdavArchive } from '../server/webdavArchive.ts'

function segment(name) {
  if (!name || name.trim() !== name || name.endsWith('.') || /[\\/:*?"<>|%\p{Cc}]/u.test(name))
    throw Error('无效的云端目录或文件名')
  return encodeURIComponent(name)
}

export async function uploadCuts(folder, files, request) {
  const dirs = ['OneOnSet-Archives-v1/', 'OneOnSet-Archives-v1/' + segment(folder) + '/']
  const names = new Set()
  for (const { name } of files) {
    segment(name)
    if (!/^.+\.muxucut$/i.test(name) || names.has(name.toLowerCase()))
      throw Error('只支持文件名不同的 .muxucut 归档')
    names.add(name.toLowerCase())
  }
  async function exists(path) {
    const code = await request('PROPFIND', path)
    if (code === 404) return false
    if (![200, 207].includes(code)) throw Error('查询失败 HTTP ' + code)
    return true
  }
  for (const dir of dirs) {
    if (await exists(dir)) continue
    const code = await request('MKCOL', dir)
    if (code !== 201 && !(await exists(dir))) throw Error('创建目录失败 HTTP ' + code)
  }
  for (const { name, body } of files) {
    const path = dirs[1] + segment(name)
    if (await exists(path)) {
      console.log('同名已跳过，未校验', name)
      continue
    }
    const code = await request('PUT', path, body)
    if (![200, 201, 204].includes(code)) throw Error(name + ' 上传未确认 HTTP ' + code)
    console.log('上传成功', folder + '/' + name, body.size, 'bytes', code)
  }
}

async function scan(service, signal) {
  const login = await service.login({ drive: 'resource', remember: true }, signal)
  const dir = await mkdtemp(join(tmpdir(), 'oneonset-qr-'))
  try {
    const image = join(dir, 'login.png')
    await writeFile(image, Buffer.from(login.qr.split(',')[1], 'base64'), { flag: 'wx', mode: 0o600 })
    console.log('请用阿里云盘 App 扫码，确认后将记住此设备。二维码文件', image)
    while (true) {
      await wait(2500, undefined, { signal })
      if ((await login.poll(signal)).bucket) return
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function main(args) {
  const remember = args[0] === '--remember'
  if (remember) args.shift()
  const [folder, ...paths] = args
  if (!paths.length) throw Error('用法 node scripts/upload-cuts.mjs [--remember] 系列目录 文件.muxucut ...')
  segment(folder)
  const files = await Promise.all(
    paths.map(async (path) => {
      if (!/\.muxucut$/i.test(path) || !(await stat(path)).isFile()) throw Error('需要 .muxucut 文件')
      const body = await openAsBlob(path)
      if (!body.size) throw Error('归档为空')
      return { name: basename(path), body }
    }),
  )
  if (process.platform !== 'win32' || process.arch !== 'x64' || !process.env.LOCALAPPDATA)
    throw Error('仅支持 Windows x64 桌面组件')
  const home = join(process.env.LOCALAPPDATA, 'MuxuStudio', 'components', 'OpenList')
  let instance
  const service = openListService(
    home,
    {
      binaryState,
      beginOpenListLogin,
      webdavArchive,
      launchOpenList: async (...params) => {
        instance = await launchOpenList(...params)
        return instance
      },
    },
    deviceStore(home, true),
  )
  try {
    if (!(await service.status()).remembered && !remember)
      throw Error('无桌面登录，请先在桌面版记住此设备，或使用 --remember 扫码')
    const signal = AbortSignal.timeout(240000)
    await service.control({ action: 'start' }, signal)
    if (!(await service.status()).drive && remember) await scan(service, signal)
    const status = await service.status()
    if (status.notice) console.warn(status.notice)
    if (status.drive !== drives.get('resource')) throw Error('未连接资源库，请检查桌面版登录和盘类型')
    const { endpoint, username, password } = instance.dav()
    const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
    await uploadCuts(folder, files, async (method, path, body) => {
      const headers = { authorization }
      if (method === 'PROPFIND') headers.Depth = '0'
      if (body) {
        headers['If-None-Match'] = '*'
        headers['Content-Type'] = 'application/octet-stream'
      }
      const response = await fetch(endpoint + path, {
        method,
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(1200000),
      })
      await response.body?.cancel()
      return response.status
    })
  } finally {
    try {
      if ((await service.status()).remembered && (await service.status()).drive)
        await service.control({ action: 'remember' }, AbortSignal.timeout(15000))
    } finally {
      await service.shutdown()
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
