import childProcess, { type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { componentRoot } from './component-root.ts'
import { sdVersion } from './sdcpp-pins.ts'
import type { GPUInfo } from './sdcpp-runtime.ts'
import type { ComfyProfile } from '../src/comfyPerformance.ts'

// Keys describe the model actually resident in memory. Never retain reference audio,
// per-shot tracking state or synthesis options between requests.
const variants = {
  qwen: ['qwen-tts', 'Qwen3-TTS 0.6B'],
  clone: ['qwen-tts', 'Qwen3-TTS Base'],
  instructed: ['qwen-tts', 'Qwen3-TTS 1.7B'],
  design: ['qwen-tts', 'VoiceDesign'],
  align: ['qwen-align', '逐词对齐'],
  kokoro: ['kokoro', 'Kokoro'],
  muse: ['musetalk', 'MuseTalk'],
  latent: ['musetalk', 'LatentSync'],
  music: ['ace-music', 'ACE-Step'],
  trt: ['ComfyUI_windows_portable', 'TensorRT 后期'],
  klein: ['ComfyUI_windows_portable', 'Klein · C++'],
  zimage: ['ComfyUI_windows_portable', 'Z-Image · C++'],
} as const
export type ResidentKey = keyof typeof variants

export function localEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    PYTHONIOENCODING: 'utf-8',
    DO_NOT_TRACK: '1',
  }
  for (const k of [
    'SystemRoot',
    'windir',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'ProgramData',
    'ProgramFiles',
    'PATH',
    'TEMP',
    'TMP',
    'ComSpec',
    'SystemDrive',
    'NUMBER_OF_PROCESSORS',
    'PATHEXT',
    'CUDA_PATH',
    'PROCESSOR_ARCHITECTURE',
  ])
    if (process.env[k]) env[k] = process.env[k]
  return env
}

export function stopOwnedProcess(child: ChildProcess) {
  // The Windows venv launcher can own an additional interpreter process.
  if (!child.pid || child.exitCode !== null || child.signalCode != null || child.killed) return
  if (process.platform !== 'win32') {
    child.kill()
    return
  }
  const killer = childProcess.spawn(
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
    ['/PID', String(child.pid), '/T', '/F'],
    { windowsHide: true, stdio: 'ignore' },
  )
  killer.once('error', () => child.kill())
  killer.once('exit', (code) => {
    if (code) child.kill()
  })
}

function spawnWorker(key: ResidentKey) {
  const [folder] = variants[key]
  const home = join(componentRoot, '.local', folder)
  const cpp = key === 'klein' || key === 'zimage'
  const cwd = cpp ? join(componentRoot, '.local', 'acceleration', 'sd-' + sdVersion) : home
  const env = localEnvironment()
  if (cpp) {
    env.CUDA_VISIBLE_DEVICES = '0'
    env.PATH = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  }
  if (key === 'align' || key === 'kokoro') {
    env.CUDA_VISIBLE_DEVICES = ''
    env.OMP_NUM_THREADS = '4'
    env.MKL_NUM_THREADS = '4'
  }
  const python =
    folder === 'ComfyUI_windows_portable'
      ? join(home, 'python_embeded', 'python.exe')
      : join(home, 'venv', 'Scripts', 'python.exe')
  return childProcess.spawn(
    python,
    ['-I', '-B', '-u', join(componentRoot, 'scripts', 'resident_worker.py'), key],
    { cwd, windowsHide: true, env, stdio: 'pipe' },
  )
}

const marker = 'ONEONSET/1 '
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}
type Response = { ok: boolean; detail?: string; retryNative?: boolean }
export type ResidentCapabilities = {
  cpp?: { profile: ComfyProfile; gpu: GPUInfo }
  resident?: number
  ready?: boolean
  clone?: { ready?: boolean }
  instructed?: { ready?: boolean }
  design?: { ready?: boolean }
  align?: { ready?: boolean }
  latentsync?: { ready?: boolean; detail?: string }
  segmented?: boolean
}
type WorkerHandle = {
  key: ResidentKey
  capabilities?: ResidentCapabilities
  child: ChildProcessWithoutNullStreams
  closed: Promise<void>
  pending?: { id: number; resolve: (result: Response) => void; reject: (error: unknown) => void }
  timer?: NodeJS.Timeout
  closing?: Promise<void>
}

// One lane owns at most one process. A different model must wait for the old
// interpreter to exit, including cancellation, forced shutdown and idle expiry.
export class ResidentSlot {
  private current?: WorkerHandle
  private next = 0
  private idleMs: number
  private start: typeof spawnWorker
  constructor(idleMs: number, start = spawnWorker) {
    this.idleMs = idleMs
    this.start = start
  }

  status() {
    const w = this.current
    if (!w || w.closing) return undefined
    return { model: variants[w.key][1], busy: !!w.pending, idleSeconds: this.idleMs / 1000 }
  }

  // Remember a successful installation probe only for the lifetime of this
  // exact process. Python still validates each request and its inputs.
  capabilities(key: ResidentKey) {
    const w = this.current
    return w && !w.closing && !w.pending && w.key === key ? w.capabilities : undefined
  }

  // During a status refresh, include memory held by our own image model.
  // A new model or profile still has to release it and probe memory again.
  imageMemory() {
    const w = this.current
    return w && !w.closing ? w.capabilities?.cpp?.gpu : undefined
  }

  private open(key: ResidentKey) {
    const child = this.start(key)
    const { promise, resolve } = deferred<void>()
    const w: WorkerHandle = { key, child, closed: promise }
    this.current = w
    let out = ''
    const fail = () => {
      if (w.pending) w.pending.reject(Error(variants[key][1] + ' 常驻进程异常退出，请重试或关闭组件复用。'))
    }
    child.stderr.resume()
    child.stdin.on('error', fail)
    child.once('error', fail)
    child.once('close', () => {
      clearTimeout(w.timer)
      if (this.current === w) this.current = undefined
      fail()
      resolve()
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (data: string) => {
      out += data
      while (out.includes('\n')) {
        const index = out.indexOf('\n')
        const line = out.slice(0, index)
        out = out.slice(index + 1)
        if (!line.startsWith(marker)) continue
        try {
          const result = JSON.parse(line.slice(marker.length))
          if (!w.pending || result?.id !== w.pending.id || typeof result?.ok !== 'boolean') throw Error()
          w.pending.resolve(result)
        } catch {
          fail()
        }
      }
      if (out.length > 512_000) {
        out = ''
        fail()
      }
    })
    return w
  }

  async release(keep?: ResidentKey) {
    const w = this.current
    if (!w) return
    if (w.closing) return w.closing
    if (w.key === keep) return
    if (w.pending) throw Error('本机组件正在生成，完成后可释放。')
    return this.close(w)
  }

  private close(w: WorkerHandle, force = false) {
    if (w.closing) return w.closing
    clearTimeout(w.timer)
    w.closing = (async () => {
      if (force) stopOwnedProcess(w.child)
      else w.child.stdin.end()
      const timeout = setTimeout(() => stopOwnedProcess(w.child), 3000)
      try {
        await w.closed
      } finally {
        clearTimeout(timeout)
      }
    })()
    return w.closing
  }

  async run(
    key: ResidentKey,
    data: object,
    signal: AbortSignal,
    capabilities?: ResidentCapabilities,
  ): Promise<Response> {
    signal.throwIfAborted()
    await this.release(key)
    signal.throwIfAborted()
    const w = this.current ?? this.open(key)
    if (w.pending || w.key !== key || w.closing) throw Error('本机组件正忙，请等待本次任务完成。')
    clearTimeout(w.timer)
    const id = ++this.next
    const { promise, resolve, reject } = deferred<Response>()
    w.pending = { id, resolve, reject }
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    let keep = false
    try {
      // The id stays outside the payload. Each tool validates exactly the same
      // JSON body and job paths as its single-request mode.
      w.child.stdin.write(String(id) + ' ' + JSON.stringify(data) + '\n')
      const result = await promise
      signal.throwIfAborted()
      keep = result.ok
      if (keep && capabilities) w.capabilities = capabilities
      return result
    } finally {
      signal.removeEventListener('abort', cancel)
      w.pending = undefined
      if (!keep) await this.close(w, signal.aborted)
      else if (this.current === w) {
        w.timer = setTimeout(() => {
          if (this.current === w && !w.pending) void this.close(w)
        }, this.idleMs)
        w.timer.unref()
      }
    }
  }

  shutdown() {
    if (this.current) return this.close(this.current, !!this.current.pending)
    return Promise.resolve()
  }
}

export const gpuResident = new ResidentSlot(120_000)
export const cpuResident = new ResidentSlot(60_000)
