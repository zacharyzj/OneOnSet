import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  readFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { freemem } from 'node:os'
import { promisify } from 'node:util'
import { componentRoot } from './component-root.ts'
import { localEnvironment, stopOwnedProcess } from './resident-worker.ts'
import { sdPins, sdVersion } from './sdcpp-pins.ts'

const home = join(componentRoot, '.local')
const acceleration = join(home, 'acceleration')
const runtime = join(acceleration, 'sd-' + sdVersion)
const portable = join(home, 'ComfyUI_windows_portable')
export const sdModels = join(portable, 'ComfyUI', 'models')
const cli = join(runtime, 'sd-cli.exe')
const python = join(portable, 'python_embeded', 'python.exe')
const media = join(componentRoot, 'scripts', 'sdcpp_media.py')
const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const runFile = promisify(execFile)

export function trtStatus() {
  if (!componentRoot) return '请先关联本机组件目录。'
  const labels = []
  for (const [key, name] of [
    ['interpolate', 'RIFE'],
    ['upscale', 'Real-ESRGAN'],
  ]) {
    try {
      const base = join(acceleration, 'plans', key)
      if (!lstatSync(base + '.json').isFile() || statSync(base + '.json').size > 4096) continue
      const info = JSON.parse(readFileSync(base + '.json', 'utf8'))
      const file = lstatSync(base + '.plan')
      if (
        info.effect === key &&
        info.format === 1 &&
        info.version === '10.16.1.11' &&
        file.isFile() &&
        file.size === info.bytes &&
        existsSync(join(acceleration, 'trt-10.16.1.11', 'tensorrt_libs', 'nvinfer_10.dll'))
      )
        labels.push(name)
    } catch {}
  }
  return labels.length
    ? '检测到本机引擎 · ' + labels.join('、') + '。'
    : '在组件目录运行 npm run local:tensorrt 构建引擎。'
}

// The desktop accepts neither a path nor executable options from the browser.
// Require all dynamically loaded ggml libraries to be part of the pinned binary set.
export function runtimeStamp(folder: string, pins: typeof sdPins = sdPins) {
  if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== resolve(folder))
    throw Error('加速目录无效。')
  if (readdirSync(folder).some((f) => /\.dll$/i.test(f) && !Object.hasOwn(pins, f)))
    throw Error('加速目录包含未知的动态库。')
  return Object.entries(pins)
    .map(([name, [size]]) => {
      const st = lstatSync(join(folder, name), { bigint: true })
      if (!st.isFile() || st.size !== BigInt(size)) throw Error('加速文件大小无效。')
      return [st.ino, st.ctimeNs, st.mtimeNs].join('/')
    })
    .join(',')
}

export async function verifyRuntime(folder: string, stamp: string, pins: typeof sdPins = sdPins) {
  for (const [name, [, expected]] of Object.entries(pins)) {
    const hash = createHash('sha256')
    for await (const data of createReadStream(join(folder, name), { highWaterMark: 1024 * 1024 }))
      hash.update(data)
    if (hash.digest('hex') !== expected) throw Error('本机 C++ 引擎校验失败。')
  }
  if (stamp !== runtimeStamp(folder, pins)) throw Error('本机 C++ 引擎已更改。')
}

let verified: { stamp: string; ok: Promise<boolean> } | undefined
export async function sdInstalled() {
  if (
    process.platform !== 'win32' ||
    !componentRoot ||
    !existsSync(cli) ||
    !existsSync(python) ||
    !existsSync(media)
  )
    return false
  try {
    const stamp = runtimeStamp(runtime)
    if (!verified || verified.stamp !== stamp)
      verified = {
        stamp,
        ok: verifyRuntime(runtime, stamp).then(
          () => true,
          () => false,
        ),
      }
    return await verified.ok
  } catch {
    return false
  }
}

export type GPUInfo = { total: number; free: number; availableRAM: number; arch: number }
export async function sdMemory(): Promise<GPUInfo | undefined> {
  if (process.platform !== 'win32') return
  try {
    const { stdout } = await runFile(
      join(system, 'nvidia-smi.exe'),
      ['--id=0', '--query-gpu=memory.total,memory.free,compute_cap', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 4000, encoding: 'utf8', maxBuffer: 4096 },
    )
    const [total, free, arch] = stdout.trim().split(',').map(Number)
    if (![total, free, arch].every(Number.isFinite) || free > total || free < 0 || total <= 0 || arch < 7.5)
      return
    return { total: total / 1024, free: free / 1024, availableRAM: freemem() / 2 ** 30, arch }
  } catch {
    return
  }
}

export async function invokeSd(
  kind: 'generate' | 'prepare' | 'encode',
  args: string[],
  job: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (kind === 'generate' && !(await sdInstalled())) throw Error('本机 C++ 引擎未就绪。')
  signal.throwIfAborted()
  const env = localEnvironment()
  // Do not discover plugins, scripts or tools through user PATH.
  env.PATH = system
  if (kind === 'generate') env.CUDA_VISIBLE_DEVICES = '0'
  const child = spawn(
    kind === 'generate' ? cli : python,
    kind === 'generate' ? args : ['-I', '-B', media, kind, ...args],
    {
      cwd: job,
      windowsHide: true,
      env,
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  )
  return new Promise<void>((ok, fail) => {
    const abort = () => stopOwnedProcess(child)
    signal.addEventListener('abort', abort, { once: true })
    let error = false
    child.once('error', () => {
      error = true
    })
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) return fail(signal.reason)
      if (error || code !== 0)
        return fail(Error(kind === 'generate' ? 'stable-diffusion.cpp 推理失败。' : '本机素材转换失败。'))
      ok()
    })
  })
}
